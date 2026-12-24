/**
 * HOW A PROFILE KEY REACHES THE PEOPLE IT IS FOR.
 *
 * The owner's device holds `K_p`; the people it is given to hold a derived key
 * (`K_full` or `K_card`, per the audience table, profileAudience.ts) and pull the
 * blob. This service is everything between the two:
 *
 *   G1  a DM is asked for / accepted        } one RECONCILE, derived from the
 *   G4  a holder's account gained a device  } local rows, not from the act
 *   G2  the sender-key distribution carries a grant        (`grantForTarget`)
 *   G3  a device holds no key / a stale one → `profile.want` → the owner answers
 *   N   a publish of the current epoch landed → `profile.changed` to every holder
 *
 * RECONCILE, NOT A HOOK PER ACT. The grants owed are a function of three tables
 * the device already holds — who shares which conversation with whom, who has
 * blocked whom, and what `profile_grants_out` says was already given. Queuing a
 * grant inside each action's own transaction would mean a dozen use cases that
 * must each remember to; one that forgot is a contact with no name for ever.
 * The reconcile reads the state, so a crash between an act and its grant heals at
 * the next run, and it runs on every membership, request and block change, on
 * boot, on the foreground and when the user opens a conversation.
 *
 * WHICH GRANTS GO BY THEMSELVES (the presence rule). Mail to a device
 * tells it this device exists. So a grant goes automatically only where that is
 * already known: an accepted, current DM with no block while the owner is not
 * incognito; an account the owner itself asked (its own act); the owner's other
 * devices. Everyone else — a group's co-member — receives the grant on a user
 * action of THIS side: the distribution of a send, or the owner opening that
 * conversation. A rotation's regrant goes to the earlier holders by itself, Ghost
 * Trail or not (`regrantNewEpoch`); a want is never answered under Ghost Trail.
 *
 * A WRITER IS NEVER NAMELESS, AND THAT NEEDS NO MAIL. Every group message and edit
 * carries its sender's CARD key inside its own ciphertext (`ownCardKey`,
 * `receiveMessageCardKey`), so whoever reads a message — live, or years later from
 * the history, in any order — draws its author at once, with no device of the
 * author running. The per-device grants above are what carries the FULL tier where
 * the table gives it, and what reaches a member who has written nothing; a lurker
 * in a group is a placeholder until they speak or open it, which is the right
 * outcome, not a bug.
 *
 * WHO GRANTS UNASKED: THE PRIMARY. The grants an account
 * owes unasked are the account's, but each device's ledger (`profile_grants_out`) says
 * only what that device sent. So the presence pass runs on the account's primary alone;
 * a device added later, whose ledger is empty, no longer re-sends every grant. What a
 * device does on its own act (a request or accept, a conversation opened, a send, a
 * want answered) it grants and records itself, and a rotation re-grants each device's
 * own records (`regrantNewEpoch`).
 *
 * ROTATION. A new epoch is the only way a key is taken back. EAGER on a
 * block and on the revocation of one of the owner's own devices — both happen at
 * the owner's own act and the departed account must not read the next edit — and
 * LAZY on every other departure: the epoch is marked dirty and the next publish,
 * for any reason, starts a new one (ProfilePublisher). Eager rotation on every
 * group removal would let an admin make every remaining member rotate and
 * re-grant at will (O(n²)).
 *
 * Every refusal is named and logged, and none is silent: the account the table
 * gives nothing is not "ignored" without a line saying which.
 */
import {
  MAIL_KIND_PROFILE_CHANGED,
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_WANT,
  ProfileGrantError,
  acceptProfileCardHandover,
  acceptProfileGrant,
  decodeOwnRoot,
  decodeProfileCardHandover,
  decodeProfileChanged,
  decodeProfileGrant,
  decodeProfileWant,
  encodeProfileCardHandover,
  encodeProfileGrant,
} from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
  generateProfileRootKey,
  isProfileTier,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import { suiteRefusalVerdict, unhandledSuiteRefusal } from "@/data/crypto/v2/cipherSuite";
import type {
  GrantOut,
  PendingJoinRequest,
  ProfileKeyRepository,
} from "@/data/repositories/ProfileKeyRepository";
import type { Tx } from "@/infrastructure/db";
import type { PairCodeAdoption } from "@/data/repositories/UserRepositories";
import { toHex } from "@/data/crypto/utils/encoding";
import { randomBytes } from "@/data/crypto/core";
import {
  OWN_HANDOVER_CHANGED,
  ownRootAskKey,
  type OwnHandoverRepository,
} from "@/data/repositories/OwnHandoverRepository";
import {
  GROUP_RESTORE_CHANGED,
  noteRestoreAskTaken,
} from "@/data/repositories/AccountRestoreRepository";
import { decodeSlotProfile, encodeSlotProfile } from "@/data/crypto/v2/glogMember";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { PeerRosterUnverifiableError } from "@/infrastructure/crypto/directTargets";
import { ServedRosterRefusedError } from "@/infrastructure/delivery/servedRosterVerifier";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import {
  isPlacementRefusal,
  type DepositDoorState,
} from "@/infrastructure/delivery/DepositScheduler";
import { isStopError } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { RpcError, type OutboxOpInput, type RpcClient } from "@/infrastructure/sync/types";
import type { ProfileSync } from "./ProfileSync";
import {
  PROFILE_ESCROW_UPDATE_APP,
  PROFILE_OWNER_KEY_LOST,
  type EscrowFinalReason,
  type ProfileEscrow,
} from "./ProfileEscrow";
import {
  blockInsideConversation,
  isFriendEntry,
  readAudience,
  type AudienceEntry,
} from "./profileAudience";
import type { ProfileGrantOffer } from "@/core/use-cases/groups/distributeSenderKey";
import {
  depositTypeOfKind,
  enqueueOwnHandoverGroups,
  enqueueOwnHandoverTaken,
  enqueueProfileMail,
  grantMailKey,
  isOwnHandoverKey,
  ownHandoverKeyPrefix,
  pairCodeMailKey,
  wantMailKey,
  type ClosedProfileMail,
  type ProfileMailKind,
  type ProfileMailQueue,
  type ProfileMailRequest,
} from "./profileMail";

/**
 * A `profile.want` proves the requester does not hold the key NOW, so a grant
 * recorded earlier is in transit or lost (a distribution that never arrived, a
 * mail not yet drained). A grant whose mail has left this device is answered once
 * more only when the record is older than this: one answer per (owner device,
 * recipient device, epoch, tier) per hour is the bound a flood of wants meets. A
 * grant whose mail has not left yet is answered at once, its row replaced.
 *
 * The SAME window bounds the asking side: a want is asked again
 * once the one before it is older than this, because the grant it asked for may
 * have been lost on the way — and an owner that answers at most once an hour is
 * asked at most once an hour. A want recorded for ever kept a device whose grant
 * was lost from ever asking again.
 */
export const WANT_REANSWER_AFTER_MS = 60 * 60 * 1000;

/** The named state of an account whose profile root exists on no device. */
export { PROFILE_OWNER_KEY_LOST };

/**
 * What `ownerKeyMissing` found, each its own fact:
 *   - `present`: a root is on this device after all (a sibling's bundle landed it);
 *   - `waiting`: the account has other devices and they were asked for it, or the
 *     question is already being answered — the root may still arrive;
 *   - `lost`: no device has it, so a new epoch above the server's was minted and
 *     the row says `profile-owner-key-lost` (the person enters their profile again);
 *   - `own-blob-unreadable`: the server's copy of this account's profile is a blob the reader
 *     rule refuses (malformed, a scope a profile never carries, no suite, two that disagree):
 *     nothing is minted over it — its epoch is unknown, and it is not "no profile published" —
 *     and the row says `own-blob-unreadable` with the reason;
 *   - `update-required`: that blob names a suite this build cannot read: the update, not a new
 *     root, is what reads it; the row says "update the app" (`PROFILE_ESCROW_UPDATE_APP`).
 */
export type OwnerKeyOutcome =
  "present" | "waiting" | "lost" | "own-blob-unreadable" | "update-required";

/** The own row's state while the server's copy of its profile cannot be read (see `OwnerKeyOutcome`). */
export const PROFILE_OWN_BLOB_UNREADABLE = "own-blob-unreadable";

/** The reason beside `own-blob-unreadable`; `unsupported-suite` beside the update-the-app state. */
export type OwnBlobUnreadableReason =
  "malformed" | "wrong-scope" | "missing" | "mismatch" | "unsupported-suite";

/** What the server holds of this account's own profile, as `serverOwnState` read it. */
type ServerOwnState =
  | { kind: "none" }
  | { kind: "read"; epoch: number; version: number }
  | { kind: "unreadable"; reason: OwnBlobUnreadableReason; suite: number | null };

/** Emitted (immediately) when this account's own root is found lost and a new epoch was minted. */
export const PROFILE_OWNER_KEY_LOST_EVENT = "profile_owner_key_lost";

export interface ProfileDistributionDeps {
  selfUserId: () => string | null;
  /** The device acts for its account right now (a roster member, session bound). */
  acts: () => boolean;
  selfDeviceId: () => Promise<string>;
  db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
    getAllFresh<T>(sql: string, args?: readonly unknown[]): Promise<T[]>;
  };
  keys: Pick<
    ProfileKeyRepository,
    | "getOwnFresh"
    | "getOwn"
    | "saveOwn"
    | "markOwnDirty"
    | "getInbound"
    | "inboundEpoch"
    | "storeInbound"
    | "pruneJoinAdmins"
    | "replaceJoinAdmins"
    | "listJoinAdmins"
    | "listPendingJoinRequests"
    | "joinRereadAt"
    | "recordJoinReread"
    | "hasGrantedOut"
    | "recordGrantedOut"
    | "deleteGrantedOut"
    | "grantedOutAt"
    | "listGrantedOut"
    | "joinAdminsStale"
    | "hasGrantedOutBelow"
    | "deleteGrantsBelow"
    | "forgetGrantedOut"
    | "listGrantedOutTo"
    | "listWantedOutOf"
    | "forgetWantedOut"
    | "listGrantedOutBelow"
    | "wantedOutAt"
    | "recordWantedOut"
    | "forgetWantsOutOf"
  >;
  /**
   * What this device, added to the account, has been handed (the notice's facts): its ask for
   * the root reached the sibling's mailbox (`ownAskDeposited`, from the settle of the ask's row).
   */
  handover: Pick<OwnHandoverRepository, "askDeposited" | "groupsHanded" | "keyPartsSaid">;
  /**
   * A hand-over's mail to an own device was refused for good (the device not published yet:
   * `no-device`): the debt the group log's sibling hand-over keeps is put back, in the settling
   * transaction (`GroupLogStore.siblingHandoverRefused`), so the next try sends it all again.
   */
  siblingHandoverRefused: (deviceId: string, tx: Tx) => Promise<"owed" | "dropped">;
  /**
   * An own device asked for the account's root. True when the hand-over still owes it to that
   * device (it will carry the root): nothing is answered here. False: the root mail alone is the
   * answer, at most once per `WANT_REANSWER_AFTER_MS` per device (C-M3).
   */
  onSiblingAsked: (deviceId: string) => Promise<boolean>;
  /**
   * Whether THIS device is the account's primary (its verified roster's `primary_device_id`).
   * The unasked pass — every holder's grant by the presence rule, and a holder's new device
   * (G1's safety net) — is the ACCOUNT's, so one device runs it: the primary, as the wallet
   * answers are the primary's (`contactWallets.ts`). Each device's ledger
   * (`profile_grants_out`) says only what THAT device sent; a device added later held an empty
   * one and re-sent every grant the primary already had. False until a
   * roster is recorded.
   */
  isPrimaryDevice: () => Promise<boolean>;
  /**
   * Whether the delivery plane could place a pairwise copy of `type` to this account NOW:
   * `depositDoorState` (DepositScheduler) over the door source the scheduler itself plans
   * through — its own rule (`pairwiseDoorFor`), never a second copy of it. `relations-not-wired`
   * before this account's doors are built (admission), by name. Asked, outside any transaction,
   * of a `delivery` relation before profile mail is queued to it (`doorFor`), and of holders a
   * pass found door-less, so a door opening moves the signature and the pass runs again. Never
   * asked of this account itself: its own devices are reached through its own door.
   */
  depositDoor: (userId: string, type: string) => Promise<DepositDoorState>;
  /**
   * Resolves when this account's relations are built (true), or never will be in this stack
   * (false: shutdown, or `mailbox.serving` failed). Awaited only where a caller cannot be
   * re-run later — a publish's landing (`changeNoticeTargets`).
   */
  relationsWired: () => Promise<boolean>;
  /** Where profile mail is queued: the plane is decided there. */
  mail: ProfileMailQueue;
  outbox: {
    enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
    hasUnsealedDeviceMail(kind: string, recipientDeviceId: string, tx: Tx): Promise<boolean>;
    /** The row of this key if nothing is sending it now: waiting, or parked; null otherwise. */
    unsentStateOfKey(idempotencyKey: string, tx: Tx): Promise<"pending" | "parked" | null>;
    /** The device-mail grants to one device nothing is sending now (waiting or parked). */
    unsentGrantMailTo(
      recipientDeviceId: string,
      tx: Tx,
    ): Promise<Array<{ outbox_id: string; idempotency_key: string }>>;
    discard(outboxId: string, tx?: Tx): Promise<void>;
  };
  directCrypto: Pick<DirectMessageCrypto, "devicesOf">;
  rpc: Pick<RpcClient, "invoke">;
  profileSync: Pick<ProfileSync, "request">;
  /**
   * Queue a publish that starts a new epoch (eager rotation), in the caller's transaction,
   * naming the epoch it leaves: a row whose epoch another device already left is moot.
   */
  queueRotation: (userId: string, fromEpoch: number, tx: Tx) => Promise<unknown>;
  /** A `profile.publish` of this account is queued or in flight: it will start the new epoch itself. */
  hasPendingPublish: (userId: string) => Promise<boolean>;
  /**
   * Whether this account is incognito (Ghost Trail): no mail goes out unasked.
   * Inside a transaction it is handed the `tx` (a want is judged in the take's
   * transaction): a fresh read from there waits on that very transaction and
   * held the write connection for the whole stall bound.
   */
  isIncognito: (userId: string, tx?: Tx) => Promise<boolean>;
  /**
   * A key was stored: queue the account's keyring write in the SAME transaction
   * (ProfileKeyring.queuePublish) — the contacts' keys reach the account's other
   * devices through the keyring object, never through mail.
   */
  queueKeyring: (tx: Tx) => Promise<void>;
  /** This device now holds the account's root (it arrived by mail): the keyring is read. */
  onRootArrived: () => void;
  /**
   * The account's pair code as the server held it at `seq` (it arrived in a sibling's own mail;
   * null for none): taken only over an older state this device knows (`UserSettingsRepository.adoptServerPairCode`).
   */
  storePairCode: (code: string | null, seq: number, tx: Tx) => Promise<PairCodeAdoption>;
  /**
   * The account's own profile row is marked with a named state, and — for
   * `profile-owner-key-lost` — the reason recorded beside it (`users.profile_lost_reason`), null for any other state.
   */
  markOwnState: (userId: string, state: string, reason: string | null) => Promise<void>;
  /**
   * The profile-root escrow: a recovered device with no root opens it first
   * (`ownerKeyMissing`), and deletes its opening key once the restored root is stored.
   */
  escrow: Pick<ProfileEscrow, "open" | "settleOpeningKey">;
  /**
   * The cards a public group's members left for each other on the server
   * (`GroupCards`): asked FIRST when a co-member's card key is missing or stale,
   * and a want is mailed only when it found nothing newer. Absent: the want alone.
   */
  groupCards?: { resolve: (ownerUserId: string, heldEpoch: number) => Promise<boolean> };
  emit: (topic: string, payload?: unknown) => void;
  run: (label: string, work: () => Promise<void>, onFailure: (err: unknown) => void) => void;
  isRunning: () => boolean;
  now?: () => number;
  /**
   * Hold the OS's background time while `work` runs, if the app is not on screen or leaves it
   * before `work` settles (`OutboxLifecycleGuard.holdWhilePreparing`). Absent: no hold.
   */
  holdBackgroundTime?: (name: string, work: Promise<void>) => void;
}

/** Who delivered a piece of mail: the identity the pairwise session proved, never what the payload says. */
export interface MailSession {
  userId: string;
  deviceId: string;
}

interface JoinRereadState {
  /** Wanters with a read waiting or running (what was already read is the table's: `profile_join_rereads`). */
  queued: Set<string>;
  /** Settles when the last scheduled read of this request has finished: reads never overlap. */
  tail: Promise<void>;
}

type JoinAdminsRead =
  { kind: "list"; adminUserIds: string[] } | { kind: "ended" } | { kind: "failed" };

export type ReconcileScope =
  | { automatic: true }
  | { automatic: false; conversationId: string }
  /** This device's join request in that group was answered: the admins it named, first. */
  | { automatic: false; joinRequestOf: string }
  /** A want this device received: answered FROM HERE, recorded in its own ledger. */
  | { automatic: false; want: MailSession };

/** What one holder's turn in the pass came to: each a fact of its own. */
type GrantOutcome =
  /** Every device it meant to reach was queued (or already recorded, or settled unplaceable). */
  | "granted"
  /** The delivery plane holds no door it would place the grant through: settled, door watched. */
  | "no-door"
  /** A door the grant may go through, none the roster may be read through (an intro door). */
  | "roster-door-unreadable"
  /** The roster read failed in a way the next read answers the same: settled, with why. */
  | "unreachable"
  /** This account's doors are not built yet: nothing judged; the pass runs when they are. */
  | "relations-not-wired"
  /** The roster could not be read now: the pass is run again. */
  | "unresolved";

/**
 * How many of the people a join request asked are granted at once. Each grant reads that
 * account's roster first (a round trip), so in turn the last admin waited for every one before
 * it; all at once, a group with many admins would put that many reads on the socket together.
 */
export const JOIN_ADMIN_GRANTS_AT_ONCE = 4;

/**
 * Run `work` over `items`, at most `limit` at a time. A failure stops every lane from taking
 * another item; the call settles only once every item already started has, and then throws the
 * first failure. Settling on the first throw left the other lanes writing for a pass that had
 * already failed (a stack torn down under them, say).
 * MUTATION: `Promise.all` — the pass throws while the other lanes keep queuing grants.
 */
export async function inTurnsOf<T>(
  limit: number,
  items: readonly T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    // MUTATION: `while (next < items.length)` — a failure in one lane leaves the others taking more.
    while (!failed && next < items.length) {
      try {
        await work(items[next++]);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  });
  const settled = await Promise.allSettled(lanes);
  const failure = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failure) throw failure.reason;
}

/** The key of one device of one account in the pass's in-memory sets. */
function deviceKey(userId: string, deviceId: string): string {
  return `${userId}\n${deviceId}`;
}

/** One recorded grant's identity, as its record is unique: the device and the tier (the epoch is the pass's). */
function grantRecordKey(userId: string, deviceId: string, tier: number): string {
  return `${userId}\n${deviceId}\n${tier}`;
}

export class ProfileDistribution {
  private rerun: ReconcileScope[] = [];
  private draining = false;
  /**
   * Answered join requests whose grants are not queued yet: each resolves once the pass that
   * takes its scope has queued them, or the scope is left for later (`onJoinRequestAnswered`).
   */
  private joinGrantsPending: Array<() => void> = [];
  private readonly ownerKeyChecks = new Set<string>();
  /** The reason an unreadable own blob was last said for, per account (said once, `ownBlobUnreadable`). */
  private readonly ownBlobUnreadableSaid = new Map<string, OwnBlobUnreadableReason>();
  /** When the root mail alone last answered each sibling's ask (once per window). */
  private readonly rootAnsweredAt = new Map<string, number>();
  /** By request identity: the reads of a pending join request that wait or run in this process (see `rereadJoinAdmins`). */
  private readonly joinRereads = new Map<string, JoinRereadState>();

  constructor(private readonly deps: ProfileDistributionDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  // ---------------------------------------------------------------------------
  // triggers
  // ---------------------------------------------------------------------------

  /** A relation changed (a request, a membership, a block), or the app started: look again. */
  requestReconcile(reason: string): void {
    this.enqueueReconcile({ automatic: true }, reason);
  }

  /**
   * This account's relations were built (admission): the pass that met `relations-not-wired`
   * was not remembered, and the wants that met it wait. Both run now.
   */
  relationsWired(): void {
    this.awaitingRelations = false;
    this.requestReconcile("relations-wired");
  }

  /**
   * A door of `userId` was stored or handed again (`DOORS_CHANGED`). What was settled on that
   * account's doors is judged again: a device whose grant the plane refused, and a holder whose
   * roster no door could be read through (an intro door, then a contact door).
   */
  doorsChanged(userId: string | undefined): void {
    if (userId) {
      for (const key of [...this.unplaceable.keys()]) {
        if (key.startsWith(`${userId}\n`)) this.unplaceable.delete(key);
      }
      this.rosterDoorUnreadable.delete(userId);
    }
    this.requestReconcile("doors");
  }

  /**
   * The user opened (or wrote in) a conversation: THIS side acts, so the
   * presence rule allows every member of it to be handed the key.
   */
  onConversationOpened(conversationId: string): void {
    this.enqueueReconcile({ automatic: false, conversationId }, "conversation-open");
  }

  /**
   * A join request THIS device made was answered, and the answer named the group's owner and
   * admins (`settleJoinRequestAdmins`). The request is this device's own act, as opening a
   * conversation is: the people it asked are granted from here — whichever device of the account
   * this is, the primary or not — and before anyone else the pass owes, all of them at once
   * (`JOIN_ADMIN_GRANTS_AT_ONCE`). Their device ids are not known until their rosters are read,
   * so it cannot ride the answer's own transaction. Who is granted, and what, is still the
   * audience's to say: an admin blocked either way, or a request that ended meanwhile, gets
   * nothing.
   */
  onJoinRequestAnswered(conversationId: string): void {
    // The answer often arrives after the user has left the app: on iOS the pass was frozen before
    // it queued anything, and the outbox had nothing to send in the time it held. The pass's
    // preparation holds background time of its own, up to the grants being queued — the outbox
    // sends them in the same time — or the scope being left for later.
    // MUTATION: no hold — the grants are queued only when the app is next opened.
    if (this.deps.holdBackgroundTime) {
      const queued = new Promise<void>(resolve => this.joinGrantsPending.push(resolve));
      this.deps.holdBackgroundTime("join-grant", queued);
    }
    this.enqueueReconcile(
      { automatic: false, joinRequestOf: conversationId },
      "join-request-answered",
    );
  }

  /** Release the holds of the join grants `pending` stands for (`onJoinRequestAnswered`). */
  private static release(pending: Array<() => void>): void {
    for (const resolve of pending.splice(0)) resolve();
  }

  /**
   * Queue a pass for `scope`. A scope asked for while the device does not act for its account
   * yet (not a roster member, or its session not bound) is KEPT, and runs with the pass its
   * admission asks for (`requestReconcile("admitted")`): a join request's grant asked for then
   * was dropped, and nothing asked for it again before the next start of the app. The same scope
   * twice is kept once. Only a stack that is closing drops what waits.
   * MUTATION: dropped while not acting — the people a join request asked stay without its card.
   */
  private enqueueReconcile(scope: ReconcileScope, reason: string): void {
    const key = JSON.stringify(scope);
    if (!this.rerun.some(s => JSON.stringify(s) === key)) this.rerun.push(scope);
    if (this.draining) return;
    this.draining = true;
    this.deps.run(
      "profile.distribution",
      async () => {
        try {
          while (this.rerun.length > 0) {
            if (!this.deps.isRunning()) {
              this.rerun = [];
              return;
            }
            if (!this.deps.acts()) {
              logger.info("profile.distribution_waits_for_acting", {
                scopes: this.rerun.length,
                reason,
              });
              return;
            }
            const batch = this.rerun;
            this.rerun = [];
            // The join grants this batch's scopes owe: released as soon as the pass has queued
            // them, or by its end however it ends.
            const joinGrants = this.joinGrantsPending;
            this.joinGrantsPending = [];
            try {
              await this.reconcile(batch, () => ProfileDistribution.release(joinGrants));
            } finally {
              ProfileDistribution.release(joinGrants);
            }
          }
        } finally {
          this.draining = false;
          // Scopes dropped, or kept for when the device acts: nothing is prepared for them now.
          ProfileDistribution.release(this.joinGrantsPending);
        }
      },
      err => logStepFailure("profile.distribution_failed", err, { reason }),
    );
  }

  /**
   * One pass over everything owed, for every scope asked for since the last. Public for the
   * specs. `joinGranted` is told once the join requests' grants are queued.
   */
  async reconcile(scopes: readonly ReconcileScope[], joinGranted?: () => void): Promise<void> {
    const self = this.deps.selfUserId();
    if (!self) return;
    // A want this device could not send for want of a door (or of its doors) goes once one is
    // there: it asks no root of ours.
    await this.retryWaitingWants();
    const own = await this.deps.keys.getOwnFresh(self);
    if (!own) return; // no root on this device: nothing to give (see `ownerKeyMissing`)

    // A join request that was answered or withdrawn no longer asks anyone. The deletes run, in
    // their transaction, only when the admins or re-reads held name a request no longer pending
    // (one read first): nearly every pass holds nothing to prune.
    // MUTATION: pruned in a transaction every pass — two deletes that change nothing, each pass.
    const pendingJoins = (await this.deps.keys.joinAdminsStale(self))
      ? await this.deps.db.runInTransaction(async tx => {
          await this.deps.keys.pruneJoinAdmins(self, tx);
          return this.deps.keys.listPendingJoinRequests(self, tx);
        })
      : await this.deps.keys.listPendingJoinRequests(self, "fresh");
    // ... and what was remembered of its re-reads goes with it (the table is pruned by
    // `pruneJoinAdmins`; this is the process-local part).
    this.dropEndedJoinRereads(pendingJoins);
    // Records of an older epoch are owed the current one (a landing that crashed before it, or
    // records an earlier build kept back under Ghost Trail): one rule, `regrantNewEpoch`, in a
    // transaction opened only when such a record is held (it reads them again there).
    // MUTATION: opened every pass — a transaction that finds nothing, every pass.
    if (await this.deps.keys.hasGrantedOutBelow(own.epoch)) {
      await this.deps.db.runInTransaction(tx =>
        this.regrantNewEpoch(tx, { userId: self, epoch: own.epoch }),
      );
    }
    const audience = await readAudience(this.freshReader(), self);
    const conversations = new Set<string>();
    const joinRequests = new Set<string>();
    const wants: MailSession[] = [];
    let automatic = false;
    for (const s of scopes) {
      if (s.automatic) automatic = true;
      else if ("want" in s) wants.push(s.want);
      else if ("joinRequestOf" in s) joinRequests.add(s.joinRequestOf);
      else conversations.add(s.conversationId);
    }
    wants.push(...(await this.wantAnswersNowPlaceable()));
    const incognito = await this.deps.isIncognito(self);
    const primary = await this.deps.isPrimaryDevice();
    // A holder settled on its doors that the unasked pass no longer grants (not eligible, not in
    // the audience, or this device no longer the primary) is not watched: only an act grants it,
    // and an act asks the door again.
    // MUTATION: not pruned — a by-act holder stays watched, a door read per reconcile for ever.
    for (const userId of [...this.doorless, ...this.rosterDoorUnreadable]) {
      const entry = audience.get(userId);
      if (entry && primary && eligibleUnasked(entry, incognito)) continue;
      this.doorless.delete(userId);
      this.rosterDoorUnreadable.delete(userId);
    }

    // A reconcile follows every conversation change, which includes every message.
    // When nothing it reads has moved since the last COMPLETE pass — the audience,
    // the epoch, the flag, the rosters of the people in it — it owes nothing new,
    // and asking each of them for its devices again would be a pass over the whole
    // contact list per message. A device that is new to a holder moves that
    // holder's roster version, which is in the signature.
    const read = await this.signatureOf(own, audience, incognito, primary);
    const signature = this.withSettled(read, audience);
    if (
      conversations.size === 0 &&
      joinRequests.size === 0 &&
      wants.length === 0 &&
      automatic &&
      signature === this.lastSignature
    ) {
      return;
    }
    // Only a pass that may be remembered forgets the last one: a want-only or a conversation's
    // pass is not the presence pass the signature stands for, and leaves it standing (each
    // first want of a large public group's members cost a full contact pass at the next trigger).
    // MUTATION: cleared by every pass — one want received is one full pass more.
    if (automatic) this.lastSignature = "";

    await this.settleHolders(self, own.epoch, audience);

    const members =
      conversations.size > 0 ? await this.membersOf([...conversations]) : new Set<string>();
    let complete = true;
    let waitsForRelations = 0;
    const count = (outcome: GrantOutcome) => {
      if (outcome === "unresolved") complete = false;
      if (outcome === "relations-not-wired") waitsForRelations += 1;
    };
    // The admins a join request of this device asked, before anyone else in the pass: the
    // request is shown to nobody until their grants leave. EVERY pending request's, on every
    // pass, on any device of the account that holds its admins: the answer's own pass is one
    // try, and a roster read it could not finish (the app sent to the background a moment after
    // the request) was tried again only by the primary's unasked pass — on a new account's
    // first run, by nothing until the next start of the app. The ledger makes a grant already
    // queued a no-op here, and an unfinished one keeps the pass from being remembered, so the
    // next trigger (the foreground, a reconnect, any change) queues it.
    // MUTATION: only the answered request's scope — a grant whose pass failed waits for a restart.
    const joinOf = new Set([...joinRequests, ...pendingJoins.map(r => r.conversationId)]);
    const granted = await this.grantJoinAdmins(
      self,
      own.epoch,
      [...joinOf],
      audience,
      joinRequests,
    );
    // The join grants are queued (or found owed nothing): the rest of the pass needs no hold.
    joinGranted?.();
    for (const outcome of granted.values()) count(outcome);
    // The grants already recorded at this epoch, read once for the pass: a device that holds one
    // opens no transaction (its record would be a no-op there). One without is granted in its
    // own transaction, which records it or finds it recorded meanwhile.
    // MUTATION: a transaction per device whatever is recorded — every device of the audience,
    //   at the first pass of every launch.
    const recorded = new Set(
      (await this.deps.keys.listGrantedOut(own.epoch)).map(g =>
        grantRecordKey(g.recipientUserId, g.recipientDeviceId, g.tier),
      ),
    );
    const grantTransactionsBefore = this.grantTransactions;
    for (const entry of audience.values()) {
      // Granted above, in this pass. The ledger would make a second grant a no-op, but not its
      // door and roster questions, nor its outcome counted twice: skipped by name.
      if (granted.has(entry.userId)) continue;
      const byAct = members.has(entry.userId);
      // The unasked pass is the account's and runs on its primary alone: a device
      // added later holds an empty ledger, and granting from it re-sent every grant the
      // primary had already sent, one deposit per contact device. An act
      // of THIS device (a conversation opened here, a request or accept made here, a send, a
      // want answered) still grants from here, recorded in this device's ledger.
      // MUTATION: `automatic && eligibleUnasked(…)` on every device — a new own device queues a
      // grant to every contact device the primary already granted.
      const byPresence = primary && automatic && eligibleUnasked(entry, incognito);
      if (!byAct && !byPresence) continue;
      count(await this.grantAllDevices(self, own.epoch, entry, "never", recorded));
    }
    // Development builds only: what the walk of the audience cost the write connection.
    if (__DEV__) {
      logger.debug("profile.pass_counts", {
        automatic,
        holders: audience.size,
        grants_recorded: recorded.size,
        grant_transactions: this.grantTransactions - grantTransactionsBefore,
      });
    }
    if (waitsForRelations > 0 && !this.awaitingRelations) {
      // Not a failed pass and not a door-less contact: the doors are not loaded yet. A state of
      // its own, said once and in the signature (while `mailbox.serving` kept failing, every
      // trigger was a full pass); the relations being built clear it and run the pass
      // (`relationsWired`).
      // MUTATION: thrown (`relationsOf()`) — the whole pass is abandoned at admission, the
      // account-plane grants with it, and nothing runs it again.
      this.awaitingRelations = true;
      logger.info("profile.pass_waits_for_relations", { holders: waitsForRelations });
    }
    // A want this device received, answered from here.
    for (const want of wants) await this.answerWant(own.epoch, want, audience, incognito);
    // Only a pass that reached every device it meant to is remembered; one that
    // could not read a roster is run again in full. A holder with no open door is
    // settled: only a door opening ends that, and the door is in the signature.
    // Remembered with the holders settled as this pass left them. Only an
    // automatic pass is the presence pass the signature stands for.
    if (complete && automatic && conversations.size === 0) {
      this.lastSignature = this.withSettled(read, audience);
    }
  }

  /**
   * The grants a join request of this device owes the people it asked (`onJoinRequestAnswered`),
   * queued together, `JOIN_ADMIN_GRANTS_AT_ONCE` holders at a time: each one's roster read is a
   * round trip of its own, and in turn they added up, admin after admin. Only an account the
   * audience gives something BECAUSE it was asked (`askedByOwner`, which the request sets) — the
   * table, not the server's list, decides, so a blocked admin or a request that ended is given
   * nothing here. What each came to, by holder.
   * MUTATION: every account on the list granted — a blocked admin is handed the card.
   */
  private async grantJoinAdmins(
    self: string,
    epoch: number,
    conversationIds: readonly string[],
    audience: ReadonlyMap<string, AudienceEntry>,
    answered: ReadonlySet<string>,
  ): Promise<Map<string, GrantOutcome>> {
    const outcomes = new Map<string, GrantOutcome>();
    if (conversationIds.length === 0) return outcomes;
    // The people a request just ANSWERED asked are granted afresh, whatever this device recorded
    // before: a record says a grant was sent for an earlier request, never that its admin holds
    // the key now, and a new request to the same admin went out with no card (as a DM request
    // carries its own, `queueRelationGrant`).
    // MUTATION: the earlier record kept — a second request to the same admin shows "User".
    const afresh = new Set(
      answered.size > 0 ? await this.deps.keys.listJoinAdmins([...answered]) : [],
    );
    const asked = (await this.deps.keys.listJoinAdmins(conversationIds))
      .map(userId => audience.get(userId))
      .filter((e): e is AudienceEntry => e !== undefined && e.askedByOwner);
    await inTurnsOf(JOIN_ADMIN_GRANTS_AT_ONCE, asked, async entry => {
      outcomes.set(
        entry.userId,
        await this.grantAllDevices(
          self,
          epoch,
          entry,
          afresh.has(entry.userId) ? "always" : "parked",
        ),
      );
    });
    // Each outcome counted by name: a pass with one admin unresolved is run again (`count`).
    const tally: Partial<Record<GrantOutcome, number>> = {};
    for (const o of outcomes.values()) tally[o] = (tally[o] ?? 0) + 1;
    // Said for an answer, and for a pass that could not grant everyone; a pass that found every
    // grant already queued says nothing.
    if (answered.size > 0 || [...outcomes.values()].some(o => o !== "granted")) {
      logger.info("profile.join_admins_granted", {
        requests: conversationIds.length,
        admins: asked.length,
        ...tally,
      });
    }
    return outcomes;
  }

  /**
   * ANSWER A WANT FROM THIS DEVICE. The want proved the requesting device holds no key it
   * may read with; the answer is a grant to THAT device, at the tier the table gives it now,
   * queued and recorded here, in this device's ledger — whether or not this device is the
   * primary, and for a co-member (`answersWant`), whom the presence pass never grants. It used
   * to be left to the automatic pass, which grants only `primary && eligibleUnasked`: a
   * co-member's want and any want a non-primary device received went unanswered ("outside this fix"). Not the presence pass: only the device that asked is granted.
   *
   * With no door the grant could go through (or the doors not built yet), it waits for one
   * (`wantAnswersNowPlaceable`); nothing is recorded meanwhile, so the requester's next want is
   * not held back by a grant that never left.
   */
  private async answerWant(
    epoch: number,
    want: MailSession,
    audience: ReadonlyMap<string, AudienceEntry>,
    incognito: boolean,
  ): Promise<void> {
    const key = deviceKey(want.userId, want.deviceId);
    this.wantAnswersWaiting.delete(key);
    // Judged again: the relation may have moved since the want arrived.
    const entry = audience.get(want.userId);
    if (!entry || !answersWant(entry, incognito)) {
      logger.info("profile.want_answer_not_owed", {
        reason: entry ? "presence-not-shared" : "not-in-audience",
      });
      return;
    }
    const door = await this.doorFor(want.userId, MAIL_KIND_PROFILE_GRANT);
    if (door === "none" || door === "relations-not-wired") {
      this.wantAnswersWaiting.set(key, want);
      logger.info("profile.want_answer_waits", {
        reason: door === "none" ? "no-door" : "relations-not-wired",
      });
      return;
    }
    // The device asked: whatever the plane refused it before, it is there to answer now.
    this.unplaceable.delete(key);
    const grant: GrantOut = {
      epoch,
      recipientUserId: want.userId,
      recipientDeviceId: want.deviceId,
      tier: entry.tier,
    };
    // MUTATION: left to the automatic pass — a co-member's want, and every want a non-primary
    // device receives, is never answered.
    // The record goes only here, with the grant that replaces it queued in the same transaction:
    // forgotten when the want arrived, an answer that then waited for a door left the old row to
    // be sent with no record — no holder for the rotation a departure owes.
    // MUTATION: the record forgotten at the want — a delivered grant is no holder.
    const queued = await this.deps.db.runInTransaction(async tx => {
      const verdict = await this.wantVerdict(grant, tx);
      if (verdict === "answered") return false;
      if (verdict === "replace") await this.deps.keys.deleteGrantedOut(grant, tx);
      return this.queueGrant(grant, tx);
    });
    logger.info("profile.want_answered", { epoch, tier: entry.tier, queued });
  }

  /** The wants received that waited for a door and now have one: answered by this pass. */
  private async wantAnswersNowPlaceable(): Promise<MailSession[]> {
    const ready: MailSession[] = [];
    for (const want of [...this.wantAnswersWaiting.values()]) {
      const door = await this.doorFor(want.userId, MAIL_KIND_PROFILE_GRANT);
      if (door !== "none" && door !== "relations-not-wired") ready.push(want);
    }
    return ready;
  }

  /** The wants this device could not send for want of a door: sent once one is there. */
  private async retryWaitingWants(): Promise<void> {
    for (const [key, w] of [...this.wantsWaiting]) {
      const door = await this.doorFor(w.ownerUserId, MAIL_KIND_PROFILE_WANT);
      if (door === "none" || door === "relations-not-wired") continue;
      this.wantsWaiting.delete(key);
      await this.wantFrom(w.ownerUserId, w.tier, w.heldEpoch);
    }
  }

  private lastSignature = "";
  /** Development builds' count of the grant transactions opened (`profile.pass_counts`). */
  private grantTransactions = 0;
  /**
   * A pass met `relations-not-wired` (this account's doors not built yet): the delivery plane's
   * holders were judged by nobody. In the signature, so the pass is remembered while it lasts and
   * runs again the moment `relationsWired` clears it.
   */
  private awaitingRelations = false;
  /**
   * Holders the delivery plane holds no door to for a grant (`doorFor` → `none`): a known state,
   * not a failed read. Said once when it begins and once when it ends, and its door state is in
   * the signature, so a door opening runs the pass again.
   */
  private readonly doorless = new Set<string>();
  /**
   * Holders with a door a grant may go through and none their roster may be read through (an
   * intro door: a roster refresh never spends an intro token). Its own fact;
   * judged again when a door of theirs is stored (`doorsChanged`), and in the signature.
   */
  private readonly rosterDoorUnreadable = new Set<string>();
  /**
   * Devices whose grant the plane REFUSED, with the holder's roster version then: a device the
   * roster lists that the door does not serve, or serves unpublished
   * (no mailbox, no signed prekey yet), is refused `no-device` at the plan, the record goes, and
   * the next pass would queue it again — per event. Settled here instead, and un-settled by the
   * facts that can change the answer: the holder's roster version moving (a new link, in the
   * signature), a door of theirs stored (`doorsChanged`), the device's own want (it is there and
   * asks: `answerWant`), and a restart (in memory). In the signature.
   */
  private readonly unplaceable = new Map<string, number | null>();
  /**
   * Wants this device could not send (no door, or no doors yet), by (owner, tier, epoch held).
   * This map, `wantAnswersWaiting` and `unplaceable` are memory only, on purpose: a
   * restart loses nothing that matters — the next read of the blob asks again, the requester
   * asks again within its hour, and an unplaceable device is judged once afresh — and a second,
   * persisted store of the same facts would be one more thing to keep true.
   */
  private readonly wantsWaiting = new Map<
    string,
    { ownerUserId: string; tier: ProfileTier; heldEpoch: number }
  >();
  /** Wants received whose answer had no door to go through: answered when one is there. */
  private readonly wantAnswersWaiting = new Map<string, MailSession>();

  /**
   * ONE ANSWER to "can profile mail of `kind` reach this account now":
   * `not-needed` for an account the mail does not travel to on the delivery plane (`relationOf`,
   * the one decider: the account plane's device mail needs no door, and `none` queues
   * nothing anywhere, `enqueueProfileMail`); otherwise the scheduler's own answer for that
   * deposit type (`depositDoor`). Outside any transaction: the door is read on the write
   * connection, which waits for an open transaction.
   */
  private async doorFor(
    userId: string,
    kind: ProfileMailKind,
  ): Promise<"not-needed" | DepositDoorState> {
    // MUTATION: asked of this account — its own devices go through its own door (`ownDoor`),
    //   and a contact record of oneself answers "no door".
    if (userId === this.deps.selfUserId()) {
      throw new Error("profile: an own device is reached through the own door, not asked here");
    }
    // A want goes where the profile it asks a key for is read (`wantRelationOf`): a requested
    // co-member holds no door, and its want goes as device mail.
    // MUTATION: the want asked of `relationOf` — it waits for a door that is never handed.
    const relation =
      kind === MAIL_KIND_PROFILE_WANT
        ? await this.deps.mail.wantRelationOf(userId)
        : await this.deps.mail.relationOf(userId);
    if (relation !== "delivery") return "not-needed";
    return this.deps.depositDoor(userId, depositTypeOfKind(kind));
  }

  /** A holder found door-less: said once, when it begins, and settled for the signature. */
  private settleDoorless(userId: string): void {
    if (this.doorless.has(userId)) return;
    this.doorless.add(userId);
    logger.info("profile.devices_no_door", { userId });
  }

  /** A holder whose roster no door could be read through: said once, settled. */
  private settleRosterDoorUnreadable(userId: string): void {
    if (this.rosterDoorUnreadable.has(userId)) return;
    this.rosterDoorUnreadable.add(userId);
    logger.info("profile.devices_roster_door_unreadable", { userId });
  }

  /** Holders whose roster read failed for good (`permanentRosterFailure`), with why: said once. */
  private readonly unreachable = new Map<string, string>();

  private async signatureOf(
    own: { epoch: number; dirty: boolean },
    audience: ReadonlyMap<string, AudienceEntry>,
    incognito: boolean,
    primary: boolean,
  ): Promise<string> {
    const rosters = await this.deps.db.getAllFresh<{
      peer_user_id: string;
      roster_version: number;
      announced_version: number;
    }>(`SELECT peer_user_id, roster_version, announced_version FROM peer_rosters`);
    const versions = new Map(
      rosters.map(r => [r.peer_user_id, `${r.roster_version}/${r.announced_version}`]),
    );
    const people = [...audience.values()]
      .map(e => [
        e.userId,
        e.tier,
        e.acceptedDirect ? 1 : 0,
        e.askedByOwner ? 1 : 0,
        e.blocked ? 1 : 0,
        versions.get(e.userId) ?? "-",
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    // The door state of the holders last found door-less: a door that opened moves the
    // signature, so the pass that grants through it runs (without it, a
    // contact with no door was a failed pass, and every message re-ran the whole contact list).
    // MUTATION: left out — a door that opens is never granted through until something else moves.
    const opened: string[] = [];
    // Asked by the rule the pass gates on (`doorFor`): the door state the signature holds is
    // the one that decides whether a grant is queued.
    for (const userId of [...this.doorless].sort()) {
      if (!audience.has(userId)) continue;
      const door = await this.doorFor(userId, MAIL_KIND_PROFILE_GRANT);
      if (door === "open" || door === "not-needed") opened.push(userId);
    }
    // A grant mail that parked out of attempts moves the signature, so the next trigger runs the
    // pass that queues it again (`grantParked`).
    // MUTATION: left out — a parked grant waits, remembered as done, for the next start.
    const parked = await this.deps.db.getAllFresh<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox
        WHERE op = 'device-mail.send' AND status = 'FAILED' AND terminal = 0
          AND json_extract(payload, '$.kind') = 'profile.grant'
        ORDER BY outbox_id`,
    );
    return JSON.stringify([
      own.epoch,
      own.dirty,
      incognito,
      primary,
      people,
      opened,
      parked.map(r => r.outbox_id),
    ]);
  }

  /**
   * The signature with the holders settled as unreachable, and why: what the pass is
   * remembered against includes what it settled, so a holder whose settled reason changes or
   * clears (a later read of it, by an act of this device) moves the signature and the pass runs
   * again, never judged by the state of before. In memory: read before a pass and after it.
   * MUTATION: left out — a holder cleared by an act's read stays judged as settled.
   */
  private withSettled(read: string, audience: ReadonlyMap<string, AudienceEntry>): string {
    const settled = [...this.unreachable.entries()]
      .filter(([userId]) => audience.has(userId))
      .sort(([a], [b]) => a.localeCompare(b));
    // The other settled facts, for the same reason: clearing one (a door stored, a want from the
    // device) runs the pass again.
    // MUTATION: left out — a device un-settled by its door or its want is never granted unasked.
    const unreadable = [...this.rosterDoorUnreadable].filter(u => audience.has(u)).sort();
    const unplaceable = [...this.unplaceable.entries()].sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify([read, settled, unreadable, unplaceable, this.awaitingRelations]);
  }

  /**
   * The audience is read on the write connection: every reconcile follows a
   * commit that changed what it reads, and the read connection lags.
   */
  private freshReader(): { getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]> } {
    return { getAll: (sql, args) => this.deps.db.getAllFresh(sql, args) };
  }

  private async membersOf(conversationIds: readonly string[]): Promise<Set<string>> {
    const marks = conversationIds.map(() => "?").join(", ");
    const rows = await this.deps.db.getAllFresh<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM conversation_participants
        WHERE left_at IS NULL AND conversation_id IN (${marks})`,
      conversationIds,
    );
    return new Set(rows.map(r => r.user_id));
  }

  /**
   * HOLDERS WHO LEFT THE AUDIENCE. Every account this device granted
   * at the current epoch is compared with the audience as it stands. One that is
   * given nothing now — or less than it was granted — has left. If the owner
   * blocked it, the epoch is taken back AT ONCE; otherwise the epoch is marked
   * dirty and the next publish starts a new one.
   */
  private async settleHolders(
    self: string,
    epoch: number,
    audience: ReadonlyMap<string, AudienceEntry>,
  ): Promise<void> {
    const granted = await this.deps.keys.listGrantedOut(epoch);
    if (granted.length === 0) return;
    const blocked = await this.blockedByOwner(self);
    let lazy = false;
    let eager = false;
    for (const g of granted) {
      const now = audience.get(g.recipientUserId);
      // tier 1 (full) is the higher: a holder of full who is now card, or none, has left.
      const left = !now || now.tier > g.tier;
      if (!left) continue;
      if (blocked.has(g.recipientUserId)) eager = true;
      else lazy = true;
    }
    if (eager) await this.takeEpochBack(self, epoch, "blocked-holder");
    else if (lazy) await this.takeEpochBack(self, epoch, null);
  }

  /**
   * Mark the epoch for replacement. LAZY (`eagerWhy` null): it is only marked
   * dirty, and the next publish for any reason starts a new one. EAGER: it
   * is marked too, and a publish that starts it is queued unless one already is —
   * a block or a revoked device must not read the next edit.
   */
  private async takeEpochBack(self: string, epoch: number, eagerWhy: string | null): Promise<void> {
    const pending = eagerWhy ? await this.deps.hasPendingPublish(self) : true;
    await this.deps.db.runInTransaction(async tx => {
      const own = await this.deps.keys.getOwn(self, tx);
      // Re-read inside the transaction: a rotation that landed meanwhile moved the epoch.
      if (!own || own.epoch !== epoch) return;
      await this.deps.keys.markOwnDirty(self, tx);
      if (eagerWhy && !pending) {
        await this.deps.queueRotation(self, epoch, tx);
        logger.info("profile.rotation_queued", { epoch, why: eagerWhy });
      } else {
        logger.info("profile.epoch_dirty", { epoch, why: eagerWhy ?? "holder-left" });
      }
    });
  }

  /**
   * THIS ACCOUNT'S ROSTER LOST A DEVICE: it held `K_p`, so the
   * epoch is taken back at once. ONE rule for every way that happens — this device
   * removed it, a sibling did, the device erased itself (Forget), it was pruned for
   * disuse — observed where the roster change is: the review that records a verified
   * head with fewer devices than the one before (`OWN_ROSTER_LOST_DEVICE`). Before,
   * only the device that sent `device.revoke` rotated; on a Forget that is the device
   * being erased, so nobody rotated and, when it had signed the last publish, a new
   * reader met a signer no roster lists (`profile-signer-unknown`).
   *
   * Every device of the account sees the same head, so several may queue a rotation:
   * the first to land moves the epoch, and the others' compare-and-set rebuilds on it
   * (the dirty flag is cleared by that landing). Here, one at a time: a second
   * observation waits for the first and finds its publish queued.
   */
  onOwnDeviceRemoved(): void {
    const previous = this.ownRemoval;
    this.ownRemoval = new Promise<void>(resolve => {
      this.deps.run(
        "profile.own_device_removed",
        async () => {
          try {
            await previous;
            const self = this.deps.selfUserId();
            if (!self) return;
            const own = await this.deps.keys.getOwnFresh(self);
            if (own) await this.takeEpochBack(self, own.epoch, "own-device-removed");
          } finally {
            resolve();
          }
        },
        err => logger.error("profile.own_device_removed_failed", err),
      );
    });
  }

  private ownRemoval: Promise<void> = Promise.resolve();

  private async blockedByOwner(self: string): Promise<ReadonlySet<string>> {
    const rows = await this.deps.db.getAllFresh<{ blocked_user_id: string }>(
      `SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = ?`,
      [self],
    );
    return new Set(rows.map(r => r.blocked_user_id));
  }

  /**
   * Queue the grant each live device of an account is owed and has not been sent. Three
   * answers: `granted` (every device asked), `no-door` (a contact whose door is not open, or
   * whose roster read failed for good: a known state the pass does not re-run for),
   * `unresolved` (the roster could not be read now: the pass is run again).
   */
  private async grantAllDevices(
    self: string,
    epoch: number,
    entry: AudienceEntry,
    /**
     * Granted again whatever was recorded before (`always`: a join request just answered), or
     * where the recorded grant's mail is parked out of attempts (`parked`: a pending request's
     * admins — the card would otherwise wait for the next start of the app).
     */
    replace: "never" | "always" | "parked" = "never",
    /** The grants recorded at `epoch` as the pass read them (`grantRecordKey`): skipped when `never`. */
    recorded?: ReadonlySet<string>,
  ): Promise<GrantOutcome> {
    // A contact the delivery plane holds no door to for a grant: nothing is queued. The verified
    // roster this device HOLDS still names its devices (`devicesOf` asks a door only when it must
    // refresh), but a deposit the scheduler cannot place is refused `no-device` at its plan, its
    // record forgotten, and queued again by the next pass — on every boot, reaching nobody
    // (27 rows on the Seeker's first boot, 9 more after
    // a reload). Settled as a door-less holder: only a door opening ends it, and the door is in
    // the signature.
    // MUTATION: gate removed — a contact with a held roster and no door is queued a grant per
    // device on every boot, each refused `no-device`.
    const door = await this.doorFor(entry.userId, MAIL_KIND_PROFILE_GRANT);
    if (door === "relations-not-wired") return "relations-not-wired";
    if (door === "none") {
      this.settleDoorless(entry.userId);
      return "no-door";
    }
    let devices;
    try {
      devices = await this.deps.directCrypto.devicesOf(entry.userId);
    } catch (err) {
      // Cut by this stack's own teardown (a door read the pool stopped, a seam of the closed
      // stack): the pass ends here, said as a shutdown by its lifetime — never one
      // `profile.devices_unresolved` per contact left in a stack that is gone.
      if (!this.deps.isRunning() && isStopError(err)) throw err;
      // A door the grant may go through, and none to read the contact's roster through (an
      // intro door, which a roster refresh never spends a token on, `readableDoorFor`): nothing
      // was asked, and nothing will be until a door of theirs is stored. Said once, when it
      // begins (~8 a minute).
      // MUTATION: counted as `unresolved` — every message re-runs the whole contact pass.
      if (err instanceof NoSharedConversationError && err.reason === "no-open-door") {
        this.settleRosterDoorUnreadable(entry.userId);
        return "roster-door-unreadable";
      }
      // Any other answer that is the same on the next read: the keys are not
      // served to this account or no relation is held (`server-refused`, `no-relation`: only a
      // relation ends it, and a relation's act runs its own pass), the roster served does not
      // verify (final for what is served; a new roster version moves the signature), the
      // account vanished. Settled for the signature, said once when it begins; a transient
      // failure (the network, a rate limit, a roster behind or dated ahead, none published yet)
      // stays unresolved and the pass runs again.
      // MUTATION: only `no-open-door` settled — one contact the server refuses re-runs the whole
      // contact pass on the primary at every message.
      const permanent = permanentRosterFailure(err);
      if (permanent !== null) {
        if (this.unreachable.get(entry.userId) !== permanent) {
          this.unreachable.set(entry.userId, permanent);
          logger.info("profile.devices_unreachable", { userId: entry.userId, why: permanent });
        }
        return "unreachable";
      }
      // A roster that cannot be verified now is not "no devices": the next
      // reconcile asks again. Named, so the log can say why a contact has no name.
      logger.warn("profile.devices_unresolved", {
        userId: entry.userId,
        error: err instanceof Error ? err.message : String(err),
      });
      return "unresolved";
    }
    if (this.doorless.delete(entry.userId)) {
      logger.info("profile.devices_door_opened", { userId: entry.userId });
    }
    this.rosterDoorUnreadable.delete(entry.userId);
    this.unreachable.delete(entry.userId);
    // A device the plane refused at this roster version is not queued again;
    // at another version it is judged afresh.
    // MUTATION: not consulted — a device the door serves unpublished is queued, refused and
    //   forgotten at every reconcile.
    const version = await this.rosterVersionOf(entry.userId);
    let skipped = 0;
    const placeable = devices.filter(d => {
      const key = deviceKey(entry.userId, d.deviceId);
      if (!this.unplaceable.has(key)) return true;
      if (this.unplaceable.get(key) === version) {
        skipped += 1;
        return false;
      }
      this.unplaceable.delete(key);
      return true;
    });
    if (skipped > 0) logger.info("profile.grant_devices_unplaceable", { devices: skipped });
    for (const d of placeable) {
      const grant: GrantOut = {
        epoch,
        recipientUserId: entry.userId,
        recipientDeviceId: d.deviceId,
        tier: entry.tier,
      };
      if (
        replace === "never" &&
        recorded?.has(grantRecordKey(entry.userId, d.deviceId, entry.tier))
      ) {
        continue;
      }
      this.grantTransactions += 1;
      await this.deps.db.runInTransaction(async tx => {
        if (replace === "always" || (replace === "parked" && (await this.grantParked(grant, tx)))) {
          await this.deps.keys.deleteGrantedOut(grant, tx);
        }
        await this.queueGrant(grant, tx);
      });
    }
    return "granted";
  }

  /**
   * Whether the grant recorded for this device has a mail parked out of attempts: it waits for the
   * next start of the app, and every later grant to the device waits behind it. The pass that
   * finds one queues the grant again (the parked row goes with its record).
   * MUTATION: a parked row left standing — the card leaves at the next start of the app.
   */
  private async grantParked(grant: GrantOut, tx: Tx): Promise<boolean> {
    const at = await this.deps.keys.grantedOutAt(grant, tx);
    if (at === null) return false;
    return (await this.deps.outbox.unsentStateOfKey(grantMailKey(grant, at), tx)) === "parked";
  }

  /** The holder's verified roster version as held now, or null when none is held. */
  private async rosterVersionOf(userId: string, tx?: Tx): Promise<number | null> {
    const sql = `SELECT roster_version FROM peer_rosters WHERE peer_user_id = ?`;
    const rows = tx
      ? await tx.getAll<{ roster_version: number }>(sql, [userId])
      : await this.deps.db.getAllFresh<{ roster_version: number }>(sql, [userId]);
    return rows[0]?.roster_version ?? null;
  }

  /**
   * Record one grant and queue the mail that carries it, in the caller's transaction — the
   * record and its row commit together. The row names the record (its time): a row that turns
   * out moot or is refused for good forgets exactly that record (`forgetGrant`), and the
   * idempotency key is the record's, so a grant recorded again after a want proved the first
   * lost is a NEW row — the outbox keeps a settled row's key for days, and the same key would
   * have been ignored. False when the grant was already recorded.
   */
  private async queueGrant(grant: GrantOut, tx: Tx, parentOutboxId?: string): Promise<boolean> {
    const recordedAt = this.iso();
    if (!(await this.deps.keys.recordGrantedOut(grant, recordedAt, tx))) return false;
    await this.dropSupersededGrantMail(grant, tx);
    await enqueueProfileMail(
      tx,
      this.deps.mail,
      {
        recipientUserId: grant.recipientUserId,
        recipientDeviceId: grant.recipientDeviceId,
        intent: { kind: MAIL_KIND_PROFILE_GRANT, epoch: grant.epoch, tier: grant.tier, recordedAt },
      },
      grantMailKey(grant, recordedAt),
      parentOutboxId,
    );
    return true;
  }

  /**
   * The grant mail to one device whose record is gone — replaced by the grant being queued, or
   * forgotten — and that nothing is sending now (waiting, or parked until the next boot) is
   * removed in the transaction that queues the new one. Grants to one device go in order
   * (outboxOrder.ts), so such a row held the new grant behind it: one parked out of attempts
   * held it until the next start of the app. The server keeps only the last grant from this
   * device to that one anyway (device-mail-send), and the recipient reads a newer ratchet
   * message with an older one's number skipped.
   * MUTATION: left queued — the new grant waits behind a row that will never be sent.
   */
  private async dropSupersededGrantMail(grant: GrantOut, tx: Tx): Promise<void> {
    const rows = await this.deps.outbox.unsentGrantMailTo(grant.recipientDeviceId, tx);
    if (rows.length === 0) return;
    const records = await this.deps.keys.listGrantedOutTo(
      grant.recipientUserId,
      grant.recipientDeviceId,
      tx,
    );
    const standing = new Set(records.map(r => grantMailKey(r.grant, r.sentAt)));
    let dropped = 0;
    for (const row of rows) {
      if (standing.has(row.idempotency_key)) continue;
      await this.deps.outbox.discard(row.outbox_id, tx);
      dropped += 1;
    }
    if (dropped > 0) logger.info("profile.grant_mail_superseded", { dropped });
  }

  /**
   * A DM REQUEST OR ACCEPT CARRIES THE GRANT (the request shows who is
   * asking, the accept who accepted). Queued in the relation's own transaction, one
   * row per device of the peer this device holds a verified roster of
   * (`peerDeviceIds`), each the CHILD of the request's or accept's row: it is sent
   * only once that row has gone, in the same plan as its deposits, and a request
   * taken back takes its grants with it. The audience is read through `tx`, after
   * the relation's conversation was laid in it, so the tier is the one the
   * relation gives. Ghost Trail ON: a request carries it (the owner asked,
   * `eligibleUnasked`); an accept carries it only when it is the automatic accept of a scan
   * of the owner's own friend code (`ownCode`, `acceptGrantOwed`) — the owner showed the code
   * standing next to them. An accept by hand carries none: the key goes when the owner opens
   * the chat. No grant is owed — no profile key yet, or the relation gives nothing — is said by
   * name, never queued.
   *
   * EVERY request and accept carries one, whatever this device recorded before:
   * an earlier record says a grant was SENT, never that the peer holds the key
   * (it may have been dropped there, or sent for a relation since closed), and a
   * request that arrives with no grant shows nobody (the
   * second request to the same account drew no name and no avatar). The record
   * is replaced in this transaction, so the reconcile still owes this device
   * nothing more.
   */
  async queueRelationGrant(
    tx: Tx,
    peerUserId: string,
    parentOutboxId: string,
    peerDeviceIds: readonly string[],
    opts: { ownCode: boolean } = { ownCode: false },
  ): Promise<number> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("profile.relation_grant: no account signed in");
    const own = await this.deps.keys.getOwn(self, tx);
    if (!own) {
      logger.info("profile.relation_grant_not_owed", { reason: "no-profile-key" });
      return 0;
    }
    const entry = (await readAudience(tx, self, [peerUserId])).get(peerUserId);
    // MUTATION: a grant to an account the relation gives nothing (a blocked
    // peer, say) — its profile key goes to someone the table excludes.
    if (!entry || !acceptGrantOwed(entry, await this.deps.isIncognito(self, tx), opts.ownCode)) {
      logger.info("profile.relation_grant_not_owed", { reason: "not-in-audience" });
      return 0;
    }
    let queued = 0;
    for (const deviceId of peerDeviceIds) {
      const grant: GrantOut = {
        epoch: own.epoch,
        recipientUserId: peerUserId,
        recipientDeviceId: deviceId,
        tier: entry.tier,
      };
      // MUTATION: the old record kept — the grant is "already given" and the
      // request goes out alone.
      await this.deps.keys.deleteGrantedOut(grant, tx);
      if (await this.queueGrant(grant, tx, parentOutboxId)) queued += 1;
    }
    logger.info("profile.relation_grant_queued", { devices: peerDeviceIds.length, queued });
    return queued;
  }

  /**
   * A grant's mail will never be sent — moot (the audience, the epoch or the device moved) or
   * refused for good — so the device never got it: its record goes, in the transaction that
   * settles the row. A record left behind said the device held a key it never
   * received; nothing granted it again, and its wants were answered "already answered".
   */
  async forgetGrant(request: ProfileMailRequest, tx: Tx): Promise<void> {
    const intent = request.intent;
    if (intent.kind !== MAIL_KIND_PROFILE_GRANT) return;
    const forgotten = await this.deps.keys.forgetGrantedOut(
      {
        epoch: intent.epoch,
        recipientUserId: request.recipientUserId,
        recipientDeviceId: request.recipientDeviceId,
        tier: intent.tier,
      },
      intent.recordedAt,
      tx,
    );
    // A record forgotten is a grant owed that no signature shows.
    if (forgotten) this.lastSignature = "";
    logger.info("profile.grant_record_forgotten", { epoch: intent.epoch, forgotten });
  }

  /**
   * THE RECORD AND THE MAIL HAVE ONE FATE. A profile mail's row was closed for good without
   * being delivered — the delivery plane refused every copy (the device left, its door is
   * closed for good, the account vanished), the server refused the device mail, or the row was
   * closed with the request or accept it followed (`PARENT_FAILED` / `PARENT_MISSING`) — so
   * the record that said "on its way" goes in the transaction that closes the row. Called from
   * the two places a row's refusal is written (the scheduler's planner, the flusher's
   * `markRefused`) and from nowhere else: a row that only ran out of attempts is PARKED, boot
   * sends it again, and its record stands (the rule: "Out of attempts is not a refusal").
   *
   * A grant: the record this row stood for, named by the row's own key. Left behind, it said
   * the device held a key it never received, and neither the reconcile nor a later want's
   * answer granted again (the contact drew "User" for ever).
   *
   * A want: one ask is a row per device of the owner, and any one of them delivered is the ask
   * made. Its record goes only when no other copy of the same ask stands (on its way, parked or
   * sent); left behind, an ask that reached nobody held the next one back for an hour.
   */
  async mailRefused(mail: ClosedProfileMail, tx: Tx, refusal?: string): Promise<void> {
    if (mail.kind === MAIL_KIND_PROFILE_GRANT) {
      const records = await this.deps.keys.listGrantedOutTo(
        mail.recipientUserId,
        mail.recipientDeviceId,
        tx,
      );
      // A record written since (a re-answered want, a later request) has another time, so
      // another key: it is another row's, and stays.
      const own = records.find(r => grantMailKey(r.grant, r.sentAt) === mail.idempotencyKey);
      if (own) {
        await this.deps.keys.forgetGrantedOut(own.grant, own.sentAt, tx);
        // A record forgotten is a grant owed that no signature shows.
        this.lastSignature = "";
      }
      // The plane could not PLACE a grant on this device (`isPlacementRefusal`: through an open
      // door the account served no such device, or served it unpublished): the pass does not
      // queue it again at this roster version (it was queued, refused and
      // forgotten at every reconcile). Any other final refusal — a closed parent, a vanished
      // account, a full mailbox, no door at the plan, the account plane's — says nothing of the
      // device and settles nothing. The record goes either way: it was never delivered.
      // MUTATION: every refusal settled — a refusal that had nothing to do with the device holds
      //   its unasked grant back until the roster moves or the device asks.
      const placement = isPlacementRefusal(refusal);
      const version = placement ? await this.rosterVersionOf(mail.recipientUserId, tx) : null;
      if (placement) {
        this.unplaceable.set(deviceKey(mail.recipientUserId, mail.recipientDeviceId), version);
      }
      logger.info("profile.grant_record_forgotten", {
        reason: "mail-refused",
        refusal: refusal ?? null,
        epoch: own?.grant.epoch ?? null,
        forgotten: own !== undefined,
        settled: placement,
      });
      return;
    }
    if (mail.kind === MAIL_KIND_PROFILE_KEYS) {
      // A hand-over to a device added to the account that could not take it yet (refused
      // `no-device`: no signed prekey, no mailbox — seen on a phone). Not final: the debt is
      // put back and the next try sends it again. A rotation's root mail is not a
      // hand-over: the next rotation or the device's own ask carries the root again.
      // MUTATION: nothing done — the new device never holds its root, names or groups.
      if (!isOwnHandoverKey(mail.idempotencyKey, mail.recipientDeviceId)) return;
      const now = await this.deps.siblingHandoverRefused(mail.recipientDeviceId, tx);
      logger.warn("profile.handover_refused", { now });
      return;
    }
    if (mail.kind !== MAIL_KIND_PROFILE_WANT) return;
    const self = this.deps.selfUserId();
    if (!self) throw new Error("profile.mail_refused: no account signed in");
    const ownerUserId = mail.recipientUserId;
    for (const w of await this.deps.keys.listWantedOutOf(ownerUserId, tx)) {
      const key = wantMailKey({ ownerUserId, tier: w.tier, epochHeld: w.epochHeld }, w.sentAt);
      if (key.of(mail.recipientDeviceId) !== mail.idempotencyKey) continue;
      // The other copies of this ask, by the part of the key they share. Read from the outbox
      // through this transaction: the fact is the rows' own state, and no table repeats it.
      const standing = await tx.get<{ c: number }>(
        `SELECT 1 AS c FROM outbox
          WHERE user_id = ? AND idempotency_key <> ?
            AND substr(idempotency_key, 1, ?) = ? AND substr(idempotency_key, -?) = ?
            AND NOT (status = 'FAILED' AND terminal = 1)
          LIMIT 1`,
        [self, mail.idempotencyKey, key.prefix.length, key.prefix, key.suffix.length, key.suffix],
      );
      const forgotten =
        standing === null &&
        (await this.deps.keys.forgetWantedOut(ownerUserId, w.tier, w.epochHeld, w.sentAt, tx));
      logger.info("profile.want_record_forgotten", {
        ownerUserId,
        tier: w.tier,
        forgotten,
        reason: standing === null ? "mail-refused" : "another-copy-stands",
      });
      return;
    }
    logger.info("profile.want_record_forgotten", {
      ownerUserId,
      forgotten: false,
      reason: "not-this-rows-ask",
    });
  }

  // ---------------------------------------------------------------------------
  // The grant inside a sender-key distribution
  // ---------------------------------------------------------------------------

  /**
   * The grant to put in the distribution sealed to one device of a group, or
   * null. Only an account the audience table gives something, and only a key
   * that device has not been sent at this epoch. NOTHING IS RECORDED HERE: the
   * distribution may still fail to seal, or its send never commit, and a record
   * written now said the device held a key it never got. The send's
   * own commit records what it carried (`recordDistributedGrants`).
   */
  async grantForTarget(target: {
    userId: string;
    deviceId: string;
  }): Promise<ProfileGrantOffer | null> {
    const self = this.deps.selfUserId();
    if (!self || target.userId === self) return null;
    const own = await this.deps.keys.getOwnFresh(self);
    if (!own) return null;
    const entry = (await readAudience(this.freshReader(), self, [target.userId])).get(
      target.userId,
    );
    if (!entry) return null;
    const record: GrantOut = {
      epoch: own.epoch,
      recipientUserId: target.userId,
      recipientDeviceId: target.deviceId,
      tier: entry.tier,
    };
    if (await this.deps.keys.hasGrantedOut(record)) return null;
    return {
      record,
      bytes: encodeProfileGrant({
        ownerUserId: self,
        ownerDeviceId: await this.deps.selfDeviceId(),
        recipientUserId: target.userId,
        recipientDeviceId: target.deviceId,
        tier: entry.tier,
        epoch: own.epoch,
        key: deriveProfileKey(own.root, entry.tier, self, own.epoch),
        versionHint: own.version,
      }),
    };
  }

  /**
   * The key this account's slot in ONE private group carries, at its current epoch,
   * encoded for the slot — and `stamp`, which names what was encoded (tier and
   * epoch, no key) so the slot's writer can tell a slot that still says it from one
   * that must be written again (`GroupLogReach.slotStale`). Empty bytes and an
   * empty stamp while the account holds no profile key.
   *
   * THE TIER IS THE GROUP'S, DECIDED HERE. The audience table gives a private
   * group's co-member the FULL tier, and a co-member with a block between it and
   * this account the CARD at most (`profileAudience.ts`). A slot is one sealed
   * object every member of the group opens with the same key: it cannot be full for
   * one reader and card for another. So one blocked co-member lowers the slot to
   * CARD for the whole group, and the co-members no block touches go on receiving
   * the full key device to device (the grant a send carries, a want answered),
   * where the table is applied per account.
   * MUTATION: always FULL — a co-member this account blocked, or that blocked it,
   *   reads the full profile from the slot.
   */
  async slotProfile(conversationId: string): Promise<{ bytes: Uint8Array; stamp: string }> {
    const none = { bytes: new Uint8Array(0), stamp: "" };
    const self = this.deps.selfUserId();
    if (!self) return none;
    const own = await this.deps.keys.getOwnFresh(self);
    if (!own) return none;
    const tier = (await blockInsideConversation(this.freshReader(), self, conversationId))
      ? PROFILE_TIER_CARD
      : PROFILE_TIER_FULL;
    return {
      bytes: encodeSlotProfile({
        tier,
        epoch: own.epoch,
        key: deriveProfileKey(own.root, tier, self, own.epoch),
      }),
      stamp: `${tier}:${own.epoch}`,
    };
  }

  /**
   * THIS ACCOUNT'S CARD KEY NOW, for a group message or edit it is sealing
   * (`MessageBody.profileKey`). Null only when this device holds no profile root:
   * the message then carries none. Inside a transaction the root is read through
   * it (a plan seals in its own transaction; a fresh read from there would wait on
   * that very transaction).
   *
   * UNDER GHOST TRAIL TOO, AND THERE IS NO CHECK OF IT HERE. Writing in a group is
   * this member's own act in front of every member of it, as admitting someone is
   * towards the newcomer (`cardForAdmission`) and a request sent is towards its
   * recipient. Ghost Trail hides a member who only reads; the flag still travels
   * inside the card, so the member list and the mention picker go on hiding this
   * member. The key only puts a name on what the member itself said.
   * MUTATION: null while Ghost Trail is on — every message of a Ghost Trail member
   *   stays nameless for a reader its devices never granted.
   *
   * THE CARD TIER, never the full one and never the root: the message is one
   * ciphertext for every member, a blocked co-member among them.
   * MUTATION: derived at the full tier — every member of every group this account
   *   writes in holds its full profile, a blocked co-member included.
   */
  async ownCardKey(tx?: Tx): Promise<{ epoch: number; key: Uint8Array } | null> {
    const self = this.deps.selfUserId();
    if (!self) return null;
    const own = tx ? await this.deps.keys.getOwn(self, tx) : await this.deps.keys.getOwnFresh(self);
    if (!own) return null;
    return {
      epoch: own.epoch,
      key: deriveProfileKey(own.root, PROFILE_TIER_CARD, self, own.epoch),
    };
  }

  /**
   * THE CARD KEY A GROUP MESSAGE CARRIED, stored in the transaction that stores
   * the message. `ownerUserId` is the message's AUTHENTICATED sender — the account
   * the sender certificate proved (a private group) or whose signature the archive
   * message verified (a public one) — never a name the body gives: a member can
   * hand over its own key and nobody else's.
   *
   * ALWAYS THE CARD TIER. The message says no tier and none is read from it; the
   * full-tier row of that account is neither read nor written here, so a full key
   * held from a grant stands untouched beside it.
   * MUTATION: a tier taken from the message — any member plants a "full" key for
   *   itself in every reader's store, or replaces the one a reader was granted.
   *
   * THE HIGHEST EPOCH WINS, AND NEVER GOES DOWN: history is read in any order, so
   * an old message opened after a new one carries an older key, which is ignored.
   * MUTATION: stored whatever the epoch held — reading back through the history
   *   puts an author's retired key over its current one.
   *
   * IT RUNS FOR EVERY MESSAGE, so the case that is nearly all of them — the key
   * held is this one or a newer one — costs one indexed read and nothing else: no
   * sealed key opened, no write, no keyring row, no profile fetch.
   *
   * NOTHING HERE COSTS THE MESSAGE. The body's decoder already refused a key of
   * the wrong shape; whatever else goes wrong is logged by name and the message is
   * stored without it. `stored` says a key was written, and `after` — to run once
   * the transaction has committed — asks for that author's profile.
   */
  async receiveMessageCardKey(
    ownerUserId: string,
    carried: { epoch: number; key: Uint8Array },
    tx: Tx,
  ): Promise<{ after: () => void; stored: boolean }> {
    const nothing = { after: () => undefined, stored: false };
    try {
      const self = this.deps.selfUserId();
      // This account's own messages (another of its devices sent it): its card key
      // is derived from the root, never stored as a contact's.
      // MUTATION: stored — the account holds a contact's key row for itself, and the
      //   keyring carries it to every device.
      if (!self || !ownerUserId || ownerUserId === self) return nothing;
      const held = await this.deps.keys.inboundEpoch(ownerUserId, PROFILE_TIER_CARD, tx);
      if (held !== null && carried.epoch <= held) return nothing;
      const stored = await this.deps.keys.storeInbound(
        { ownerUserId, tier: PROFILE_TIER_CARD, epoch: carried.epoch, key: carried.key },
        this.iso(),
        tx,
      );
      if (!stored) return nothing;
      // In the transaction that stored it, as a grant's: the account's other devices
      // learn the key from the keyring. Only on a store — a message that brought
      // nothing new queues nothing.
      // MUTATION: queued for every message — one keyring write per message read.
      await this.deps.queueKeyring(tx);
      logger.info("profile.message_key_stored", { ownerUserId, epoch: carried.epoch });
      return {
        stored: true,
        after: () => this.deps.profileSync.request([ownerUserId], "grant-stored"),
      };
    } catch (err) {
      // MUTATION: rethrown — a key this device could not store rolls back the
      //   message it rode, and the mailbox keeps no second copy.
      logStepFailure("profile.message_key_failed", err, { ownerUserId });
      return nothing;
    }
  }

  /**
   * A co-member's profile key, read from its slot after the slot was judged (pinned
   * account, verified roster, a listed device's signature): stored as a grant is, AT THE
   * TIER THE SLOT NAMES (full, or card where a block lies inside the group:
   * `slotProfile`), an epoch not above the one held at that tier ignored. A card
   * slot therefore neither lowers nor touches a full key this device holds.
   * `after` asks for the profile once the transaction commits.
   */
  async receiveSlotProfile(
    ownerUserId: string,
    bytes: Uint8Array,
    tx: Tx,
  ): Promise<{ after: () => void }> {
    const self = this.deps.selfUserId();
    let p;
    try {
      p = decodeSlotProfile(bytes);
    } catch {
      logger.warn("profile.slot_profile_malformed", { ownerUserId });
      return { after: () => undefined };
    }
    if (!p || !self || ownerUserId === self || !isProfileTier(p.tier)) {
      return { after: () => undefined };
    }
    const held = (await this.deps.keys.getInbound(ownerUserId, p.tier, tx))?.epoch ?? 0;
    if (p.epoch <= held) return { after: () => undefined };
    const stored = await this.deps.keys.storeInbound(
      { ownerUserId, tier: p.tier, epoch: p.epoch, key: p.key },
      this.iso(),
      tx,
    );
    if (!stored) return { after: () => undefined };
    await this.deps.queueKeyring(tx);
    logger.info("profile.slot_key_stored", { ownerUserId, tier: p.tier, epoch: p.epoch });
    return { after: () => this.deps.profileSync.request([ownerUserId], "grant-stored") };
  }

  /**
   * The send that carried G2 grants commits: each grant it sealed is recorded in THAT
   * transaction, so the record exists exactly when the distribution that carries it does.
   */
  async recordDistributedGrants(grants: readonly GrantOut[], tx: Tx): Promise<void> {
    const at = this.iso();
    for (const g of grants) await this.deps.keys.recordGrantedOut(g, at, tx);
  }

  // ---------------------------------------------------------------------------
  // A want
  // ---------------------------------------------------------------------------

  /**
   * ProfileSync found an authentic blob it holds no (or too old a) key for. For
   * another account: a `profile.want` to each live device of the owner, once per
   * (owner, tier, epoch held). For this account itself: its own devices are
   * asked, or — when it has none left — the root is found lost.
   */
  onKeyMissing(e: {
    ownerUserId: string;
    tier: ProfileTier;
    heldEpoch: number;
    reason: "grant-missing" | "key-stale" | "own-refused";
  }): void {
    this.deps.run(
      "profile.key_missing",
      async () => {
        const self = this.deps.selfUserId();
        if (!self) return;
        if (e.ownerUserId === self) {
          await this.ownerKeyMissing(self);
          return;
        }
        // A public group's member left its card key for the group on the server:
        // read there first, and ask the owner's devices only for what that did not
        // give. Only the card tier — a `full` key is a contact's, and no group
        // holds one.
        // MUTATION: the want sent first — every member of a group a newcomer joins
        //   is mailed a want, and its name waits for that member's phone.
        if (
          e.tier === PROFILE_TIER_CARD &&
          this.deps.groupCards &&
          (await this.deps.groupCards.resolve(e.ownerUserId, e.heldEpoch))
        ) {
          logger.info("profile.want_not_sent", { reason: "read-from-group" });
          return;
        }
        await this.wantFrom(e.ownerUserId, e.tier, e.heldEpoch);
      },
      err => logger.error("profile.key_missing_failed", err, { reason: e.reason }),
    );
  }

  private async wantFrom(ownerUserId: string, tier: ProfileTier, heldEpoch: number): Promise<void> {
    if (this.wantedRecently(await this.deps.keys.wantedOutAt(ownerUserId, tier, heldEpoch))) {
      // Said, not silent: a want held back here is a profile that stays unread for up to an hour,
      // and with no line it looked like an owner that never answered.
      logger.info("profile.want_not_sent", { ownerUserId, tier, reason: "asked-within-the-hour" });
      return;
    }
    // A want the scheduler could not place (no door it would deposit a `profile.want` through:
    // a contact read through the QR door it scanned, whose request is unanswered, say) is
    // refused `no-device` at its plan and its record forgotten — mail that reaches nobody, as
    // the grant pass's was. Not recorded and not queued: it waits, and the
    // first pass that finds a door (a door stored runs one, `doorsChanged`; the relations built
    // run one, `relationsWired`) sends it (HIGH-1).
    // MUTATION: gate removed — a want is queued to a door-less contact and refused at its plan.
    const waitKey = `${ownerUserId}\n${tier}\n${heldEpoch}`;
    const door = await this.doorFor(ownerUserId, MAIL_KIND_PROFILE_WANT);
    if (door === "none" || door === "relations-not-wired") {
      // MUTATION: not kept — a door opening never asks again; the profile stays unread until
      //   the blob happens to be read again.
      this.wantsWaiting.set(waitKey, { ownerUserId, tier, heldEpoch });
      logger.info("profile.want_not_sent", {
        ownerUserId,
        tier,
        reason: door === "none" ? "no-door" : "relations-not-wired",
      });
      return;
    }
    this.wantsWaiting.delete(waitKey);
    // On the account plane, asked before the owner's roster is read: a want that will not be
    // queued makes no read the server would refuse. Nothing is recorded, so the relation that
    // begins (its participant row, `PROFILE_WANTED` → a read → a key missing) asks at once.
    // MUTATION: asked after the read — a refused roster read for every want not owed.
    if (
      door === "not-needed" &&
      (await this.deps.mail.wantRelationOf(ownerUserId)) === "account" &&
      !(await this.deps.mail.profileMailCarried(ownerUserId))
    ) {
      logger.info("profile.want_not_sent", { ownerUserId, tier, reason: "not-carried" });
      return;
    }
    let devices;
    try {
      devices = await this.deps.directCrypto.devicesOf(ownerUserId);
    } catch (err) {
      logger.warn("profile.want_devices_unresolved", {
        ownerUserId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (devices.length === 0) {
      logger.info("profile.want_no_devices", { ownerUserId });
      return;
    }
    await this.deps.db.runInTransaction(async tx => {
      // Recorded and queued together: a want in the table with no row would
      // never be asked again, and a row with no record would be asked each time.
      // Read again here: a want queued meanwhile is the one this pass would send.
      const last = await this.deps.keys.wantedOutAt(ownerUserId, tier, heldEpoch, tx);
      if (this.wantedRecently(last)) return;
      const sentAt = this.iso();
      await this.deps.keys.recordWantedOut(ownerUserId, tier, heldEpoch, sentAt, tx);
      if (last !== null) logger.info("profile.want_asked_again", { ownerUserId, tier, heldEpoch });
      let queued = 0;
      for (const d of devices) {
        const row = await enqueueProfileMail(
          tx,
          this.deps.mail,
          {
            recipientUserId: ownerUserId,
            recipientDeviceId: d.deviceId,
            intent: { kind: MAIL_KIND_PROFILE_WANT, ownerUserId, tier, epochHeld: heldEpoch },
          },
          // The ask's own key (its time): an ask again is a new row, not one the outbox ignores.
          wantMailKey({ ownerUserId, tier, epochHeld: heldEpoch }, sentAt).of(d.deviceId),
        );
        if (row !== null) queued += 1;
      }
      // An ask no device got a row for (no relation, moot for each) was never
      // made: its record goes, as a refused one's does (`mailRefused`), or it
      // would hold the next ask back for an hour with nothing on its way.
      // MUTATION: record kept with no row queued — the next want is held back
      // ("asked-within-the-hour") for a mail that was never sent.
      if (queued === 0) {
        await this.deps.keys.forgetWantedOut(ownerUserId, tier, heldEpoch, sentAt, tx);
        logger.info("profile.want_record_forgotten", {
          ownerUserId,
          tier,
          forgotten: true,
          reason: "not-queued",
        });
      }
    });
  }

  /**
   * This account newly administers a group (a promotion it applied, or a group whose admins' topic
   * it starts to follow) and holds the group's open join requests. A requester shows
   * itself to the group's admins, but a want this account sent it EARLIER — as a plain
   * member, or before the request — was judged under the relation of that moment and, recorded,
   * holds every later want back for an hour: the new admin drew "User ?" while the requester
   * would have answered. A want the relation has outrun is no longer being answered, so its record
   * goes, in one transaction, and the requesters are read in full: a key this device lacks shows as
   * `grant-missing`, and the want goes now. Bounded: once per group newly administered, once per
   * join request opened on this device (`JoinRequestsOpened`: by the group, the requester and the
   * ask, so a replayed request resets nothing again, and only a new ask, which the server rates,
   * resets anything), and the requester's own re-read keeps its one read per (request, wanter) per
   * hour.
   */
  requestsNowAdministered(requesterUserIds: readonly string[]): void {
    const self = this.deps.selfUserId();
    const ids = [...new Set(requesterUserIds)].filter(id => id !== "" && id !== self);
    if (ids.length === 0) return;
    this.deps.run(
      "profile.requests_administered",
      async () => {
        const forgotten = await this.deps.db.runInTransaction(tx =>
          this.deps.keys.forgetWantsOutOf(ids, tx),
        );
        logger.info("profile.requests_administered", { requesters: ids.length, forgotten });
        this.deps.profileSync.request(ids, "request-administered");
      },
      err => logger.error("profile.requests_administered_failed", err),
    );
  }

  /** A want recorded inside the window the owner answers in is still being answered. */
  private wantedRecently(sentAt: string | null): boolean {
    return sentAt !== null && this.now() - Date.parse(sentAt) < WANT_REANSWER_AFTER_MS;
  }

  // ---------------------------------------------------------------------------
  // receiving
  // ---------------------------------------------------------------------------

  /**
   * One piece of profile mail, opened and labelled, inside the transaction that
   * opened it. `session` is who the pairwise session proved delivered it. Returns
   * what to do AFTER the commit — a read, a reconcile — and never throws for a
   * mail that is merely refused: a refusal is logged by name and the mail is done
   * with (the caller acknowledges it).
   */
  async receive(input: {
    kind: ProfileMailKind;
    bytes: Uint8Array;
    session: MailSession;
    /**
     * This device's id, resolved by the caller BEFORE its transaction: the
     * identity row is a read on the database, and inside the take's transaction only `tx`
     * reaches it (a read on `db` there waits on that very transaction).
     */
    selfDeviceId: string;
    tx: Tx;
  }): Promise<{ after: () => void }> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("profile mail arrived with no account");
    const me = { userId: self, deviceId: input.selfDeviceId };
    try {
      switch (input.kind) {
        case MAIL_KIND_PROFILE_GRANT:
          return await this.receiveGrant(me, input.bytes, input.session, input.tx);
        case MAIL_KIND_PROFILE_WANT:
          return await this.receiveWant(me.userId, input.bytes, input.session, input.tx);
        case MAIL_KIND_PROFILE_KEYS:
          return await this.receiveKeys(me.userId, input.bytes, input.session, input.tx);
        case MAIL_KIND_PROFILE_CHANGED:
          return await this.receiveChanged(me, input.bytes, input.session, input.tx);
      }
    } catch (err) {
      const refusal = suiteRefusalVerdict(err);
      if (refusal !== null) {
        switch (refusal.kind) {
          case "unsupported":
            logger.warn("profile.mail_unsupported_suite", {
              kind: input.kind,
              suite: refusal.suite,
            });
            return { after: () => undefined };
          // A session suite on a profile mail: an object no build makes, refused
          // by that name and never retried on the same bytes; so is one naming no suite,
          // or two copies that disagree.
          case "wrong-scope":
          case "missing":
          case "mismatch":
            logger.warn("profile.mail_refused", { kind: input.kind, reason: refusal.kind });
            return { after: () => undefined };
          default:
            return unhandledSuiteRefusal(refusal);
        }
      }
      if (err instanceof ProfileGrantError) {
        logger.warn("profile.mail_refused", { kind: input.kind, reason: err.message });
        return { after: () => undefined };
      }
      throw err;
    }
  }

  /**
   * A grant, from whoever the session proves delivered it. It must name that
   * session's account and device as its owner, and this device as its recipient.
   * A grant for an epoch not above the one held is ignored (no downgrade).
   */
  async receiveGrant(
    me: { userId: string; deviceId: string },
    bytes: Uint8Array,
    session: MailSession,
    tx: Tx,
  ): Promise<{ after: () => void }> {
    const grant = decodeProfileGrant(bytes);
    if (grant.ownerUserId === me.userId) {
      throw new ProfileGrantError("a grant of this account's own profile is not a grant");
    }
    const verdict = acceptProfileGrant({
      grant,
      session,
      self: me,
      heldEpoch: (await this.deps.keys.getInbound(grant.ownerUserId, grant.tier, tx))?.epoch ?? 0,
    });
    if (verdict.verdict === "ignored-not-newer") {
      logger.info("profile.grant_ignored", { ownerUserId: grant.ownerUserId, epoch: grant.epoch });
      return { after: () => undefined };
    }
    const stored = await this.deps.keys.storeInbound(
      {
        ownerUserId: grant.ownerUserId,
        tier: grant.tier,
        epoch: grant.epoch,
        key: grant.key,
      },
      this.iso(),
      tx,
    );
    if (!stored) return { after: () => undefined };
    // The account's other devices learn this key from the keyring, written in the transaction
    // that stored it: a row that names nothing, coalesced with one already waiting.
    await this.deps.queueKeyring(tx);
    logger.info("profile.grant_stored", {
      ownerUserId: grant.ownerUserId,
      tier: grant.tier,
      epoch: grant.epoch,
    });
    return {
      after: () => this.deps.profileSync.request([grant.ownerUserId], "grant-stored"),
    };
  }

  /** A grant that rode a sender-key distribution: the same checks, the delivery proven by that session. */
  async receiveDistributedGrant(
    bytes: Uint8Array,
    session: MailSession,
    tx: Tx,
    selfDeviceId: string,
  ): Promise<{ after: () => void }> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("a distribution arrived with no account");
    try {
      return await this.receiveGrant({ userId: self, deviceId: selfDeviceId }, bytes, session, tx);
    } catch (err) {
      if (err instanceof ProfileGrantError || suiteRefusalVerdict(err) !== null) {
        logger.warn("profile.distributed_grant_refused", {
          reason: err instanceof Error ? err.message : String(err),
        });
        return { after: () => undefined };
      }
      throw err;
    }
  }

  /**
   * THIS ACCOUNT'S CARD FOR A NEWCOMER IT ADMITS, to ride the group's archive
   * key in the same sealed share. Null only when this device holds no profile root.
   *
   * UNDER GHOST TRAIL TOO. Admitting someone is this member's own act towards that
   * one account, as a request it sends or accepts is, and those carry its key
   * whatever the flag says (`eligibleUnasked`: the account the owner itself asked).
   * The flag still travels inside the card, so the newcomer's member list and
   * mention picker go on hiding this member; the key only puts a name on what it
   * does in front of the newcomer.
   * MUTATION: withheld while Ghost Trail is on — the newcomer cannot tell who let it
   *   in until that member's phone runs again.
   *
   * The card tier's key and nothing else, whatever else the two accounts share.
   */
  async cardForAdmission(): Promise<{ bytes: Uint8Array; epoch: number } | null> {
    const self = this.deps.selfUserId();
    if (!self) return null;
    const own = await this.deps.keys.getOwnFresh(self);
    if (!own) return null;
    const key = deriveProfileKey(own.root, PROFILE_TIER_CARD, self, own.epoch);
    return {
      epoch: own.epoch,
      bytes: encodeProfileCardHandover({
        ownerUserId: self,
        ownerDeviceId: await this.deps.selfDeviceId(),
        epoch: own.epoch,
        key,
        versionHint: own.version,
      }),
    };
  }

  /**
   * A card that rode an archive-key share, from the member who admitted this
   * account. Its owner must be the session's authenticated peer — nobody hands
   * over another account's key — and an epoch not above the one held is ignored.
   * Every refusal is named and none is thrown: the caller is storing the key the
   * card rode with, and a bad card must not cost it.
   */
  async receiveCardHandover(
    bytes: Uint8Array,
    session: MailSession,
    tx: Tx,
  ): Promise<{ after: () => void }> {
    const nothing = { after: () => undefined };
    const self = this.deps.selfUserId();
    if (!self) return nothing;
    try {
      const handover = decodeProfileCardHandover(bytes);
      if (handover.ownerUserId === self) {
        throw new ProfileGrantError("a card of this account's own profile is not a hand-over");
      }
      const verdict = acceptProfileCardHandover({
        handover,
        session,
        heldEpoch:
          (await this.deps.keys.getInbound(handover.ownerUserId, PROFILE_TIER_CARD, tx))?.epoch ??
          0,
      });
      if (verdict === "ignored-not-newer") {
        logger.info("profile.card_handover_ignored", { epoch: handover.epoch });
        return nothing;
      }
      const stored = await this.deps.keys.storeInbound(
        {
          ownerUserId: handover.ownerUserId,
          tier: PROFILE_TIER_CARD,
          epoch: handover.epoch,
          key: handover.key,
        },
        this.iso(),
        tx,
      );
      if (!stored) return nothing;
      await this.deps.queueKeyring(tx);
      logger.info("profile.card_handover_stored", {
        ownerUserId: handover.ownerUserId,
        epoch: handover.epoch,
      });
      return {
        after: () => this.deps.profileSync.request([handover.ownerUserId], "grant-stored"),
      };
    } catch (err) {
      if (err instanceof ProfileGrantError || suiteRefusalVerdict(err) !== null) {
        logger.warn("profile.card_handover_refused", {
          reason: err instanceof Error ? err.message : String(err),
        });
        return nothing;
      }
      throw err;
    }
  }

  /**
   * A want. It is answered with what the AUDIENCE TABLE gives the requester —
   * never with the tier it asked for — and only where the presence rule allows
   * the answer to go by itself; elsewhere nothing is stored and the grant goes on
   * the owner's next act in that conversation. A stranger gets no answer at all,
   * and no answer that differs from a want nobody heard.
   */
  private async receiveWant(
    self: string,
    bytes: Uint8Array,
    session: MailSession,
    tx: Tx,
  ): Promise<{ after: () => void }> {
    const want = decodeProfileWant(bytes);
    if (want.requesterUserId !== session.userId || want.requesterDeviceId !== session.deviceId) {
      throw new ProfileGrantError("the want names a requester other than the session's peer");
    }
    if (want.ownerUserId !== self) {
      throw new ProfileGrantError("the want asks about another account's profile");
    }
    if (session.userId === self) {
      // This account's own device: it is handed the keys, always.
      logger.info("profile.want_from_sibling", { deviceId: session.deviceId });
      return { after: () => this.answerSibling(session.deviceId) };
    }
    const entry = (await readAudience(tx, self, [session.userId])).get(session.userId);
    if (!entry) {
      // A JOIN REQUESTER's audience is the group's admins, and an admin promoted AFTER the request
      // is not on the list the server answered it with. It is shown only after the list is read
      // again from the server — which cannot happen inside this transaction (an apply never goes
      // to the network): the re-read is the commit's `after`, and a want from an account the
      // CURRENT list does not name is ignored exactly like any want outside the audience.
      const pending = await this.deps.keys.listPendingJoinRequests(self, tx);
      this.dropEndedJoinRereads(pending);
      if (pending.length > 0) {
        logger.info("profile.want_join_admins_reread", { conversations: pending.length });
        return { after: () => this.rereadJoinAdmins(session, pending) };
      }
      logger.info("profile.want_ignored", { reason: "not-in-audience" });
      return { after: () => undefined };
    }
    if (!answersWant(entry, await this.deps.isIncognito(self, tx))) {
      // Presence is not shared and no group is shared: the requester gets its key
      // when the owner acts here.
      logger.info("profile.want_deferred", { reason: "presence-not-shared" });
      return { after: () => undefined };
    }
    const own = await this.deps.keys.getOwn(self, tx);
    if (!own) return { after: () => undefined };
    // Judged here, replaced only where the answer is queued (`answerWant`): nothing recorded is
    // forgotten before a grant that replaces it is on its way.
    const sent: GrantOut = {
      epoch: own.epoch,
      recipientUserId: session.userId,
      recipientDeviceId: session.deviceId,
      tier: entry.tier,
    };
    if ((await this.wantVerdict(sent, tx)) === "answered") {
      logger.info("profile.want_already_answered", { epoch: own.epoch });
      return { after: () => undefined };
    }
    // Answered from this device, to the device that asked (`answerWant`), after the commit.
    return { after: () => this.enqueueReconcile({ automatic: false, want: session }, "want") };
  }

  /**
   * What a want for `grant` is owed, by the record of it and that record's row:
   *   - `grant`: nothing is recorded — granted now;
   *   - `answered`: the grant's mail has left this device (sent, or in flight) inside the hour —
   *     it may still be on its way to the wanter, and one answer per (device, epoch, tier) per
   *     hour is the bound a flood of wants meets;
   *   - `replace`: its mail has not left (waiting, or parked out of attempts), or left more than
   *     an hour ago — the want proves it is needed now, and the hour kept an admin seeing "User"
   *     for a request whose card sat on the requester's phone. The record and its row are
   *     replaced in the transaction that queues the answer (`dropSupersededGrantMail`), so a flood
   *     of wants is still one grant on its way.
   * MUTATION: the hour applied to a grant still queued here — the want is ignored for an hour.
   * MUTATION: an in-flight row counted as not left — every want in that moment queues another.
   */
  private async wantVerdict(grant: GrantOut, tx: Tx): Promise<"grant" | "answered" | "replace"> {
    const at = await this.deps.keys.grantedOutAt(grant, tx);
    if (at === null) return "grant";
    if ((await this.deps.outbox.unsentStateOfKey(grantMailKey(grant, at), tx)) !== null) {
      return "replace";
    }
    return this.now() - Date.parse(at) < WANT_REANSWER_AFTER_MS ? "answered" : "replace";
  }

  /**
   * Read the CURRENT admins of the groups this account has a pending request in
   * (`join-request.admins`: the requester may read only its own pending request) and keep them, then
   * look at what is owed: a wanter now on a list is granted the tier the group's flag gives, one that
   * is not gets nothing — silently, as any want outside the audience.
   *
   * THE READ IS BOUNDED, because any accepted member of the group can send this account a want
   * (`device-mail-send` lets a member reach a pending requester) and each want that reaches here would
   * otherwise be one call to the server:
   *   - SINGLE-FLIGHT PER REQUEST: the reads of one request never overlap; a want that arrives while
   *     one is in flight waits for it and then has its own turn, so a read never answers a want
   *     that was sent after the read went out (a promotion is never missed);
   *   - AT MOST ONE READ PER (REQUEST, WANTER) PER HOUR (`WANT_REANSWER_AFTER_MS`, the rhythm of
   *     the re-answered want): a read that got an ANSWER (a list, or the server's
   *     `no_pending_request`) is recorded in `profile_join_rereads` with its time; a want inside the hour
   *     is not read for. Past the hour the wanter is read again, so an admin promoted after an earlier
   *     read gets its card within an hour of asking again. A read that did not get an answer (the
   *     transport failed) is not recorded, so a real admin is not starved by a network blip, and the
   *     next want asks again — still one at a time.
   * The record is in the database, keyed by the request's identity, so a cold start keeps it; it is
   * pruned with `profile_join_admins` when the request ends (`pruneJoinAdmins`).
   */
  private rereadJoinAdmins(wanter: MailSession, pending: readonly PendingJoinRequest[]): void {
    const wanterUserId = wanter.userId;
    // Decided NOW, synchronously, so two wants arriving together cannot both pass the guard.
    const turns: Array<{
      request: PendingJoinRequest;
      state: JoinRereadState;
      previous: Promise<void>;
      finished: () => void;
    }> = [];
    for (const request of pending) {
      const state = this.joinRereads.get(request.requestKey) ?? this.newJoinRereadState(request);
      if (state.queued.has(wanterUserId)) {
        logger.info("profile.join_admins_reread_skipped", { reason: "in-flight" });
        continue;
      }
      state.queued.add(wanterUserId);
      const previous = state.tail;
      let finished!: () => void;
      state.tail = new Promise<void>(resolve => {
        finished = resolve;
      });
      turns.push({ request, state, previous, finished });
    }
    if (turns.length === 0) return;
    // One job for the want, its requests one after the other; each waits for the request's earlier reads.
    this.deps.run(
      "profile.join_admins_reread",
      async () => {
        let wanterIsAdmin = false;
        for (const { request, state, previous, finished } of turns) {
          try {
            await previous;
            const lastRead = await this.deps.keys.joinRereadAt(request, wanterUserId);
            if (lastRead !== null && this.now() - Date.parse(lastRead) < WANT_REANSWER_AFTER_MS) {
              logger.info("profile.join_admins_reread_skipped", { reason: "read-within-the-hour" });
              continue;
            }
            const outcome = await this.readJoinAdmins(request.conversationId);
            if (outcome.kind === "failed") continue; // a later want asks again
            await this.deps.db.runInTransaction(tx =>
              this.deps.keys.recordJoinReread(request, wanterUserId, this.iso(), tx),
            );
            if (outcome.kind === "list" && outcome.adminUserIds.includes(wanterUserId)) {
              wanterIsAdmin = true;
            }
          } finally {
            state.queued.delete(wanterUserId);
            finished();
          }
        }
        if (!wanterIsAdmin) {
          logger.info("profile.want_ignored", { reason: "not-an-admin-after-reread" });
          return;
        }
        // The tier is the group's flag, decided by the audience; the grant is owed to the wanter's
        // device that asked, from this device (`answerWant`).
        this.enqueueReconcile({ automatic: false, want: wanter }, "want");
      },
      err => {
        // A read that crashed leaves the guard open for the next want: nothing stays queued.
        for (const { state, finished } of turns) {
          state.queued.delete(wanterUserId);
          finished();
        }
        logger.error("profile.join_admins_reread_crashed", err);
      },
    );
  }

  private newJoinRereadState(request: PendingJoinRequest): JoinRereadState {
    const state: JoinRereadState = {
      queued: new Set(),
      tail: Promise.resolve(),
    };
    this.joinRereads.set(request.requestKey, state);
    return state;
  }

  /** The record of re-reads lives exactly as long as its request: forget every request no longer pending. */
  private dropEndedJoinRereads(pending: readonly PendingJoinRequest[]): void {
    const live = new Set(pending.map(r => r.requestKey));
    for (const key of this.joinRereads.keys()) {
      if (!live.has(key)) this.joinRereads.delete(key);
    }
  }

  /** One `join-request.admins` call, its answer kept (replacing the conversation's rows) or its failure named. */
  private async readJoinAdmins(conversationId: string): Promise<JoinAdminsRead> {
    let adminUserIds: string[];
    try {
      const answer = (await this.deps.rpc.invoke("join-request.admins", {
        conversation_id: conversationId,
      })) as { admin_user_ids?: unknown } | undefined;
      const ids = answer?.admin_user_ids;
      if (!Array.isArray(ids) || !ids.every(i => typeof i === "string" && i !== "")) {
        throw new Error("join-request.admins answered without admin_user_ids");
      }
      adminUserIds = ids as string[];
    } catch (err) {
      if (
        err instanceof RpcError &&
        err.code === "AUTH_FORBIDDEN" &&
        err.details?.reason === "no_pending_request"
      ) {
        // The request ended: the server ANSWERED, so this wanter is not asked about again.
        logger.info("profile.join_admins_reread_ended", { conversationId });
        return { kind: "ended" };
      }
      logger.warn("profile.join_admins_reread_failed", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: "failed" };
    }
    await this.deps.db.runInTransaction(tx =>
      this.deps.keys.replaceJoinAdmins(conversationId, adminUserIds, tx),
    );
    return { kind: "list", adminUserIds };
  }

  /**
   * A change notice: the owner's profile is at `version`. A9 as
   * for a grant — it must name the session's account and device as its owner and this
   * device as its recipient — and it is never this account's own (a sibling's publish
   * is `profile.updated` on the own topic). Only a version above the one this device
   * holds asks for a read, and that read goes at once (`owner-changed`): the notice is
   * the whole reason it exists. Read through `tx` — a read on `db` from inside the
   * take's transaction waits on that very transaction (isIncognito).
   */
  private async receiveChanged(
    me: { userId: string; deviceId: string },
    bytes: Uint8Array,
    session: MailSession,
    tx: Tx,
  ): Promise<{ after: () => void }> {
    const notice = decodeProfileChanged(bytes);
    if (notice.ownerUserId !== session.userId || notice.ownerDeviceId !== session.deviceId) {
      throw new ProfileGrantError("the notice's owner is not the session's authenticated peer");
    }
    if (notice.recipientUserId !== me.userId || notice.recipientDeviceId !== me.deviceId) {
      throw new ProfileGrantError("the notice is addressed to another device");
    }
    if (notice.ownerUserId === me.userId) {
      throw new ProfileGrantError("a change notice of this account's own profile is not one");
    }
    const row = await tx.get<{ profile_version: number | null }>(
      `SELECT profile_version FROM users WHERE user_id = ?`,
      [notice.ownerUserId],
    );
    const held = row?.profile_version ?? null;
    if (held !== null && notice.version <= held) {
      logger.info("profile.changed_already_held", {
        ownerUserId: notice.ownerUserId,
        version: notice.version,
        held,
      });
      return { after: () => undefined };
    }
    logger.info("profile.changed_received", {
      ownerUserId: notice.ownerUserId,
      version: notice.version,
      held,
    });
    return {
      after: () => this.deps.profileSync.request([notice.ownerUserId], "owner-changed"),
    };
  }

  /**
   * A root mail: only from this account's own device (A9 again — the session
   * proves it). The root is taken only if its epoch is above the one held; the
   * pair code is stored locally. It carries no contact's key: those are read from
   * the keyring object once the root is held (`onRootArrived`).
   */
  private async receiveKeys(
    self: string,
    bytes: Uint8Array,
    session: MailSession,
    tx: Tx,
  ): Promise<{ after: () => void }> {
    if (session.userId !== self) {
      throw new ProfileGrantError("a root mail from an account that is not this one");
    }
    const mail = decodeOwnRoot(bytes);
    let rootStored = false;
    const own = await this.deps.keys.getOwn(self, tx);
    if (mail.root && (!own || mail.root.epoch > own.epoch)) {
      await this.deps.keys.saveOwn(
        {
          userId: self,
          epoch: mail.root.epoch,
          root: mail.root.key,
          version: Math.max(mail.root.version, own?.version ?? 0),
          dirty: false,
        },
        tx,
      );
      // The holders THIS device granted the old epoch are owed the new one — the same rule as
      // the rotating device's, in the transaction that stores the root (it re-reads the
      // audience and the blocks through `tx`, as every reconcile of this device does).
      await this.regrantNewEpoch(tx, { userId: self, epoch: mail.root.epoch });
      rootStored = true;
      // One of the facts a device added to the account shows its hand-over notice from.
      tx.emit(OWN_HANDOVER_CHANGED);
      logger.info("profile.root_received", { epoch: mail.root.epoch });
    }
    // The code at the seq the server held it at: a newer one wins whichever mail lands last, and a mail of an intermediate code of a burst is dropped by name (`older`). Seq 0: the sender knew none, and says nothing of it. Every outcome is logged.
    if (mail.pairCodeSeq > 0) {
      const { outcome, heldSeq } = await this.deps.storePairCode(
        mail.pairCode === "" ? null : mail.pairCode,
        mail.pairCodeSeq,
        tx,
      );
      logger.info("profile.pair_code_mail", {
        outcome,
        seq: mail.pairCodeSeq,
        held_seq: heldSeq,
        cleared: mail.pairCode === "",
      });
    } else {
      logger.info("profile.pair_code_mail", { outcome: "no-seq", seq: 0 });
    }
    return {
      after: () => {
        this.deps.profileSync.request([self], "grant-stored");
        if (rootStored) {
          this.deps.onRootArrived();
          // A root arrived by a sibling's mail: the escrow's opening key has no purpose left.
          this.deps.run(
            "profile.escrow_settle",
            () => this.settleEscrowKey("root-received"),
            err => logger.error("profile.escrow_opening_key_settle_failed", err),
          );
        }
        this.requestReconcile("keys-received");
      },
    };
  }

  // ---------------------------------------------------------------------------
  // own devices
  // ---------------------------------------------------------------------------

  /**
   * A publish landed (ProfilePublisher): after a rotation the own devices are handed the new
   * root, and the reconcile grants what the presence rule sends by itself. The holders of the
   * old epoch were already re-granted in the landing's own transaction (`regrantNewEpoch`).
   */
  onProfilePublished(e: {
    userId: string;
    epoch: number;
    version: number;
    rotated: boolean;
  }): void {
    this.deps.run(
      "profile.published",
      async () => {
        if (e.rotated) await this.sendOwnKeysToAll("rotated");
        await this.reconcile([{ automatic: true }]);
      },
      err => logger.error("profile.published_failed", err),
    );
  }

  /**
   * A ROTATION LANDED: every device that held the OLD epoch and whose account is
   * still in the audience at a tier is queued the NEW epoch's grant — in the transaction that
   * makes the epoch this device's, BEFORE the old records go, so the fact and what it owes
   * commit together. Those devices already knew this device (they hold a grant from it), so
   * the mail reveals no presence the old grant had not. An account no longer in the audience
   * gets nothing: that is what the rotation was for. The tier is the table's NOW (a blocked
   * co-member: `card`).
   *
   * GHOST TRAIL OR NOT, THE SAME RULE: an earlier holder is not someone the owner is hiding
   * from, and holding it back left a co-member on a nameless row until the owner happened to
   * act there. What Ghost Trail still withholds is the answer to a want (`answersWant`) and the
   * change notices: those would answer at a moment the asker chose.
   *
   * ONE RULE, THREE PATHS: the rotating device's landing, a sibling storing the new root it was
   * mailed (`receiveKeys`), and the reconcile — which runs it whenever records of an older
   * epoch stand. The audience and the blocks are read through `tx`, as every path's own
   * transaction stands.
   */
  async regrantNewEpoch(tx: Tx, e: { userId: string; epoch: number }): Promise<void> {
    const all = await this.deps.keys.listGrantedOutBelow(e.epoch, tx);
    if (all.length === 0) return;
    const held = all.filter(g => g.recipientUserId !== e.userId);
    const accounts = [...new Set(held.map(g => g.recipientUserId))];
    const audience = accounts.length > 0 ? await readAudience(tx, e.userId, accounts) : new Map();
    // One grant per device, at the tier the table gives its account now, whatever it held.
    const owed = new Map<string, GrantOut>();
    for (const g of held) {
      const entry = audience.get(g.recipientUserId);
      // MUTATION: dropped — a device whose account left is mailed the new key.
      if (!entry) continue;
      owed.set(g.recipientDeviceId, {
        epoch: e.epoch,
        recipientUserId: g.recipientUserId,
        recipientDeviceId: g.recipientDeviceId,
        tier: entry.tier,
      });
    }
    let queued = 0;
    for (const grant of owed.values()) if (await this.queueGrant(grant, tx)) queued += 1;
    await this.deps.keys.deleteGrantsBelow(e.epoch, tx);
    this.lastSignature = "";
    logger.info("profile.rotation_regranted", {
      epoch: e.epoch,
      heldDevices: new Set(held.map(g => g.recipientDeviceId)).size,
      queued,
      departedAccounts: accounts.filter(a => !audience.has(a)).length,
    });
  }

  /**
   * The devices this account may mail UNASKED about a publish, read before the
   * landing's transaction because a roster read may go to the network: every device of every
   * audience entry the presence rule sends to by itself (`eligibleUnasked`: an accepted DM, an
   * account the owner asked, never while incognito). A device of B is granted by B, so a
   * contact granted only by sibling A was in no `profile_grants_out` of B's and heard nothing
   * of B's edit; now it is told, and a device that holds no key yet fetches, finds the grant
   * missing and asks — that is fine. A roster that cannot be read now is named and skipped.
   */
  async changeNoticeTargets(userId: string): Promise<Array<{ userId: string; deviceId: string }>> {
    // Ghost Trail too: the targets are friends only (`eligibleUnasked(entry, false)`), and
    // friends are told the profile moved.
    const audience = await readAudience(this.freshReader(), userId);
    const out: Array<{ userId: string; deviceId: string }> = [];
    for (const entry of audience.values()) {
      if (entry.userId === userId || !eligibleUnasked(entry, false)) continue;
      // A contact the scheduler holds no door to for a notice is mailed nothing: its rows would
      // be refused `no-device` at the plan, one per device per publish (the same contacts the grant pass found door-less).
      // MUTATION: gate removed — every publish queues a notice per device of every door-less
      // contact, each refused at its plan.
      let door = await this.doorFor(entry.userId, MAIL_KIND_PROFILE_CHANGED);
      // A landing is not run again: before the relations are built it waits for them (they are
      // built at admission), rather than judge the contact door-less.
      // MUTATION: not awaited — a publish that lands before admission tells no contact.
      if (door === "relations-not-wired" && (await this.deps.relationsWired())) {
        door = await this.doorFor(entry.userId, MAIL_KIND_PROFILE_CHANGED);
      }
      if (door === "none" || door === "relations-not-wired") {
        // `relations-not-wired` here: the relations never will be in this stack (shutdown, or
        // `mailbox.serving` failed) — no plane to place the notice on.
        logger.info("profile.change_notice_not_queued", {
          userId: entry.userId,
          reason: door === "none" ? "no-door" : "relations-not-wired",
        });
        continue;
      }
      try {
        for (const d of await this.deps.directCrypto.devicesOf(entry.userId)) {
          out.push({ userId: entry.userId, deviceId: d.deviceId });
        }
      } catch (err) {
        logger.warn("profile.change_notice_devices_unresolved", {
          userId: entry.userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /**
   * THE CHANGE NOTICE. A publish of the CURRENT epoch landed:
   * every device this one granted that epoch to is told, by mail, that the profile
   * moved — in the caller's transaction, the one that records the version as this
   * device's (`ProfilePublisher.landed`), so the fact and what it owes commit
   * together and a crash between them cannot leave a contact on the old name.
   *
   * WHO: `profile_grants_out` at that epoch — devices that already hold a key from
   * this device, so the mail tells none of them anything new about this device
   * (the presence rule) — less any account no longer in the audience (or
   * given less than it was granted: it left, and the next publish rotates), any
   * with a block between, and this account's own devices (`profile.updated` on the
   * own topic tells those). NONE while incognito.
   *
   * COALESCED: a notice to a device that is queued and not sealed yet is the notice
   * for this version too — it is sealed at send with the version held then
   * (profileMail.ts). One already sealed carries an older version, so a new row is
   * queued behind it (outboxOrder.ts orders the notices to one device). The key is
   * the version: the same publish landed twice (a retry after a crash) owes once.
   *
   * A rotation is not here: its new grants carry the version and make every holder
   * fetch at once.
   */
  async queueChangeNotices(
    tx: Tx,
    e: { userId: string; epoch: number; version: number },
    unasked: ReadonlyArray<{ userId: string; deviceId: string }> = [],
  ): Promise<void> {
    // Ghost Trail: only friends are told: a co-member
    // or anyone else holding a key is not mailed while the account is a ghost.
    const incognito = await this.deps.isIncognito(e.userId, tx);
    const granted = await this.deps.keys.listGrantedOut(e.epoch, tx);
    const others = unasked.filter(d => d.userId !== e.userId);
    if (granted.length === 0 && others.length === 0) return;
    const audience = await readAudience(tx, e.userId, [
      ...new Set([...granted.map(g => g.recipientUserId), ...others.map(d => d.userId)]),
    ]);
    // One notice per DEVICE, whatever tiers it was granted: it is owed while a key it
    // holds is still given — the converse of `settleHolders`' "left" (given nothing
    // now, or less than was granted, which marks the epoch for rotation).
    const owed = new Map<string, string>();
    for (const g of granted) {
      if (g.recipientUserId === e.userId) continue;
      const now = audience.get(g.recipientUserId);
      if (!now || now.blocked || now.tier > g.tier) continue;
      // MUTATION: the friend filter dropped — a ghost mails every co-member holding a key.
      if (incognito && !isFriendEntry(now)) continue;
      owed.set(g.recipientDeviceId, g.recipientUserId);
    }
    // ... and every device the presence rule mails unasked (A2b, `changeNoticeTargets`), judged
    // again here, in the landing's transaction: the audience may have moved since it was read.
    for (const d of others) {
      const now = audience.get(d.userId);
      if (!now || now.blocked || !eligibleUnasked(now, false)) continue;
      owed.set(d.deviceId, d.userId);
    }
    let queued = 0;
    let coalesced = 0;
    let notQueued = 0;
    for (const [deviceId, userId] of owed) {
      if (await this.deps.outbox.hasUnsealedDeviceMail(MAIL_KIND_PROFILE_CHANGED, deviceId, tx)) {
        coalesced += 1;
        continue;
      }
      const row = await enqueueProfileMail(
        tx,
        this.deps.mail,
        {
          recipientUserId: userId,
          recipientDeviceId: deviceId,
          intent: { kind: MAIL_KIND_PROFILE_CHANGED, epoch: e.epoch },
        },
        `profile.changed:${e.version}:${deviceId}`,
      );
      // A contact's notice still waiting took this one in its place (the
      // delivery plane's coalescing, `enqueueProfileMail`). Null: refused there, each said by
      // its reason (`profile.mail_not_queued`), and counted apart, never as queued.
      // MUTATION: a refusal counted as queued — a ghost's publish says it queued notices it refused.
      if (row === null) notQueued += 1;
      else if (row.coalesced) coalesced += 1;
      else queued += 1;
    }
    logger.info("profile.change_notices_queued", {
      epoch: e.epoch,
      version: e.version,
      queued,
      coalesced,
      not_queued: notQueued,
    });
  }

  /** Hand every other device of this account the keys (a rotation; a key that arrived). */
  async sendOwnKeysToAll(why: string): Promise<void> {
    await this.queueOwnKeysToAll(why, false);
  }

  /**
   * A write of this device's made its pair code the server's: every other device of
   * the account is handed it with the seq the server accepted it at — also from a device that
   * holds no profile root (a recovery before its root is back), which the root's mail would
   * skip as nothing to send.
   */
  async sendPairCodeToAll(): Promise<void> {
    await this.queueOwnKeysToAll("pair-code", true);
  }

  private async queueOwnKeysToAll(why: string, pairCode: boolean): Promise<void> {
    const self = this.deps.selfUserId();
    if (!self) return;
    let devices;
    try {
      devices = await this.deps.directCrypto.devicesOf(self);
    } catch (err) {
      logger.warn("profile.own_devices_unresolved", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    for (const d of devices) await this.queueOwnKeys(self, d.deviceId, why, pairCode);
  }

  /** A newly approved device, or one that asked: it is handed the keys. */
  sendOwnKeys(deviceId: string, why: string): void {
    this.deps.run(
      "profile.own_keys",
      async () => {
        const self = this.deps.selfUserId();
        if (self) await this.queueOwnKeys(self, deviceId, why);
      },
      err => logger.error("profile.own_keys_failed", err, { why }),
    );
  }

  private async queueOwnKeys(
    self: string,
    deviceId: string,
    why: string,
    pairCode = false,
  ): Promise<void> {
    await this.deps.db.runInTransaction(async tx => {
      // One act, one key: the same act queued twice owes once, a later act is a new send.
      let key = `profile.keys:${deviceId}:${why}:${Math.floor(this.now() / 1000)}`;
      if (pairCode) {
        // A pair-code mail is keyed by the server state it carries, read in the
        // transaction that makes its bytes, so each newer seq is its own send. Keyed by the
        // second, a burst of rotations within one second kept only the first code's mail (the
        // outbox ignores a second row of one key) and the siblings never received the last.
        const pair = await this.deps.mail.readsIn(tx).pairCode();
        if (pair.seq === 0) {
          logger.info("profile.pair_code_mail_not_queued", { reason: "no-seq", deviceId });
          return;
        }
        key = pairCodeMailKey(deviceId, pair.seq);
      }
      await enqueueProfileMail(
        tx,
        this.deps.mail,
        {
          recipientUserId: self,
          recipientDeviceId: deviceId,
          intent: pairCode
            ? { kind: MAIL_KIND_PROFILE_KEYS, pairCode: true }
            : { kind: MAIL_KIND_PROFILE_KEYS },
        },
        key,
      );
    });
  }

  /**
   * An own device asked for the root. The hand-over that still owes it carries the root; else the
   * root mail alone answers, never a second hand-over (C-M3), and at most once per window per
   * device: a sibling that asks again within the hour is answered by the mail on its way.
   */
  private answerSibling(deviceId: string): void {
    this.deps.run(
      "profile.sibling_asked",
      async () => {
        if (await this.deps.onSiblingAsked(deviceId)) {
          logger.info("profile.sibling_ask_owed", {});
          return;
        }
        const last = this.rootAnsweredAt.get(deviceId);
        // MUTATION: no window — a sibling that asks in a loop is sent a root mail per ask.
        if (last !== undefined && this.now() - last < WANT_REANSWER_AFTER_MS) {
          logger.info("profile.sibling_ask_already_answered", {});
          return;
        }
        const self = this.deps.selfUserId();
        if (!self) return;
        await this.queueOwnKeys(self, deviceId, "want");
        this.rootAnsweredAt.set(deviceId, this.now());
      },
      err => logger.error("profile.sibling_asked_failed", err),
    );
  }

  /**
   * THE HAND-OVER'S PROFILE PART to a device added to the account, in the transaction that claims the device's debt (`GroupLogDuties.handOverToNewSiblings`):
   * the root mail — the root and the pair code alone; the contacts' keys are
   * the own-device keyring, which the root's arrival reads — queued BEFORE the groups' secrets,
   * and then, through what this answers, the count of groups handed in the same commit
   * (`handover.groups`, decision N4), what the new device's notice completes against. Null when
   * the root mail is moot (this device holds no root): the caller rolls its claim back, so the
   * debt stays owed.
   */
  async queueHandoverRoot(
    deviceId: string,
    tx: Tx,
  ): Promise<{
    prefix: string;
    groupsHanded(groups: number, keyParts: number): Promise<void>;
  } | null> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("profile.handover: no account signed in");
    const prefix = ownHandoverKeyPrefix(deviceId, toHex(randomBytes(16)));
    // The word that this device took the new device's ask up, queued first, so it normally reaches
    // the new device ahead of the rest of the hand-over and the new device waits for this one
    // instead of naming it as a device to open. It is unordered and the root mail is ordered, so
    // the two can pass each other; a word that lands after the root is harmless (the root is held).
    // With no root to hand, the caller rolls the whole transaction back, the word with it.
    // MUTATION: not queued — the new phone names this one as absent while it works.
    // MUTATION: queued after the root mail — the word waits behind the root's seal.
    await enqueueOwnHandoverTaken(
      tx,
      this.deps.mail,
      { selfUserId: self, deviceId },
      `${prefix}taken`,
    );
    const queued = await enqueueProfileMail(
      tx,
      this.deps.mail,
      {
        recipientUserId: self,
        recipientDeviceId: deviceId,
        intent: { kind: MAIL_KIND_PROFILE_KEYS },
      },
      `${prefix}root`,
    );
    if (queued === null) {
      logger.info("profile.handover_queued", { root: false });
      return null;
    }
    return {
      prefix,
      groupsHanded: async (groups, keyParts) => {
        logger.info("profile.handover_queued", { root: true, groups, key_parts: keyParts });
        // MUTATION: the count not sent — the new device's notice can never complete.
        await enqueueOwnHandoverGroups(
          tx,
          this.deps.mail,
          { selfUserId: self, deviceId },
          groups,
          keyParts,
          `${prefix}groups`,
        );
      },
    };
  }

  /**
   * A hand-over's `handover.groups` or `archive.keys` to an own device was refused for good
   * (`no-device`): the debt is put back, as for its root mail (`mailRefused`), in the settling
   * transaction.
   */
  async handoverRefused(
    deviceId: string,
    tx: Tx,
    part: "groups" | "keys" = "groups",
  ): Promise<void> {
    const now = await this.deps.siblingHandoverRefused(deviceId, tx);
    logger.warn("profile.handover_refused", { now, part });
  }

  /**
   * `handover.groups`: how many groups an own device's hand-over carried. Only from this
   * account's own device (the certificate's proved sender, never the hint). Recorded on the
   * hand-over this device waits for; the larger count of two sources stands (each hands every
   * group it holds).
   */
  async receiveHandoverGroups(
    sender: { userId: string },
    fields: Record<string, unknown> | null,
    tx: Tx,
  ): Promise<"applied" | "not-own" | "malformed"> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("handover.groups arrived with no account");
    // MUTATION: any sender — a contact sets how many groups this device waits for.
    if (sender.userId !== self) return "not-own";
    const groups = fields?.groups;
    if (typeof groups !== "number" || !Number.isSafeInteger(groups) || groups < 0) {
      return "malformed";
    }
    // How many parts its history-key package has; absent from an approver on an earlier build,
    // whose hand-over carries no package (its keys come one share at a time).
    const keyParts = fields?.key_parts;
    if (
      keyParts !== undefined &&
      (typeof keyParts !== "number" || !Number.isSafeInteger(keyParts) || keyParts < 0)
    ) {
      return "malformed";
    }
    await this.deps.handover.groupsHanded(self, groups, tx);
    await this.deps.handover.keyPartsSaid(self, keyParts === undefined ? null : keyParts, tx);
    return "applied";
  }

  /**
   * `handover.taken`: another device of this account took this device's ask up. Only from this
   * account's own device (the certificate's proved sender, never the hint). Recorded on the
   * restore open here, once: its profile row then waits for that device and never names it as
   * one to open (`AccountRestoreRepository`). With no restore open it is moot.
   */
  async receiveHandoverTaken(
    sender: { userId: string },
    tx: Tx,
  ): Promise<"applied" | "moot" | "not-own"> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("handover.taken arrived with no account");
    // MUTATION: any sender — a contact silences the arrival's "open your other device".
    if (sender.userId !== self) return "not-own";
    return (await noteRestoreAskTaken(tx, self, this.now())) ? "applied" : "moot";
  }

  /**
   * A row of this device's ask for the root to a sibling settled `sent`: the deposit is in that
   * sibling's mailbox. Recorded on the hand-over this device waits for (the notice's "waiting"),
   * in the settling transaction. Any other row: nothing.
   */
  async mailSent(mail: ClosedProfileMail, tx: Tx): Promise<void> {
    const self = this.deps.selfUserId();
    if (!self || mail.kind !== MAIL_KIND_PROFILE_WANT || mail.recipientUserId !== self) return;
    if (mail.idempotencyKey !== ownRootAskKey(self, mail.recipientDeviceId)) return;
    await this.deps.handover.askDeposited(self, mail.recipientDeviceId, this.now(), tx);
    // A restore's fact too: the profile row names the device it waits for. A
    // recovery's ask to a kept device has no hand-over row, so the restore is told here.
    tx.emit(GROUP_RESTORE_CHANGED);
  }

  /**
   * THIS DEVICE BECAME A MEMBER (or started as one) and may hold no root: ask for it now
   * (`ownerKeyMissing`: the escrow first, then a sibling) — never only when the own profile's
   * sync happens to reach "no key" (seen on a phone: the own sync was refused before
   * it opened anything, and a recovered device never restored its profile). A device that holds
   * its root does nothing. The outcome is said by `ownerKeyMissing`'s own lines.
   */
  restoreOwnRootIfMissing(why: string): void {
    this.deps.run(
      "profile.own_root_check",
      async () => {
        const self = this.deps.selfUserId();
        if (!self) return;
        const own = await this.deps.keys.getOwnFresh(self);
        if (own) {
          await this.retryEscrowOverMinted(self, own.epoch, why);
          return;
        }
        const outcome = await this.ownerKeyMissing(self);
        logger.info("profile.own_root_checked", { why, outcome });
      },
      err => logger.error("profile.own_root_check_failed", err, { why }),
    );
  }

  /**
   * THE WAY BACK FROM A MINTED ROOT. Two agreeing escrow reads that said none, stale or
   * malformed minted a root above the server's epoch and kept the opening key for its 30 days.
   * While the own row still says `profile-owner-key-lost` (nothing has been published at the
   * minted epoch: the person's own publish clears the state when it lands) the escrow is asked
   * again on this trigger — once per trigger, bounded by the key's own life. An open replaces the
   * minted root (`restoreFromEscrow`, over-minted). Every other outcome changes nothing.
   */
  private async retryEscrowOverMinted(self: string, ownEpoch: number, why: string): Promise<void> {
    if (this.ownerKeyChecks.has(self)) return;
    const [row] = await this.deps.db.getAllFresh<{ profile_state: string | null }>(
      `SELECT profile_state FROM users WHERE user_id = ?`,
      [self],
    );
    if (row?.profile_state !== PROFILE_OWNER_KEY_LOST) return;
    this.ownerKeyChecks.add(self);
    try {
      const escrow = await this.deps.escrow.open(self);
      logger.info("profile.escrow_retried_over_minted", { why, outcome: escrow.kind });
      if (escrow.kind === "opened") await this.restoreFromEscrow(self, escrow, ownEpoch);
    } finally {
      this.ownerKeyChecks.delete(self);
    }
  }

  /**
   * THE ROOT IS NOT ON THIS DEVICE. A device that joined by RECOVERY holds the escrow's
   * opening key: the escrow is opened first, because it needs nobody online.
   * Then the existing branches: if the account has another device it is asked (the want from an
   * own device is always answered with the keys); if it has none, the root exists nowhere and is
   * lost: a new epoch above the server's is minted, the row says `profile-owner-key-lost` with
   * the reason beside it, and the next publish — of a name and an avatar the person enters again,
   * carrying a fresh escrow — starts it.
   */
  async ownerKeyMissing(self: string): Promise<OwnerKeyOutcome> {
    if (this.ownerKeyChecks.has(self)) return "waiting";
    this.ownerKeyChecks.add(self);
    try {
      if (await this.deps.keys.getOwnFresh(self)) {
        // A root is held (a sibling's landed first): the escrow's opening key has no purpose.
        await this.settleEscrowKey("root-present");
        return "present";
      }
      // Each fact of the escrow its own; only a final cause, or no opening key, goes
      // on to the existing branches, with the cause carried to the lost state.
      let lostReason: EscrowFinalReason | "escrow-no-opening-key" = "escrow-no-opening-key";
      let updateApp = false;
      const escrow = await this.deps.escrow.open(self);
      switch (escrow.kind) {
        case "opened":
          // Stored here, or a root that landed meanwhile by another path: either way present.
          await this.restoreFromEscrow(self, escrow);
          return "present";
        case "escrow-fetch-failed":
          // Retryable: the trigger runs again. Never read as "none".
          return "waiting";
        case "escrow-unsupported-suite":
          // The opening key is KEPT (up to its 30 days) and the person is told
          // to update the app — never `lost`, which would discard a restorable profile.
          updateApp = true;
          await this.deps.markOwnState(self, PROFILE_ESCROW_UPDATE_APP, null);
          break;
        case "final":
          lostReason = escrow.reason;
          break;
        case "escrow-no-opening-key":
          break;
      }
      const siblings = await this.deps.directCrypto.devicesOf(self);
      if (siblings.length > 0) {
        for (const d of siblings) {
          await this.deps.db.runInTransaction(tx =>
            enqueueProfileMail(
              tx,
              this.deps.mail,
              {
                recipientUserId: self,
                recipientDeviceId: d.deviceId,
                intent: {
                  kind: MAIL_KIND_PROFILE_WANT,
                  ownerUserId: self,
                  tier: PROFILE_TIER_FULL,
                  epochHeld: 0,
                },
              },
              ownRootAskKey(self, d.deviceId),
            ),
          );
        }
        logger.info("profile.own_root_asked", { devices: siblings.length });
        return "waiting";
      }
      // The escrow waits for an app update and no sibling can answer: nothing is minted.
      if (updateApp) return "waiting";
      const read = await this.serverOwnState(self);
      if (read.kind === "unreadable") return await this.ownBlobUnreadable(self, read);
      this.ownBlobUnreadableSaid.delete(self);
      const server = read.kind === "read" ? read : null;
      const minted = await this.deps.db.runInTransaction(async tx => {
        // Another path (a sibling's bundle) may have landed the root meanwhile.
        if (await this.deps.keys.getOwn(self, tx)) return false;
        await this.deps.keys.saveOwn(
          {
            userId: self,
            epoch: (server?.epoch ?? 0) + 1,
            root: generateProfileRootKey(),
            version: server?.version ?? 0,
            dirty: false,
          },
          tx,
        );
        return true;
      });
      if (!minted) return "present";
      // A MINTED root does not end the opening key: two agreeing reads of a server
      // that lost or withheld the escrow are still the server's word. The key is kept for its 30
      // days; `settleOpeningKey` reads a root held under profile-owner-key-lost as no root, and
      // the person's own publish at the new epoch (which clears the state) ends it.
      await this.deps.markOwnState(self, PROFILE_OWNER_KEY_LOST, lostReason);
      logger.warn("profile.owner_key_lost", {
        serverEpoch: server?.epoch ?? null,
        reason: lostReason,
      });
      this.deps.emit(PROFILE_OWNER_KEY_LOST_EVENT, { userId: self, reason: lostReason });
      return "lost";
    } finally {
      this.ownerKeyChecks.delete(self);
    }
  }

  /**
   * Storing the restored root, in ONE transaction: the restored root becomes this device's (dirty: every device
   * that held it is gone or was revoked by the recovery, and the published blob's signer is no
   * longer in the roster), the own row's lost or update-the-app state is cleared, and a rotation
   * is queued — always, by the restore itself, never left to `OWN_ROSTER_LOST_DEVICE`, which a
   * device that has just joined may never see. After the commit the opening key is deleted (a
   * crash between the two repeats the restore, idempotently: the root is then held) and what
   * `receiveKeys` triggers when a root arrives runs: the keyring read, the own profile read,
   * the reconcile. A root that landed meanwhile by another path (a sibling's mail) wins: the
   * escrow's is then not stored, and the rotation is the other path's to decide. Returns whether
   * this restore stored the root.
   */
  private async restoreFromEscrow(
    self: string,
    r: { epoch: number; version: number; root: Uint8Array },
    overMintedEpoch: number | null = null,
  ): Promise<boolean> {
    const stored = await this.deps.db.runInTransaction(async tx => {
      const held = await this.deps.keys.getOwn(self, tx);
      if (held) {
        // Only the root minted over the lost epoch is replaced, and only while nothing was
        // published at it: the same minted epoch, still above the escrow's, the row still lost.
        if (overMintedEpoch === null || held.epoch !== overMintedEpoch || held.epoch <= r.epoch) {
          return false;
        }
        const state = await tx.get<{ profile_state: string | null }>(
          `SELECT profile_state FROM users WHERE user_id = ?`,
          [self],
        );
        if (state?.profile_state !== PROFILE_OWNER_KEY_LOST) return false;
        // A publish of this account still on its way (pending, in flight or parked) carries a
        // request sealed under the minted root, and is resent verbatim (`ProfilePublisher`):
        // replacing the root under it would publish at an epoch nobody holds. The
        // escrow's root waits for that publish to settle; the next look restores it then.
        // MUTATION: replaced all the same — the queued publish lands under a root that is gone.
        const publishing = await tx.get<{ n: number }>(
          `SELECT 1 AS n FROM outbox
            WHERE op = 'profile.publish' AND user_id = ?
              AND status IN ('PENDING', 'INFLIGHT', 'FAILED')
              AND (status <> 'FAILED' OR terminal = 0)
            LIMIT 1`,
          [self],
        );
        if (publishing) {
          logger.warn("profile.escrow_replace_waits", { reason: "PROFILE_PUBLISH_UNSETTLED" });
          return false;
        }
        logger.warn("profile.escrow_replaces_minted_root", {
          mintedEpoch: held.epoch,
          epoch: r.epoch,
        });
      }
      await this.deps.keys.saveOwn(
        { userId: self, epoch: r.epoch, root: r.root, version: r.version, dirty: true },
        tx,
      );
      const cleared = await tx.execute(
        `UPDATE users SET profile_state = NULL, profile_lost_reason = NULL
          WHERE user_id = ? AND profile_state IN (?, ?)`,
        [self, PROFILE_OWNER_KEY_LOST, PROFILE_ESCROW_UPDATE_APP],
      );
      if (cleared.rowsAffected > 0) tx.emit("users_changed", { userId: self });
      await this.regrantNewEpoch(tx, { userId: self, epoch: r.epoch });
      await this.deps.queueRotation(self, r.epoch, tx);
      tx.emit(OWN_HANDOVER_CHANGED);
      return true;
    });
    if (stored) {
      // What a root's arrival triggers follows from the commit — first, whatever the Keychain
      // does next.
      logger.info("profile.escrow_restored", { epoch: r.epoch });
      this.deps.profileSync.request([self], "grant-stored");
      this.deps.onRootArrived();
      this.requestReconcile("keys-received");
    } else {
      logger.info("profile.escrow_root_already_held", { epoch: r.epoch });
    }
    // Then the opening key goes (a root is held); a failure is said and the next start retries.
    await this.settleEscrowKey("restored");
    return stored;
  }

  /**
   * The escrow's opening key is settled (`ProfileEscrow.settleOpeningKey`): deleted once its
   * purpose ended. Never fails the caller: a Keychain that will not answer is said by name and
   * the next start (`goLive`) settles it again.
   */
  private async settleEscrowKey(why: string): Promise<void> {
    try {
      await this.deps.escrow.settleOpeningKey(why);
    } catch (err) {
      logger.error("profile.escrow_opening_key_settle_failed", err, { why });
    }
  }

  /**
   * The server's copy of this account's profile cannot be read: the pass ends by name. Nothing is
   * minted (the blob's epoch is unknown, so a root minted "above" it could be below it), and it is
   * never read as "no profile published". Said once per account and reason — the publisher asks
   * this on every build — and said again only after a pass read a readable blob or none.
   */
  private async ownBlobUnreadable(
    self: string,
    read: { reason: OwnBlobUnreadableReason; suite: number | null },
  ): Promise<OwnerKeyOutcome> {
    const updateApp = read.reason === "unsupported-suite";
    if (this.ownBlobUnreadableSaid.get(self) !== read.reason) {
      this.ownBlobUnreadableSaid.set(self, read.reason);
      logger.warn("profile.own_blob_unreadable", { reason: read.reason, suite: read.suite });
      await this.deps.markOwnState(
        self,
        updateApp ? PROFILE_ESCROW_UPDATE_APP : PROFILE_OWN_BLOB_UNREADABLE,
        read.reason,
      );
    }
    return updateApp ? "update-required" : "own-blob-unreadable";
  }

  /**
   * The epoch and version of the server's copy of this account's profile, from its blob header,
   * decoded under the reader rule the rest of the profile code uses (`ProfileSync.refused`): a
   * suite this build cannot read is "update the app"; a session suite, no suite or two that
   * disagree, and bytes that do not decode, are an unreadable blob by name — never a throw.
   */
  private async serverOwnState(self: string): Promise<ServerOwnState> {
    const { decodeProfileBlob, ProfileWireError } = await import("@/data/crypto/v2/profileWire");
    const { fromBase64 } = await import("@/data/crypto/utils/encoding");
    const answer = (await this.deps.rpc.invoke("profile.fetch", { user_ids: [self], have: {} })) as
      { profiles?: Array<Record<string, unknown>> } | undefined;
    const entry = answer?.profiles?.find(p => p.user_id === self);
    if (!entry || entry.status === "not_published") return { kind: "none" };
    if (entry.status !== "ok" || typeof entry.full_blob !== "string") {
      throw new Error(`profile.fetch of this account answered ${String(entry?.status)}`);
    }
    try {
      const header = decodeProfileBlob(fromBase64(entry.full_blob));
      return { kind: "read", epoch: header.epoch, version: header.version };
    } catch (err) {
      const refusal = suiteRefusalVerdict(err);
      if (refusal !== null) {
        switch (refusal.kind) {
          case "unsupported":
            return { kind: "unreadable", reason: "unsupported-suite", suite: refusal.suite };
          case "wrong-scope":
            return { kind: "unreadable", reason: "wrong-scope", suite: refusal.suite };
          case "missing":
          case "mismatch":
            return { kind: "unreadable", reason: refusal.kind, suite: null };
          default:
            return unhandledSuiteRefusal(refusal);
        }
      }
      if (err instanceof ProfileWireError) {
        return { kind: "unreadable", reason: "malformed", suite: null };
      }
      throw err;
    }
  }
}

/**
 * Whether a grant may go to this account WITHOUT the owner acting: an accepted,
 * current DM while the owner is not incognito (where presence already travels),
 * or an account the owner itself asked — that request was the act.
 */
export function eligibleUnasked(entry: AudienceEntry, ownerIncognito: boolean): boolean {
  if (entry.askedByOwner) return true;
  return entry.acceptedDirect && !ownerIncognito;
}

/**
 * Whether a relation's request or accept carries the owner's grant: what goes unasked, or the
 * automatic accept of a scan of the owner's own friend code (`ownCode`) to an accepted DM. One
 * act, one grant: the fact is never kept on the audience entry, so later wants and the unasked
 * pass are judged by `eligibleUnasked` alone, as for every friend under Ghost Trail.
 */
export function acceptGrantOwed(
  entry: AudienceEntry,
  ownerIncognito: boolean,
  ownCode: boolean,
): boolean {
  // MUTATION: `ownCode` alone — a blocked scanner, or no accepted DM, is handed the key.
  return eligibleUnasked(entry, ownerIncognito) || (ownCode && entry.acceptedDirect);
}

/**
 * Whether a co-member's WANT is answered now (a public
 * group's members sat on "Waiting for their profile" until each one spoke). It
 * is what goes unasked, plus a current co-member of a shared group with no block,
 * at the tier the table gives it (`card` in a public group). Only an answer:
 * nothing is mailed to a co-member who did not ask, so a large group costs one
 * grant per device that opens it, never one per pair of members. Ghost Trail
 * keeps it waiting, as it keeps the owner out of the member list.
 */
export function answersWant(entry: AudienceEntry, ownerIncognito: boolean): boolean {
  if (eligibleUnasked(entry, ownerIncognito)) return true;
  return entry.coMember && !entry.blocked && !ownerIncognito;
}

/**
 * Why a roster read failed in a way the next read answers the same, or null when it may answer
 * otherwise. `no-open-door` is the caller's own case (its door is watched).
 */
export function permanentRosterFailure(err: unknown): string | null {
  if (err instanceof NoSharedConversationError) return `keys-not-served:${err.reason}`;
  if (err instanceof PeerRosterUnverifiableError) return `roster-unverifiable:${err.verdict}`;
  // A served chain that yields no head is final only for a verdict the next read answers the
  // same: a key other than the one pinned, an account recorded as vanished, a link
  // the chain rule refused, two links of one version. Nothing published yet, a link dated ahead,
  // a chain behind the one held (a stale follower) may answer otherwise: unresolved, read again.
  // MUTATION: every refusal settled — a contact whose first roster is not yet published, or
  //   served by a lagging replica, is granted nothing until its held version moves.
  if (err instanceof ServedRosterRefusedError) {
    const v = err.verdict;
    if (v.anchor === "substituted" || v.anchor === "purged") {
      return `served-roster-refused:${v.anchor}`;
    }
    if (v.roster === "refused" || v.roster === "equivocation") {
      return `served-roster-refused:${v.roster}`;
    }
    return null;
  }
  if (err instanceof RpcError && err.code === "ACCOUNT_VANISHED") return "account-vanished";
  return null;
}
