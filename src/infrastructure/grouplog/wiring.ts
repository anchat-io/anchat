/**
 * The group log of one account, assembled: what the composition
 * root builds once this device SERVES the account (live, and listed on its roster), because
 * every part of the runtime acts for the account — the pair doors, the deposits, the rekey
 * duties, the token issuance (`log.issue` is a device-bound router op) — and a page's report
 * leaves duties that only the runtime can turn into work. A read without the runtime would
 * apply entries and drop the duties they leave (a rekey owed, a removal cut), and nothing
 * re-derives them: so the log is read only by this stack.
 *
 * - `buildGroupLogStack`: store → applier → builder → reader → writer → reach → member keys
 *   → index → runtime, over the ports the production adapters fill (`rosterClaims.ts`,
 *   `ownDevice.ts`, `groupKeys.ts`, `ownerKeys.ts`, `pairDoors.ts`) and the rpc transport.
 *   The writer's page reports go to the runtime (`afterReport`), its landed entries to the
 *   notices (`afterOwnEntry`) and, for an own create or accept, to the group index;
 *   a page that moved the owner key to one this account holds owes an index entry too.
 *   The owner keys are the held owner roots' (`StoredOwnerKeys`): no root action asks anything.
 * - `GroupLogWayBack`: the second moment of a recovery — the index read with the kept
 *   keys; a group the account owned comes back by the owner root its entry carries (the owner's
 *   own root entry), any other by the rejoin boxes opened and a rejoin asked through
 *   every door found; the keys deleted when every group is settled or after 30 days — never on
 *   an empty or unknown index, which is read again only when a co-member's
 *   re-announce arrives (`GroupLogRuntime.onRecoveryAnnounce`, `wayBackNews`).
 * - `GroupLogDuties`: the rhythm — a pass when the stack starts and once a day at a random time
 *   (the log of every live group, its slots and boxes, due draws), the index puts
 *   that are due, the token prefetch at its drawn time, the way back, the sweep of the doors a
 *   removal notice pinned; and the own roster read again when the review records a new head,
 *   with the draw a lost device makes due.
 */

import { randomBytes } from "@/data/crypto/core";
import {
  AccountIdentityLockedError,
  type AccountSigner,
} from "@/data/crypto/v2/accountIdentityStore";
import type { RuleContext } from "@/data/crypto/v2/groupRules";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { isInterruption } from "@/infrastructure/sync/suspension";
import { startupMark } from "@/infrastructure/startup/startupMark";
import type { AfterCommit } from "@/infrastructure/delivery/deliveryPorts";
import type { GlogWayBackStore } from "@/data/crypto/v2/secretStore";
import type { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { GroupLogApplier, type GroupLogApplyReport } from "./GroupLogApplier";
import { GroupLogBuilder } from "./GroupLogBuilder";
import { GroupLogIndex } from "./GroupLogIndex";
import { GroupLogMemberKeys } from "./GroupLogMemberKeys";
import { GroupLogReach, type GroupLogReachDeps } from "./GroupLogReach";
import { GroupLogReader } from "./GroupLogReader";
import {
  GroupLogRuntime,
  isRetryableFailure,
  nextDailyReadAt,
  type GroupLogRuntimeDeps,
} from "./GroupLogRuntime";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { provisionalKeyOf, type GroupLogFreshReader, type GroupLogStore } from "./GroupLogStore";
import { GroupLogWriter, type GroupLogFailure, type GroupLogOutboxPort } from "./GroupLogWriter";
import { readWayBackKeys, WAY_BACK_LIFE_MS, type GroupKeysSource } from "./groupKeys";
import { ownerRootAmong, StoredOwnerKeys } from "./ownerKeys";
import type { OwnRosterChain } from "./ownDevice";
import type { PairDoors } from "./pairDoors";
import type { DeviceSigner, KeysClaimRosterVerifier } from "./ports";
import { GlogRefusal, type GlogTokenSource, type GroupLogTransport } from "./transport";

export interface GroupLogStackDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> } & GroupLogFreshReader;
  store: GroupLogStore;
  outbox: GroupLogOutboxPort;
  transport: GroupLogTransport;
  tokens: GlogTokenSource;
  /** The account identity's signer: its secret unsealed at each signature. */
  identity: AccountSigner;
  selfUserId: string;
  claims: KeysClaimRosterVerifier;
  roster: OwnRosterChain;
  device: DeviceSigner;
  groupKeys: GroupKeysSource;
  peers: PairDoors;
  ruleContext: () => RuleContext;
  receiptKeys: () => Uint8Array[];
  /** The profile key this account's slot in one group carries, and what names it (`GroupLogReach`). */
  profile: (conv: string) => Promise<{ bytes: Uint8Array; stamp: string }>;
  /** A sibling device's signing key, for the account's own standing slot (`GroupLogReach`). */
  ownDeviceKey: GroupLogReachDeps["ownDeviceKey"];
  /** A co-member's profile key from its accepted slot. */
  onPeerProfile: (accountId: string, profile: Uint8Array, tx: Tx) => Promise<{ after: () => void }>;
  nowMs: () => number;
  random: () => number;
  /** Work run after `tx` commits, named by `label` (`makeAfterCommit`). */
  afterCommit: AfterCommit;
  /** This device's own seal: a sibling's secret is kept under it until followed. */
  ownSeal: GroupLogRuntimeDeps["ownSeal"];
  /** Where a page marks the sender-key rotation it owes, in the page's transaction. */
  senderKeys: Pick<SenderKeyRepository, "markRotationOwed">;
  /**
   * Members became ACCEPTED at a page this device applied: own messages sealed between their
   * invite and their accept are owed to them (the bounded re-address).
   */
  readdress: (conversationId: string, joined: string[]) => Promise<void>;
  /** An invitation kept untold was judged real: told now (`GroupLogRuntimeDeps.tellInvitation`). */
  tellInvitation: (conversationId: string, inviterUserId: string) => Promise<void>;
  /** A job of the stack: run beside, ended and awaited by its shutdown (`lifetime.run`). */
  run: (label: string, work: () => Promise<unknown>) => void;
  /**
   * A timer of the stack (`lifetime.after`): it never fires once the stack closes. Answers how
   * to cancel it. The runtime's awaiting-door follow-ups run on it.
   */
  after: (ms: number, fn: () => void) => () => void;
  /** A change refused for good or parked, after its row was marked (`GroupLogWriter.onFailed`). */
  onFailed: (failure: GroupLogFailure) => void;
  /** A co-member's re-announce arrived: the way back reads again (`GroupLogDuties.wayBackNews`). */
  onWayBackNews?: () => void;
}

export interface GroupLogStack {
  applier: GroupLogApplier;
  builder: GroupLogBuilder;
  reader: GroupLogReader;
  writer: GroupLogWriter;
  reach: GroupLogReach;
  memberKeys: GroupLogMemberKeys;
  index: GroupLogIndex;
  runtime: GroupLogRuntime;
}

export function buildGroupLogStack(d: GroupLogStackDeps): GroupLogStack {
  const applier = new GroupLogApplier({
    store: d.store,
    selfUserId: d.selfUserId,
    selfAccountPublicKey: d.identity.publicKey,
    receiptKeys: d.receiptKeys,
    ruleContext: d.ruleContext,
    claims: d.claims,
    nowMs: d.nowMs,
    senderKeys: d.senderKeys,
    // A record that is not verified rebuilds nothing: only the verified key.
    ownRejoinKey: () => {
      const a = d.groupKeys.current();
      return a.kind === "held" ? a.rejoin : null;
    },
  });
  const owner = new StoredOwnerKeys(d.store);
  const builder = new GroupLogBuilder({
    store: d.store,
    selfUserId: d.selfUserId,
    identity: d.identity,
    roster: d.roster,
    device: d.device,
    rejoinKey: d.groupKeys,
    owner,
    ruleContext: d.ruleContext,
    nowMs: d.nowMs,
  });
  const reader = new GroupLogReader({
    db: d.db,
    store: d.store,
    applier,
    transport: d.transport,
    tokens: d.tokens,
  });
  const index = new GroupLogIndex({
    store: d.store,
    transport: d.transport,
    keys: () => d.groupKeys.index(),
    nowMs: d.nowMs,
    random: d.random,
  });
  const reach = new GroupLogReach({
    db: d.db,
    store: d.store,
    transport: d.transport,
    tokens: d.tokens,
    peers: d.peers,
    roster: d.roster,
    device: d.device,
    identity: d.identity,
    selfUserId: d.selfUserId,
    receiptKeys: d.receiptKeys,
    profile: d.profile,
    onPeerProfile: d.onPeerProfile,
    ownDeviceKey: d.ownDeviceKey,
    nowMs: d.nowMs,
  });
  const memberKeys = new GroupLogMemberKeys({
    store: d.store,
    outbox: d.outbox,
    peers: d.peers,
    roster: d.roster,
    selfUserId: d.selfUserId,
    deviceId: d.device.deviceId,
    nowMs: d.nowMs,
    random: d.random,
  });
  const runtime = new GroupLogRuntime({
    db: d.db,
    store: d.store,
    outbox: d.outbox,
    applier,
    reader,
    reach,
    memberKeys,
    peers: d.peers,
    transport: d.transport,
    tokens: d.tokens,
    claims: d.claims,
    roster: d.roster,
    device: d.device,
    rejoinKey: d.groupKeys,
    identity: d.identity,
    selfUserId: d.selfUserId,
    nowMs: d.nowMs,
    random: d.random,
    afterCommit: d.afterCommit,
    ownSeal: d.ownSeal,
    run: d.run,
    // MUTATION: absent — a raw setTimeout, which only `runtime.stop()` ends.
    setTimer: (fn, ms) => d.after(ms, fn),
    clearTimer: cancel => (cancel as () => void)(),
    readdress: d.readdress,
    tellInvitation: d.tellInvitation,
    onWayBackNews: d.onWayBackNews,
    // Whichever path read the owner-key move: the entry carrying the root goes at once.
    onOwnerKeyChanged: async conv => {
      if (await queueIndexForOwnerKey(d, index, conv)) await index.runDue(d.db);
    },
  });
  const writer = new GroupLogWriter({
    db: d.db,
    store: d.store,
    outbox: d.outbox,
    applier,
    builder,
    reader,
    transport: d.transport,
    tokens: d.tokens,
    nowMs: d.nowMs,
    owner,
    onReport: (conv: string, r: GroupLogApplyReport) =>
      d.run("glog.after_report", async () => {
        // The owner-key move's index entry is the runtime's (`onOwnerKeyChanged`), for every path.
        await runtime.afterReport(conv, r);
      }),
    onFailed: d.onFailed,
    onLanded: (conv, landed) =>
      d.run("glog.after_own_entry", async () => {
        await runtime.afterOwnEntry(conv, landed.rev, landed.entryHash, landed.receipt);
        // An owned group's entry is put at once; offline, it
        // stays due and the next pass (the start, the daily pass, a Forget's flush) puts it.
        if ((await queueIndexForOwnJoin(d, index, conv, landed.rev)) === "now") {
          await index.runDue(d.db);
        }
      }),
  });
  return { applier, builder, reader, writer, reach, memberKeys, index, runtime };
}

/**
 * On create and accept the account's group index owes an entry. Read from the entry the
 * log recorded for the landed rev: this account's own `genesis` or `accept`. A group this
 * account CREATED is owed at once ("now": the server already
 * sees the creator at the create, and an owner lost within the delay lost its group and its
 * owner root for good); an accept after its own U(0, 6 h) delay ("delayed"). A rejoin names a
 * log the index already lists (it was put at the accept).
 */
async function queueIndexForOwnJoin(
  d: Pick<GroupLogStackDeps, "db" | "store" | "selfUserId">,
  index: GroupLogIndex,
  conv: string,
  rev: number,
): Promise<"now" | "delayed" | null> {
  return d.db.runInTransaction(async tx => {
    const s = await d.store.load(conv, tx);
    if (!s) return null;
    const e = (await d.store.entries(conv, tx)).find(x => x.rev === rev);
    if (!e || e.verdict !== "applied" || e.authorUserId !== d.selfUserId) return null;
    if (e.linkKind !== "genesis" && e.linkKind !== "accept") return null;
    // MUTATION: the create delayed like an accept — an owner who forgets its phone within six
    // hours of the create comes back without its group.
    const now = e.linkKind === "genesis";
    if (!(await index.queue(s.logId, tx, { now }))) return null;
    return now ? "now" : "delayed";
  });
}

/**
 * The log's owner key moved to one this account holds a root for (a rotation, a
 * transfer to it, the owner's rejoin), so the index owes an entry carrying that root (its
 * old entry, if any, carries a superseded one) — AT ONCE (owned
 * groups are indexed immediately; an owner lost within a delay lost its root for good). Put
 * once per account: by the primary device, which reads the root it holds when the put goes.
 * True when an entry is owed now.
 */
async function queueIndexForOwnerKey(
  d: Pick<GroupLogStackDeps, "db" | "store" | "selfUserId" | "roster">,
  index: GroupLogIndex,
  conv: string,
): Promise<boolean> {
  if (!d.roster.isPrimary()) return false;
  return d.db.runInTransaction(async tx => {
    const s = await d.store.load(conv, tx);
    if (!s?.head || !s.ownerPub || s.state !== "live") return false;
    const me = s.head.link.members.find(m => m.userId === d.selfUserId);
    if (!me || me.role !== "OWNER") return false;
    // MUTATION: delayed like an accept — a transfer's new owner lost within 6 h loses the root.
    return index.queue(s.logId, tx, { now: true });
  });
}

// ── the group index's prune ──────────────────────────────────────────

/**
 * What a log an index entry names answers now, for the prune: `unknown` (never created, or
 * dropped after its 30 days) and `gone` (deleted or moved) may be pruned; a live log answers
 * "member" and is never pruned, whatever this device holds of it.
 */
export async function probeIndexedLog(
  d: { transport: Pick<GroupLogTransport, "read">; tokens: GlogTokenSource },
  logId: Uint8Array,
): Promise<"member" | "unknown" | "gone"> {
  try {
    const ans = await d.transport.read({
      logId,
      sinceRev: 0,
      readToken: await d.tokens.readToken(),
    });
    return ans.state === "live" ? "member" : "gone";
  } catch (err) {
    if (err instanceof GlogRefusal && err.code === "GLOG_UNKNOWN") return "unknown";
    if (err instanceof GlogRefusal && err.code === "GLOG_GONE") return "gone";
    throw err;
  }
}

// ── the way back (the second moment) ──────────────────────────────────

/**
 * - `none`: this device holds no way-back keys (no recovery here, or it ended);
 * - `settled`: every group the index named is settled, the keys deleted;
 * - `waiting`: some named group is not settled yet (read again on the daily pass);
 * - `awaiting`: the index answered EMPTY or UNKNOWN — never settled (an owner lost within its
 *   entry's delay is not a settled way back): the keys stay for their 30 days and the
 *   index is read again only when something new arrives (a co-member's re-announce), never on a
 *   daily loop;
 * - `expired`: 30 days passed, the keys deleted (`GROUP_UNRECOVERABLE`).
 */
export type WayBackOutcome = "none" | "settled" | "waiting" | "awaiting" | "expired";

export class GroupLogWayBack {
  constructor(
    private readonly deps: {
      db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> } & GroupLogFreshReader;
      store: GroupLogStore;
      keys: GlogWayBackStore;
      stack: Pick<GroupLogStack, "index" | "reach" | "runtime" | "applier" | "reader">;
      transport: Pick<GroupLogTransport, "read">;
      tokens: GlogTokenSource;
      peers: Pick<PairDoors, "isBlocked">;
      selfUserId: string;
      nowMs: () => number;
    },
  ) {}

  /** What a log answers now, for the prune: a live log is never pruned during the way back. */
  private probe(logId: Uint8Array): Promise<"member" | "unknown" | "gone"> {
    return probeIndexedLog(this.deps, logId);
  }

  async run(): Promise<WayBackOutcome> {
    const keys = await readWayBackKeys(this.deps.keys);
    const st = this.deps.store;
    if (!keys) {
      // Said once, so a restore cover waiting on the index read is answered rather than left.
      await this.deps.db.runInTransaction(async tx => {
        if (!(await st.wayBackRead(tx)))
          await st.putWayBackRead(
            { answer: "none", entries: 0, error: null, atMs: this.deps.nowMs() },
            tx,
          );
      });
      return "none";
    }
    try {
      if (this.deps.nowMs() - keys.sinceMs > WAY_BACK_LIFE_MS) {
        await this.deps.keys.remove();
        logger.warn("glog.way_back_unrecoverable", { reason: "GROUP_UNRECOVERABLE" });
        return "expired";
      }
      // An empty or unknown index was read already and nothing new arrived since: not read
      // again (no daily loop) — a re-announce rearms it.
      const last = await this.deps.db.runInTransaction(tx => st.wayBackRead(tx));
      if (last && (last.answer === "empty" || last.answer === "unknown") && !last.rearm) {
        return "awaiting";
      }
      let answered: Awaited<ReturnType<GroupLogIndex["readAnswered"]>>;
      try {
        // A full index refuses the rejoin's own put: pruned first, while `index_sign` is
        // held. Never an entry for a live log: during the way back "no wrap" is every group.
        await this.deps.stack.index.prune(
          keys.indexSign,
          keys.indexKem,
          logId => this.probe(logId),
          { wayBack: true, notMember: () => false, onlyWhenFull: true },
        );
        answered = await this.deps.stack.index.readAnswered(keys.indexSign, keys.indexKem);
      } catch (err) {
        // Only a failure the next try will not cure ends the cover: offline, a
        // timeout, the gateway starting leave the step waiting.
        if (!isRetryableFailure(err)) {
          await this.deps.db.runInTransaction(tx =>
            st.putWayBackRead(
              { answer: "failed", entries: 0, error: errorName(err), atMs: this.deps.nowMs() },
              tx,
            ),
          );
        }
        throw err;
      }
      const listed = answered.listed;
      await this.deps.db.runInTransaction(tx =>
        st.putWayBackRead(
          {
            answer: answered.answer,
            entries: listed.length,
            error: null,
            atMs: this.deps.nowMs(),
          },
          tx,
        ),
      );
      if (answered.answer !== "entries") {
        // MUTATION: settled on an empty read — the keys go, and the group a co-member announces
        // later is the only way left (the R keys deleted on the empty index).
        logger.info("glog.way_back_index_empty", { answer: answered.answer });
        return "awaiting";
      }
      let unsettled = 0;
      for (const entry of listed) {
        try {
          if (await this.settleOne(entry, keys)) continue;
        } catch (err) {
          // One log's failure is recorded by name; the others are read all the same. A
          // transient one keeps the row reading (with its error), not failed.
          // A locked device (the rejoin is the account's signature) is
          // not a failure either: the log keeps reading, and the next pass signs it.
          const waits = isRetryableFailure(err) || err instanceof AccountIdentityLockedError;
          await this.deps.db.runInTransaction(tx =>
            st.putWayBackLog(
              entry.logId,
              entry.conversationId,
              "index",
              waits ? "reading" : "failed",
              errorName(err),
              this.deps.nowMs(),
              tx,
            ),
          );
          logger.warn("glog.way_back_log_failed", { error: errorName(err) });
        }
        unsettled++;
      }
      if (unsettled === 0) {
        await this.deps.keys.remove();
        logger.info("glog.way_back_settled", { groups: listed.length });
        return "settled";
      }
      return "waiting";
    } finally {
      keys.indexKem.x25519Secret.fill(0);
      keys.indexKem.mlkemSeed.fill(0);
      keys.indexSign.seed.fill(0);
      keys.rejoinKem.x25519Secret.fill(0);
      keys.rejoinKem.mlkemSeed.fill(0);
    }
  }

  /**
   * One group the index names: followed if this device does not follow it, its owner roots
   * held, its log read (recorded `read`), then the owner's own rejoin or the rejoin boxes. True
   * when the group is settled here.
   */
  private async settleOne(
    entry: { logId: Uint8Array; conversationId: string; ownerRoots: Uint8Array[] },
    keys: NonNullable<Awaited<ReturnType<typeof readWayBackKeys>>>,
  ): Promise<boolean> {
    const st = this.deps.store;
    const { logId, conversationId: named, ownerRoots } = entry;
    await this.deps.db.runInTransaction(tx =>
      st.putWayBackLog(logId, named, "index", "reading", null, this.deps.nowMs(), tx),
    );
    let conv = await this.deps.db.runInTransaction(async tx => {
      // The index entry, sealed to this account's own R, says which conversation the log is.
      // A PROVISIONAL holder of that id that is another log (a re-announce's
      // claim) goes back to its own key; a provisional follow of THIS log (under its own key or a
      // claimed id) is re-keyed to the entry's id and is no longer provisional.
      // MUTATION: the announcer's claim wins over the index entry — the real group never returns.
      const there = await st.load(named, tx);
      if (there && !constantTimeEqual(there.logId, logId) && (await st.isProvisional(named, tx))) {
        await st.moveProvisional(named, provisionalKeyOf(there.logId), tx);
        logger.warn("glog.provisional_evicted_by_index", {});
      }
      const held = await st.conversationOfLog(logId, tx);
      if (held && held !== named && (await st.isProvisional(held, tx))) {
        if (await st.rekeyConversation(held, named, tx)) {
          logger.warn("glog.provisional_rekeyed_by_index", {});
        }
        return st.conversationOfLog(logId, tx);
      }
      if (held === named) await st.rekeyConversation(held, named, tx);
      return held;
    });
    if (conv !== null && conv !== named) {
      // The entry's id holds a log this device has proven under it: the conflict is named and
      // the group stays unsettled (the keys are kept), never settled as "not live".
      await this.deps.db.runInTransaction(tx =>
        st.putWayBackLog(
          logId,
          named,
          "index",
          "failed",
          "GROUP_CONVERSATION_HELD",
          this.deps.nowMs(),
          tx,
        ),
      );
      return false;
    }
    if (!conv) {
      const followed = await this.deps.stack.runtime.followAfterLoss(logId, named);
      if (followed === "not-live") {
        // The server says the log is deleted or moved: nothing to settle, said by name.
        await this.deps.db.runInTransaction(tx =>
          st.putWayBackLog(logId, named, "index", "read", "GLOG_NOT_LIVE", this.deps.nowMs(), tx),
        );
        return true;
      }
      if (followed === "refused") {
        // A fact about this device's state, never "the group is gone": unsettled, the keys kept.
        // MUTATION: settled as not live — a squatted id makes the way back delete the R keys.
        await this.deps.db.runInTransaction(tx =>
          st.putWayBackLog(
            logId,
            named,
            "index",
            "failed",
            "GROUP_FOLLOW_REFUSED",
            this.deps.nowMs(),
            tx,
          ),
        );
        return false;
      }
      conv = named;
    }
    // A group the account owned: its owner roots come back from the index, held
    // before the read so the newest `owner_wrap` opens under the one the log names.
    const target = conv;
    if (ownerRoots.length > 0) {
      await this.deps.db.runInTransaction(async tx => {
        for (const root of ownerRoots) await st.putOwnerRoot(target, root, tx);
      });
    }
    // The tail it reads is what its rejoin request binds, unreadable as the entries are.
    await this.deps.stack.reader.catchUp(target);
    await this.deps.db.runInTransaction(tx =>
      st.putWayBackLog(logId, target, "index", "read", null, this.deps.nowMs(), tx),
    );
    const held = ownerRoots.length > 0 ? await st.load(target, this.deps.db) : null;
    const owner = !!held?.ownerPub && !!ownerRootAmong(ownerRoots, logId, held.ownerPub);
    if (owner) {
      // The owner's own root entry: its rejoin and a fresh owner key.
      return (await this.deps.stack.runtime.queueOwnerRejoin(target)) === "current";
    }
    const s = await st.load(target, this.deps.db);
    if (s && s.state !== "live") return true;
    if (s && s.head && s.mode !== "awaiting") return true;
    const boxes = await this.deps.stack.reach.openRejoinBoxes(
      logId,
      this.deps.selfUserId,
      {
        form: "hybrid",
        x25519Secret: keys.rejoinKem.x25519Secret,
        mlkemSeed: keys.rejoinKem.mlkemSeed,
      },
      account => this.deps.db.runInTransaction(tx => this.deps.peers.isBlocked(account, tx)),
    );
    if (boxes.length > 0) {
      await this.deps.stack.runtime.requestRejoin(
        target,
        boxes.map(b => ({ userId: b.adminAccountId, viaDoor: b.door })),
      );
    }
    return false;
  }
}

/** An error's name for a recorded fact: its class name, or its message for a plain Error. */
function errorName(err: unknown): string {
  if (err instanceof Error) return err.name && err.name !== "Error" ? err.name : err.message;
  return String(err);
}

// ── the rhythm ──────────────────────────────────────────────────────────────

export interface GroupLogDutiesDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  store: GroupLogStore;
  stack: GroupLogStack;
  wallet: { prefetchDue(): Promise<{ nextAtMs: number }> };
  wayBack: GroupLogWayBack;
  peers: Pick<PairDoors, "dropPinnedNoticeDoors">;
  /**
   * A member whose vanish this device verified has its removal queued again (an admin
   * device), and one the server says vanished, unproved, is asked through its door
   * (`vanishedMembersPass`).
   */
  vanishedMembers: { pass(): Promise<unknown> };
  roster: OwnRosterChain;
  /** This device (never owed a hand-over by itself). */
  selfDeviceId: string;
  /**
   * Whether the own device `deviceId` serves the account: its own `door-pool` record has been
   * laid here. A device writes it only after its mailbox is registered (the serving order in
   * CompositionRoot), so an own-door deposit to it can be sealed from then on.
   */
  ownDeviceServes: (deviceId: string, tx: Tx) => Promise<boolean>;
  /** This account (the head it records its own roster under). */
  selfUserId: string;
  /**
   * The profile part of the hand-over to a device handed its groups, in the same transaction
   * (`ProfileDistribution.queueHandoverRoot`): the account's root mail, queued FIRST (its
   * arrival reads the own-device keyring, which holds the contacts' keys), and then — through
   * what it answers — the count of groups handed (`handover.groups`, what the new device
   * completes against). Null when this device holds no root: the transaction rolls back and
   * the device stays owed.
   */
  handOverProfile: (deviceId: string, tx: Tx) => Promise<OwnHandoverGroups | null>;
  /**
   * The account's history keys for that device, in the same transaction, after the root mail
   * and before the groups' secrets (`queueArchiveKeyPackage`): one row per part, keyed under
   * the hand-over's prefix. Returns how many parts were queued (0 included).
   */
  handOverArchiveKeys: (deviceId: string, prefix: string, tx: Tx) => Promise<number>;
  nowMs: () => number;
  random: () => number;
  /** Timers (tests pass a fake). */
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
  run: (label: string, work: () => Promise<unknown>) => void;
}

/**
 * The rest of an own device's hand-over once its root mail is queued: the count of groups
 * handed, in the same transaction (`ProfileDistribution.queueHandoverRoot`).
 */
export interface OwnHandoverGroups {
  /** The outbox key prefix of this one hand-over's rows (`ownHandoverKeyPrefix`). */
  prefix: string;
  /** The count of groups handed, with how many parts the history-key package has. */
  groupsHanded(groups: number, keyParts: number): Promise<void>;
}

/**
 * A device added to the account is polled for, with this backoff, for at most
 * `SIBLING_POLL_WINDOW_MS` after it was noted (≈ the approval); after that, the facts that run
 * the hand-over anyway (a head recorded, its doors laid, the start, the daily pass) do.
 */
export const SIBLING_POLL_FIRST_MS = 5_000;
export const SIBLING_POLL_MAX_MS = 5 * 60_000;
export const SIBLING_POLL_WINDOW_MS = 30 * 60_000;

/** What one group's log read answered (`GroupLogRuntime.dailyRead`). */
type DailyRead = Awaited<ReturnType<GroupLogRuntime["dailyRead"]>>;

export class GroupLogDuties {
  private dailyTimer: unknown = null;
  private prefetchTimer: unknown = null;
  private siblingTimer: unknown = null;
  /**
   * Each owed device's next wait. Kept for the process and never reset by a pass that handed
   * the device: its refusal arrives after that pass, and starting over there would poll a device
   * that cannot take its mail yet every 5 s for the whole window.
   */
  private readonly siblingDelayMs = new Map<string, number>();
  private siblingScheduling = false;
  private stopped = false;

  constructor(private readonly deps: GroupLogDutiesDeps) {}

  /**
   * The start: every group this device knows it is behind on read at once (its listed senders'
   * messages wait for that read), then the start's pass over every live group (`daily`).
   * Nothing of it is skipped by time and nothing rests between groups: each read goes as soon
   * as the one before it was answered, and a server that says "slow down" is waited out by the
   * group it limited alone.
   * MUTATION: the behind groups read in the pass's order — a group whose notice was cut off
   *   holds its messages until every group before it was read.
   */
  start(): void {
    this.deps.run("glog.daily", async () => {
      const read = await this.readBehind().catch((err: unknown) => {
        // The list of the groups known to be behind could not be read: the pass below reads
        // every live group all the same and arms the next day's. Said by name.
        // MUTATION: thrown — no group is read at this start and no daily pass is ever armed.
        logger.warn("glog.read_behind_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return new Map<string, DailyRead>();
      });
      startupMark("glog_read_behind");
      await this.daily("start", read);
      startupMark("glog_checked");
    });
    this.deps.run("glog.prefetch", () => this.prefetch());
    this.deps.run("glog.sibling_handover", () => this.handOverToNewSiblings("start"));
  }

  /**
   * Every live group this device knows it is behind on (`GroupLogStore.behindConversations`),
   * its log read now, in id order. Answers what each read answered, so the pass that follows
   * does not read those groups again.
   */
  private async readBehind(): Promise<Map<string, DailyRead>> {
    const read = new Map<string, DailyRead>();
    const behind = await this.deps.db.runInTransaction(tx =>
      this.deps.store.behindConversations(tx),
    );
    for (const conv of behind) {
      if (this.stopped) break;
      const got = await this.readGroup(conv, "start");
      if (got !== null) read.set(conv, got);
      logger.info("glog.read_behind", {
        conversation_id: conv,
        outcome: got === null ? "failed" : typeof got === "string" ? got : "read",
      });
    }
    return read;
  }

  /** One group's log read (`GroupLogRuntime.dailyRead`); a failure said by name, null. */
  private async readGroup(conv: string, cause: string): Promise<DailyRead | null> {
    try {
      const got = await this.deps.stack.runtime.dailyRead(conv, cause);
      // A group whose own create is still queued has no log to read yet — an
      // expected state, said by its own name at info, never the WARN below.
      if (got === "not-ready") logger.info("glog.daily_group_not_ready", { conversation_id: conv });
      return got;
    } catch (err) {
      this.groupFailed(conv, err);
      return null;
    }
  }

  /** One group's failure is said by name; the others are read all the same. */
  private groupFailed(conv: string, err: unknown): void {
    // A read the app's suspension cut off is said at info: the next pass reads it.
    if (isInterruption(err)) {
      logger.info("glog.daily_group_failed", { conversation_id: conv, interrupted: true });
      return;
    }
    logger.warn("glog.daily_group_failed", {
      conversation_id: conv,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.dailyTimer !== null) this.deps.clearTimer(this.dailyTimer);
    if (this.prefetchTimer !== null) this.deps.clearTimer(this.prefetchTimer);
    if (this.siblingTimer !== null) this.deps.clearTimer(this.siblingTimer);
    this.dailyTimer = this.prefetchTimer = this.siblingTimer = null;
  }

  /**
   * A device owed the hand-over is tried again after the backoff (5 s, doubling, at most 5 min),
   * while it was noted within the last 30 minutes. Run after every pass that leaves a
   * device owed, and when a refusal puts the debt back (`OWN_SIBLING_REOWED`): a refusal is
   * never answered at once, or a device that cannot take its mail yet is sent it in a loop.
   * One timer at most; the backoff starts over once nothing is owed.
   */
  async scheduleSiblingRetry(): Promise<void> {
    // Taken before the read: two calls close together set one timer, not two.
    if (this.stopped || this.siblingTimer !== null || this.siblingScheduling) return;
    this.siblingScheduling = true;
    try {
      await this.scheduleSiblingRetryNow();
    } finally {
      this.siblingScheduling = false;
    }
  }

  private async scheduleSiblingRetryNow(): Promise<void> {
    const since = this.deps.nowMs() - SIBLING_POLL_WINDOW_MS;
    const noted = await this.deps.db.runInTransaction(tx =>
      this.deps.store.owedSiblingsNotedSince(since, tx),
    );
    // Only what this device pays now is polled for: a device it admitted (or, on the primary,
    // one nobody's approval added); the primary's turn for another's comes after the window.
    const owed = this.payable(noted, new Set(noted));
    // MUTATION: scheduled whatever was noted when — a device that never serves is polled for ever.
    if (owed.length === 0 || this.stopped) return;
    let delay = SIBLING_POLL_MAX_MS;
    for (const id of owed) {
      const next = this.siblingDelayMs.get(id) ?? SIBLING_POLL_FIRST_MS;
      delay = Math.min(delay, next);
      // MUTATION: not doubled — the device is asked every 5 s for half an hour.
      this.siblingDelayMs.set(id, Math.min(SIBLING_POLL_MAX_MS, next * 2));
    }
    logger.info("glog.sibling_retry_scheduled", { devices: owed.length, delay_ms: delay });
    this.siblingTimer = this.deps.setTimer(() => {
      this.siblingTimer = null;
      this.deps.run("glog.sibling_handover", () => this.handOverToNewSiblings("retry"));
    }, delay);
  }

  /**
   * An own device asked for the account's root (`profile.want` from a sibling). True when the
   * hand-over still owes that device (this is the primary and its debt is `owed`): the hand-over
   * carries the root, and it is tried now. False otherwise: a device already handed is never
   * handed again on an ask, and the caller answers with the root mail alone.
   */
  async onSiblingAsked(deviceId: string): Promise<boolean> {
    const { owed } = await this.owedToPay();
    // MUTATION: re-owed on every ask — the groups' secrets go twice.
    if (!owed.includes(deviceId)) return false;
    logger.info("glog.sibling_asked", { owed: true });
    await this.handOverToNewSiblings("asked");
    return true;
  }

  /**
   * Every live group's log, then every group's slots, boxes and due draws; the index; the way
   * back; the sweep. `read`: the groups already read by this pass's caller (`readBehind`).
   *
   * Every log is read before the slots and boxes of any: what members, removals and keys a
   * group holds is in before the heavier half begins. `start`: a group's slots and boxes are
   * looked at only where something may be new (`GroupLogRuntime.dailyLook`); `daily` (the
   * once-a-day pass of an app that stays running) looks at every group's.
   * MUTATION: one group read and looked at before the next is read — the last group's removal
   *   waits behind every other group's slots and boxes.
   */
  async daily(
    cause: "start" | "daily" = "daily",
    read: Map<string, DailyRead> = new Map(),
  ): Promise<void> {
    try {
      const convs = await this.deps.db.runInTransaction(tx =>
        this.deps.store.liveConversations(tx),
      );
      for (const conv of convs) {
        if (this.stopped) return;
        if (read.has(conv)) continue;
        const got = await this.readGroup(conv, cause);
        if (got !== null) read.set(conv, got);
      }
      for (const conv of convs) {
        if (this.stopped) return;
        const got = read.get(conv);
        // Not read (a failure said above), not ready, ended, or waiting for the server's time
        // (whose wait runs the look after its read).
        if (got === undefined || typeof got === "string") continue;
        try {
          await this.deps.stack.runtime.dailyLook(conv, got, cause);
        } catch (err) {
          this.groupFailed(conv, err);
        }
      }
      for (const [step, work] of [
        // A sibling's secret kept from a follow a restart cut short is followed now.
        ["sibling_follows", () => this.deps.stack.runtime.followKeptSiblings()],
        // A log never opened, owed its judgement and its one ask (migration 0327).
        ["secret_wants", () => this.deps.stack.runtime.secretWantsOwed()],
        ["invitations", () => this.deps.stack.runtime.dailyInvitations()],
        ["index", () => this.deps.stack.index.runDue(this.deps.db)],
        ["way_back", () => this.deps.wayBack.run()],
        // The re-announces owed to co-members back from a recovery, and the ones this
        // device took that are still pending — each tried again until done or 30 days.
        ["recovery_announce", () => this.deps.stack.runtime.announceOwed()],
        ["announces_in", () => this.deps.stack.runtime.retryAnnounces()],
        ["pinned_doors", () => this.deps.peers.dropPinnedNoticeDoors()],
        // MUTATION: not run — a vanish verified before this build leaves the account in the head.
        ["vanished_members", () => this.deps.vanishedMembers.pass()],
        ["sibling_handover", () => this.handOverToNewSiblings("daily")],
      ] as const) {
        if (this.stopped) return;
        try {
          await work();
        } catch (err) {
          if (isInterruption(err)) {
            logger.info("glog.daily_step_failed", { step, interrupted: true });
            continue;
          }
          logger.warn("glog.daily_step_failed", {
            step,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      if (!this.stopped) {
        const at = nextDailyReadAt(this.deps.nowMs(), this.deps.random);
        this.dailyTimer = this.deps.setTimer(
          () => this.deps.run("glog.daily", () => this.daily("daily")),
          Math.max(0, at - this.deps.nowMs()),
        );
      }
    }
  }

  /**
   * Something new arrived for the way back (a co-member's re-announce): it runs now,
   * reading its index again (an empty read is otherwise never read again).
   */
  wayBackNews(): void {
    if (this.stopped) return;
    this.deps.run("glog.way_back", () => this.deps.wayBack.run());
  }

  /** Tomorrow's tokens at the drawn time; asked again then (or at the next day's start). */
  async prefetch(): Promise<void> {
    let next = this.deps.nowMs() + 3_600_000;
    try {
      next = (await this.deps.wallet.prefetchDue()).nextAtMs;
    } finally {
      if (!this.stopped) {
        this.prefetchTimer = this.deps.setTimer(
          () => this.deps.run("glog.prefetch", () => this.prefetch()),
          // A failed issuance is asked again within the hour, not at once.
          Math.max(60_000, next - this.deps.nowMs()),
        );
      }
    }
  }

  /**
   * The review recorded a new head of this account's roster: the chain is read again; a head
   * that lists fewer devices makes a draw due in every group, its drawer the device that
   * co-signed the revoking link, or for a recovery the recovering device, now the primary.
   */
  async onOwnRosterRecorded(lostDevice: boolean): Promise<void> {
    await this.deps.roster.refresh();
    // A device the new head lists is owed the account's groups.
    await this.handOverToNewSiblings("roster");
    if (!lostDevice) return;
    const head = this.deps.roster.headLink();
    const auth = head.authorization;
    const cause = auth.kind === "recovery" ? "recovery" : "revocation";
    const drawer = auth.kind === "recovery" ? head.primaryDeviceId || null : auth.deviceId;
    await this.deps.db.runInTransaction(tx =>
      this.deps.stack.memberKeys.onOwnRosterShrank(cause, drawer, tx),
    );
  }

  /** Another own device's door pool was laid here: a device owed its groups may serve now. */
  async onOwnDeviceDoors(): Promise<number> {
    return this.handOverToNewSiblings("doors");
  }

  /**
   * The account's groups handed to each own device that is owed
   * them (`noteOwnDevices`), by the PRIMARY alone (the head's `primaryDeviceId`, the device
   * that keeps the account's periodic duties), so the new device is told once, not by every
   * sibling. A device that does not serve yet (no own `door-pool` laid here: no mailbox to seal
   * to) stays owed and is said by name; the next fact tries again. A device the current head
   * does not list is never handed anything. Every live group of which this device holds the
   * current secret goes in one transaction with the row's `handed`, so a crash hands all or
   * none. Returns the devices handed.
   *
   * The roster read is noted first, on every device and every run (`noteOwnDevices`): a
   * device the head lists and this device has not seen is owed, held in the store so the debt
   * outlives the run (and the event's payload, which a sync batch drops). Run on a recorded
   * head, at the start (a sibling added before this build, or while this device was off, is
   * owed from the head already recorded), on an own device's door pool laid, and daily.
   */
  /**
   * Which owed devices THIS device hands over now: the device that
   * admitted one pays it within the window after it was noted (always, if it is the primary);
   * the primary pays one it did not admit after that window, and at once one that no device's
   * approval added. Two sources may thus each hand a device over once (the admitter, then the
   * primary if the admitter's never landed); the receiver takes a second root or secret of the
   * same epoch as nothing new.
   */
  private payable(owed: readonly string[], noted: ReadonlySet<string>): string[] {
    const primary = this.deps.roster.isPrimary();
    return owed.filter(id => {
      const admitter = this.deps.roster.admitterOf(id);
      // MUTATION: only the primary pays — a device approved while the primary is off waits for it.
      if (admitter === this.deps.selfDeviceId) return primary || noted.has(id);
      return primary && (admitter === null || !noted.has(id));
    });
  }

  private async owedToPay(via?: Pick<Tx, "getAll">): Promise<{ owed: string[] }> {
    const since = this.deps.nowMs() - SIBLING_POLL_WINDOW_MS;
    const read = async (r: Pick<Tx, "getAll">) =>
      [
        await this.deps.store.owedSiblings(r),
        await this.deps.store.owedSiblingsNotedSince(since, r),
      ] as const;
    const [all, noted] = via ? await read(via) : await this.deps.db.runInTransaction(read);
    return { owed: this.payable(all, new Set(noted)) };
  }

  /**
   * Whether THIS device will hand `deviceId` its hand-over: the device is owed it here AND
   * this device is the one that pays it now (`payable`, the payer's own rule). Every device
   * notes every unseen sibling as owed, and only the payer clears its row, so "owed" alone
   * is true for ever on a device that never pays. Read through `via` (a read off the write
   * lane): it is asked on every want of an own device.
   */
  async paysNow(deviceId: string, via: Pick<Tx, "getAll">): Promise<boolean> {
    // MUTATION: owed alone — every device that never pays covers that sibling's wants for ever.
    return (await this.owedToPay(via)).owed.includes(deviceId);
  }

  async handOverToNewSiblings(reason: string): Promise<number> {
    const listed = this.deps.roster.deviceIds();
    const added = await this.deps.db.runInTransaction(tx =>
      this.deps.store.noteOwnDevices(listed, this.deps.selfDeviceId, this.deps.nowMs(), tx),
    );
    if (added.length > 0) logger.info("glog.sibling_owed", { reason, devices: added.length });
    let handed = 0;
    const { owed } = await this.owedToPay();
    for (const deviceId of owed) {
      if (this.stopped) return handed;
      let groups: { n: number; unheld: number; keyParts: number } | "not-serving" | "not-owed";
      try {
        groups = await this.deps.db.runInTransaction(async tx => {
          // MUTATION: no serving check — the deposit is planned to a device with no mailbox and
          // the row is refused (no-device): the hand-over is lost.
          if (!(await this.deps.ownDeviceServes(deviceId, tx))) return "not-serving" as const;
          // The claim is the commit's first write, a compare-and-set on the debt: an overlapping
          // run that claimed it first leaves nothing to hand here.
          // MUTATION: not claimed in the transaction — two triggers hand the device twice.
          if (!(await this.deps.store.takeOwedSibling(deviceId, tx))) return "not-owed" as const;
          // The root mail first, in this commit: it is what the person on the new phone is
          // watching ("Your profile"), and the seals to one device run in the order they were
          // queued, so behind every group's secret it waited for all of them. Without a root
          // nothing of the hand-over goes, and the claim rolls back.
          // MUTATION: left out — the new device shows no name and every contact as "User".
          // MUTATION: queued after the groups — the root waits for every group's seal.
          const profile = await this.deps.handOverProfile(deviceId, tx);
          if (!profile) throw new SiblingRootNotHeld();
          // Then the public groups' history keys, in one package: their history is on the new
          // phone's screen locked until they land, where a private group holds no history there.
          // MUTATION: queued after the groups — every public chat waits for each group's seal.
          const keyParts = await this.deps.handOverArchiveKeys(deviceId, profile.prefix, tx);
          let n = 0;
          let unheld = 0;
          for (const conv of await this.deps.store.liveConversations(tx)) {
            if (await this.deps.stack.memberKeys.handToNewSibling(conv, deviceId, tx)) n++;
            else unheld++;
          }
          // And the count of groups handed, in the same commit.
          await profile.groupsHanded(n, keyParts);
          return { n, unheld, keyParts };
        });
      } catch (err) {
        if (!(err instanceof SiblingRootNotHeld)) throw err;
        logger.warn("glog.sibling_handover_waiting", { reason, why: "ROOT_NOT_HELD" });
        continue;
      }
      if (groups === "not-serving") {
        logger.info("glog.sibling_handover_waiting", { reason, why: "SIBLING_NOT_SERVING" });
        continue;
      }
      if (groups === "not-owed") continue;
      handed++;
      logger.info("glog.sibling_handed", {
        reason,
        groups: groups.n,
        // Groups this device holds no current secret of (an invitation, an unadopted draw).
        not_held: groups.unheld,
        key_parts: groups.keyParts,
      });
    }
    // A device left owed (not serving yet) is polled for.
    await this.scheduleSiblingRetry();
    return handed;
  }
}

/** This device holds no profile root to hand over: the hand-over's transaction is rolled back. */
class SiblingRootNotHeld extends Error {
  constructor() {
    super("sibling-root-not-held");
    this.name = "SiblingRootNotHeld";
  }
}

/** U(0, 1) from the gated CSPRNG: the log's jitters say when a device acts, so they are not `Math.random`. */
export function secureUnitRandom(): number {
  const b = randomBytes(4);
  return (((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) / 2 ** 32;
}

/**
 * The want cover of an own device's hand-over (`GroupMessageCryptoConfig.ownHandOverPending`):
 * a want of the own device `deviceId` is left to its key package only while THIS device will
 * send that package — it pays the hand-over now (`paysNow`), or a package row to it is still
 * unsent. Any other device answers that device's wants as anyone's: it will never send it a
 * package. No duties running here (`paysNow` null): this device pays nobody.
 */
export function ownHandOverPendingOf(deps: {
  paysNow: ((deviceId: string) => Promise<boolean>) | null;
  hasUnsentPackageTo: (deviceId: string) => Promise<boolean>;
}): (deviceId: string) => Promise<boolean> {
  return async deviceId =>
    (deps.paysNow !== null && (await deps.paysNow(deviceId))) ||
    (await deps.hasUnsentPackageTo(deviceId));
}
