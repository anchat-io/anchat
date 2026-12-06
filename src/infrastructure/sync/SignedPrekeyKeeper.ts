/**
 * The two jobs of a signed prekey that happen while the app runs, not at launch:
 *
 *   FORCED ROTATION. A handshake named a signed prekey this device does not hold
 *   (`prekey-gone`) or has retired past its grace (`prekey-retired`). The device
 *   compares the bundle the server serves for it with its own; only a MISMATCH
 *   rotates at once, and at most once an hour (`planSignedPrekey`). A peer that
 *   merely fetched long ago finds the served bundle is ours, and nothing
 *   happens — a retry request asks it to start over.
 *
 *   THE PURGE. The retired private half is the one irreversible step, so it
 *   waits for proof. When the grace has passed (the server's clock, measured
 *   within the day) the keeper makes every source that could still hand this
 *   device a bootstrap naming the pair run again from a start AFTER the grace
 *   ended — a full sync of every topic, the owed queue, every group's key
 *   shares — and deletes the pair only when each of them says it finished
 *   (`retry_barrier`, the facts the retry requests already keep), and no HELD handshake deposit
 *   names the pair (a deposit this device cannot judge yet stays on the
 *   server, and the pair its handshake names was read at its filing —
 *   `heldHandshakes`). No stored message row holds an unopened envelope any more:
 *   that was the DM fan-out payload, deleted with its readers.
 *   Anything short of that leaves the key
 *   where it is and tries again later: a key kept an hour too long costs
 *   nothing; one deleted an hour too soon costs a message.
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { SELF, type RetryBarrierRepository } from "@/data/repositories/MessageRetryRepository";
import type { SignedPrekeyPolicy } from "@/data/crypto/v2/signedPrekeyPolicy";
import { POOL_TARGETS } from "@/data/crypto/v2/prekeyGeneration";
import { parseStrictTime, roundDownToStep } from "@/data/crypto/v2/strictTime";
import { reconcileSignedPrekey } from "@/core/use-cases/deviceIdentity/reconcileSignedPrekey";
import { newPrekeyId, publishPrekeys } from "@/core/use-cases/deviceIdentity/publishPrekeys";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { isNotAParticipantRefusal } from "@/infrastructure/sync/notAParticipant";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Forced reconciles are asked for by peers' refusals: never more often than this. */
const FORCED_DEBOUNCE_MS = MINUTE_MS;
/** A purge that could not be proven is tried again no sooner than this. */
const PURGE_RETRY_MS = 30 * MINUTE_MS;
/** A server time older than this does not decide the deletion of a key. */
const FRESH_SERVER_TIME_MS = DAY_MS;

/** Who this device is, and what opens its secrets. Null before it is provisioned. */
interface KeeperIdentity {
  userId: string;
  deviceId: string;
  wrapKey: Uint8Array;
}

interface KeeperDrains {
  /** Every subscribed topic, pulled to its end. */
  fullSync: () => Promise<void>;
  /** The mailbox, read to its end (the fact `mailbox-drained`). */
  drainMailbox: () => Promise<void>;
  /** The key shares of one group (`senderkey` and `archivekey` mailboxes). */
  pullShares: (conversationId: string) => Promise<void>;
}

interface SignedPrekeyKeeperDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  prekeySecrets: DevicePrekeySecretRepository;
  marks: SignedPrekeyMarkRepository;
  outbox: OutboxRepository;
  /**
   * The pairs the held handshake deposits name (`DepositWaitingRepository.heldSignedPrekeys`,
   * the handshake kinds bound by the wiring): the mailbox drained says every deposit is opened
   * or WAITING by name, and a held handshake still opens only under its pair.
   */
  heldHandshakes: () => ReturnType<DepositWaitingRepository["heldSignedPrekeys"]>;
  barrier: Pick<RetryBarrierRepository, "factsFor">;
  rpc: Pick<RpcClient, "invoke">;
  clock: {
    nowMs(): number;
    measuredWithin(maxAgeMs: number): boolean;
  };
  policy: SignedPrekeyPolicy;
  /** The signed day's quantum: what a new pair's `created_at` is rounded to. */
  signedTimeQuantumMs: number;
  identity: () => Promise<KeeperIdentity | null>;
  /** The groups this device is in: each owes a share pull before a purge. */
  activeGroupIds: () => Promise<string[]>;
  drains: KeeperDrains;
  /**
   * The server refused a group's share pull because this account is not in it: this device holds a membership the server no longer has, and
   * the conversation's own reconcile converges it. Fire-and-forget: the purge
   * does not wait for it.
   */
  membershipRefused: (conversationId: string) => void;
  /** Runs `fn` after `ms`, unless the stack has closed. */
  schedule: (ms: number, fn: () => void) => void;
  /** Whether the stack is still running: a closed one starts nothing. */
  isRunning: () => boolean;
}

type PurgeOutcome =
  | { kind: "nothing" }
  | { kind: "deferred"; why: "no-fresh-server-time" | "grace-running" | "not-proven" }
  | { kind: "purged"; spkIds: string[]; kept: Array<{ spkId: string; why: string }> };

export class SignedPrekeyKeeper {
  /** The forced run in flight: callers that arrive meanwhile join it. */
  private forcedRun: Promise<void> | null = null;
  private lastForcedAtMs = 0;
  private purgeRunning = false;
  private nextPurgeAtMs = 0;

  constructor(private readonly deps: SignedPrekeyKeeperDeps) {}

  /**
   * A bootstrap named a signed prekey this device cannot open. Returns the
   * forced run it started or joined, so a caller can await the outcome; the
   * promise never rejects (a failure is logged here). A call the debounce or a
   * closed stack declines returns an already-settled promise.
   */
  requestForced(spkId: string, kind: "gone" | "retired"): Promise<void> {
    const { deps } = this;
    if (!deps.isRunning()) return Promise.resolve();
    if (this.forcedRun) return this.forcedRun;
    if (Date.now() - this.lastForcedAtMs < FORCED_DEBOUNCE_MS) return Promise.resolve();
    this.lastForcedAtMs = Date.now();
    this.forcedRun = this.runForced(spkId, kind)
      .catch(err => logStepFailure("spk.forced_failed", err))
      .finally(() => {
        this.forcedRun = null;
      });
    return this.forcedRun;
  }

  /** The purge is worth trying: a pair retired, a sync pass finished, a timer. */
  kickPurge(): void {
    if (!this.deps.isRunning() || this.purgeRunning || Date.now() < this.nextPurgeAtMs) return;
    this.purgeRunning = true;
    void this.purgeIfProven()
      .then(outcome => this.afterPurge(outcome))
      .catch(err => {
        logStepFailure("spk.purge_failed", err);
        this.nextPurgeAtMs = Date.now() + PURGE_RETRY_MS;
        this.armTimer();
      })
      .finally(() => {
        this.purgeRunning = false;
      });
  }

  /** A pair just retired: the purge is worth trying once its grace is over. */
  lookAfterGrace(): void {
    this.deps.schedule(this.deps.policy.graceMs + MINUTE_MS, () => this.kickPurge());
  }

  private afterPurge(outcome: PurgeOutcome): void {
    // A deferral says which of its three reasons (no fresh server time, a grace still
    // running, the drains not proven): one word for all three left a test on a
    // phone unable to tell them apart.
    logger.info("spk.purge_outcome", {
      outcome: outcome.kind,
      ...(outcome.kind === "deferred" ? { why: outcome.why } : {}),
    });
    if (outcome.kind !== "nothing") {
      this.nextPurgeAtMs = Date.now() + PURGE_RETRY_MS;
      this.armTimer();
    }
  }

  /** A retired pair waits for its grace: look again, on this stack's own timer. */
  private armTimer(): void {
    this.deps.schedule(PURGE_RETRY_MS, () => this.kickPurge());
  }

  private async runForced(spkId: string, kind: "gone" | "retired"): Promise<void> {
    const { deps } = this;
    const me = await deps.identity();
    if (!me) return;
    const result = await reconcileSignedPrekey(
      { userId: me.userId, deviceId: me.deviceId, forced: true },
      {
        db: deps.db,
        marks: deps.marks,
        outbox: deps.outbox,
        rpc: deps.rpc,
        clock: deps.clock,
        policy: deps.policy,
      },
    );
    logger.info("spk.forced_checked", {
      refused: kind,
      spkId,
      plan: result.plan.kind,
      served: result.served,
    });
    if (!result.draw) return;
    await publishPrekeys(
      {
        userId: me.userId,
        deviceId: me.deviceId,
        createdAt: roundDownToStep(new Date().toISOString(), deps.signedTimeQuantumMs),
        pool: "msg",
        remaining: POOL_TARGETS.msg,
        rotate: { spkSeq: result.draw.seq },
        nextKeyId: newPrekeyId,
      },
      {
        db: deps.db,
        prekeySecrets: deps.prekeySecrets,
        signedPrekeyMarks: deps.marks,
        outbox: deps.outbox,
        wrapKey: me.wrapKey,
      },
    );
    logger.info("spk.forced_rotation", { why: result.draw.why, seq: result.draw.seq });
  }

  /**
   * Delete every retired pair whose grace has passed AND whose proof holds.
   * Exposed so a test (and the owner's development hook) can run it directly.
   */
  async purgeIfProven(): Promise<PurgeOutcome> {
    const { deps } = this;
    const me = await deps.identity();
    if (!me) return { kind: "nothing" };
    const retired = await deps.prekeySecrets.listRetiredSignedPrekeys(me.deviceId);
    if (retired.length === 0) return { kind: "nothing" };
    // The deletion is judged on the SERVER's clock, measured within the day:
    // before any measurement `nowMs()` is the phone's own, which may be days
    // out in either direction.
    if (!deps.clock.measuredWithin(FRESH_SERVER_TIME_MS)) {
      return { kind: "deferred", why: "no-fresh-server-time" };
    }
    const nowMs = deps.clock.nowMs();
    const due = retired.filter(
      r => nowMs >= parseStrictTime(r.retired_at as string) + deps.policy.graceMs,
    );
    if (due.length === 0) return { kind: "deferred", why: "grace-running" };

    // Every drain below STARTS after this instant, which is after every due
    // grace ended: a bootstrap sealed to a pair in its grace and still on the
    // server is in what they take.
    const proofFrom = new Date().toISOString();
    const proven = await this.runDrains(proofFrom);
    if (!proven) return { kind: "deferred", why: "not-proven" };

    const named = await this.namedByHeld();
    const purged: string[] = [];
    const kept: Array<{ spkId: string; why: string }> = [];
    for (const row of due) {
      if (named.unreadable > 0 || named.names.has(row.key_id)) {
        kept.push({
          spkId: row.key_id,
          why: named.unreadable > 0 ? "held-handshake-unnamed" : "named-by-held-handshake",
        });
        continue;
      }
      const gone = await deps.db.runInTransaction(tx =>
        deps.marks.purge(me.userId, me.deviceId, row.key_id, tx),
      );
      if (gone) purged.push(row.key_id);
    }
    if (kept.length > 0) logger.info("spk.purge_kept", { kept });
    return { kind: "purged", spkIds: purged, kept };
  }

  /** Run the sources, then ask each whether it finished from `proofFrom`. */
  private async runDrains(proofFrom: string): Promise<boolean> {
    const { deps } = this;
    const listed = await deps.activeGroupIds();
    await deps.drains.fullSync();
    await deps.drains.drainMailbox();
    // A GROUP THIS ACCOUNT IS NOT IN OWES NO SHARES. The device can
    // list a group the server no longer counts it in (a departure it never
    // applied), and that group's pull is refused "not a participant" — which
    // used to fail the whole purge, every half hour, for ever. The refusal is
    // the proof here: the server serves no share of that group to this
    // account, so no bootstrap naming a retired pair can reach it from there.
    // Named, handed to the membership's own convergence, and left out of the
    // proof.
    //
    // ANY OTHER FAILURE IS THAT GROUP'S ALONE. Its pull did not finish, so its
    // `keys-pulled` fact is not past `proofFrom` and the proof fails on it, by
    // name — but every other group is still pulled, so one group never holds the
    // rest back. A group whose chain cannot be read (a role-less chain of an
    // older build, a link that is not one) does not fail here at all: the chain
    // read yields a verdict, the pull still opens every share it is served — the
    // pairwise handshake is opened before any era is judged — and settles, so its
    // fact is noted and it counts as drained. That is right: a handshake that
    // reached this device through it has been opened, and one this device could
    // never open is not waiting on a retired pair.
    // MUTATION: a pull failure thrown out of the loop — one bad group stops the
    // purge and every group after it.
    const groupIds: string[] = [];
    for (const id of listed) {
      try {
        await deps.drains.pullShares(id);
        groupIds.push(id);
      } catch (err) {
        if (isNotAParticipantRefusal(err)) {
          logger.warn("spk.purge_group_not_participant", { conversationId: id });
          deps.membershipRefused(id);
          continue;
        }
        logger.warn("spk.purge_group_pull_failed", {
          conversationId: id,
          error: err instanceof Error ? err.name : "unknown",
        });
        groupIds.push(id);
      }
    }
    const facts = await deps.barrier.factsFor([SELF, ...groupIds]);
    const finished = (subject: string, fact: string): boolean => {
      const at = facts.get(`${subject}|${fact}`);
      return at !== undefined && at >= proofFrom;
    };
    const missing = [
      ...(finished(SELF, "synced") ? [] : ["synced"]),
      ...(finished(SELF, "mailbox-drained") ? [] : ["mailbox-drained"]),
      ...groupIds.filter(id => !finished(id, "keys-pulled")).map(id => `keys-pulled:${id}`),
    ];
    if (missing.length > 0) logger.info("spk.purge_not_proven", { missing });
    return missing.length === 0;
  }

  /**
   * The pairs the held handshake deposits name: one opens later only under the pair
   * it names, read at its filing; one filed with no name may name any pair.
   */
  private async namedByHeld() {
    // MUTATION: not read — the pair a contact's held first message needs is purged
    //   before the message is judged, and it never opens.
    const held = await this.deps.heldHandshakes();
    if (held.unknown > 0) logger.warn("spk.held_handshake_unnamed", { rows: held.unknown });
    return { names: held.names, unreadable: held.unknown };
  }
}
