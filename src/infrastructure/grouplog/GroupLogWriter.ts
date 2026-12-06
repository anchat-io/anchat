/**
 * The group log's write loop.
 *
 *   1. Every change is the outbox op `grp.log-append`, order key `group-log:<group>`,
 *      written with its overlay row in ONE transaction (`enqueueGroupLogChange`).
 *   2. The entry is built once per head and its bytes kept on the overlay row: a retry
 *      after a lost answer sends THE SAME BYTES, and the server answers the receipt it
 *      already holds.
 *   3. On `GLOG_STALE` the device reads, applies, and the next round re-judges and
 *      rebuilds, or refuses by name (`GROUP_CHANGE_SUPERSEDED`), the overlay removed in
 *      the refusal's transaction.
 *   4. After 5 lost rounds an ordinary change is PARKED (boot sends it again). Rekey,
 *      remove (ban), leave (decline) and `keys` never park.
 *   5. A landed entry is applied through the reader's own applier, in the transaction
 *      that settles the row, so its children (`parent_outbox_id`) go only after the
 *      receipt.
 *
 * A change whose entry a read already applied (an answer lost after the server took it)
 * is settled from the log, never sent again: the applier records the change id it found
 * inside each entry.
 */

import type { Tx } from "@/infrastructure/db";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { HISTORY_LOCKED_REASON, HISTORY_LOCKED_RECHECK_MS } from "@/infrastructure/sync/outboxWait";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { appendMessage, hexOf, ownerCallMessage } from "@/data/crypto/v2/glogWire";
import { ed25519Sign, randomBytes, sha256 } from "@/data/crypto/core";
import type { OwnerKeySource } from "./ports";
import { dropOwnerKeys } from "./ownerKeys";
import { generateUUID } from "@/shared/uuid";
import { logger } from "@/infrastructure/logger";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { GroupLogApplier, GroupLogApplyReport } from "./GroupLogApplier";
import {
  GLOG_FULL_CHECKPOINTS_PER_DAY,
  intentNeverParks,
  type BuiltEntry,
  type GroupLogBuilder,
  type GroupLogIntent,
} from "./GroupLogBuilder";
import type { GroupLogReader } from "./GroupLogReader";
import type { GroupLogStore, OverlayRow } from "./GroupLogStore";
import {
  GlogBudgetError,
  GlogInternalError,
  GlogKeyDayError,
  GlogNotInSetError,
  GlogRefusal,
  GlogStaleError,
  GlogRateLimitedError,
  GlogTransportError,
  type GlogServedEntry,
  type GlogTokenSource,
  type GroupLogTransport,
} from "./transport";

export const GROUP_LOG_APPEND_OP = "grp.log-append";

/** CAS rounds an ordinary change may lose before it parks. */
export const GROUP_LOG_MAX_ROUNDS = 5;

/**
 * The lane of the duties this device schedules on its own clock (a rekey after a
 * departure or an accept, a key rotation): they wait on purpose, a rekey U(1, 5 min) for
 * another admin's, a rotation up to 6 hours, and are built over whatever head they meet. In the
 * lane of the person's own changes they held every rename, removal and leave behind them for
 * that long (a new owner's rename waited behind the rekey of the old owner's
 * leave, was tapped again and again, and the copies were refused). The person's changes keep
 * their order among themselves; a duty and a change of the same group race only by the log's
 * CAS, which the loop already answers (a lost round reads and builds again).
 */
export const GROUP_LOG_DUTY_LANE = "duty";

/** A change this device owes on its own schedule, not one the person made. */
export function isGroupLogDuty(intent: GroupLogIntent): boolean {
  return intent.kind === "rekey" || intent.kind === "keys";
}

/** What the outbox repository must do for the loop (structural: tests pass the real one). */
export interface GroupLogOutboxPort {
  enqueue(
    tx: Tx,
    op: {
      op: string;
      idempotency_key: string;
      payload: Record<string, unknown>;
      conversation_id?: string;
      parent_outbox_id?: string;
    },
  ): Promise<{ outbox_id: string }>;
  markSynced(outboxId: string, tx?: Tx): Promise<void>;
  markFailed(outboxId: string, reason: string, tx?: Tx): Promise<number>;
  markParked(outboxId: string, reason: string, tx?: Tx): Promise<number>;
  scheduleRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void>;
  deferRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void>;
}

/**
 * Queue a change: the overlay row and the outbox row in the caller's transaction. An
 * accept's member secret is held from now, so the rekey that follows the accept opens
 * under it whoever reads it first.
 */
export async function enqueueGroupLogChange(
  tx: Tx,
  deps: { outbox: GroupLogOutboxPort; store: GroupLogStore },
  input: {
    conversationId: string;
    intent: GroupLogIntent;
    intentId?: string;
    /**
     * The outbox's dedup key, when it must differ from the intent id: a key a caller derives so
     * a pass does not queue the change twice, while the intent id (which every member reads in
     * the entry, and a writer settles its row on) stays unguessable. Default: the intent id.
     */
    idempotencyKey?: string;
    /** For `create`: the genesis bytes, built once. */
    built?: BuiltEntry;
    parentOutboxId?: string;
  },
): Promise<{ outboxId: string; intentId: string }> {
  const intentId = input.intentId ?? generateUUID();
  if ((input.intent.kind === "create") !== (input.built !== undefined)) {
    throw new Error("enqueueGroupLogChange: a create carries its genesis bytes, and only a create");
  }
  let intent = input.intent;
  if (intent.kind === "accept") {
    // ONE member secret per log and counter: a second accept (a retry, a double tap) carries
    // the secret already held, never a new one that would replace the one an accept that
    // lands may carry (a device holds `ms[k]` only if it derives what the log records).
    const held = (await deps.store.secrets(input.conversationId, tx)).find(
      x => x.kind === "member" && x.keyCounter === 0,
    );
    if (held) intent = { ...intent, memberSecret: toBase64(held.secret) };
    else
      await deps.store.putSecret(
        input.conversationId,
        "member",
        0,
        fromBase64(intent.memberSecret),
        tx,
      );
  }
  const { outbox_id } = await deps.outbox.enqueue(tx, {
    op: GROUP_LOG_APPEND_OP,
    idempotency_key: input.idempotencyKey ?? intentId,
    payload: {
      conversation_id: input.conversationId,
      intent_id: intentId,
      ...(isGroupLogDuty(intent) ? { lane: GROUP_LOG_DUTY_LANE } : {}),
    },
    conversation_id: input.conversationId,
    parent_outbox_id: input.parentOutboxId,
  });
  await deps.store.putOverlay(
    {
      outboxId: outbox_id,
      conversationId: input.conversationId,
      intentId,
      intent: JSON.stringify(intent),
      built: input.built ? JSON.stringify(input.built) : null,
      baseRev: input.built ? -1 : null,
      baseHash: input.built ? "genesis" : null,
      rounds: 0,
      neverParks: intentNeverParks(intent),
    },
    tx,
  );
  return { outboxId: outbox_id, intentId };
}

export interface GroupLogWriterDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  store: GroupLogStore;
  outbox: GroupLogOutboxPort;
  applier: GroupLogApplier;
  builder: GroupLogBuilder;
  reader: GroupLogReader;
  transport: GroupLogTransport;
  tokens: GlogTokenSource;
  nowMs: () => number;
  /** Every applied page's report, after its commit: the duties it leaves (rekeys, rotations). */
  onReport?: (conversationId: string, report: GroupLogApplyReport) => void;
  /** Lost answers an ordinary change may spend before it parks (the outbox's own bound). */
  maxTransportAttempts?: number;
  /** The owner keys of the held owner roots: an owner append is signed at send time. */
  owner?: OwnerKeySource;
  /**
   * A change that will not land as it stands, after the transaction that settled its row:
   * refused for good (`exhausted: false`) or parked until the boot (`exhausted: true`). The
   * composition root turns it into `outbox_op_failed`, where a refused create is taken back
   * and a refused leave is told (`useOutboxFailureHandler`); a parked change undoes nothing.
   */
  onFailed: (failure: GroupLogFailure) => void;
  /** An own entry landed (its receipt): the notices to members follow. */
  onLanded?: (
    conversationId: string,
    landed: { rev: number; entryHash: Uint8Array; receipt: Uint8Array },
  ) => void;
}

/** A change refused for good or parked, as `onFailed` hands it on. */
export interface GroupLogFailure {
  outboxId: string;
  conversationId: string;
  /** The change's kind; null when the row named no change this device can read. */
  intent: GroupLogIntent["kind"] | null;
  /** What the row was marked with (`failed_reason`). */
  code: string;
  /** The refusal's own name when it carries one beyond the code (the builder's, the readers'). */
  reason: string | null;
  /** Parked (boot sends it again), not refused. */
  exhausted: boolean;
}

/**
 * A failure as the event every other write's refusal and park are said by (`outbox_op_failed`,
 * `OutboxFlusher.emitOpFailed`'s shape), with the change's kind beside it: what the
 * compensation layer reads (`useOutboxFailureHandler`).
 */
export function outboxOpFailedOf(f: GroupLogFailure): {
  op: string;
  code: string;
  message: string;
  reason: string | null;
  exhausted: boolean;
  conversationId: string | null;
  outboxId: string;
  intent: string | null;
} {
  return {
    op: GROUP_LOG_APPEND_OP,
    code: f.code,
    message: f.reason ?? f.code,
    reason: f.reason,
    exhausted: f.exhausted,
    conversationId: f.conversationId || null,
    outboxId: f.outboxId,
    intent: f.intent,
  };
}

/** How a run of the loop ended, for the caller's log and the specs. */
export type GroupLogRunOutcome =
  | "landed"
  | "settled-from-log"
  | "already-so"
  | "superseded"
  | "refused"
  | "parked"
  | "retry"
  | "blocked";

const NEXT_DAY_MS = (now: number): number => (Math.floor(now / 86_400_000) + 1) * 86_400_000;

export class GroupLogWriter {
  constructor(private readonly deps: GroupLogWriterDeps) {}

  /** Run one claimed `grp.log-append` row to an outcome; the row is settled before it returns. */
  async run(row: OutboxRow): Promise<GroupLogRunOutcome> {
    const payload = JSON.parse(row.payload) as { conversation_id?: unknown };
    if (typeof payload.conversation_id !== "string") {
      await this.deps.outbox.markFailed(row.outbox_id, "GROUP_LOG_PAYLOAD_MALFORMED");
      this.failed(row, "", null, "GROUP_LOG_PAYLOAD_MALFORMED", null, false);
      return "refused";
    }
    const conv = payload.conversation_id;
    for (;;) {
      let out: GroupLogRunOutcome | "again";
      try {
        out = await this.round(row, conv);
      } catch (e) {
        if (e instanceof GlogRateLimitedError) return this.rateLimited(row, conv, e);
        if (e instanceof HistoryLockedError) {
          // The change is the account's signature, or a value of its history, and the device
          // is locked: held without an attempt, released by the vault's
          // unlock (`HISTORY_LOCKED_REASON`, `releaseOnNextPass`); the floor only bounds a
          // release this process missed. Nothing was built or sent.
          await this.deps.outbox.deferRetry(
            row.outbox_id,
            new Date(this.deps.nowMs() + HISTORY_LOCKED_RECHECK_MS).toISOString(),
            HISTORY_LOCKED_REASON,
          );
          logger.info("glog.change_waits_unlock", { conversation_id: conv });
          return "retry";
        }
        if (!(e instanceof GlogTransportError)) throw e;
        // A READ whose answer was lost (a CAS round's catch-up): nothing was sent that this
        // device must resend differently; the row waits and the next round reads again.
        await this.deps.outbox.scheduleRetry(
          row.outbox_id,
          new Date(this.deps.nowMs() + backoffMs(row.attempts + 1)).toISOString(),
          "GLOG_TRANSPORT_READ",
        );
        return "retry";
      }
      if (out !== "again") return out;
    }
  }

  /**
   * A rate limit the call would not sit through (`rateLimit.ts`): nothing landed, so the row
   * waits the server's `retry_after` (the outbox's own backoff when it named none) and spends
   * no attempt; its kept bytes, if any, are sent again then.
   */
  private async rateLimited(
    row: OutboxRow,
    conv: string,
    e: GlogRateLimitedError,
  ): Promise<GroupLogRunOutcome> {
    const waitMs = e.retryAfterMs ?? backoffMs(row.attempts + 1);
    await this.deps.outbox.deferRetry(
      row.outbox_id,
      new Date(this.deps.nowMs() + waitMs).toISOString(),
      "GLOG_RATE_LIMITED",
    );
    logger.warn("glog.append_rate_limited", {
      conversation_id: conv,
      fn: e.fn,
      limit: e.limit,
      retry_after_ms: e.retryAfterMs,
      deferred_ms: waitMs,
    });
    return "retry";
  }

  private report(conv: string, reports: GroupLogApplyReport[]): void {
    for (const r of reports) this.deps.onReport?.(conv, r);
  }

  /** Said after the transaction that marked the row (never before: a rollback would lie). */
  private failed(
    row: OutboxRow,
    conversationId: string,
    ov: OverlayRow | null,
    code: string,
    reason: string | null,
    exhausted: boolean,
  ): void {
    const intent = ov ? (JSON.parse(ov.intent) as GroupLogIntent).kind : null;
    // Every change's end short of landing is said by name with its kind (an accept refused,
    // a leave parked): on a phone, an accept once left no line at all.
    logger.warn(exhausted ? "glog.change_parked" : "glog.change_refused", {
      conversation_id: conversationId,
      intent,
      code,
      reason,
    });
    this.handOn(row, conversationId, intent, code, reason, exhausted);
  }

  /**
   * A change the head no longer allows: an expected end, not a refusal — two own
   * devices queue the same rekey and the second meets the first's entry
   * (`GROUP_REKEY_NOT_NEEDED`). Said once, at info, as `glog.change_superseded`, never as the
   * WARN `glog.change_refused`; handed on all the same (`GROUP_CHANGE_SUPERSEDED`), for a change
   * the person made did not happen and they are told so (the failure handler; a duty the device
   * owes on its own, a rekey, is told nothing).
   */
  private superseded(
    row: OutboxRow,
    conversationId: string,
    intent: GroupLogIntent,
    reason: string,
    detail: string | null,
  ): void {
    logger.info("glog.change_superseded", {
      conversation_id: conversationId,
      intent: intent.kind,
      reason,
      detail,
    });
    this.handOn(row, conversationId, intent.kind, "GROUP_CHANGE_SUPERSEDED", reason, false);
  }

  private handOn(
    row: OutboxRow,
    conversationId: string,
    intent: GroupLogIntent["kind"] | null,
    code: string,
    reason: string | null,
    exhausted: boolean,
  ): void {
    this.deps.onFailed({
      outboxId: row.outbox_id,
      conversationId,
      intent,
      code,
      reason,
      exhausted,
    });
  }

  private async round(row: OutboxRow, conv: string): Promise<GroupLogRunOutcome | "again"> {
    const { db, store, outbox } = this.deps;
    const ov = await db.runInTransaction(tx => store.overlay(row.outbox_id, tx));
    if (!ov) {
      await outbox.markFailed(row.outbox_id, "GROUP_LOG_OVERLAY_MISSING");
      this.failed(row, conv, null, "GROUP_LOG_OVERLAY_MISSING", null, false);
      return "refused";
    }
    const intent = JSON.parse(ov.intent) as GroupLogIntent;
    const settled = await this.settleIfLanded(row, ov);
    if (settled) return "settled-from-log";

    let built: BuiltEntry;
    if (intent.kind === "create") {
      built = JSON.parse(ov.built!) as BuiltEntry;
    } else {
      const next = await this.bytesForHead(row, ov, conv, intent);
      if (typeof next === "string") return next;
      built = next;
    }

    const entry: GlogServedEntry & { tokenPub: Uint8Array; tokenSig: Uint8Array } = {
      rev: built.rev,
      prevHash: fromBase64(built.prevHash),
      clear: fromBase64(built.clear),
      sealed: fromBase64(built.sealed),
      removalSealed: built.removalSealed ? fromBase64(built.removalSealed) : null,
      receipt: new Uint8Array(0),
      tokenPub: fromBase64(built.tokenPub),
      tokenSig: fromBase64(built.tokenSig),
    };
    const held = await db.runInTransaction(async tx => (await store.load(conv, tx))!);
    const logId = held.logId;
    try {
      const writeTokens = built.writeTokens
        ? await this.deps.tokens.writeTokens(built.writeTokens)
        : [];
      const parts = {
        clear: entry.clear,
        sealed: entry.sealed,
        removalSealed: entry.removalSealed,
      };
      const tokenSig = { tokenPub: entry.tokenPub, sig: entry.tokenSig };
      let ownerCall: { unixMinute: number; counter: number; sig: Uint8Array } | undefined;
      if (built.ownerAppend) {
        // Signed now, with a fresh counter, so a deliberate retry is never GLOG_REPLAY;
        // by the owner key the log holds before this entry (the bytes were built on that head).
        const owner = this.deps.owner;
        const ownerPub = held.ownerPub;
        const keys =
          owner && ownerPub
            ? await db.runInTransaction(tx => owner.keysFor(conv, logId, ownerPub, tx))
            : null;
        if (!keys) {
          await this.deps.outbox.deferRetry(
            row.outbox_id,
            new Date(this.deps.nowMs() + 60_000).toISOString(),
            "GROUP_NOT_THE_OWNER_KEY",
          );
          return "blocked";
        }
        const unixMinute = Math.floor(this.deps.nowMs() / 60_000);
        const c = randomBytes(4);
        const counter = ((c[0] << 24) | (c[1] << 16) | (c[2] << 8) | c[3]) >>> 0;
        const msg = ownerCallMessage(
          "group-log-append",
          logId,
          sha256(appendMessage(logId, built.rev, entry.prevHash, parts)),
          unixMinute,
          counter,
        );
        ownerCall = { unixMinute, counter, sig: ed25519Sign(keys.sign.seed, msg) };
        dropOwnerKeys(keys);
      }
      const answer =
        intent.kind === "create"
          ? await this.deps.transport.create({ logId, genesis: parts, tokenSig, writeTokens })
          : await this.deps.transport.append({
              logId,
              rev: built.rev,
              prevHash: entry.prevHash,
              entry: parts,
              ...(ownerCall ? { ownerCall } : { tokenSig }),
              writeTokens,
            });
      // The receipt: apply the entry, settle the row, in one transaction.
      const outcome = await db.runInTransaction(async tx => {
        const report = await this.deps.applier.applyPage(
          conv,
          [{ ...entry, receipt: answer.receipt }],
          tx,
        );
        const mine = (await store.entriesOfIntent(conv, ov.intentId, tx))[0];
        if (!mine) return { report, settled: false as const, refusal: null };
        const refusal = await this.settle(row, ov, mine.verdict, mine.reason, tx);
        return { report, settled: true as const, refusal };
      });
      this.report(conv, [outcome.report]);
      if (outcome.refusal) this.failed(row, conv, ov, outcome.refusal, null, false);
      if (outcome.settled) {
        this.deps.onLanded?.(conv, {
          rev: answer.rev,
          entryHash: answer.entryHash,
          receipt: answer.receipt,
        });
      }
      if (!outcome.settled) {
        // Applied nothing (a page that stopped): read, and the next round settles from the log.
        this.report(conv, await this.deps.reader.catchUp(conv));
        return "again";
      }
      return "landed";
    } catch (e) {
      return this.onError(row, ov, conv, e);
    }
  }

  /** The kept bytes when they were built on the head this device holds; a rebuild otherwise. */
  private async bytesForHead(
    row: OutboxRow,
    ov: OverlayRow,
    conv: string,
    intent: GroupLogIntent,
  ): Promise<BuiltEntry | GroupLogRunOutcome> {
    const { db, store, outbox, builder } = this.deps;
    const s = await db.runInTransaction(tx => store.load(conv, tx));
    const tailHash = s?.tailHash ? hexOf(s.tailHash) : null;
    if (
      ov.built &&
      s &&
      s.tailRev !== null &&
      ov.baseRev === s.tailRev &&
      ov.baseHash === tailHash
    ) {
      return JSON.parse(ov.built) as BuiltEntry;
    }
    const res = await db.runInTransaction(async tx => {
      const r = await builder.build(conv, intent, ov.intentId, tx);
      if (r.kind === "built") {
        await store.putOverlay(
          { ...ov, built: JSON.stringify(r.entry), baseRev: s!.tailRev, baseHash: tailHash },
          tx,
        );
      } else if (r.kind === "superseded") {
        await store.deleteOverlay(ov.outboxId, tx);
        await outbox.markFailed(row.outbox_id, `GROUP_CHANGE_SUPERSEDED: ${r.reason}`, tx);
      } else if (r.kind === "moot") {
        // The head already holds what the change asks: settled, nothing sent, nothing refused.
        await store.deleteOverlay(ov.outboxId, tx);
        await outbox.markSynced(row.outbox_id, tx);
      }
      return r;
    });
    if (res.kind === "moot") {
      logger.info("glog.change_already_so", {
        conversation_id: conv,
        intent: intent.kind,
        reason: res.reason,
      });
      return "already-so";
    }
    if (res.kind === "superseded") {
      // MUTATION: `this.failed(…, "GROUP_CHANGE_SUPERSEDED", …)` — the expected end is a WARN
      // refusal in the log.
      this.superseded(row, conv, intent, res.reason, res.detail ?? null);
      return "superseded";
    }
    if (res.kind === "blocked") {
      await outbox.deferRetry(
        row.outbox_id,
        new Date(this.deps.nowMs() + 60_000).toISOString(),
        res.reason,
      );
      return "blocked";
    }
    return res.entry;
  }

  /** The change's entry is already in the log as this device applied it: settle from there. */
  private async settleIfLanded(row: OutboxRow, ov: OverlayRow): Promise<boolean> {
    const refusal = await this.deps.db.runInTransaction(async tx => {
      const mine = (await this.deps.store.entriesOfIntent(ov.conversationId, ov.intentId, tx))[0];
      if (!mine) return false as const;
      return this.settle(row, ov, mine.verdict, mine.reason, tx);
    });
    if (refusal === false) return false;
    if (refusal) this.failed(row, ov.conversationId, ov, refusal, null, false);
    return true;
  }

  /** Settle the row from its entry's verdict; the refusal's name when it was not applied. */
  private async settle(
    row: OutboxRow,
    ov: OverlayRow,
    verdict: "applied" | "invalid" | "unread",
    reason: string | null,
    tx: Tx,
  ): Promise<string | null> {
    await this.deps.store.deleteOverlay(ov.outboxId, tx);
    if (verdict === "applied") {
      await this.deps.outbox.markSynced(row.outbox_id, tx);
      return null;
    }
    // Landed, and its link judged invalid by the log's readers: a refusal by that name.
    const refusal = `GROUP_CHANGE_INVALID: ${reason ?? verdict}`;
    await this.deps.outbox.markFailed(row.outbox_id, refusal, tx);
    return refusal;
  }

  private async onError(
    row: OutboxRow,
    roundStart: OverlayRow,
    conv: string,
    e: unknown,
  ): Promise<GroupLogRunOutcome | "again"> {
    const { db, store, outbox } = this.deps;
    const now = this.deps.nowMs();
    // The row as it stands now: this round may have built and kept new bytes.
    const ov =
      (await db.runInTransaction(tx => store.overlay(roundStart.outboxId, tx))) ?? roundStart;
    if (e instanceof GlogStaleError) {
      this.report(conv, await this.deps.reader.catchUp(conv));
      const rounds = ov.rounds + 1;
      if (rounds >= GROUP_LOG_MAX_ROUNDS && !ov.neverParks) {
        // The bytes stay; boot sends the change again, with its rounds counted afresh.
        await db.runInTransaction(async tx => {
          await store.putOverlay({ ...ov, rounds: 0 }, tx);
          await outbox.markParked(row.outbox_id, "GROUP_LOG_ROUNDS", tx);
        });
        this.failed(row, conv, ov, "GROUP_LOG_ROUNDS", null, true);
        return "parked";
      }
      await db.runInTransaction(tx => store.putOverlay({ ...ov, rounds }, tx));
      if (rounds % GROUP_LOG_MAX_ROUNDS === 0) {
        // A change that never parks yields the lane after each 5 lost rounds instead of spinning
        // inside one run (a server answering STALE for ever would hold it otherwise).
        await outbox.deferRetry(
          row.outbox_id,
          new Date(now + 5_000).toISOString(),
          "GLOG_STALE_ROUNDS",
        );
        return "retry";
      }
      return "again";
    }
    if (e instanceof GlogRateLimitedError) return this.rateLimited(row, conv, e);
    if (e instanceof GlogTransportError) {
      // The answer was lost: THE SAME BYTES next time.
      const attempts = row.attempts + 1;
      if (!ov.neverParks && attempts >= (this.deps.maxTransportAttempts ?? 8)) {
        await outbox.markParked(row.outbox_id, "GLOG_TRANSPORT");
        this.failed(row, conv, ov, "GLOG_TRANSPORT", null, true);
        return "parked";
      }
      row.attempts = attempts;
      await outbox.scheduleRetry(
        row.outbox_id,
        new Date(now + backoffMs(attempts)).toISOString(),
        "GLOG_TRANSPORT",
      );
      return "retry";
    }
    if (e instanceof GlogKeyDayError) {
      // Re-select at once: charged nothing, never a budget.
      await outbox.deferRetry(row.outbox_id, new Date(now + 1_000).toISOString(), "GLOG_KEY_DAY");
      return "retry";
    }
    if (e instanceof GlogBudgetError && e.reason === "full_checkpoints") {
      // The server landed the day's four full checkpoints and this device counted fewer (a
      // clock on the other side of midnight): the day is spent here too, and the change is
      // built again, light (the builder reads `fullsToday`). Nothing was charged.
      await db.runInTransaction(async tx => {
        const s = await store.load(conv, tx);
        if (s) {
          const day = Math.floor(now / 86_400_000);
          await store.save({ ...s, fullsToday: { day, count: GLOG_FULL_CHECKPOINTS_PER_DAY } }, tx);
        }
        await store.putOverlay({ ...ov, built: null, baseRev: null, baseHash: null }, tx);
      });
      return "again";
    }
    if (e instanceof GlogBudgetError) {
      if (ov.neverParks) {
        await outbox.deferRetry(
          row.outbox_id,
          new Date(NEXT_DAY_MS(now)).toISOString(),
          "GLOG_BUDGET",
        );
        return "retry";
      }
      await outbox.markParked(row.outbox_id, "GLOG_BUDGET");
      this.failed(row, conv, ov, "GLOG_BUDGET", e.reason, true);
      return "parked";
    }
    if (e instanceof GlogNotInSetError) {
      // Read and resolve. A device behind the set signed with the token of an older
      // one: it reads, and the change is judged again like a lost CAS. A device the newest
      // set left out is refused by this name (and the reader names why).
      const before = ov.baseRev;
      this.report(conv, await this.deps.reader.catchUp(conv));
      if (await this.settleIfLanded(row, ov)) return "settled-from-log";
      const s = await db.runInTransaction(tx => store.load(conv, tx));
      if (s && s.state === "live" && s.tailRev !== null && before !== null && s.tailRev > before) {
        return this.onError(
          row,
          ov,
          conv,
          new GlogStaleError(s.tailRev, s.tailHash ?? new Uint8Array(32)),
        );
      }
    }
    if (e instanceof GlogInternalError) {
      // The server's own failure, nothing landed: built afresh next round (never "the same
      // bytes"), after a backoff when the server says to ask again; parked otherwise.
      await db.runInTransaction(tx =>
        store.putOverlay({ ...ov, built: null, baseRev: null, baseHash: null }, tx),
      );
      if (e.retryable) {
        await outbox.scheduleRetry(
          row.outbox_id,
          new Date(now + backoffMs(row.attempts + 1)).toISOString(),
          `GLOG_INTERNAL ${e.reason}`,
        );
        return "retry";
      }
      await outbox.markParked(row.outbox_id, `GLOG_INTERNAL ${e.reason}`);
      this.failed(row, conv, ov, "GLOG_INTERNAL", e.reason, true);
      return "parked";
    }
    if (e instanceof GlogRefusal) {
      await db.runInTransaction(async tx => {
        await store.deleteOverlay(ov.outboxId, tx);
        await outbox.markFailed(row.outbox_id, e.code, tx);
      });
      logger.warn("glog.append_refused", { conversation_id: conv, code: e.code });
      this.failed(row, conv, ov, e.code, null, false);
      return "refused";
    }
    throw e;
  }
}

function backoffMs(attempts: number): number {
  return Math.min(30 * 60_000, 2_000 * 2 ** Math.min(attempts, 10));
}
