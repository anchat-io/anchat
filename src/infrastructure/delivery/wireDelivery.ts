/**
 * The delivery plane's transport, assembled for one account's stack. The
 * composition root calls this once and wires what it answers into the outbox
 * flusher and the sync engine; everything it starts, its `dispose` stops.
 *
 * The seams (`interfaces.ts`) arrive as arguments: the packages that own DM
 * content, doors and records pass their implementations through the
 * composition root, which hands `notWiredPorts()` for any not built yet — each
 * method throwing `NotWiredError`, never a silent no-op.
 */

import { DEPOSITS_WAITING, DM_EVENTS_SEEN_RETENTION_MS } from "@/config/deliveryTiming";
import type { DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import { DepositJobRepository, OWN_COPIES_ENDED } from "@/data/repositories/DepositJobRepository";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { MailboxStateRepository } from "@/data/repositories/MailboxStateRepository";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { RpcClient } from "@/infrastructure/sync/types";
import { DepositPipeline, type DepositPipelineDeps, type HeldRead } from "./depositPipeline";
import { DepositScheduler, DOORS_CHANGED } from "./DepositScheduler";
import type { WrapKeyHold } from "./deliveryWriteBatch";
import {
  GROUP_LOG_HEAD_MOVED,
  GROUP_LOG_FROZEN,
  GROUP_LOG_TAIL_MOVED,
} from "@/infrastructure/grouplog/GroupLogApplier";
import { GROUP_MESSAGE_LANDED } from "./groupEventApplier";
import { CONTACT_WAITS_DUE } from "@/data/repositories/DepositWaitingRepository";
import { SENDER_KEY_LANDED, senderKeyLandedOf } from "@/infrastructure/delivery/senderKeyLanded";
import { DoorSocketPool, type DoorSocketLike, type DoorSocketPoolDeps } from "./DoorSocketPool";
import {
  NotWiredError,
  resetDeliveryRegistry,
  type DeliveryTargets,
  type DepositOpener,
  type DepositSealer,
  type DoorSource,
  type IntroTokenPurse,
  type OwnSeal,
  type PeerVanished,
  type SelfSealContext,
  type SenderRosters,
} from "./interfaces";
import { MailboxPuller, mailboxWakeTopic, type MailboxPullerDeps } from "./MailboxPuller";
import { bindPlaneOf } from "./planeOf";
import { keepSendCapsule, sendCapsuleOf } from "@/shared/sendCapsules";
import { MailboxCatchUp } from "./mailboxCatchUp";
import type { GroupDepositSealer } from "./groupDeposit";

/** The seams C2/C3 implement (and the ones `interfaces.ts` defines). */
export interface DeliveryPorts {
  doors: DoorSource;
  targets: DeliveryTargets;
  sealer: DepositSealer;
  vanished: PeerVanished;
  opener: DepositOpener;
  rosters: SenderRosters;
}

const fail = (seam: string) => (): never => {
  throw new NotWiredError(seam);
};

/**
 * What a `SENDER_KEY_LANDED` wakes: the waits for the chain the key is of,
 * and no other. Null when the payload names no chain in full (said by the caller).
 * MUTATION: `makeDueFor(sender)` — a key for one group re-reads every other group's key waits.
 */
export function keyLandedWake(
  waiting: Pick<DepositWaitingRepository, "makeKeyWaitsDueForChain">,
  payload: unknown,
  nowMs: number,
): Promise<number> | null {
  const chain = senderKeyLandedOf(payload);
  if (!chain) return null;
  return waiting.makeKeyWaitsDueForChain(
    {
      groupId: chain.groupId,
      senderUserId: chain.userId,
      senderDeviceId: chain.senderDeviceId,
      epoch: chain.epoch,
    },
    nowMs,
  );
}

/** Every seam, unbuilt: each call throws `NotWiredError` naming it. */
export function notWiredPorts(): DeliveryPorts {
  return {
    doors: {
      openDoorFor: fail("DoorSource.openDoorFor"),
      contactDoorsFor: fail("DoorSource.contactDoorsFor"),
      closedDoorIssuers: fail("DoorSource.closedDoorIssuers"),
      closedDoorToken: fail("DoorSource.closedDoorToken"),
      closeDoorsOfUnlistedIssuers: fail("DoorSource.closeDoorsOfUnlistedIssuers"),
      ownRosterDevices: fail("DoorSource.ownRosterDevices"),
      replenishOwnDoors: fail("DoorSource.replenishOwnDoors"),
      ownDoor: fail("DoorSource.ownDoor"),
      markClosed: fail("DoorSource.markClosed"),
      awaitsHandover: fail("DoorSource.awaitsHandover"),
      requestDoorGone: fail("DoorSource.requestDoorGone"),
      statedDoorsFor: fail("DoorSource.statedDoorsFor"),
      handedDoorStands: fail("DoorSource.handedDoorStands"),
      markHandedSealed: fail("DoorSource.markHandedSealed"),
    },
    targets: {
      devicesOf: fail("DeliveryTargets.devicesOf"),
      targetOf: fail("DeliveryTargets.targetOf"),
    },
    sealer: {
      sealDepositFor: fail("sealDepositFor"),
      needsOneTimePrekey: fail("DepositSealer.needsOneTimePrekey"),
      holdsUnansweredSession: fail("DepositSealer.holdsUnansweredSession"),
      refusalOf: fail("DepositSealer.refusalOf"),
      rosterProofFor: fail("DepositSealer.rosterProofFor"),
    },
    vanished: { vanished: fail("PeerVanished.vanished") },
    opener: { open: fail("DepositOpener.open"), reverify: fail("DepositOpener.reverify") },
    rosters: {
      isFresh: fail("SenderRosters.isFresh"),
      refreshViaHeldDoor: fail("SenderRosters.refreshViaHeldDoor"),
      issuedClosedDoor: fail("SenderRosters.issuedClosedDoor"),
      readReplyDoor: fail("SenderRosters.readReplyDoor"),
      acceptCarried: fail("SenderRosters.acceptCarried"),
      holdsReadDoor: fail("SenderRosters.holdsReadDoor"),
    },
  };
}

/** The slice of the local database the transport uses. */
interface DeliveryDb {
  runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: Tx["get"];
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export interface WireDeliveryInput {
  db: DeliveryDb;
  rpc: Pick<RpcClient, "invoke">;
  /**
   * This account's wrap key, read once for a batch and wiped after it (`withWrapKeyHeld`): a page
   * of deposits, a turn of seals. Absent: each open and seal reads it.
   */
  holdWrapKey?: WrapKeyHold;
  emitter: {
    emit(topic: string, payload?: Record<string, unknown>): void;
    /** The catch-up's control signal (`MAILBOX_CATCHING_UP`), never swallowed by a batch. */
    emitImmediate(topic: string, payload?: Record<string, unknown>): void;
    on(topic: string, handler: (payload: unknown) => void): () => void;
    declareCommand(topic: string): void;
  };
  outbox: ConstructorParameters<typeof DepositScheduler>[0]["outbox"];
  /** The router's socket URL; a door socket adds its capability (`DoorSocketPool`) to it. */
  socketUrl: string;
  /** The namespace the gateway's host names, named again by a door upgrade (`DoorSocketPool`). */
  namespace: string;
  openSocket: (url: string) => DoorSocketLike;
  selfUserId: string;
  /**
   * The stack has begun closing (`InfraLifetime.closing`): `relationOf` answers nobody from then
   * on (`StackClosedError`), so a job of the closing stack ends at its next question.
   */
  closing: () => boolean;
  selfDeviceId: () => Promise<string>;
  deliveryKeys: () => Promise<DeliveryKeyRing>;
  /** A call's stored frames: the calling side's inbox (`CallInbox.deposited`). */
  calls?: DepositPipelineDeps["calls"];
  /** The public half of the device's peek key, registered with its mailbox (`MailboxPullerDeps.peekPublicKey`). */
  peekPublicKey: () => Promise<string>;
  ownSeal: OwnSeal;
  selfSealContext: () => Promise<SelfSealContext>;
  maxAttempts: number;
  backoffMs: readonly number[];
  /** Kick the outbox flusher (bound late: the flusher is built after this). */
  kickOutbox: () => void;
  /** Whether the account's connection is up (`DepositSchedulerDeps.connected`). */
  connected?: () => boolean;
  /** Where a sealed message version records its device and session. */
  addressed: ConstructorParameters<typeof DepositScheduler>[0]["addressed"];
  /** C5's wallet, intro purpose: what a first contact through an intro door pays with. */
  introTokens: IntroTokenPurse;
  ports: DeliveryPorts;
  /**
   * The group half: wraps a group payload for one device
   * (`makeGroupDepositSealer`) and opens a 0x20 deposit
   * (`makeGroupDepositOpener`). Absent until C3's adapter and C1's head are
   * wired: a group send or deposit is then a `NotWiredError`, never a drop.
   */
  group?: {
    sealer: GroupDepositSealer;
    opener: NonNullable<ConstructorParameters<typeof DepositPipeline>[0]["groupOpener"]>;
    /** A key wait past its first ask asks the sender device (`DepositPipelineDeps.keyWanted`). */
    keyWanted: NonNullable<ConstructorParameters<typeof DepositPipeline>[0]["keyWanted"]>;
    /**
     * A content copy is openable when delivered (`DepositSchedulerDeps.heldCopyKeys`):
     * required with the group half, so no build plans a group copy without it.
     */
    heldCopyKeys: NonNullable<ConstructorParameters<typeof DepositScheduler>[0]["heldCopyKeys"]>;
  };
  /** A deposit waits for its sender's roster (`DepositPipelineDeps.senderUnknown`). */
  senderUnknown: (senderUserId: string) => void;
  /**
   * A copy waits for a door (`DepositSchedulerDeps.peerCopyAwaitsDoor`): the group log reaches
   * that account through every live group listing it.
   */
  peerCopyAwaitsDoor: (userId: string) => void;
  /**
   * A carried roster proof advanced a sender's roster (`DepositPipelineDeps.carriedRosterAdvanced`):
   * the private groups that list the account read their logs.
   */
  carriedRosterAdvanced?: (senderUserId: string, rosterVersion: number) => void;
  /**
   * The signed prekey a held handshake names (`DepositPipelineDeps.handshakeSignedPrekey`): what
   * the signed prekey purge keeps for it.
   */
  handshakeSignedPrekey: (envelope: Uint8Array) => Promise<string | null>;
  /** What a pull lays in is told (`openedTeller.ts`). */
  told: NonNullable<MailboxPullerDeps["told"]>;
  /**
   * Whether this account's relations are built (they need this device's identity). The
   * waiting deposits are judged through them (`SenderRosters`, the opener): before they are
   * built a retry pass has nothing to judge with, and the serving run's own pass, after the
   * build, is the first.
   */
  relationsBuilt: () => boolean;
  /** The mailbox was read to its end: the retry barrier's fact (`MailboxPullerDeps.drained`). */
  drained: NonNullable<MailboxPullerDeps["drained"]>;
  /** The clock sender keys reads are stamped with (`DepositPipelineDeps.readClock`). */
  readClock: () => number;
  /** The app's state, said with each page read (`MailboxPullerDeps.appState`). */
  appState?: () => string;
  /** The device's first doors are on their way (`DepositPipelineDeps.doorsComing`). */
  doorsComing?: () => boolean;
  /** Start-up upkeep's order: the pulls people wait on hold it (`MailboxPullerDeps.arrivals`). */
  arrivals?: NonNullable<MailboxPullerDeps["arrivals"]>;
  /** The register's pull stored its first page (`MailboxPullerDeps.firstRoundEnded`). */
  firstRoundEnded?: () => void;
  /** What this phone asks of its address, counted (`DoorSocketPoolDeps.count`). */
  planeCount?: DoorSocketPoolDeps["count"];
  /** The serving run's first pull ended (at the tip, stopped short or failed): the timeline. */
  firstPullEnded?: () => void;
}

export interface WiredDelivery {
  scheduler: DepositScheduler;
  puller: MailboxPuller;
  pipeline: DepositPipeline;
  pool: DoorSocketPool;
  /** The account topic deposits wake (subscribe it, route its wakes to the puller). */
  wakeTopic: string;
  /** The device serves the account: its own roster read started, its mailbox registered. */
  register(): Promise<void>;
  /** The registered mailbox's first pull, then the held deposits asked again. */
  firstPull(): Promise<void>;
  /**
   * Upkeep of local rows nobody waits on: a group row's jobs for a door that never came past
   * their month, and the seen events past their retention. Neither is read by a pull.
   */
  localUpkeep(): Promise<void>;
  /** Ask what waits again (every ten minutes, and when a sender's doors change). */
  retryWaiting(): Promise<void>;
  /** Apply the parked opened events now, on their own lane (`DepositPipeline.applyParked`). */
  applyParked(): Promise<void>;
  /**
   * Every retry pass and parked round running now settled, told included (a failure is the pass's
   * own, logged by it). A page that files a deposit due now asks for a pass and does not wait for
   * it; a pull made for a push (`mailboxNotifications`) waits here, so what the pass opens is
   * posted before the OS suspends the process.
   */
  passesSettled(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * A sender's roster was reviewed, or a session of theirs landed (`SenderTrustRefresher`'s reopen):
 * the deposits that waited for it are asked again now, not at the ten-minute round — only the
 * ones it can change. Payload: `SenderTrustReviewed`.
 */
export const SENDER_TRUST_REVIEWED = "sender_trust_reviewed";

/**
 * `refreshed`: a roster was read, this device now holds `rosterVersion` of it. `woken`: a session
 * with one of the sender's devices landed (no roster read).
 */
export type SenderTrustReviewed =
  | { userId: string; cause: "refreshed"; rosterVersion: number }
  | { userId: string; cause: "woken" };

/** The payload as emitted, or null when it is not one (said by the listener). */
export function senderTrustReviewedOf(payload: unknown): SenderTrustReviewed | null {
  const p = payload as { userId?: unknown; cause?: unknown; rosterVersion?: unknown } | undefined;
  if (typeof p?.userId !== "string" || p.userId === "") return null;
  if (p.cause === "woken") return { userId: p.userId, cause: "woken" };
  if (p.cause === "refreshed" && typeof p.rosterVersion === "number") {
    return { userId: p.userId, cause: "refreshed", rosterVersion: p.rosterVersion };
  }
  return null;
}

export function wireDelivery(input: WireDeliveryInput): WiredDelivery {
  const { db, ports } = input;
  const jobs = new DepositJobRepository(db);
  const waiting = new DepositWaitingRepository(db);
  const seen = new DmEventsSeenRepository(db);
  const state = new MailboxStateRepository(db);
  const pool = new DoorSocketPool({
    socketUrl: input.socketUrl,
    namespace: input.namespace,
    open: input.openSocket,
    count: input.planeCount,
  });
  const scheduler = new DepositScheduler({
    db,
    holdWrapKey: input.holdWrapKey,
    outbox: input.outbox,
    jobs,
    doors: ports.doors,
    targets: ports.targets,
    sealer: ports.sealer,
    groupSealer: input.group?.sealer,
    heldCopyKeys: input.group?.heldCopyKeys,
    vanished: ports.vanished,
    pool,
    addressed: input.addressed,
    introTokens: input.introTokens,
    ownSeal: plannedEventsKept(input.ownSeal),
    selfSealContext: input.selfSealContext,
    selfUserId: input.selfUserId,
    selfDeviceId: input.selfDeviceId,
    maxAttempts: input.maxAttempts,
    backoffMs: input.backoffMs,
    kick: input.kickOutbox,
    peerCopyAwaitsDoor: input.peerCopyAwaitsDoor,
    connected: input.connected,
  });
  // A deleted message's erase ended own copies another act's may wait behind: looked at again.
  // MUTATION: not listened to — an edit's own copy behind an erased send waits for another wake.
  const offOwnCopiesEnded = input.emitter.on(OWN_COPIES_ENDED, () => scheduler.kickOwnCopies());
  // The mailbox is catching up: the puller says the tip, the pipeline the woken held rows.
  const catchUp = new MailboxCatchUp(input.emitter);
  const pipeline: DepositPipeline = new DepositPipeline({
    db,
    holdWrapKey: input.holdWrapKey,
    opener: ports.opener,
    groupOpener: input.group?.opener,
    rosters: ports.rosters,
    senderUnknown: input.senderUnknown,
    waiting,
    seen,
    ownSeal: input.ownSeal,
    deliveryKeys: input.deliveryKeys,
    calls: input.calls,
    readClock: input.readClock,
    // Bound late: the puller is built below with the pipeline it feeds.
    readHeld: (seqs): Promise<HeldRead> => puller.readHeld(seqs),
    currentMailbox: async () => (await state.current())?.mailbox_id ?? null,
    handshakeSignedPrekey: input.handshakeSignedPrekey,
    carriedRosterAdvanced: input.carriedRosterAdvanced,
    keyWanted: input.group?.keyWanted,
    // This account's own deposits settle first in a page, and its roster is read at the start.
    selfUserId: input.selfUserId,
    catchUp,
    doorsComing: input.doorsComing,
    // A carried roster proof that moved a sender's roster is that sender's review: the
    // listener below asks again what waited for it, as for any other review.
    rosterReviewed: (senderUserId, rosterVersion) =>
      input.emitter.emit(SENDER_TRUST_REVIEWED, {
        userId: senderUserId,
        cause: "refreshed",
        rosterVersion,
      }),
    // Bound late: `retryWaiting` (told as a retry) is defined below.
    wake: () =>
      void retryWaiting().catch(err =>
        logger.error(
          "mailbox.waiting_retry_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      ),
  });
  const puller: MailboxPuller = new MailboxPuller({
    rpc: input.rpc,
    networkBack: () => pool.networkBack(),
    db,
    state,
    pipeline,
    waiting,
    peekPublicKey: input.peekPublicKey,
    emitter: input.emitter,
    told: input.told,
    drained: input.drained,
    appState: input.appState,
    catchUp,
    arrivals: input.arrivals,
    firstRoundEnded: input.firstRoundEnded,
    // Bound late: defined below with the passes it waits for.
    passesSettled: () => passesSettled(),
  });
  const unbindPlane = bindPlaneOf({ selfUserId: input.selfUserId, db, closing: input.closing });

  // A contact's doors changed: its waiting jobs go on, and its waiting deposits
  // are asked again (their sender may be readable now).
  input.emitter.declareCommand(DOORS_CHANGED);
  const offDoors = input.emitter.on(DOORS_CHANGED, payload => {
    const peerUserId = (payload as { userId?: unknown } | undefined)?.userId;
    if (typeof peerUserId !== "string" || peerUserId === "") {
      logger.error("delivery.doors_changed_unnamed", new Error("doors_changed names no account"));
      return;
    }
    void scheduler
      .doorsChanged(peerUserId)
      .catch(err =>
        logger.error(
          "delivery.doors_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
    // What a door can answer, and no key wait: a door brings no key.
    void waiting
      .makeSenderWaitsDueFor(peerUserId, Date.now())
      .then(n => (n > 0 ? retryWaiting() : undefined))
      .catch(err =>
        logger.error(
          "mailbox.waiting_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
  });

  // A sender's roster was reviewed: what waited for this device to be able to judge its device
  // opens now (a contact's new phone's deposit, refused for good before).
  // MUTATION: not listened to — the deposit waits out the ten-minute round after the review.
  input.emitter.declareCommand(SENDER_TRUST_REVIEWED);
  // Only the rows the review can change are made due: a device judged unlisted by
  // the roster this device still holds waits for a newer one, and a session landing answers only
  // what waited for a session. Counted first, so a wait committed after the update is due at
  // once.
  // MUTATION: every row of the sender made due — a contact re-opens all its waits at will.
  const offReviewed = input.emitter.on(SENDER_TRUST_REVIEWED, payload => {
    const reviewed = senderTrustReviewedOf(payload);
    if (!reviewed) {
      logger.error(
        "mailbox.trust_reviewed_unnamed",
        new Error("sender_trust_reviewed names no account or cause"),
      );
      return;
    }
    pipeline.senderReviewed(reviewed.userId);
    const now = Date.now();
    void (
      reviewed.cause === "refreshed"
        ? waiting.makeDueAfterReview(reviewed.userId, reviewed.rosterVersion, now)
        : waiting.makeSessionWaitsDue(reviewed.userId, now)
    )
      .then(n => (n > 0 ? retryWaiting() : undefined))
      .catch(err =>
        logger.error(
          "mailbox.trust_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
  });

  // A private group's log head moved: what waited for a membership this device had not
  // read (a sender key that came ahead of the entry that admits its sender) is applied again —
  // on the parked lane, at once, never behind the retry pass's held reads.
  input.emitter.declareCommand(GROUP_LOG_HEAD_MOVED);
  // A deposit from an invitee whose accept had not landed waits for the same move: it is held, so
  // only the retry pass reads it.
  // MUTATION: only `group-state-ahead` made due — an invitee's message waits out the retention.
  const offHead = input.emitter.on(GROUP_LOG_HEAD_MOVED, () => {
    const now = Date.now();
    void Promise.all([
      waiting.makeDueForReason("group-state-ahead", now),
      waiting.makeDueForReason("group-member-pending", now),
    ])
      .then(async ([parked, held]) => {
        await Promise.all([
          parked > 0 ? applyParked() : undefined,
          held > 0 ? retryWaiting() : undefined,
        ]);
      })
      .catch(err =>
        logger.error(
          "mailbox.state_ahead_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
  });

  // A page applied entries without moving the head: a key is bound at its author's TAIL
  // rev, which such a page can reach, so what parked for a rev not read is applied again.
  // MUTATION: not listened to — a key bound at an invalid entry's rev waits out the round.
  input.emitter.declareCommand(GROUP_LOG_TAIL_MOVED);
  // A listed sender's deposit held while the head might miss a departure waits on the TAIL (a
  // held receipt above it, an unread entry that shows a departure), which such a page moves; and
  // a log that froze is never behind again. Both are asked again at once, never at the round.
  // MUTATION: only `group-state-ahead` made due — a member's messages wait out the retention
  //   after an unread entry, or a freeze, ended the wait.
  input.emitter.declareCommand(GROUP_LOG_FROZEN);
  const wakeMembershipWaits = (reason: string) => () => {
    const now = Date.now();
    void Promise.all([
      waiting.makeDueForReason("group-state-ahead", now),
      waiting.makeDueForReason("group-member-pending", now),
    ])
      .then(async ([parked, held]) => {
        await Promise.all([
          parked > 0 ? applyParked() : undefined,
          held > 0 ? retryWaiting() : undefined,
        ]);
      })
      .catch(err => logger.error(reason, err instanceof Error ? err : new Error(String(err))));
  };
  const offTail = input.emitter.on(
    GROUP_LOG_TAIL_MOVED,
    wakeMembershipWaits("mailbox.tail_moved_wake_failed"),
  );
  const offFrozen = input.emitter.on(
    GROUP_LOG_FROZEN,
    wakeMembershipWaits("mailbox.log_frozen_wake_failed"),
  );

  // A group message landed: an edit of it that arrived first waits no longer.
  // MUTATION: not made due — the edit waits out the ten-minute round.
  input.emitter.declareCommand(GROUP_MESSAGE_LANDED);
  const offLanded = input.emitter.on(GROUP_MESSAGE_LANDED, () => {
    void waiting
      .makeDueForReason("group-message-pending", Date.now())
      .then(n => (n > 0 ? applyParked() : undefined))
      .catch(err =>
        logger.error(
          "mailbox.message_landed_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
  });

  // A relation this account asked for stands active (its accept applied, or the contact record
  // laid it so), or a direct conversation was laid: what was kept for it (`contact-pending`,
  // `dm-pending`) was made due in that transaction, and is applied now.
  // MUTATION: not listened to — an announcement that overtook the accept waits out the round.
  input.emitter.declareCommand(CONTACT_WAITS_DUE);
  const offContact = input.emitter.on(CONTACT_WAITS_DUE, () => {
    void applyParked().catch(err =>
      logger.error(
        "mailbox.contact_waits_apply_failed",
        err instanceof Error ? err : new Error(String(err)),
      ),
    );
  });

  // A member's sender key landed: that sender's deposits waiting for a key open now, not at
  // the ten-minute round.
  input.emitter.declareCommand(SENDER_KEY_LANDED);
  // Only the waits for the chain the key is of: a key for another group or
  // epoch re-read rows still waiting for theirs, up to seven times a row.
  const offKey = input.emitter.on(SENDER_KEY_LANDED, payload => {
    const woken = keyLandedWake(waiting, payload, Date.now());
    if (!woken) {
      logger.error("mailbox.key_landed_unnamed", new Error("sender_key_landed names no chain"));
      return;
    }
    void woken
      .then(n => (n > 0 ? retryWaiting() : undefined))
      .catch(err =>
        logger.error(
          "mailbox.key_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
  });

  // A waiting deposit that opens late (its sender's key or roster arrived) lays a message in
  // outside any pull: it is told when it lands, as a pull's are, and not at the next pull.
  // MUTATION: the bare `pipeline.retryWaiting()` — a group message opened by a late key is shown
  // and never notified.
  const inFlight = new Set<Promise<void>>();
  const tracked = (run: () => Promise<void>) => (): Promise<void> => {
    const p = run();
    inFlight.add(p);
    const forget = () => void inFlight.delete(p);
    p.then(forget, forget);
    return p;
  };
  const passesSettled = async (): Promise<void> => {
    // A pass that ends may have asked for another (`wake`): waited for too. So may a sender's
    // roster read a page started at a hold: it lands, then asks for a pass.
    // And a proof's door read a page started off the page: it lands, then asks for a pass.
    while (
      inFlight.size > 0 ||
      pipeline.senderReadsInFlight() ||
      pipeline.proofDoorReadsInFlight()
    ) {
      await pipeline.senderReadsSettled();
      await pipeline.proofDoorReadsSettled();
      await Promise.allSettled([...inFlight]);
    }
  };
  const retryWaiting = tracked(async (): Promise<void> => {
    // MUTATION: run before the relations — every waiting row fails "SenderRosters is not
    // wired", is logged as an error and sent to its backoff.
    if (!input.relationsBuilt()) return;
    await input.told.before();
    await pipeline.retryWaiting();
    await input.told.after("retry");
    // What the pass settled of the held deposits is released with the next pull's ack, never by an
    // ack of its own right after the pass: an ack seconds after a roster review
    // would tie the released seqs to that review's sender.
    // MUTATION: acknowledged here — the server reads which deposits came from whom by the clock.
  });
  // The parked lane, told as a retry: an edit it applies lays a message's text in outside any pull.
  const applyParked = tracked(async (): Promise<void> => {
    await input.told.before();
    await pipeline.applyParked();
    await input.told.after("retry");
  });
  const waitingTimer = setInterval(() => {
    void retryWaiting().catch(err =>
      logger.error(
        "mailbox.waiting_retry_failed",
        err instanceof Error ? err : new Error(String(err)),
      ),
    );
  }, DEPOSITS_WAITING.retryEveryMs);

  return {
    scheduler,
    puller,
    pipeline,
    pool,
    wakeTopic: mailboxWakeTopic(input.selfUserId),
    async register() {
      // This account's own roster is read now, through its own door, beside everything below and
      // without waiting for it: the first page's sibling deposits (a read on another device) are
      // judged by it instead of filed roster-stale behind a read the page would start.
      // MUTATION: not started here — a sibling's read waits behind the peer's message it reads.
      pipeline.readOwnRoster();
      await puller.register();
    },
    async firstPull() {
      try {
        await puller.pull("register");
      } finally {
        input.firstPullEnded?.();
      }
      await retryWaiting();
    },
    async localUpkeep() {
      // A group row left SYNCED with jobs for a door that never came: past a month they are
      // refused, and what is settled goes.
      await scheduler.sweepAwaiting();
      const pruned = await seen.prune(Date.now() - DM_EVENTS_SEEN_RETENTION_MS);
      if (pruned > 0) logger.info("delivery.events_seen_pruned", { pruned });
    },
    retryWaiting,
    applyParked,
    passesSettled,
    async dispose() {
      clearInterval(waitingTimer);
      offDoors();
      offReviewed();
      offHead();
      offTail();
      offFrozen();
      offLanded();
      offContact();
      offKey();
      offOwnCopiesEnded();
      // The scheduler is told first (its waits end, its rows stop at their next
      // step), then the sockets close under what is in flight, then both are
      // waited for: a row never spends an attempt on the teardown.
      // The pipeline first: a sender read that lands on the closing sockets settles nothing.
      pipeline.stop();
      const halted = scheduler.stop();
      await pool.stop();
      await halted;
      await puller.stop();
      // A sender read a page started lands on the closed sockets, settling nothing (`stop`).
      await pipeline.senderReadsSettled();
      await pipeline.proofDoorReadsSettled();
      unbindPlane();
      catchUp.dispose();
      resetDeliveryRegistry();
    },
  };
}

/**
 * The private directory's runtime for one account: its
 * `TokenWallet` (intro and lookup tokens) and its `DirectoryPublisher`, built
 * by C5's `wireDirectory(...)` in the composition root and started when the
 * account goes live. This is the slot it fills; its own shape is C5's.
 */
export interface DirectoryRuntime {
  start(): void;
  stop(): Promise<void>;
}

/** The directory before C5 is wired: starting it says so, by name. */
export function notWiredDirectory(): DirectoryRuntime {
  return {
    start() {
      throw new NotWiredError("wireDirectory (TokenWallet, DirectoryPublisher)");
    },
    // A start that was refused started nothing: there is nothing to stop.
    stop: async () => undefined,
  };
}

/**
 * The scheduler's own seal: the planned event a row hands on is kept in memory until the row
 * settles (`sendCapsules.ts`), and each pass opens it from there first, vault or not. What the
 * mailbox keeps of what arrives is sealed by the plain one, and kept nowhere else.
 */
export function plannedEventsKept(ownSeal: OwnSeal): OwnSeal {
  return {
    seal: async bytes => {
      const sealed = await ownSeal.seal(bytes);
      keepSendCapsule(sealed, bytes);
      return sealed;
    },
    open: async sealed => sendCapsuleOf(sealed) ?? ownSeal.open(sealed),
  };
}
