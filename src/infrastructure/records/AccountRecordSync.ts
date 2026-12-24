/**
 * The account records, as a device writes and follows them.
 * `accountRecord.ts` is the object; this is the traffic.
 *
 * WRITE LOCALLY, SEND LATER. `put(kind, key, body, tx)` runs in the caller's transaction (the
 * user's act): it writes the opened record to the cache, lays its projection, and queues
 * `account-record.put` naming the record id ONLY. The record is sealed when the row FLUSHES,
 * from the cache as it is then, so a row that waited converges on the latest state, and at
 * most one waiting row exists per record (`queuePut` coalesces). The seed is read at that
 * seal (`RecordsRootSource`), never in the user's transaction once the id key is primed.
 *
 * COMPARE-AND-SET, MERGE, AGAIN. A put names the version its body was based on. When another
 * device moved the record first, the server answers `RECORD_VERSION_CONFLICT` with the
 * current version and blob: the flush opens it, merges by the kind's rule (`mergeRecord`),
 * stores the merge (cache + projection) at that version, seals and puts again — at most
 * `MAX_RECORD_CAS_ATTEMPTS` rounds per flush, then a retryable failure so the row backs off
 * (the `ProfileKeyring` rule). Outbox family `record:<record_id>` (outboxOrder.ts) keeps one
 * device from racing itself.
 *
 * FOLLOWING. Every accepted put or delete appends `record.changed {record_id, version}` to
 * the account topic `user/<uid>/records`. The apply handler only records the intent; the
 * drain fetches each record this device holds below that version, as a one-row page of
 * `account-records.list` starting just below its id, and lays it: verbatim when this device
 * has no unsent change of it, merged when it has (the unsent row then puts the merge). A
 * record the server no longer holds was a tombstone the primary removed.
 *
 * THE WHOLE LIST, ONCE. A device that never held a server record (a new device, a recovery)
 * reads `account-records.list` whole before anything else (`ensureListed`), and again when
 * the topic reports its cursor below the prune mark (`onTopicGap`). A whole listing is laid
 * in ONE transaction, so "this device holds a server version of some record" (the test that
 * skips it next time) is true only once a listing committed; every other writer of a server
 * version (a put's ack, a conflict, a fetch) waits for the listing first. A listing begun
 * after a gap named its prune mark moves the topic's cursor to that mark in the same
 * transaction: what the prune deleted is in the listing, what is above the mark is still in
 * the topic and is read from there.
 *
 * THREE FACTS, NEVER ONE. A record that does not open is logged by its reason
 * (`account_record.unreadable`) and left as it was, never laid as absent; a record the server
 * does not hold is `gone`; a record this device holds at the server's version is current.
 */

import { sha256 } from "@/data/crypto/core";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { suiteRefusalVerdict, unhandledSuiteRefusal } from "@/data/crypto/v2/cipherSuite";
import {
  AccountRecordError,
  RECORDS_EPOCH,
  RECORD_ID_PATTERN,
  canonicalJson,
  carryUnknownFieldsWithin,
  deriveRecordIdKey,
  isTombstone,
  mergeRecordWithin,
  nextSetAt,
  openRecord,
  recordIdOf,
  sealRecord,
  unknownFieldsOf,
  validateRecordBody,
  type PlainRecord,
  type RecordBody,
  type RecordKind,
} from "@/data/crypto/v2/accountRecord";
import type {
  AccountRecordRepository,
  CachedRecord,
} from "@/data/repositories/AccountRecordRepository";
import type { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import {
  RpcError,
  type OutboxOpInput,
  type OutboxRow,
  type RpcClient,
} from "@/infrastructure/sync/types";
import { generateUUID } from "@/shared/uuid";
import { deviceTag, recordTag } from "@/shared/logTags";
import {
  projectRecord,
  projectedOf,
  type RecordOrigin,
  type RecordProjectionDeps,
} from "./recordProjections";
import type { RecordsRootSource } from "./recordsRoot";

export const RECORD_PUT_OP = "account-record.put";
export const RECORD_DELETE_OP = "account-record.delete";
export const RECORDS_LIST_OP = "account-records.list";
export const RECORD_CHANGED_EVENT = "record.changed";
/**
 * A whole listing committed (after its commit; the listing's transaction wrote the fact,
 * `account_records_listed`, `AccountRecordRepository.markListed`): a reader that waits for it
 * reads again. The seen notices do (`useNotices`): before it, a device added to the account
 * cannot tell "never seen" from "not listed yet".
 */
export const ACCOUNT_RECORDS_LISTED = "account_records_listed";

/** The account's records became current on this device (`AccountRecordSync.current`). */
export const ACCOUNT_RECORDS_CURRENT = "account_records_current";

/** The account topic the server appends `record.changed` to. */
export const recordsTopic = (userId: string): string => `user/${userId}/records`;

/** One flush tries this many times to win the compare-and-set before it backs off. */
export const MAX_RECORD_CAS_ATTEMPTS = 5;
/** `account-records.list` answers at most this many per page (`oh.AccountRecordsPageMax`). */
export const RECORDS_LIST_PAGE = 100;
/** A tombstone older than this is removed from the server by the primary. */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The server's refusal of a put or delete whose expected version is not the current one. */
export const RECORD_VERSION_CONFLICT = "RECORD_VERSION_CONFLICT";

/**
 * Whether `err` is the server's `RECORD_VERSION_CONFLICT`. Read by its string: the code is
 * one this file names, compared without depending on where the union of codes is extended.
 */
export function isRecordVersionConflict(err: unknown): err is RpcError {
  return err instanceof RpcError && String(err.code) === RECORD_VERSION_CONFLICT;
}

/** The pinned interface C2 and C3 write through, with the listing C4's own use cases need. */
export interface AccountRecords {
  /** Write locally (cache + projection) and queue `account-record.put`, in the caller's transaction. */
  put(kind: RecordKind, key: string, body: unknown, tx: Tx): Promise<void>;
  /**
   * The record's body, or null when this device holds none or holds its tombstone. Through the
   * caller's `tx`; `"fresh"` for a caller holding no transaction that must see a commit that
   * just landed (one read on the write connection); else the read connection.
   */
  read(kind: RecordKind, key: string, via?: Tx | "fresh"): Promise<RecordBody | null>;
  /** Every live record of a kind (tombstones left out). */
  list(kind: RecordKind, tx?: Tx): Promise<Array<{ key: string; body: RecordBody }>>;
}

export type RecordSendOutcome =
  | { kind: "put"; version: number }
  | { kind: "deleted" }
  | { kind: "skipped"; why: "gone" | "put-again" | "deleted-already" };

export interface AccountRecordSyncDeps {
  selfUserId: () => string | null;
  /** This device (the only writer of its own `door-pool` record). */
  ownDeviceId: () => Promise<string>;
  /** Whether this device is the account's primary: the remover of old tombstones. */
  isPrimary: () => Promise<boolean>;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  /** The records topic's cursor: a whole listing begun after a gap moves it to the gap's mark. */
  syncState: Pick<SyncStateRepository, "setLastSeq">;
  repo: Pick<
    AccountRecordRepository,
    | "find"
    | "findByKindKey"
    | "listByKind"
    | "listFilingsOf"
    | "listedOnce"
    | "serverVersions"
    | "markListed"
    | "tombstonesBefore"
    | "write"
    | "setVersion"
    | "raiseVersion"
    | "remove"
    | "want"
    | "wanted"
    | "unwant"
  >;
  projections: Omit<RecordProjectionDeps, "records">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  rpc: Pick<RpcClient, "invoke">;
  root: RecordsRootSource;
  /** A job of the stack: ended and awaited by its shutdown (`lifetime.run`). */
  run: (label: string, work: () => Promise<void>, onFailure: (err: unknown) => void) => void;
  isRunning: () => boolean;
  /**
   * This device's own `door-pool` record reached the server (a put's ack), in the transaction
   * that records its version: from now on another device of the account can deliver here.
   */
  ownPoolLanded?: (tx: Tx) => Promise<void>;
  /** `current()` turned true in this stack (the door pass runs on it: `ACCOUNT_RECORDS_CURRENT`). */
  onCurrent?: () => void;
  now?: () => number;
}

interface ServerRecord {
  record_id: string;
  version: number;
  blob: string;
}

/** The id just below `recordId` in the server's order (32 hex), or null for the lowest id. */
export function recordIdBelow(recordId: string): string | null {
  const n = BigInt(`0x${recordId}`);
  if (n === 0n) return null;
  return (n - 1n).toString(16).padStart(32, "0");
}

const PENDING_PUT = `SELECT EXISTS (
    SELECT 1 FROM outbox
     WHERE op = ? AND json_extract(payload, '$.record_id') = ?
       AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
  ) AS pending`;

export class AccountRecordSync implements AccountRecords {
  /** The record-ID key of this stack's account: maps (kind, key) to an id, opens nothing (recordsRoot.ts). */
  private idKey: Uint8Array | null = null;
  private listing: Promise<void> | null = null;
  private draining = false;
  private rerun = false;
  /** The records topic reached its tip in this stack (`noteCaughtUp`). */
  private caughtUp = false;
  /** A whole listing committed (read once per stack by `ensureListed`). */
  private listed = false;
  /** No fetch owed after the last drain round, and none noted since. */
  private nothingOwed = false;
  /**
   * The device serves the account (`start`): its session is bound to it. Nothing is asked of
   * the server before: it refuses every records call to a session bound to no device, and a
   * new account's device signs up before it is bound. What is noted meanwhile (`noteChanged`,
   * `noteCaughtUp`) is kept and fetched once it serves.
   */
  private serving = false;
  /**
   * The highest prune mark a gap of the records topic named that no committed listing covers
   * yet. Before the device serves it is owed, and listed whole once it does.
   */
  private gapMark: number | null = null;
  /** A gap that named no mark (an older server), seen before the device served. */
  private gapOwedUnmarked = false;
  /** The highest mark a listing of this stack committed the topic's cursor to. */
  private coveredThrough = 0;
  /** The one recovery the sync engine waits for (`onTopicGap`'s answer), owed or running. */
  private gapRecovery: { settled: Promise<void>; settle: () => void } | null = null;
  /** A gap's listing job is running; `healAgain` asks it for one more round. */
  private healing = false;
  private healAgain = false;
  private wasCurrent = false;
  /** What `records.current_changed` said last (a development build's line): false at first. */
  private currentSaid = false;
  /** This device's id once read (`ownDeviceId`), for the lines a laid record writes. */
  private deviceId: string | null = null;

  constructor(private readonly deps: AccountRecordSyncDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private self(): string {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("AccountRecordSync: no signed-in account");
    return self;
  }

  // ---------------------------------------------------------------------------
  // writing (the pinned interface)
  // ---------------------------------------------------------------------------

  async put(kind: RecordKind, key: string, body: unknown, tx: Tx): Promise<void> {
    const self = this.self();
    validateRecordBody(kind, body);
    const held = await this.deps.repo.findByKindKey(kind, key, tx);
    // Deleting what this device never held deletes nothing.
    if (!held && isTombstone(body)) return;
    const recordId = held?.recordId ?? (await this.idOf(kind, key));
    // A writer builds its body from the fields this build knows: the fields a later build
    // wrote in what this device held go on unchanged (forward compatibility).
    // Held to the size bound: carried fields that would not fit give way, by name, never a
    // record that can never be put.
    const setAt = nextSetAt(this.now(), held?.setAt ?? null);
    let next = body;
    if (held) {
      const carried = carryUnknownFieldsWithin({ kind, key, setAt, body }, held.body, self);
      if (carried.dropped) {
        logger.warn("account_record.unknown_fields_dropped", { kind, at: "rewrite", which: "all" });
      }
      next = carried.body;
    }
    await this.store(
      {
        recordId,
        kind,
        key,
        epoch: RECORDS_EPOCH,
        version: held?.version ?? 0,
        setAt,
        body: next,
        deleted: isTombstone(next),
      },
      tx,
      "local",
    );
    await this.queuePut(self, recordId, tx);
  }

  async read(kind: RecordKind, key: string, via?: Tx | "fresh"): Promise<RecordBody | null> {
    const held = await this.deps.repo.findByKindKey(kind, key, via);
    return held && !held.deleted ? held.body : null;
  }

  async list(kind: RecordKind, tx?: Tx): Promise<Array<{ key: string; body: RecordBody }>> {
    const rows = await this.deps.repo.listByKind(kind, tx);
    return rows.filter(r => !r.deleted).map(r => ({ key: r.key, body: r.body }));
  }

  /** Derive the id key once per stack (the seed is read for it); `start` primes it outside any transaction. */
  private async primeIdKey(): Promise<Uint8Array> {
    if (!this.idKey) {
      const self = this.self();
      this.idKey = await this.deps.root.withRoot(root =>
        deriveRecordIdKey(root, self, RECORDS_EPOCH),
      );
    }
    return this.idKey;
  }

  private async idOf(kind: RecordKind, key: string): Promise<string> {
    return recordIdOf(await this.primeIdKey(), kind, key);
  }

  /**
   * The cache row and its projection, in one transaction. `origin` says whose decision it
   * is: this device's own put (`local`), or a record another device wrote that this device
   * lays (`laid`: a listing, a fetch, a merge after a lost compare-and-set), for which the
   * projection also lays what no act of this device will (a DM's conversation).
   */
  private async store(rec: CachedRecord, tx: Tx, origin: RecordOrigin): Promise<void> {
    // What a contact's projection compares the lay with (the doors it brings), read before the
    // row is replaced.
    const held = rec.kind === "contact" ? await this.deps.repo.find(rec.recordId, tx) : null;
    await this.deps.repo.write(
      {
        record_id: rec.recordId,
        kind: rec.kind,
        key: rec.key,
        epoch: rec.epoch,
        version: rec.version,
        set_at: rec.setAt,
        body: canonicalJson(rec.body),
        deleted: rec.deleted ? 1 : 0,
      },
      tx,
    );
    const projected = projectedOf(rec);
    // MUTATION: not passed — every contact record laid reads as new, and raises its doors again.
    if (rec.kind === "contact") projected.before = held && !held.deleted ? held.body : null;
    await projectRecord(projected, this.self(), this.projectionDeps(), tx, origin);
  }

  private projectionDeps(): RecordProjectionDeps {
    return { ...this.deps.projections, records: this.deps.repo, deviceId: this.deviceId };
  }

  /**
   * One waiting row per record: a row still PENDING will read the cache when it flushes and
   * covers this change; an INFLIGHT one may have sealed before it, so a new row is queued.
   */
  private async queuePut(self: string, recordId: string, tx: Tx): Promise<void> {
    const waiting = await tx.get<{ queued: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox WHERE op = ? AND status = 'PENDING'
                       AND json_extract(payload, '$.record_id') = ?) AS queued`,
      [RECORD_PUT_OP, recordId],
    );
    if (waiting?.queued === 1) return;
    await this.deps.outbox.enqueue(tx, {
      op: RECORD_PUT_OP,
      idempotency_key: `${self}:record:${recordId}:${generateUUID()}`,
      payload: { record_id: recordId },
    });
  }

  private async hasUnsentPut(recordId: string, tx: Tx): Promise<boolean> {
    const row = await tx.get<{ pending: number }>(PENDING_PUT, [RECORD_PUT_OP, recordId]);
    return row?.pending === 1;
  }

  // ---------------------------------------------------------------------------
  // sending (the flusher hands `account-record.put` / `.delete` rows here)
  // ---------------------------------------------------------------------------

  async send(row: OutboxRow): Promise<RecordSendOutcome> {
    if (row.op === RECORD_PUT_OP) return this.sendPut(row);
    if (row.op === RECORD_DELETE_OP) return this.sendDelete(row);
    throw new Error(`AccountRecordSync.send: ${row.op} is not a record op`);
  }

  private async sendPut(row: OutboxRow): Promise<RecordSendOutcome> {
    const self = this.self();
    const { record_id: recordId } = JSON.parse(row.payload) as { record_id?: unknown };
    if (typeof recordId !== "string" || !RECORD_ID_PATTERN.test(recordId)) {
      throw new Error("account-record.put payload is not {record_id}");
    }
    await this.ensureListed();
    for (let attempt = 0; attempt < MAX_RECORD_CAS_ATTEMPTS; attempt++) {
      const held = await this.deps.repo.find(recordId, "fresh");
      // Removed from this device since it was queued (its tombstone was dropped): nothing to say.
      if (!held) return { kind: "skipped", why: "gone" };
      const sealed = await this.deps.root.withRoot(root =>
        sealRecord({
          root,
          userId: self,
          kind: held.kind,
          key: held.key,
          setAt: held.setAt,
          body: held.body,
        }),
      );
      if (sealed.recordId !== recordId) {
        throw new Error("account-record.put: the cached record does not seal to its own id");
      }
      const nonce = `${row.idempotency_key}:${attempt}`;
      try {
        const ack = (await this.deps.rpc.invoke(
          RECORD_PUT_OP,
          { record_id: recordId, expected_version: held.version, blob: toBase64(sealed.blob) },
          { idempotencyKey: nonce },
        )) as { version?: unknown } | undefined;
        if (ack?.version !== held.version + 1) {
          throw new Error(
            `account-record.put answered version ${String(ack?.version)} over ${held.version}`,
          );
        }
        const version = held.version + 1;
        const ownPool =
          held.kind === "door-pool" &&
          this.deps.ownPoolLanded !== undefined &&
          held.key === (await this.deps.ownDeviceId());
        await this.deps.db.runInTransaction(async tx => {
          await this.deps.repo.raiseVersion(recordId, version, tx);
          // MUTATION: not told — a restoring device counts its wait from before it could be
          //   answered, and names its sibling while that one is working.
          if (ownPool) await this.deps.ownPoolLanded?.(tx);
        });
        return { kind: "put", version };
      } catch (err) {
        if (!isRecordVersionConflict(err)) throw err;
        await this.absorbConflict(self, recordId, err.details, {
          outbox_id: row.outbox_id,
          attempt: attempt + 1,
        });
      }
    }
    throw new RpcError({
      code: "CONFLICT",
      message: `lost the account-record compare-and-set ${MAX_RECORD_CAS_ATTEMPTS} times in one flush`,
      retryable: true,
      details: { reason: "record_version" },
    });
  }

  /**
   * Two copies merged by the kind's rule (`mergeRecord`), held to the size bound: when the
   * fields a later build wrote would not fit together, they give way by name
   * (`mergeRecordWithin`), and the record stored is one that can be put.
   */
  private mergeWithin(
    local: PlainRecord,
    remote: PlainRecord,
    ownDeviceId: string,
    self: string,
  ): PlainRecord {
    const { record, unknownDropped } = mergeRecordWithin(local, remote, {
      nowMs: this.now(),
      ownDeviceId,
      userId: self,
    });
    if (unknownDropped) {
      logger.warn("account_record.unknown_fields_dropped", {
        kind: local.kind,
        at: "merge",
        which: unknownDropped,
      });
    }
    return record;
  }

  /** The current record a conflict handed back, merged into this device's. */
  private async absorbConflict(
    self: string,
    recordId: string,
    details: Record<string, unknown> | undefined,
    line: { outbox_id: string; attempt: number },
  ): Promise<void> {
    const version = details?.version;
    if (!Number.isSafeInteger(version) || (version as number) < 0) {
      throw new Error("RECORD_VERSION_CONFLICT without the current version");
    }
    const ownDeviceId = await this.deps.ownDeviceId();
    this.deviceId = ownDeviceId;
    // Which record, on which device, and which side's state the merge kept: no user id.
    const base = {
      ...line,
      dev: deviceTag(ownDeviceId),
      record: recordTag(recordId),
    };
    const blob = details?.blob;
    if (blob === undefined || blob === null) {
      logger.info("account_record.version_conflict", { ...base, won: "local", remote: null });
      // The server holds no row (version 0): the next put creates it.
      await this.deps.db.runInTransaction(tx =>
        this.deps.repo.setVersion(recordId, version as number, tx),
      );
      return;
    }
    if (typeof blob !== "string") throw new Error("RECORD_VERSION_CONFLICT with a malformed blob");
    const opened = await this.deps.root.withRoot(root =>
      openRecord({ root, userId: self, recordId, blob: strictBase64(blob) }),
    );
    noteUnknownFields(opened);
    await this.deps.db.runInTransaction(async tx => {
      const held = await this.deps.repo.find(recordId, tx);
      const merged = held ? this.mergeWithin(plainOf(held), opened, ownDeviceId, self) : opened;
      const localPlain = held ? plainOf(held) : null;
      logger.info("account_record.version_conflict", {
        ...base,
        kind: opened.kind,
        local: held ? relationOf(held.body) : null,
        remote: relationOf(opened.body),
        kept: relationOf(merged.body),
        won: wonBy(
          held ? relationOf(held.body) : null,
          relationOf(opened.body),
          relationOf(merged.body),
        ),
        // Every kind, the contact's too: whose write the merge kept, by its
        // set time (a mute, a setting: last writer wins), where the relation says nothing.
        kept_by:
          merged.setAt === opened.setAt && merged.setAt !== localPlain?.setAt
            ? "remote"
            : merged.setAt === localPlain?.setAt && merged.setAt !== opened.setAt
              ? "local"
              : merged.setAt === opened.setAt
                ? "same_time"
                : "merged",
      });
      await this.store(cachedOf(recordId, merged, version as number), tx, "laid");
    });
  }

  private async sendDelete(row: OutboxRow): Promise<RecordSendOutcome> {
    const payload = JSON.parse(row.payload) as { record_id?: unknown; expected_version?: unknown };
    const recordId = payload.record_id;
    const expected = payload.expected_version;
    if (
      typeof recordId !== "string" ||
      !RECORD_ID_PATTERN.test(recordId) ||
      !Number.isSafeInteger(expected)
    ) {
      throw new Error("account-record.delete payload is not {record_id, expected_version}");
    }
    const tombstone = await this.deps.repo.find(recordId, "fresh");
    // Removed from this device since it was queued: the server no longer holds it either.
    if (!tombstone) return { kind: "skipped", why: "deleted-already" };
    // Written again since it was queued: the delete is moot, the newer version stands.
    if (!tombstone.deleted || tombstone.version !== expected) {
      return { kind: "skipped", why: "put-again" };
    }
    try {
      await this.deps.rpc.invoke(
        RECORD_DELETE_OP,
        {
          record_id: recordId,
          expected_version: expected,
          record_digest: recordDigestOf(tombstone),
        },
        { idempotencyKey: row.idempotency_key },
      );
    } catch (err) {
      if (!isRecordVersionConflict(err)) throw err;
      // Written again since this device judged it old: the delete is moot, the new version is fetched.
      const current = err.details?.version;
      if (Number.isSafeInteger(current)) await this.noteChanged(recordId, current as number);
      return { kind: "skipped", why: "put-again" };
    }
    const removed = await this.deps.db.runInTransaction(async tx => {
      const held = await this.deps.repo.find(recordId, tx);
      if (!held || !held.deleted || held.version !== expected) return false;
      await this.deps.repo.remove(recordId, tx);
      return true;
    });
    return removed ? { kind: "deleted" } : { kind: "skipped", why: "deleted-already" };
  }

  // ---------------------------------------------------------------------------
  // following
  // ---------------------------------------------------------------------------

  /**
   * The account's records are current on this device: the records topic caught up in this
   * stack, a whole listing committed, and no fetch is owed or in flight. A device that is not the
   * primary does the account's door duties only then (`dutyHere`): one back after days would
   * otherwise judge every renewal by records its siblings have since changed.
   * MUTATION: always true — a device opened after a week hands every contact a door.
   */
  current(): boolean {
    return this.caughtUp && this.listed && this.nothingOwed && !this.draining;
  }

  /**
   * The sync engine read the records topic to its tip in this stack (`onTopicReachedEnd`): what
   * the account's siblings changed has been heard. The other topics of the account are not this
   * fact's: one of them behind says nothing of the records.
   */
  noteCaughtUp(): void {
    this.caughtUp = true;
    this.sayCurrentChanged();
    this.drain();
  }

  /**
   * In a development build, each change of `current()` and the four facts it is made of: a
   * sibling of a closed primary that never stood in said nothing of which fact held it back.
   * Judged where a fact settles (caught up, listed, a fetch owed, a drain's end), never at a
   * drain's start: every round would say "not current" and back for nothing owed.
   * MUTATION: not said — a device stuck short of current cannot be told from one never asked.
   */
  private sayCurrentChanged(): void {
    const now = this.current();
    if (now === this.currentSaid) return;
    this.currentSaid = now;
    if (__DEV__) {
      logger.info("records.current_changed", {
        current: now,
        caught_up: this.caughtUp,
        listed: this.listed,
        nothing_owed: this.nothingOwed,
        draining: this.draining,
      });
    }
  }

  private sayIfCurrent(): void {
    const now = this.current();
    if (now && !this.wasCurrent) this.deps.onCurrent?.();
    this.wasCurrent = now;
  }

  /**
   * `record.changed`: the server holds `version` of `recordId`. The intent is written in `tx`
   * (`account_records_wanted`, migration 0366), so it commits with the cursor that passed the
   * event; the drain fetches it after. A fetch that fails, or a kill before it, leaves the row
   * for the next start or catch-up.
   * MUTATION: the intent kept in memory — a failed fetch or a kill loses the change for good.
   */
  async noteChanged(recordId: string, version: number, tx?: Tx): Promise<void> {
    // Owed a fetch: not current until it is laid, and said again when it is.
    this.nothingOwed = false;
    this.wasCurrent = false;
    this.sayCurrentChanged();
    if (tx) await this.deps.repo.want(recordId, version, tx);
    else await this.deps.db.runInTransaction(own => this.deps.repo.want(recordId, version, own));
    this.drain();
  }

  /**
   * The records topic's cursor fell below the prune mark: what it skipped is read whole, and
   * the listing moves the cursor to the mark. The answer settles when that listing ended
   * (committed or not), so the sync engine reads the topic again from the mark; it never
   * rejects. A gap that names no mark is listed and answered with nothing, as before.
   */
  onTopicGap(topic: string, prunedThroughSeq: number | null = null): Promise<void> | undefined {
    const self = this.deps.selfUserId();
    if (!self || topic !== recordsTopic(self)) return undefined;
    if (prunedThroughSeq === null) {
      // Before the device serves, nothing is asked: the gap is listed whole by `start`.
      // MUTATION: forgotten — a gap between the first listing and the start is never read.
      if (!this.serving) {
        this.gapOwedUnmarked = true;
        return undefined;
      }
      this.deps.run(
        "account_records.list_whole",
        () => this.listWhole("gap"),
        err => logStepFailure("account_records.list_whole_failed", err, { why: "gap" }),
      );
      return undefined;
    }
    // A mark a committed listing already covered: a read of the cursor from before that
    // commit. Nothing to list; the engine reads the cursor again and finds it healed.
    // MUTATION: listed again — a stale cursor read costs a whole listing.
    if (prunedThroughSeq <= this.coveredThrough) return Promise.resolve();
    const raised = this.gapMark === null || prunedThroughSeq > this.gapMark;
    if (raised) this.gapMark = prunedThroughSeq;
    if (!this.gapRecovery) {
      let settle!: () => void;
      const settled = new Promise<void>(resolve => {
        settle = resolve;
      });
      this.gapRecovery = { settled, settle };
    }
    const { settled } = this.gapRecovery;
    // Every sighting of the same mark joins the one listing owed or running; a higher mark
    // named while it reads gets one more round after it (that listing covers only its own).
    // MUTATION: a listing per sighting — a records wake costs a whole listing each time.
    if (this.serving && (raised || !this.healing)) this.healGap();
    return settled;
  }

  /** The gap's listing, as a job of the stack: round after round while a mark stands. */
  private healGap(): void {
    if (this.healing) {
      this.healAgain = true;
      return;
    }
    this.healing = true;
    this.deps.run(
      "account_records.list_whole",
      async () => {
        try {
          do {
            this.healAgain = false;
            if (!this.deps.isRunning()) return;
            await this.listWhole("gap");
          } while (this.gapMark !== null && this.healAgain);
        } finally {
          this.healing = false;
          // Ended, healed or not: the engine judges by the cursor it reads next.
          this.settleGapRecovery();
        }
      },
      err => logStepFailure("account_records.list_whole_failed", err, { why: "gap" }),
    );
  }

  private settleGapRecovery(): void {
    const recovery = this.gapRecovery;
    this.gapRecovery = null;
    recovery?.settle();
  }

  /**
   * The id key and the first whole listing if this device never had one, awaited by the
   * caller and thrown to it. The serving job runs it to completion BEFORE the first mailbox
   * pull: the listing lays the account's DM conversations, and a deposit for a DM
   * this device does not hold yet is dropped for good by the DM event applier.
   */
  async listFirst(): Promise<void> {
    await this.primeIdKey();
    await this.ensureListed();
  }

  /**
   * Once the device serves: the primary's prune, as a job of the stack. It lists first too
   * (`listFirst`, a no-op once a listing committed in this stack), so a caller that did not
   * run the listing ahead still never prunes before it.
   */
  start(): void {
    this.serving = true;
    this.deps.run(
      "account_records.start",
      async () => {
        try {
          await this.listFirst();
        } finally {
          // A gap named before the device served and not covered by the first listing (or a
          // first listing that failed): its own listing runs now; with none owed, the engine
          // is answered.
          // MUTATION: left out — a device that listed before never heals a gap named meanwhile.
          if (this.gapMark !== null) this.healGap();
          else this.settleGapRecovery();
        }
        if (this.gapOwedUnmarked) {
          this.gapOwedUnmarked = false;
          await this.listWhole("gap");
        }
        // The fetches a failure or a kill left owed (migration 0366).
        this.drain();
        await this.pruneTombstones();
      },
      err => logStepFailure("account_records.start_failed", err),
    );
  }

  /** The stack ends: the id key is wiped and nothing more is fetched. */
  dispose(): void {
    this.idKey?.fill(0);
    this.idKey = null;
    // The engine's continuation must not wait on a stack that ended.
    this.settleGapRecovery();
  }

  private drain(): void {
    // MUTATION: drained before the device serves — refused "bound to no device" after a sign-up.
    if (!this.serving) return;
    if (this.draining) {
      this.rerun = true;
      return;
    }
    this.draining = true;
    this.deps.run(
      "account_records.fetch",
      async () => {
        try {
          do {
            this.rerun = false;
            if (!this.deps.isRunning()) return;
            await this.ensureListed();
            // Read each round: the rows another apply committed meanwhile are in the next one.
            // A failure that says nothing about the record (the network, a rate limit) ends the
            // round and leaves its row and those after it, for the next start or catch-up. Any
            // other failure leaves that record owed and goes on: one record never blocks the rest.
            // MUTATION: stop at any failure — a record that always fails blocks those after it.
            let refused: unknown = null;
            const refusedIds = new Set<string>();
            for (const { recordId, version } of await this.deps.repo.wanted()) {
              try {
                // Answered below the version owed: kept for the next event, and no bar to
                // being current (as a refusal is not).
                // MUTATION: counted as owed — the records never count current, and a sibling of
                //   a closed primary keeps no door, until some later event.
                if (await this.fetchOne(recordId, version)) refusedIds.add(recordId);
              } catch (err) {
                if (isPassingFailure(err)) throw err;
                refused ??= err;
                refusedIds.add(recordId);
              }
            }
            // A record refused for good, or answered below the version owed, does not keep the
            // device from being current: it would not be until some later event, and its door
            // duties would wait for a primary meanwhile.
            const left = await this.deps.repo.wanted();
            this.nothingOwed = left.every(w => refusedIds.has(w.recordId));
            if (refused !== null) throw refused;
          } while (this.rerun);
        } finally {
          this.draining = false;
          this.sayCurrentChanged();
          this.sayIfCurrent();
        }
      },
      err => logStepFailure("account_records.fetch_failed", err),
    );
  }

  /**
   * Fetch `recordId` and lay it. True when the server answered a version below the one owed: the
   * intent stays (the server may not show the change yet) for the next event or start, and does
   * not keep the records from counting current meanwhile.
   */
  private async fetchOne(recordId: string, version: number): Promise<boolean> {
    const held = await this.deps.repo.find(recordId, "fresh");
    if (held && held.version >= version) {
      // Held at that version already: owed nothing, and no request.
      await this.deps.db.runInTransaction(tx => this.deps.repo.unwant(recordId, held.version, tx));
      return false;
    }
    const below = recordIdBelow(recordId);
    const page = await this.listPage(below, 1);
    const hit = page.records.find(r => r.record_id === recordId);
    if (hit) {
      await this.lay([hit], null);
      return hit.version < version;
    } else {
      await this.deps.db.runInTransaction(async tx => {
        await this.layGone(recordId, tx);
        await this.deps.repo.unwant(recordId, version, tx);
      });
    }
    return false;
  }

  private async listPage(
    after: string | null,
    limit: number,
  ): Promise<{ records: ServerRecord[]; more: boolean }> {
    const request: Record<string, unknown> = { limit };
    if (after !== null) request.after_record_id = after;
    const answer = (await this.deps.rpc.invoke(RECORDS_LIST_OP, request)) as
      Record<string, unknown> | undefined;
    const records = answer?.records;
    if (!Array.isArray(records) || typeof answer?.more !== "boolean") {
      throw new Error("account-records.list answered without its records and more");
    }
    for (const r of records as unknown[]) {
      const rec = r as Partial<ServerRecord>;
      if (
        typeof rec?.record_id !== "string" ||
        !RECORD_ID_PATTERN.test(rec.record_id) ||
        !Number.isSafeInteger(rec.version) ||
        (rec.version as number) < 1 ||
        typeof rec.blob !== "string"
      ) {
        throw new Error("account-records.list answered a record without its id, version and blob");
      }
    }
    return { records: records as ServerRecord[], more: answer.more };
  }

  /**
   * Once per stack: a device on which no whole listing ever committed (`account_records_listed`,
   * written by the listing's own transaction) reads them all before any other writer of a server
   * version may write one. A failure is retried by the next caller.
   */
  async ensureListed(): Promise<void> {
    if (!this.listing) {
      this.listing = (async () => {
        const listed = await this.deps.repo.listedOnce();
        if (!listed) await this.listWhole("first");
        this.listed = true;
        this.sayCurrentChanged();
      })();
      this.listing.catch(() => {
        this.listing = null;
      });
    }
    await this.listing;
  }

  /** Read every record the server holds and lay the lot in one transaction. */
  async listWhole(why: "first" | "gap" | "asked"): Promise<void> {
    // The mark this listing covers is the one standing BEFORE its first request: every event
    // at or below it was committed with its record before the gap answer named it.
    // MUTATION: read after the pages — a mark named mid-listing is passed without being read.
    const covers = this.gapMark;
    const all: ServerRecord[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await this.listPage(after, RECORDS_LIST_PAGE);
      all.push(...page.records);
      if (!page.more || page.records.length === 0) break;
      after = page.records[page.records.length - 1].record_id;
    }
    const listed = new Set(all.map(r => r.record_id));
    await this.lay(all, listed, covers);
    if (covers !== null) {
      this.coveredThrough = Math.max(this.coveredThrough, covers);
      if (this.gapMark !== null && this.gapMark <= covers) {
        this.gapMark = null;
        this.settleGapRecovery();
      }
    }
    logger.info("account_records.listed", { why, records: all.length, cursor_to: covers });
  }

  /**
   * Open `records` (one seed read for the batch) and lay them in one transaction. `listed`,
   * for a whole listing, is every id the server holds: a record this device holds at a server
   * version and the listing lacks is gone.
   */
  private async lay(
    records: ServerRecord[],
    listed: Set<string> | null,
    covers: number | null = null,
  ): Promise<void> {
    const self = this.self();
    /** Fetched and refused by name: the fetch owed for them is done, the record stays as held. */
    const unreadable: Array<{ recordId: string; version: number }> = [];
    const opened = await this.deps.root.withRoot(root =>
      records.flatMap(r => {
        try {
          return [
            {
              version: r.version,
              rec: openRecord({
                root,
                userId: self,
                recordId: r.record_id,
                blob: strictBase64(r.blob),
              }),
            },
          ];
        } catch (err) {
          const reason = unreadableRecordReason(err);
          if (reason === null) throw err;
          // Left as this device holds it, never laid as absent: unreadable is its own fact.
          unreadable.push({ recordId: r.record_id, version: r.version });
          logger.warn("account_record.unreadable", {
            recordId: r.record_id,
            version: r.version,
            reason,
          });
          return [];
        }
      }),
    );
    for (const { rec } of opened) noteUnknownFields(rec);
    const ownDeviceId = await this.deps.ownDeviceId();
    this.deviceId = ownDeviceId;
    await this.deps.db.runInTransaction(async tx => {
      for (const { version, rec } of opened) {
        // The fetch owed for this record at this version is answered by this lay, in its tx.
        // MUTATION: unwanted outside the lay's transaction — a crash between them owes nothing.
        await this.deps.repo.unwant(rec.recordId, version, tx);
        const held = await this.deps.repo.find(rec.recordId, tx);
        if (held && held.version >= version) continue;
        const merged =
          held && (await this.hasUnsentPut(rec.recordId, tx))
            ? this.mergeWithin(plainOf(held), rec, ownDeviceId, self)
            : rec;
        await this.store(cachedOf(rec.recordId, merged, version), tx, "laid");
      }
      for (const u of unreadable) await this.deps.repo.unwant(u.recordId, u.version, tx);
      if (listed) {
        for (const recordId of (await this.deps.repo.serverVersions(tx)).keys()) {
          if (!listed.has(recordId)) await this.layGone(recordId, tx);
        }
        // Each record laid above answered its own fetch owed, at or below the version listed.
        // An intent written while the listing read its pages, for a newer version, stays and is
        // fetched: the listing is no answer to a change it did not see.
        // MUTATION: every intent cleared — a change made while the first listing ran is lost.
        await this.deps.repo.markListed(this.now(), tx);
        // The topic's cursor to the mark, in the listing's own transaction: never one without
        // the other. A MAX, so a cursor already past the mark stays.
        // MUTATION: written after the commit — a crash between them leaves the gap for good.
        if (covers !== null) await this.deps.syncState.setLastSeq(recordsTopic(self), covers, tx);
        tx.emit(ACCOUNT_RECORDS_LISTED);
      }
    });
  }

  /** The server holds no row for `recordId`. */
  private async layGone(recordId: string, tx: Tx): Promise<void> {
    const held = await this.deps.repo.find(recordId, tx);
    if (!held) return;
    if (await this.hasUnsentPut(recordId, tx)) {
      // This device's unsent change creates it again.
      await this.deps.repo.setVersion(recordId, 0, tx);
      return;
    }
    await this.deps.repo.remove(recordId, tx);
    await projectRecord(
      { ...projectedOf(held), body: null },
      this.self(),
      this.projectionDeps(),
      tx,
      "laid",
    );
  }

  /** The primary removes tombstones older than the retention from the server. */
  private async pruneTombstones(): Promise<void> {
    if (!(await this.deps.isPrimary())) return;
    const bound = nextSetAt(this.now() - TOMBSTONE_RETENTION_MS, null);
    const queued = await this.deps.db.runInTransaction(async tx => {
      let n = 0;
      for (const t of await this.deps.repo.tombstonesBefore(bound, tx)) {
        if (await this.hasUnsentPut(t.recordId, tx)) continue;
        await this.deps.outbox.enqueue(tx, {
          op: RECORD_DELETE_OP,
          idempotency_key: `record-delete:${t.recordId}:${t.version}`,
          payload: { record_id: t.recordId, expected_version: t.version },
        });
        n++;
      }
      return n;
    });
    if (queued > 0) logger.info("account_records.tombstones_queued", { count: queued });
  }
}

/**
 * The delete's `record_digest`: which tombstone it removes, part of the server's
 * request key with the record and the version. A record deleted, written again and deleted
 * again at the same version is another tombstone (its clock moved), so another request; the
 * same delete sent again names the same one and is answered as it was.
 */
export function recordDigestOf(r: CachedRecord): string {
  const plain = plainOf(r);
  return toHex(
    sha256(
      new TextEncoder().encode(
        canonicalJson({ kind: plain.kind, key: plain.key, set_at: plain.setAt, body: plain.body }),
      ),
    ),
  );
}

/** A contact record's state and generation, for a conflict's line; null for another kind. */
function relationOf(body: unknown): { state: string; gen: number } | null {
  const b = body as { state?: unknown; generation?: unknown } | null;
  return b && typeof b.state === "string" && typeof b.generation === "number"
    ? { state: b.state, gen: b.generation }
    : null;
}

/** Which side's state the merge kept: `local`, `remote`, both alike (`same`), or not a contact. */
function wonBy(
  local: { state: string; gen: number } | null,
  remote: { state: string; gen: number } | null,
  kept: { state: string; gen: number } | null,
): "local" | "remote" | "same" | null {
  if (!kept || !remote) return null;
  const is = (a: { state: string; gen: number } | null) =>
    a !== null && a.state === kept.state && a.gen === kept.gen;
  if (is(local) && is(remote)) return "same";
  if (is(remote)) return "remote";
  return "local";
}

function plainOf(r: CachedRecord): PlainRecord {
  return { kind: r.kind, key: r.key, setAt: r.setAt, body: r.body };
}

function cachedOf(recordId: string, r: PlainRecord, version: number): CachedRecord {
  return {
    recordId,
    kind: r.kind,
    key: r.key,
    epoch: RECORDS_EPOCH,
    version,
    setAt: r.setAt,
    body: r.body,
    deleted: isTombstone(r.body),
  };
}

/** Standard base64 that round-trips exactly: a blob in any other form is not the one the server stores. */
function strictBase64(text: string): Uint8Array {
  const bytes = fromBase64(text);
  if (toBase64(bytes) !== text) {
    throw new AccountRecordError("record-malformed", "the blob is not standard base64");
  }
  return bytes;
}

/** A failure that says nothing about the record: the network, a timeout, a rate limit. */
function isPassingFailure(err: unknown): boolean {
  if (err instanceof RpcError) return err.retryable;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** `record.changed {record_id, version}` on the records topic: the intent, fetched after. */
export function applyRecordChanged(sync: Pick<AccountRecordSync, "noteChanged">): ApplyHandler {
  return async (data, tx) => {
    const recordId = data.record_id;
    const version = data.version;
    if (
      typeof recordId !== "string" ||
      !RECORD_ID_PATTERN.test(recordId) ||
      !Number.isSafeInteger(version)
    ) {
      throw new Error("record.changed without its record_id and version");
    }
    await sync.noteChanged(recordId, version as number, tx);
  };
}

export function registerAccountRecordApplyHandlers(
  engine: Pick<SyncEngine, "registerHandler">,
  sync: Pick<AccountRecordSync, "noteChanged">,
): void {
  engine.registerHandler(RECORD_CHANGED_EVENT, applyRecordChanged(sync));
}

/** Why a record does not open, by name: the record's own refusal or the registry's; `null` otherwise. */
/** The (kind, path) pairs already logged: once each per process. */
const unknownFieldsLogged = new Set<string>();

/**
 * A record a later build wrote, with fields this build does not know: valid, the fields kept
 * and inert. Said once per kind and path, never with a value.
 */
function noteUnknownFields(rec: PlainRecord): void {
  for (const path of unknownFieldsOf(rec.kind, rec.body)) {
    const seen = `${rec.kind}:${path}`;
    if (unknownFieldsLogged.has(seen)) continue;
    unknownFieldsLogged.add(seen);
    logger.info("account_record.unknown_field", { kind: rec.kind, field: path });
  }
}

function unreadableRecordReason(err: unknown): string | null {
  if (err instanceof AccountRecordError) return err.reason;
  const refusal = suiteRefusalVerdict(err);
  if (refusal === null) return null;
  switch (refusal.kind) {
    case "unsupported":
      return "unsupported-suite";
    case "wrong-scope":
      return "wrong-scope";
    case "missing":
      return "no-suite";
    case "mismatch":
      return "suite-mismatch";
    default:
      return unhandledSuiteRefusal(refusal);
  }
}
