/**
 * The group index: the account's private groups, sealed to its
 * `index_kem` (from `R`), stored at the server under `index_id = H(index_sign_pub)`.
 *
 * - On accept, and whenever the log's owner key moves to one this account holds (a rotation,
 *   a transfer to it, the owner's rejoin), an entry is owed after an independent
 *   U(0, 6 h) delay (`queue`), put through the router (`group.index-put`, session-bound). A group
 *   this account CREATES is owed at once (the server already
 *   sees the creator at the create, so the delay hides nothing there, and an owner lost within
 *   the delay lost its group for good).
 * - The index is pinned when the words first derive it (`group-keys` written: the claim put
 *   alone, `pinIfOwed`), so a read answering `GROUP_INDEX_UNKNOWN` means exactly "this account
 *   never had an index", never "its puts were still owed".
 * - A deliberate Forget puts every owed entry before it wipes (`flushOwed`), spread over a
 *   bounded window; offline or a failure, the Forget goes on (the lost-phone case). An owner's entry carries the group's owner root, sealed with the rest to
 *   `index_kem`: only `R` opens it, so the six words are what bring the owner key back after
 *   every device is lost, and nothing else asks for them. The FIRST put to an index carries
 *   `index_sign_pub` and the claim `Sign_{index_sign}("…-index-claim-v1" ‖ account_id)` made
 *   while `R` was open; the publics and the claim live in the account's `group-keys` record, so a device approved later puts without the words.
 * - Reading answers to `index_sign` (`R`): a pending phone on its way back reads its groups,
 *   nobody else can (`read`).
 * - No tombstones: a session never removes an entry. A reader keeps every `log_id` ever
 *   listed (`pruneCandidates` says which entries a holder of `index_sign` may prune). A full
 *   index (`GROUP_INDEX_FULL`) keeps its puts owed until the next recovery's way back prunes it.
 */

import { ed25519Sign, sha256, type GlogHybridKey, type GlogSigningKey } from "@/data/crypto/core";
import { logger } from "@/infrastructure/logger";
import type { Tx } from "@/infrastructure/db";
import { hexOf, type GlogHybridPublic } from "@/data/crypto/v2/glogWire";
import {
  indexIdOf,
  indexPruneMessage,
  indexReadMessage,
  openIndexEntry,
  sealIndexEntry,
  type IndexEntryBody,
} from "@/data/crypto/v2/glogMember";
import type { GroupLogStore } from "./GroupLogStore";
import { ownerRootAmong } from "./ownerKeys";
import { GroupIndexFullError, GroupIndexUnknownError, type GroupLogTransport } from "./transport";

/** The server keeps at most this many entries per index (`GROUP_INDEX_FULL` past it). */
export const GROUP_INDEX_MAX_ENTRIES = 256;

/** The put follows the log change after an independent U(0, 6 h). */
export const INDEX_PUT_DELAY_MAX_MS = 6 * 3_600_000;

/**
 * A deliberate Forget's flush: the owed puts leave within this window at most (each
 * at a U(0, window) offset), the window `FORGET_FLUSH_SPACING_MS` per owed entry below it — one
 * entry within 8 s, ten within 80 s, fifteen or more within 2 minutes. The flush gives up after
 * the window plus `FORGET_FLUSH_GRACE_MS` (a put in the air is not waited for past it).
 */
export const FORGET_FLUSH_WINDOW_MS = 120_000;
export const FORGET_FLUSH_SPACING_MS = 8_000;
export const FORGET_FLUSH_GRACE_MS = 20_000;

/** How a Forget's flush ended (never thrown: the Forget goes on whatever it says). */
export type IndexFlushOutcome =
  | { kind: "flushed" | "no-index" | "deadline" | "full"; put: number; owed: number }
  | { kind: "failed"; put: number; owed: number; error: string };

function flushFailed(put: number, owed: number, err: unknown): IndexFlushOutcome {
  const error =
    err instanceof Error ? (err.name === "Error" ? err.message : err.name) : String(err);
  logger.warn("glog.index_flush_failed", { put, owed, error });
  return { kind: "failed", put, owed, error };
}

/** What the account's `group-keys` record holds (publics and the claim, no secret). */
export interface GroupKeysRecord {
  indexKemPub: GlogHybridPublic;
  indexSignPub: Uint8Array;
  /** `Sign_{index_sign}(indexClaimMessage(account_id))`, made while `R` was open. */
  claimSig: Uint8Array;
}

export interface GroupLogIndexDeps {
  store: GroupLogStore;
  transport: GroupLogTransport;
  /** Null: an account without recovery words has no index. */
  keys: () => GroupKeysRecord | null;
  nowMs: () => number;
  random: () => number;
}

export class GroupLogIndex {
  constructor(private readonly deps: GroupLogIndexDeps) {}

  /**
   * Owe an entry for `logId` in the transaction of the change that owes it: after its delay, or
   * at once (`now`: a group this account created — an entry already owed later is
   * brought forward).
   */
  async queue(logId: Uint8Array, tx: Tx, opts: { now?: boolean } = {}): Promise<boolean> {
    if (!this.deps.keys()) return false;
    if (opts.now) {
      await this.deps.store.queueIndexPutBy(logId, this.deps.nowMs(), tx);
      return true;
    }
    await this.deps.store.queueIndexPut(
      logId,
      this.deps.nowMs() + Math.floor(this.deps.random() * INDEX_PUT_DELAY_MAX_MS),
      tx,
    );
    return true;
  }

  /**
   * The index's pin, when it is owed (`group-keys` written, no put landed yet): the claim put
   * alone. True when it landed now. A refusal is thrown as it came (the next run asks again).
   */
  async pinIfOwed(db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  }): Promise<boolean> {
    const keys = this.deps.keys();
    if (!keys) return false;
    const indexId = indexIdOf(keys.indexSignPub);
    if (!(await db.runInTransaction(tx => this.deps.store.indexPinOwed(indexId, tx)))) return false;
    await this.deps.transport.indexPut({
      indexId,
      entry: null,
      claim: { indexSignPub: keys.indexSignPub, sig: keys.claimSig },
    });
    await db.runInTransaction(tx => this.deps.store.indexPinned(indexId, tx));
    logger.info("glog.index_pinned", {});
    return true;
  }

  /**
   * Put the entries that are due. The claim rides every put until one lands (the server keeps
   * the first and pins the index to the account; a later claim is the same bytes). An entry
   * carries the owner root this device holds for the log's owner key, if it holds one.
   *
   * A full index (`GROUP_INDEX_FULL`) refuses every put until it is pruned, which only a
   * holder of `index_sign` (`R`) can do: the entries stay due, the run stops there, and the
   * next recovery's way back prunes it (the words are never asked for it).
   */
  async runDue(db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  }): Promise<number> {
    const keys = this.deps.keys();
    if (!keys) return 0;
    const due = await db.runInTransaction(tx =>
      this.deps.store.dueIndexPuts(this.deps.nowMs(), tx),
    );
    // No entry due and the pin still owed: the claim alone (an entry carries the claim itself).
    if (due.length === 0) {
      await this.pinIfOwed(db);
      return 0;
    }
    let put = 0;
    for (const logId of due) {
      const r = await this.putOne(db, keys, logId);
      if (r === "full") {
        logger.warn("glog.index_full", { owed: due.length - put });
        return put;
      }
      if (r === "put") put++;
    }
    return put;
  }

  /**
   * One owed entry: put (the claim riding it), settled by name when the log was forgotten here,
   * or left owed when the index is full. Any other refusal is thrown as it came.
   */
  private async putOne(
    db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> },
    keys: GroupKeysRecord,
    logId: Uint8Array,
  ): Promise<"put" | "unfollowed" | "full"> {
    const indexId = indexIdOf(keys.indexSignPub);
    // The entry names the conversation too (P3c): a phone back from a full loss holds no
    // record of its groups and starts each log from its entry alone.
    const held = await db.runInTransaction(async tx => {
      const conv = await this.deps.store.conversationOfLog(logId, tx);
      if (!conv) return null;
      const s = await this.deps.store.load(conv, tx);
      const roots = await this.deps.store.ownerRoots(conv, tx);
      const ownerRoot = s?.ownerPub ? ownerRootAmong(roots, logId, s.ownerPub) : null;
      return { conversationId: conv, ownerRoot };
    });
    if (!held) {
      // The log was forgotten here before its put came due (a re-follow, a teardown): the
      // put is owed by whoever follows it now; this one is settled by name.
      logger.warn("glog.index_put_unfollowed", { log: hexOf(logId).slice(0, 8) });
      await db.runInTransaction(tx => this.deps.store.doneIndexPut(logId, tx));
      return "unfollowed";
    }
    try {
      await this.deps.transport.indexPut({
        indexId,
        entry: sealIndexEntry(indexId, keys.indexKemPub, {
          logId,
          conversationId: held.conversationId,
          ownerRoot: held.ownerRoot,
        }),
        claim: { indexSignPub: keys.indexSignPub, sig: keys.claimSig },
      });
    } catch (err) {
      if (!(err instanceof GroupIndexFullError)) throw err;
      return "full";
    }
    await db.runInTransaction(async tx => {
      await this.deps.store.doneIndexPut(logId, tx);
      await this.deps.store.indexPinned(indexId, tx);
    });
    return "put";
  }

  /**
   * A deliberate Forget: every owed entry, due or not, put before the wipe, the puts
   * spread over `FORGET_FLUSH_WINDOW_MS` at most (each at a U(0, window) offset, in order), and
   * the pin if it is still owed. Never thrown: offline, a refusal, a full index or the deadline
   * end the flush by name and the Forget goes on — the entries left are what a lost phone would
   * have left. `onProgress` names each step (`put` of `owed`).
   */
  async flushOwed(
    db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> },
    io: {
      sleep: (ms: number) => Promise<void>;
      /**
       * A wall-clock timer, resolved after `ms`: each put is raced against what is left of the
       * deadline, so a put the network never answers cannot hold the Forget past the bound.
       */
      timer: (ms: number) => { wait: Promise<void>; cancel: () => void };
      onProgress?: (p: { put: number; owed: number }) => void;
    },
  ): Promise<IndexFlushOutcome> {
    const keys = this.deps.keys();
    if (!keys) return { kind: "no-index", put: 0, owed: 0 };
    let owed: Uint8Array[];
    try {
      owed = await db.runInTransaction(tx => this.deps.store.owedIndexPuts(tx));
    } catch (err) {
      return flushFailed(0, 0, err);
    }
    const started = this.deps.nowMs();
    const deadline = started + FORGET_FLUSH_WINDOW_MS + FORGET_FLUSH_GRACE_MS;
    io.onProgress?.({ put: 0, owed: owed.length });
    if (owed.length === 0) {
      try {
        await this.pinIfOwed(db);
      } catch (err) {
        return flushFailed(0, 0, err);
      }
      return { kind: "flushed", put: 0, owed: 0 };
    }
    // The offsets in the window, drawn apart and sorted: the puts leave in a burst no shorter
    // than the window allows, never all within the same second of the Forget.
    const window = Math.min(FORGET_FLUSH_WINDOW_MS, owed.length * FORGET_FLUSH_SPACING_MS);
    const offsets = owed.map(() => Math.floor(this.deps.random() * window)).sort((a, b) => a - b);
    let put = 0;
    for (let i = 0; i < owed.length; i++) {
      const wait = started + offsets[i] - this.deps.nowMs();
      if (wait > 0) await io.sleep(wait);
      if (this.deps.nowMs() > deadline) {
        logger.warn("glog.index_flush_deadline", { put, owed: owed.length });
        return { kind: "deadline", put, owed: owed.length };
      }
      let r: "put" | "unfollowed" | "full" | "deadline";
      try {
        // MUTATION: awaited with no bound — a put the network never answers (the RPC's own
        // waits, a rate limit's retry-after) holds the Forget screen past its stated bound.
        const inAir = this.putOne(db, keys, owed[i]);
        // Left in the air past the deadline: its outcome no longer matters to the Forget.
        inAir.catch(() => undefined);
        const t = io.timer(Math.max(0, deadline - this.deps.nowMs()));
        try {
          r = await Promise.race([inAir, t.wait.then(() => "deadline" as const)]);
        } finally {
          // One timer per put, ended with it (each was left running to the deadline).
          t.cancel();
        }
      } catch (err) {
        return flushFailed(put, owed.length, err);
      }
      if (r === "deadline") {
        logger.warn("glog.index_flush_deadline", { put, owed: owed.length, in_air: true });
        return { kind: "deadline", put, owed: owed.length };
      }
      if (r === "full") {
        logger.warn("glog.index_flush_full", { put, owed: owed.length });
        return { kind: "full", put, owed: owed.length };
      }
      // Only an entry that went counts: a log forgotten here was settled, not put.
      // MUTATION: "unfollowed" counted — the screen says an entry was saved that never left.
      if (r === "put") put++;
      io.onProgress?.({ put, owed: owed.length });
    }
    logger.info("glog.index_flushed", { put });
    return { kind: "flushed", put, owed: owed.length };
  }

  /**
   * Every log the index names, with its conversation and the owner roots its entries carry
   * (a group the account owned), read with the keys `R` derives (`glogRecoveryKeys`):
   * held only for this read (the way back's second moment). A log named by several
   * entries is listed once (the first entry's conversation), with every root they carry.
   */
  async read(
    indexSign: GlogSigningKey,
    indexKem: GlogHybridKey,
  ): Promise<Array<{ logId: Uint8Array; conversationId: string; ownerRoots: Uint8Array[] }>> {
    return (await this.readAnswered(indexSign, indexKem)).listed;
  }

  /**
   * `read`, with what the index answered: `entries` (at least one entry was there — junk
   * included), `empty` (pinned, nothing in it) or `unknown` (never pinned: this account never
   * had an index). The way back settles on none of the last two.
   */
  async readAnswered(
    indexSign: GlogSigningKey,
    indexKem: GlogHybridKey,
  ): Promise<{
    answer: "entries" | "empty" | "unknown";
    listed: Array<{ logId: Uint8Array; conversationId: string; ownerRoots: Uint8Array[] }>;
  }> {
    const out = new Map<
      string,
      { logId: Uint8Array; conversationId: string; ownerRoots: Uint8Array[] }
    >();
    const all = await this.readAll(indexSign, indexKem);
    for (const e of all === "unknown" ? [] : all) {
      if (!e.body) continue;
      const h = hexOf(e.body.logId);
      let listed = out.get(h);
      if (!listed) {
        listed = { logId: e.body.logId, conversationId: e.body.conversationId, ownerRoots: [] };
        out.set(h, listed);
      }
      const root = e.body.ownerRoot;
      if (root && !listed.ownerRoots.some(r => hexOf(r) === hexOf(root)))
        listed.ownerRoots.push(root);
    }
    const answer = all === "unknown" ? "unknown" : all.length > 0 ? "entries" : "empty";
    return { answer, listed: [...out.values()] };
  }

  /**
   * Every entry of the index, in its order, opened when it is this index's (else junk).
   *
   * An index nothing was ever put to (`GROUP_INDEX_UNKNOWN` on the first page: no pin — an
   * account pins its index when its words first derive it, so this account never
   * had one) is answered `unknown`, said by name (`glog.index_never_put`), not a failure. It is
   * asked only of page 0: an index with a pin has no unknown pages, so a later one is thrown.
   */
  private async readAll(
    indexSign: GlogSigningKey,
    indexKem: GlogHybridKey,
  ): Promise<Array<{ blob: Uint8Array; body: IndexEntryBody | null }> | "unknown"> {
    const indexId = indexIdOf(indexSign.public);
    const key = {
      form: "hybrid" as const,
      x25519Secret: indexKem.x25519Secret,
      mlkemSeed: indexKem.mlkemSeed,
    };
    const out: Array<{ blob: Uint8Array; body: IndexEntryBody | null }> = [];
    for (let page = 0; ; page++) {
      const unixMinute = Math.floor(this.deps.nowMs() / 60_000);
      const counter = Math.floor(this.deps.random() * 2 ** 32);
      let ans: { entries: Uint8Array[]; more: boolean };
      try {
        ans = await this.deps.transport.indexGet({
          indexId,
          page,
          unixMinute,
          counter,
          sig: ed25519Sign(indexSign.seed, indexReadMessage(indexId, page, unixMinute, counter)),
        });
      } catch (err) {
        if (page === 0 && err instanceof GroupIndexUnknownError) {
          logger.info("glog.index_never_put", {});
          return "unknown";
        }
        throw err;
      }
      // A session can add junk (bounded): it does not open, and is kept as junk.
      for (const blob of ans.entries) out.push({ blob, body: openIndexEntry(indexId, key, blob) });
      if (!ans.more) break;
    }
    return out;
  }

  /**
   * The prune runner, while this device holds `index_sign` (the way back): duplicates, entries whose logs answer `GLOG_UNKNOWN` or `GLOG_GONE`, and junk that
   * does not open under this index's key (a session's additions: not an entry of the account's).
   * Never "no wrap" during the way back; outside it, only when this device's projection says
   * the account is not a member. Batches of at most 256 entry ids, each signed apart.
   */
  async prune(
    indexSign: GlogSigningKey,
    indexKem: GlogHybridKey,
    probe: (logId: Uint8Array) => Promise<"member" | "no-wrap" | "unknown" | "gone">,
    ctx: { wayBack: boolean; notMember: (logIdHex: string) => boolean; onlyWhenFull: boolean },
  ): Promise<number> {
    const indexId = indexIdOf(indexSign.public);
    const read = await this.readAll(indexSign, indexKem);
    const all = read === "unknown" ? [] : read;
    // The server holds at most 256 entries per index: a full index refuses the next put.
    if (ctx.onlyWhenFull && all.length < GROUP_INDEX_MAX_ENTRIES) return 0;
    if (all.length === 0) return 0;
    const answers = new Map<string, "member" | "no-wrap" | "unknown" | "gone">();
    for (const e of all) {
      if (!e.body) continue;
      const h = hexOf(e.body.logId);
      if (!answers.has(h)) answers.set(h, await probe(e.body.logId));
    }
    const junk = all.flatMap((e, i) => (e.body ? [] : [i]));
    const listed = all.flatMap((e, i) =>
      e.body
        ? [
            {
              i,
              logIdHex: hexOf(e.body.logId),
              ownerRootHex: e.body.ownerRoot ? hexOf(e.body.ownerRoot) : null,
              answer: answers.get(hexOf(e.body.logId))!,
            },
          ]
        : [],
    );
    const pruned = pruneCandidates(listed, ctx).map(k => listed[k].i);
    const ids = [...new Set([...junk, ...pruned])]
      .sort((a, b) => a - b)
      .map(i => sha256(all[i].blob));
    let deleted = 0;
    for (let at = 0; at < ids.length; at += 256) {
      const entryIds = ids.slice(at, at + 256);
      const unixMinute = Math.floor(this.deps.nowMs() / 60_000);
      const counter = Math.floor(this.deps.random() * 2 ** 32);
      const ans = await this.deps.transport.indexPrune({
        indexId,
        entryIds,
        unixMinute,
        counter,
        sig: ed25519Sign(indexSign.seed, indexPruneMessage(indexId, entryIds, unixMinute, counter)),
      });
      deleted += ans.deleted;
    }
    logger.info("glog.index_pruned", { entries: all.length, deleted, junk: junk.length });
    return deleted;
  }
}

/**
 * Pruning, for a holder of `index_sign` with a full index: duplicates (an entry naming the
 * `log_id` AND the owner root another kept entry names: entries of one log with different
 * roots are kept, since only the log says which root is its owner key's) and logs
 * that answer `GLOG_UNKNOWN` or `GLOG_GONE`; never "no wrap" during the way back, and outside
 * it only when this device's projection says it is not a member. Pure: the entries to prune,
 * by position.
 */
export function pruneCandidates(
  entries: ReadonlyArray<{
    logIdHex: string;
    ownerRootHex?: string | null;
    answer: "member" | "no-wrap" | "unknown" | "gone";
  }>,
  ctx: { wayBack: boolean; notMember: (logIdHex: string) => boolean },
): number[] {
  const seen = new Set<string>();
  const out: number[] = [];
  entries.forEach((e, i) => {
    const key = `${e.logIdHex}:${e.ownerRootHex ?? ""}`;
    if (seen.has(key)) out.push(i);
    else if (e.answer === "unknown" || e.answer === "gone") out.push(i);
    else if (e.answer === "no-wrap" && !ctx.wayBack && ctx.notMember(e.logIdHex)) out.push(i);
    seen.add(key);
  });
  return out;
}
