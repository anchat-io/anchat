/**
 * The account records: the account's own state —
 * mutes, chat pins, folders, filings, backgrounds, blocks, contacts, doors — sealed to its own
 * devices under a root derived from the seed, kept by a server that cannot open them.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of the headers of accountRecord.ts / AccountRecordSync.ts / recordProjections.ts.
 *
 *   1. the object: the root, keys and ids against independent vectors; the exact sealed bytes;
 *      every refusal by its name;
 *   2. the merge rule of each kind;
 *   3. the traffic: a put writes the cache, the projection and ONE queued row in the user's
 *      transaction; the flush seals and compares-and-sets, merging what it lost to, at most
 *      five rounds; a change on the topic is fetched and laid (verbatim, or merged over an
 *      unsent change); a new device lists everything once; a record the server no longer
 *      holds leaves; the seed is read only to seal or open;
 *   4. the projections the screens read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vectors from "../vectors/account-record.json";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, TEST_SEED, type RecordsHarness } from "../helpers/accountRecords";
import { makeRow } from "../helpers/outbox";
import { AccountRecordRepository } from "@/data/repositories/AccountRecordRepository";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  AccountRecordError,
  MAX_RECORD_BLOB_BASE64,
  RECORDS_EPOCH,
  deriveRecordIdKey,
  deriveRecordKey,
  deriveRecordsRoot,
  mergeRecord,
  openRecord,
  recordIdOf,
  sealRecord,
  type ContactBody,
  type PlainRecord,
  type RecordBody,
  type RecordKind,
} from "@/data/crypto/v2/accountRecord";
import {
  MAX_RECORD_CAS_ATTEMPTS,
  RECORDS_LIST_PAGE,
  RECORD_PUT_OP,
  applyRecordChanged,
  recordDigestOf,
  recordIdBelow,
  recordsTopic,
} from "@/infrastructure/records/AccountRecordSync";
import { RecordsRootUnavailableError, seedRecordsRoot } from "@/infrastructure/records/recordsRoot";
import { logger } from "@/infrastructure/logger";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";

const hex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const SEED = hex(vectors.seed_hex);
const USER = vectors.user_id;
const ROOT = deriveRecordsRoot(SEED);

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof AccountRecordError) return e.reason;
    if (e instanceof UnsupportedSuiteError) return "UnsupportedSuiteError";
    return `other: ${(e as Error).message}`;
  }
  return "opened";
};

// -----------------------------------------------------------------------------
// 1. The object
// -----------------------------------------------------------------------------

describe("the records root comes from the seed", () => {
  it("HKDF-SHA256(seed, salt '', info 'anchat-account-records-v1', 32), and the record keys from it", () => {
    // MUTATION (another label, or a random root): the vectors' root.
    expect(toHex(ROOT)).toBe(vectors.records_root_hex);
    expect(TEST_SEED).toEqual(SEED);
    expect(toHex(deriveRecordKey(ROOT, USER, RECORDS_EPOCH))).toBe(vectors.record_key_hex);
    expect(toHex(deriveRecordIdKey(ROOT, USER, RECORDS_EPOCH))).toBe(vectors.record_id_key_hex);
  });

  it("files a (kind, key) under an HMAC id, never a readable key", () => {
    const idKey = deriveRecordIdKey(ROOT, USER, RECORDS_EPOCH);
    for (const v of vectors.ids) {
      expect(recordIdOf(idKey, v.kind as RecordKind, v.key)).toBe(v.record_id);
    }
  });

  it("reads and writes one epoch: another is refused by name, never tried", () => {
    // MUTATION (epochs accepted): a key derived for epoch 2.
    expect(reasonOf(() => deriveRecordKey(ROOT, USER, 2))).toBe("record-bound-mismatch");
  });
});

describe("the sealed form", () => {
  it("is exactly u8 1 ‖ u8 suite ‖ u32be e ‖ nonce ‖ secretbox(Padmé(plain)), byte for byte", () => {
    for (const v of vectors.sealed) {
      const sealed = sealRecord({
        root: ROOT,
        userId: USER,
        kind: v.kind as RecordKind,
        key: v.key,
        setAt: v.set_at,
        body: v.body as RecordBody,
        nonce: hex(v.nonce),
      });
      // MUTATION (a field out of order, a key unsorted, content padding off): another blob.
      expect([v.kind, v.key, sealed.recordId]).toEqual([v.kind, v.key, v.record_id]);
      expect([v.kind, v.key, toBase64(sealed.blob)]).toEqual([v.kind, v.key, v.blob]);
    }
  });

  it("opens back to what was sealed, with its kind, key, clock and body", () => {
    for (const v of vectors.sealed) {
      const opened = openRecord({
        root: ROOT,
        userId: USER,
        recordId: v.record_id,
        blob: fromBase64(v.blob),
      });
      expect(opened).toEqual({
        recordId: v.record_id,
        epoch: RECORDS_EPOCH,
        kind: v.kind,
        key: v.key,
        setAt: v.set_at,
        body: v.body,
      });
    }
  });

  it("refuses each bad record by its own name, never as one", () => {
    for (const v of vectors.refusals) {
      const got = reasonOf(() =>
        openRecord({ root: ROOT, userId: USER, recordId: v.record_id, blob: fromBase64(v.blob) }),
      );
      // MUTATION (any bound check dropped, or every failure reported as a decrypt failure):
      // that case opens or names the wrong fact.
      expect([v.name, got]).toEqual([v.name, v.expect]);
    }
  });

  it("holds the client's bounds equal to the server's (oramahost/accountrecords.go)", () => {
    const go = readFileSync(
      join(__dirname, "../../serverless/oramahost/accountrecords.go"),
      "utf8",
    );
    const constant = (name: string) =>
      Number(go.match(new RegExp(`\\b${name}\\s*=\\s*(\\d+)`))?.[1]);
    // MUTATION: leave MAX_RECORD_BLOB_BASE64 at 16384.
    expect(constant("AccountRecordBlobMax")).toBe(MAX_RECORD_BLOB_BASE64);
    expect(constant("AccountRecordsPageMax")).toBe(RECORDS_LIST_PAGE);
  });

  it("refuses to seal what the server would refuse for its size", () => {
    const big = "x".repeat(MAX_RECORD_BLOB_BASE64);
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "folder",
          key: "f",
          setAt: 1024,
          body: { name: big, order: 0 },
        }),
      ),
    ).toBe("record-too-large");
  });

  it("keeps C5's directory secret as {value, y, published}, keyed by form", () => {
    const body = { value: "marta", y: "eQ==", published: "0123456789abcdef0123456789abcdef" };
    const sealed = sealRecord({
      root: ROOT,
      userId: USER,
      kind: "directory-secret",
      key: "username",
      setAt: 1024,
      body,
    });
    expect(
      openRecord({ root: ROOT, userId: USER, recordId: sealed.recordId, blob: sealed.blob }).body,
    ).toEqual(body);
    // Never published yet: null, as the publisher writes it (an
    // integer here refused every secret the publisher put).
    expect(() =>
      sealRecord({
        root: ROOT,
        userId: USER,
        kind: "directory-secret",
        key: "username",
        setAt: 1024,
        body: { ...body, published: null },
      }),
    ).not.toThrow();
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "directory-secret",
          key: "username",
          setAt: 1024,
          body: { ...body, published: 29_376_000 } as never,
        }),
      ),
    ).toBe("record-malformed");
    // MUTATION (the shape loosened or another key accepted): these seal.
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "directory-secret",
          key: "username",
          setAt: 1024,
          body: { y: "eQ==" } as never,
        }),
      ),
    ).toBe("record-malformed");
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "directory-secret",
          key: "email",
          setAt: 1024,
          body,
        }),
      ),
    ).toBe("record-malformed");
  });

  it("refuses a body that is not its kind's before sealing it", () => {
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "mute",
          key: "c",
          setAt: 1024,
          body: { muted_until: 5 } as never,
        }),
      ),
    ).toBe("record-malformed");
    // A field a later build wrote is no reason to refuse.
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "mute",
          key: "c",
          setAt: 1024,
          body: { muted_until: null, extra: 1 } as never,
        }),
      ),
    ).toBe("opened");
  });
});

// -----------------------------------------------------------------------------
// 2. Merge, per kind
// -----------------------------------------------------------------------------

const ctx = { nowMs: 1_762_560_000_000, ownDeviceId: "dev-a" };
const rec = (kind: RecordKind, key: string, setAt: number, body: RecordBody): PlainRecord => ({
  kind,
  key,
  setAt,
  body,
});

describe("merge", () => {
  it("last writer wins on set_at for the plain kinds, a tombstone included, the same either way round", () => {
    const older = rec("mute", "c", 100, { muted_until: null });
    const newer = rec("mute", "c", 200, { deleted: true });
    // MUTATION (the remote always wins): the older mute back over the unmute.
    expect(mergeRecord(older, newer, ctx)).toEqual(newer);
    expect(mergeRecord(newer, older, ctx)).toEqual(newer);
  });

  it("a tie on the clock goes to the same side on both devices", () => {
    const a = rec("background", "c", 100, { background_id: "aurora" });
    const b = rec("background", "c", 100, { background_id: "dunes" });
    expect(mergeRecord(a, b, ctx)).toEqual(mergeRecord(b, a, ctx));
  });

  const contact = (over: Partial<ContactBody>): ContactBody => ({
    conversation_id: "dm-1",
    generation: 1,
    state: "active",
    state_at: 10,
    doors_from_peer: [],
    doors_to_peer: [],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
    ...over,
  });
  const nowMin = Math.floor(ctx.nowMs / 60_000);

  it("a contact's state: one DM by its phase, other relations by generation, then rank, then time", () => {
    const merged = (l: Partial<ContactBody>, r: Partial<ContactBody>) =>
      (
        mergeRecord(rec("contact", "p", 1, contact(l)), rec("contact", "p", 2, contact(r)), ctx)
          .body as ContactBody
      ).state;
    // MUTATION (state by set_at alone): a newer "requested" over an older close.
    expect(merged({ state: "closed", state_at: 5 }, { state: "requested_out", state_at: 9 })).toBe(
      "closed",
    );
    // A new relation (a request always draws a new conversation) wins by its generation.
    expect(
      merged(
        { state: "closed", generation: 1 },
        { state: "requested_in", generation: 2, conversation_id: "dm-2" },
      ),
    ).toBe("requested_in");
    // A copy of the SAME DM laid at a higher generation (review fix 5) never reopens its close.
    // MUTATION (generation first for one DM): the request is back.
    expect(
      merged({ state: "closed", generation: 1 }, { state: "requested_in", generation: 2 }),
    ).toBe("closed");
    expect(merged({ state: "active", state_at: 5 }, { state: "active", state_at: 9 })).toBe(
      "active",
    );
  });

  it("a contact's doors are a union, closed at the latest close, a door past its life by a day dropped", () => {
    const l = contact({
      doors_from_peer: [
        { door_id: "d1", token: "t1", expires_min: nowMin + 100, issuer_device: "x" },
        { door_id: "d0", token: "t0", expires_min: nowMin - 1441, issuer_device: "x" },
      ],
      doors_to_peer: [
        {
          door_id: "m1",
          token: "u1",
          expires_min: nowMin + 100,
          issued_by_device: "dev-a",
          handed_at: 1,
        },
        // Handed long ago and closed on the server: it leaves the record.
        {
          door_id: "m0",
          token: "u0",
          expires_min: nowMin - 1441,
          issued_by_device: "dev-a",
          handed_at: 0,
        },
      ],
    });
    const r = contact({
      doors_from_peer: [
        { door_id: "d1", token: "t1", expires_min: nowMin + 100, issuer_device: "x", closed_at: 7 },
        { door_id: "d2", token: "t2", expires_min: nowMin + 200, issuer_device: "y" },
      ],
      doors_to_peer: [
        {
          door_id: "m2",
          token: "u2",
          expires_min: nowMin + 200,
          issued_by_device: "dev-b",
          handed_at: 2,
        },
      ],
      peer_ring_key: { key: "A".repeat(43) + "=", generation: 2 },
    });
    const m = mergeRecord(rec("contact", "p", 1, l), rec("contact", "p", 2, { ...r }), ctx)
      .body as ContactBody;
    // MUTATION (one side's list wins): a door the other device was handed is lost.
    expect(m.doors_from_peer.map(d => [d.door_id, d.closed_at ?? null])).toEqual([
      ["d1", 7],
      ["d2", null],
    ]);
    // MUTATION (expired handed doors kept): m0 comes back, and a contact's record
    // grows with every renewal for the life of the relation.
    expect(m.doors_to_peer.map(d => d.door_id)).toEqual(["m1", "m2"]);
    // MUTATION (one side's ring key kept): a contact's newer ring key is lost on a device.
    expect(m.peer_ring_key).toEqual({ key: "A".repeat(43) + "=", generation: 2 });
  });

  it("the roster version a peer said it holds: the LOWER of two kept, one side's kept alone", () => {
    const m = (l: number | undefined, r: number | undefined) =>
      (
        mergeRecord(
          rec("contact", "p", 1, contact(l === undefined ? {} : { peer_holds_roster: l })),
          rec("contact", "p", 2, contact(r === undefined ? {} : { peer_holds_roster: r })),
          ctx,
        ).body as ContactBody
      ).peer_holds_roster;
    // MUTATION (the higher kept): a proof starts past what the peer holds, and it is refused.
    expect(m(3, 5)).toBe(3);
    expect(m(5, 3)).toBe(3);
    expect(m(undefined, 4)).toBe(4);
    expect(m(undefined, undefined)).toBeUndefined();
  });

  it("a contact's exemptions go by their own set_at, not the record's", () => {
    const l = contact({
      exempt: { ghost_trail: true, wallet_cloak: false, voice_mask: false, set_at: 50 },
    });
    const r = contact({
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 40 },
    });
    const m = mergeRecord(rec("contact", "p", 1, l), rec("contact", "p", 99, r), ctx)
      .body as ContactBody;
    expect(m.exempt.ghost_trail).toBe(true);
  });

  it("own doors are a union; a door pool is its own device's alone", () => {
    const own = mergeRecord(
      rec("own-doors", "self", 1, {
        doors: [{ door_id: "a", token: "t", kind: "contact", expires_min: nowMin + 9 }],
      }),
      rec("own-doors", "self", 2, {
        doors: [{ door_id: "b", token: "u", kind: "contact", expires_min: nowMin + 9 }],
      }),
      ctx,
    );
    expect((own.body as { doors: { door_id: string }[] }).doors.map(d => d.door_id)).toEqual([
      "a",
      "b",
    ]);
    const mine = rec("door-pool", "dev-a", 1, { doors: [] });
    const theirs = rec("door-pool", "dev-a", 9, {
      doors: [{ door_id: "z", token: "t", kind: "contact", expires_min: 1 }],
    });
    // MUTATION (door-pool merged like the others): another device rewrites this one's pool.
    expect(mergeRecord(mine, theirs, ctx).body).toEqual({ doors: [] });
    const theirsB = { ...theirs, key: "dev-b" };
    expect(mergeRecord(rec("door-pool", "dev-b", 1, { doors: [] }), theirsB, ctx).body).toEqual(
      theirsB.body,
    );
  });
});

// -----------------------------------------------------------------------------
// 3. The traffic, over a server that keeps records as the wire does
// -----------------------------------------------------------------------------

/** account-record.put / account-records.list / account-record.delete, as the server keeps them. */
function recordServer() {
  const rows = new Map<string, { version: number; blob: string }>();
  const calls: string[] = [];
  const deletes: Record<string, unknown>[] = [];
  let beforePut: ((id: string) => void) | null = null;
  return {
    rows,
    calls,
    deletes,
    beforeEachPut(fn: (id: string) => void) {
      beforePut = fn;
    },
    invoke: (async (op: string, p: Record<string, unknown>) => {
      calls.push(op);
      if (op === "account-record.put") {
        const id = p.record_id as string;
        beforePut?.(id);
        const cur = rows.get(id);
        if ((cur?.version ?? 0) !== p.expected_version) {
          throw new RpcError({
            code: "RECORD_VERSION_CONFLICT" as never,
            message: "version",
            retryable: false,
            details: cur ? { version: cur.version, blob: cur.blob } : { version: 0 },
          });
        }
        const version = (cur?.version ?? 0) + 1;
        rows.set(id, { version, blob: p.blob as string });
        return { version };
      }
      if (op === "account-records.list") {
        const after = (p.after_record_id as string | undefined) ?? "";
        const limit = p.limit as number;
        const ids = [...rows.keys()].filter(id => id > after).sort();
        const page = ids.slice(0, limit);
        return {
          records: page.map(id => ({ record_id: id, ...rows.get(id)! })),
          more: ids.length > limit,
        };
      }
      if (op === "account-record.delete") {
        deletes.push(p);
        // As the function: the tombstone's digest is part of the request key.
        if (typeof p.record_digest !== "string" || !/^[0-9a-f]{64}$/.test(p.record_digest)) {
          throw new RpcError({
            code: "VALIDATION_FAILED" as never,
            message: "record_digest",
            retryable: false,
          });
        }
        const id = p.record_id as string;
        const cur = rows.get(id);
        if (!cur || cur.version !== p.expected_version) {
          throw new RpcError({
            code: "RECORD_VERSION_CONFLICT" as never,
            message: "version",
            retryable: false,
            details: { version: cur?.version ?? 0 },
          });
        }
        rows.delete(id);
        return { deleted: true };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
}

const outboxRows = (f: LocalDbFixture) =>
  f.raw
    .prepare(`SELECT * FROM outbox WHERE op LIKE 'account-record.%' ORDER BY rowid`)
    .all() as unknown as OutboxRow[];

/** Flush every waiting record row the way the flusher hands them over. */
async function flush(f: LocalDbFixture, h: RecordsHarness) {
  for (const row of outboxRows(f).filter(r => r.status === "PENDING")) {
    f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(row.outbox_id);
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

describe("a put", () => {
  let f: LocalDbFixture;
  let h: RecordsHarness;
  beforeEach(async () => {
    f = await makeLocalDb();
    h = makeRecords(f, { userId: USER, rpc: recordServer() });
  });
  afterEach(async () => f.close());

  it("writes the cache, the projection and ONE queued row naming only the record id, in one transaction", async () => {
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    await f.db.runInTransaction(tx =>
      h.sync.put("mute", "c1", { muted_until: "2026-12-01T00:00:00.000Z" }, tx),
    );

    expect(await h.sync.read("mute", "c1")).toEqual({ muted_until: "2026-12-01T00:00:00.000Z" });
    expect(
      f.raw
        .prepare(`SELECT muted_until FROM conversation_mutes WHERE conversation_id = 'c1'`)
        .get(),
    ).toEqual({ muted_until: "2026-12-01T00:00:00.000Z" });
    const rows = outboxRows(f);
    // MUTATION (no coalescing): two rows for one record. (a payload with the body): a readable mute.
    expect(rows.map(r => [r.op, Object.keys(JSON.parse(r.payload))])).toEqual([
      [RECORD_PUT_OP, ["record_id"]],
    ]);
  });

  it("is all or nothing with the user's act", async () => {
    await expect(
      f.db.runInTransaction(async tx => {
        await h.sync.put("conv-pin", "c1", { pinned: true, order: 5 }, tx);
        throw new Error("the act failed");
      }),
    ).rejects.toThrow("the act failed");
    expect(await h.sync.read("conv-pin", "c1")).toBeNull();
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM conversation_pins`).get()).toEqual({ n: 0 });
    expect(outboxRows(f)).toEqual([]);
  });

  it("reads the seed once for the id key, then never in a user's act", async () => {
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    await f.db.runInTransaction(tx => h.sync.put("mute", "c2", { muted_until: null }, tx));
    await f.db.runInTransaction(tx => h.sync.put("block", "u9", { blocked: true }, tx));
    // MUTATION (the root derived per put): 3.
    expect(h.seedReads()).toBe(1);
  });

  it("deletes with a tombstone, and deleting what was never held writes nothing", async () => {
    await f.db.runInTransaction(tx => h.sync.put("mute", "c9", { deleted: true }, tx));
    expect(outboxRows(f)).toEqual([]);
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { deleted: true }, tx));
    expect(await h.sync.read("mute", "c1")).toBeNull();
    expect(f.raw.prepare(`SELECT deleted FROM account_records_local`).get()).toEqual({
      deleted: 1,
    });
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM conversation_mutes`).get()).toEqual({ n: 0 });
  });
});

describe("the flush: seal, compare-and-set, merge what it lost to", () => {
  afterEach(() => jest.restoreAllMocks());

  it("puts the sealed record at version 1 and records the version", async () => {
    const f = await makeLocalDb();
    const server = recordServer();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await f.db.runInTransaction(tx => h.sync.put("folder", "fa", { name: "Work", order: 0 }, tx));
    await flush(f, h);

    const [id] = [...server.rows.keys()];
    expect(server.rows.get(id)!.version).toBe(1);
    // The server holds a box it cannot read, which opens with the seed's root.
    const opened = openRecord({
      root: ROOT,
      userId: USER,
      recordId: id,
      blob: fromBase64(server.rows.get(id)!.blob),
    });
    expect(opened.body).toEqual({ name: "Work", order: 0 });
    expect(f.raw.prepare(`SELECT version FROM account_records_local`).get()).toEqual({
      version: 1,
    });
    await f.close();
  });

  it("this device's own door pool on the server is told, in the put's commit; any other record is not", async () => {
    const f = await makeLocalDb();
    const landed: string[] = [];
    const h = makeRecords(f, {
      userId: USER,
      rpc: recordServer(),
      deviceId: "dev-a",
      ownPoolLanded: async tx => {
        // In the transaction that records the version.
        const row = await tx.get<{ version: number }>(
          `SELECT version FROM account_records_local WHERE kind = 'door-pool' AND key = 'dev-a'`,
        );
        landed.push(`v${row?.version}`);
      },
    });
    await f.db.runInTransaction(tx => h.sync.put("folder", "fa", { name: "Work", order: 0 }, tx));
    await f.db.runInTransaction(tx => h.sync.put("door-pool", "dev-b", { doors: [] }, tx));
    await flush(f, h);
    // MUTATION (told for any record): a sibling's pool, or a folder, counts as this one serving.
    expect(landed).toEqual([]);
    await f.db.runInTransaction(tx => h.sync.put("door-pool", "dev-a", { doors: [] }, tx));
    await flush(f, h);
    // MUTATION (not told): a restore counts its wait from before this device could be answered.
    expect(landed).toEqual(["v1"]);
    await f.close();
  });

  it("merges another device's newer write it lost to, and puts the merge over it", async () => {
    const server = recordServer();
    const fa = await makeLocalDb();
    const fb = await makeLocalDb();
    let clock = 1_762_560_000_000;
    const a = makeRecords(fa, { userId: USER, rpc: server, now: () => clock });
    const b = makeRecords(fb, {
      userId: USER,
      rpc: server,
      now: () => clock,
      deviceId: "device-b",
    });

    // A mutes (t1); B, not having seen it, unmutes later (t2) and loses the race to the server.
    await fa.db.runInTransaction(tx => a.sync.put("block", "u1", { blocked: true }, tx));
    clock += 1000;
    await fb.db.runInTransaction(tx => b.sync.put("block", "u1", { blocked: false }, tx));
    await flush(fa, a);
    await flush(fb, b);

    const [id] = [...server.rows.keys()];
    // MUTATION (the conflict taken as a failure, or the remote laid verbatim): B's later
    // unblock lost, or B left showing a value the server does not hold.
    expect(server.rows.get(id)!.version).toBe(2);
    expect(
      openRecord({
        root: ROOT,
        userId: USER,
        recordId: id,
        blob: fromBase64(server.rows.get(id)!.blob),
      }).body,
    ).toEqual({ blocked: false });
    expect(await b.sync.read("block", "u1")).toEqual({ blocked: false });
    await fa.close();
    await fb.close();
  });

  it(`stops after ${MAX_RECORD_CAS_ATTEMPTS} lost rounds with a retryable failure, so the row backs off`, async () => {
    const f = await makeLocalDb();
    const server = recordServer();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    const [row] = outboxRows(f);
    const id = (JSON.parse(row.payload) as { record_id: string }).record_id;
    // Another device wins every round: the record moves before each put lands.
    const other = sealRecord({
      root: ROOT,
      userId: USER,
      kind: "mute",
      key: "c1",
      setAt: 1,
      body: { muted_until: null },
    });
    let puts = 0;
    server.beforeEachPut(() => {
      puts++;
      const cur = server.rows.get(id);
      server.rows.set(id, { version: (cur?.version ?? 0) + 1, blob: toBase64(other.blob) });
    });

    // MUTATION (no bound): the flush never ends.
    const err = await h.sync.send(row).catch(e => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({ code: "CONFLICT", retryable: true });
    expect(puts).toBe(MAX_RECORD_CAS_ATTEMPTS);
    await f.close();
  });
});

describe("the first listing: once per database, judged by the listing's own mark (migration 0328)", () => {
  const lists = (server: ReturnType<typeof recordServer>) =>
    server.calls.filter(c => c === "account-records.list").length;

  it("an account the server holds no record of lists once, and not again in a later stack", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const first = makeRecords(f, { userId: USER, rpc: server });
    await first.sync.listFirst();
    expect(lists(server)).toBe(1);
    // A new stack over the same database (a relaunch).
    const second = makeRecords(f, { userId: USER, rpc: server });
    await second.sync.listFirst();
    // MUTATION (listed inferred from a row at a server version): an empty listing lays no row,
    // so every stack lists the whole set again.
    expect(lists(server)).toBe(1);
    await f.close();
  });

  it("a database with server-versioned rows but no listing on record lists again, and converges", async () => {
    const server = recordServer();
    const fa = await makeLocalDb();
    const a = makeRecords(fa, { userId: USER, rpc: server });
    await fa.db.runInTransaction(tx => a.sync.put("mute", "c1", { muted_until: null }, tx));
    await flush(fa, a);
    // B: a database from before 0328 — it holds a row at a server version and no mark.
    const fb = await makeLocalDb();
    const b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
    await fb.db.runInTransaction(tx =>
      b.sync.put("background", "c2", { background_id: "aurora" }, tx),
    );
    fb.raw.prepare(`UPDATE account_records_local SET version = 1`).run();
    server.calls.length = 0;
    await b.sync.listFirst();
    // MUTATION (the old inference): B never lists, and never holds A's mute.
    expect(lists(server)).toBe(1);
    expect(await b.sync.read("mute", "c1")).toEqual({ muted_until: null });
    expect(fb.raw.prepare(`SELECT COUNT(*) AS n FROM account_records_listed`).get()).toEqual({
      n: 1,
    });
    await fa.close();
    await fb.close();
  });
});

describe("following the records topic", () => {
  it("fetches a changed record as a one-row page just below its id, and lays it verbatim", async () => {
    const server = recordServer();
    const fa = await makeLocalDb();
    const fb = await makeLocalDb();
    const a = makeRecords(fa, { userId: USER, rpc: server });
    const b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
    // B serves (its listing: nothing) before A wrote.
    b.sync.start();
    await b.settle();
    await fa.db.runInTransaction(tx =>
      a.sync.put("background", "c1", { background_id: "aurora" }, tx),
    );
    await flush(fa, a);
    const [id] = [...server.rows.keys()];
    server.calls.length = 0;

    await fb.db.runInTransaction(tx =>
      applyRecordChanged(b.sync)({ record_id: id, version: 1 }, tx, {} as never),
    );
    await b.settle();

    // MUTATION (the intent ignored): B never shows A's background.
    expect(await b.sync.read("background", "c1")).toEqual({ background_id: "aurora" });
    expect(fb.raw.prepare(`SELECT background_id FROM conversation_backgrounds`).get()).toEqual({
      background_id: "aurora",
    });
    expect(server.calls).toEqual(["account-records.list"]);
    expect(recordIdBelow("00000000000000000000000000000010")).toBe(
      "0000000000000000000000000000000f",
    );
    expect(recordIdBelow("00000000000000000000000000000000")).toBeNull();
    await fa.close();
    await fb.close();
  });

  describe("the fetches owed are kept in the database, not in memory", () => {
    const wantedOf = (f: LocalDbFixture) =>
      f.raw
        .prepare(`SELECT record_id, version FROM account_records_wanted ORDER BY record_id`)
        .all() as { record_id: string; version: number }[];

    /** A writes three records; B listed nothing before. Returns the ids in fetch order. */
    async function threeWritten(server: ReturnType<typeof recordServer>) {
      const fa = await makeLocalDb();
      const a = makeRecords(fa, { userId: USER, rpc: server });
      await fa.db.runInTransaction(async tx => {
        await a.sync.put("mute", "c1", { muted_until: null }, tx);
        await a.sync.put("mute", "c2", { muted_until: null }, tx);
        await a.sync.put("mute", "c3", { muted_until: null }, tx);
      });
      await flush(fa, a);
      await fa.close();
      return [...server.rows.keys()].sort();
    }

    it("a fetch that fails leaves its intent and those after it; the next start fetches them", async () => {
      const server = recordServer();
      const fb = await makeLocalDb();
      const b0 = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      await b0.sync.ensureListed();
      const ids = await threeWritten(server);
      // The second fetch throws once, as a socket closed by the screen turning off.
      let failed = false;
      const flaky = {
        invoke: (async (op: string, p: Record<string, unknown>) => {
          if (
            op === "account-records.list" &&
            !failed &&
            p.after_record_id === recordIdBelow(ids[1])
          ) {
            failed = true;
            throw new RpcError({
              code: "NETWORK_ERROR" as never,
              message: "closed",
              retryable: true,
            });
          }
          return server.invoke(op as never, p as never);
        }) as unknown as RpcClient["invoke"],
      };
      const b = makeRecords(fb, { userId: USER, rpc: flaky, deviceId: "device-b" });
      b.sync.start();
      await b.settle();
      await fb.db.runInTransaction(async tx => {
        for (const id of ids) {
          await applyRecordChanged(b.sync)({ record_id: id, version: 1 }, tx, {} as never);
        }
      });
      await b.settle();
      expect(failed).toBe(true);
      // MUTATION (the intent kept in memory and cleared before fetching): nothing left owed.
      expect(wantedOf(fb)).toEqual([
        { record_id: ids[1], version: 1 },
        { record_id: ids[2], version: 1 },
      ]);
      expect(
        fb.raw.prepare(`SELECT record_id FROM account_records_local ORDER BY record_id`).all(),
      ).toEqual([{ record_id: ids[0] }]);

      // The process ends; a new stack's start fetches what was owed, with no new event.
      b.sync.dispose();
      const again = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      again.sync.start();
      await again.settle();
      expect(wantedOf(fb)).toEqual([]);
      expect(await again.sync.read("mute", "c2")).toEqual({ muted_until: null });
      expect(await again.sync.read("mute", "c3")).toEqual({ muted_until: null });
      await fb.close();
    });

    it("a record whose fetch is refused stays owed and does not block the records after it", async () => {
      const server = recordServer();
      const fb = await makeLocalDb();
      const b0 = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      await b0.sync.ensureListed();
      const ids = await threeWritten(server);
      const refusing = {
        invoke: (async (op: string, p: Record<string, unknown>) => {
          if (op === "account-records.list" && p.after_record_id === recordIdBelow(ids[0])) {
            throw new RpcError({ code: "INTERNAL" as never, message: "no", retryable: false });
          }
          return server.invoke(op as never, p as never);
        }) as unknown as RpcClient["invoke"],
      };
      const b = makeRecords(fb, { userId: USER, rpc: refusing, deviceId: "device-b" });
      b.sync.start();
      await b.settle();
      await fb.db.runInTransaction(async tx => {
        for (const id of ids) {
          await applyRecordChanged(b.sync)({ record_id: id, version: 1 }, tx, {} as never);
        }
      });
      await b.settle();
      // MUTATION (stop at any failure): the second and third never laid.
      expect(
        fb.raw.prepare(`SELECT record_id FROM account_records_local ORDER BY record_id`).all(),
      ).toEqual([{ record_id: ids[1] }, { record_id: ids[2] }]);
      expect(wantedOf(fb)).toEqual([{ record_id: ids[0], version: 1 }]);
      await fb.close();
    });

    it("nothing is asked of the server before the device serves; what was noted is fetched once it does", async () => {
      const server = recordServer();
      const fb = await makeLocalDb();
      const b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      const ids = await threeWritten(server);
      server.calls.length = 0;
      // A sign-up: the sync catches up and a sibling's change lands before the session is bound.
      b.sync.noteCaughtUp();
      await b.sync.noteChanged(ids[0], 1);
      await b.settle();
      // MUTATION (drain before serving): the server refuses these "bound to no device".
      expect(server.calls).toEqual([]);
      expect(wantedOf(fb)).toEqual([{ record_id: ids[0], version: 1 }]);
      b.sync.start();
      await b.settle();
      expect(server.calls).toContain("account-records.list");
      expect(wantedOf(fb)).toEqual([]);
      await fb.close();
    });

    it("the records are current only once caught up, listed and owing no fetch; said once when they turn so", async () => {
      const server = recordServer();
      const fb = await makeLocalDb();
      let said = 0;
      const b = makeRecords(fb, {
        userId: USER,
        rpc: server,
        deviceId: "device-b",
        onCurrent: () => {
          said += 1;
        },
      });
      b.sync.start();
      await b.settle();
      // MUTATION (always true): a device opened after a week judges its doors by old records.
      expect(b.sync.current()).toBe(false);
      b.sync.noteCaughtUp();
      await b.settle();
      expect(b.sync.current()).toBe(true);
      expect(said).toBe(1);
      const ids = await threeWritten(server);
      await fb.db.runInTransaction(tx => b.repo.want(ids[0], 1, tx));
      await b.sync.noteChanged(ids[1], 1);
      // Owed fetches: not current until they are laid.
      expect(b.sync.current()).toBe(false);
      await b.settle();
      expect(b.sync.current()).toBe(true);
      expect(said).toBe(2);
      // A fetch that failed for the network: still owed, so not current, the drain at rest.
      server.invoke = (async () => {
        throw new RpcError({ code: "NETWORK_ERROR" as never, message: "down", retryable: true });
      }) as never;
      await b.sync.noteChanged(ids[2], 2);
      await b.settle();
      // MUTATION (owed fetches ignored): current while a sibling's change is still unread.
      expect(b.sync.current()).toBe(false);
      await fb.close();
    });

    it("each change of current, and the facts it is made of, is said in a development build", async () => {
      const info = jest.spyOn(logger, "info");
      const server = recordServer();
      const fb = await makeLocalDb();
      const b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      const changes = () =>
        info.mock.calls.filter(([msg]) => msg === "records.current_changed").map(([, f]) => f);
      b.sync.start();
      await b.settle();
      // Listed, not caught up: not current, as at the start — nothing to say.
      expect(changes()).toEqual([]);
      b.sync.noteCaughtUp();
      await b.settle();
      // MUTATION: not said — a sibling short of current cannot be told from one never asked.
      expect(changes()).toEqual([
        { current: true, caught_up: true, listed: true, nothing_owed: true, draining: false },
      ]);
      const ids = await threeWritten(server);
      await b.sync.noteChanged(ids[0], 1);
      expect(changes()[1]).toEqual({
        current: false,
        caught_up: true,
        listed: true,
        nothing_owed: false,
        draining: expect.any(Boolean),
      });
      await b.settle();
      expect(changes()).toHaveLength(3);
      expect(changes()[2]).toMatchObject({ current: true });
      info.mockRestore();
      await fb.close();
    });

    it("the drain sees an intent its apply has not committed yet: the read connection lags", async () => {
      const server = recordServer();
      const fb = await makeLocalDb();
      const b0 = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      await b0.sync.ensureListed();
      const ids = await threeWritten(server);
      // The read connection as a phone's: it lags the write stream, so it never sees the intent.
      const readAll = fb.db.getAll.bind(fb.db);
      fb.db.getAll = (async (sql: string, args?: unknown[]) =>
        sql.includes("account_records_wanted") ? [] : readAll(sql, args as never)) as never;
      const b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      b.sync.start();
      await b.settle();
      await fb.db.runInTransaction(tx =>
        applyRecordChanged(b.sync)({ record_id: ids[0], version: 1 }, tx, {} as never),
      );
      await b.settle();
      // MUTATION (the read connection): the sibling's mute waits for the next event.
      expect(
        fb.raw
          .prepare(`SELECT record_id FROM account_records_local WHERE record_id = ?`)
          .get(ids[0]),
      ).toEqual({ record_id: ids[0] });
      expect(wantedOf(fb)).toEqual([]);
      await fb.close();
    });

    it("an intent for a record already held at that version is dropped with no request", async () => {
      const server = recordServer();
      const f = await makeLocalDb();
      const h = makeRecords(f, { userId: USER, rpc: server });
      await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
      await flush(f, h);
      h.sync.start();
      await h.settle();
      const [id] = [...server.rows.keys()];
      server.calls.length = 0;
      await f.db.runInTransaction(tx =>
        applyRecordChanged(h.sync)({ record_id: id, version: 1 }, tx, {} as never),
      );
      await h.settle();
      // MUTATION (always request): a list call here.
      expect(server.calls).toEqual([]);
      expect(wantedOf(f)).toEqual([]);
      await f.close();
    });

    it("the intent commits with the apply: a rolled-back apply owes nothing", async () => {
      const server = recordServer();
      const f = await makeLocalDb();
      const h = makeRecords(f, { userId: USER, rpc: server });
      await h.sync.ensureListed();
      const id = "0000000000000000000000000000abcd";
      await expect(
        f.db.runInTransaction(async tx => {
          await applyRecordChanged(h.sync)({ record_id: id, version: 3 }, tx, {} as never);
          throw new Error("the batch failed");
        }),
      ).rejects.toThrow("the batch failed");
      await h.settle();
      // MUTATION (`want` outside the apply's tx): the row stays though the cursor did not move.
      expect(wantedOf(f)).toEqual([]);
      await f.close();
    });

    it("an intent for a newer version, written while the listing read its pages, outlives the listing", async () => {
      const server = recordServer();
      const ids = await threeWritten(server);
      const f = await makeLocalDb();
      let changedMidway = false;
      const rpc = {
        invoke: (async (op: string, p: Record<string, unknown>) => {
          const answer = await server.invoke(op as never, p as never);
          if (op === "account-records.list" && !changedMidway) {
            // A sibling changes the record after this page was read; its event is applied here.
            changedMidway = true;
            server.rows.set(ids[1], { ...server.rows.get(ids[1])!, version: 2 });
            await f.db.runInTransaction(tx => h.repo.want(ids[1], 2, tx));
          }
          return answer;
        }) as unknown as RpcClient["invoke"],
      };
      const h = makeRecords(f, { userId: USER, rpc, deviceId: "device-b" });
      h.sync.start();
      await h.settle();
      // MUTATION (every intent cleared by the listing): the record stays at the version listed.
      expect(
        f.raw.prepare(`SELECT version FROM account_records_local WHERE record_id = ?`).get(ids[1]),
      ).toEqual({ version: 2 });
      expect(wantedOf(f)).toEqual([]);
      await f.close();
    });

    it("an intent the server answers below stays owed, and does not keep the records from being current", async () => {
      const server = recordServer();
      const fb = await makeLocalDb();
      const b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
      b.sync.start();
      b.sync.noteCaughtUp();
      await b.settle();
      const ids = await threeWritten(server);
      // An event for version 2 while the server still answers version 1.
      await fb.db.runInTransaction(tx =>
        applyRecordChanged(b.sync)({ record_id: ids[0], version: 2 }, tx, {} as never),
      );
      await b.settle();
      expect(wantedOf(fb)).toEqual([{ record_id: ids[0], version: 2 }]);
      // MUTATION (counted as owed): never current until some later event.
      expect(b.sync.current()).toBe(true);
      await fb.close();
    });

    it("a later version raises the intent; a lay at a lower version leaves it owed", async () => {
      const f = await makeLocalDb();
      const repo = new AccountRecordRepository(f.db as never);
      const id = "0000000000000000000000000000abcd";
      await f.db.runInTransaction(async tx => {
        await repo.want(id, 3, tx);
        await repo.want(id, 2, tx);
      });
      expect(await repo.wanted()).toEqual([{ recordId: id, version: 3 }]);
      await f.db.runInTransaction(tx => repo.unwant(id, 2, tx));
      // MUTATION (unwant whatever the version): the newer change is forgotten.
      expect(await repo.wanted()).toEqual([{ recordId: id, version: 3 }]);
      await f.db.runInTransaction(tx => repo.unwant(id, 3, tx));
      expect(await repo.wanted()).toEqual([]);
      await f.close();
    });

    it("the migration makes every device list whole once; the listing answers the intents it saw", async () => {
      const server = recordServer();
      const ids = await threeWritten(server);
      const f = await makeLocalDb();
      // A device from before the migration: listed once, intents lost with the old process.
      f.raw.exec(`INSERT INTO account_records_listed (id, listed_ms) VALUES (1, 1)`);
      f.raw.exec(`DROP TABLE account_records_wanted`);
      f.raw.exec(
        readFileSync(
          join(__dirname, "..", "..", "db", "migrations", "0366_account_records_wanted_local.sql"),
          "utf8",
        ),
      );
      const h = makeRecords(f, { userId: USER, rpc: server, deviceId: "device-b" });
      expect(await h.sync.read("mute", "c1")).toBeNull();
      // An intent of the old process for the version the listing reads: answered by its lay.
      await f.db.runInTransaction(tx => h.repo.want(ids[0], 1, tx));
      h.sync.start();
      await h.settle();
      // MUTATION (migration without the delete): listed already, so nothing is listed or laid.
      expect(await h.sync.read("mute", "c1")).toEqual({ muted_until: null });
      expect(await h.sync.read("mute", "c3")).toEqual({ muted_until: null });
      expect(wantedOf(f)).toEqual([]);
      expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM account_records_listed`).get()).toEqual({
        n: 1,
      });
      await f.close();
    });
  });

  it("merges a fetched record over this device's unsent change, and the unsent row puts the merge", async () => {
    const server = recordServer();
    const fa = await makeLocalDb();
    const fb = await makeLocalDb();
    let clock = 1_762_560_000_000;
    const a = makeRecords(fa, { userId: USER, rpc: server, now: () => clock });
    const b = makeRecords(fb, {
      userId: USER,
      rpc: server,
      now: () => clock,
      deviceId: "device-b",
    });
    await b.sync.ensureListed();
    // B's change is LATER but unsent; A's arrives first.
    await fa.db.runInTransaction(tx => a.sync.put("mute", "c1", { muted_until: null }, tx));
    clock += 1000;
    await fb.db.runInTransaction(tx =>
      b.sync.put("mute", "c1", { muted_until: "2026-12-01T00:00:00.000Z" }, tx),
    );
    await flush(fa, a);
    const [id] = [...server.rows.keys()];

    await fb.db.runInTransaction(tx =>
      applyRecordChanged(b.sync)({ record_id: id, version: 1 }, tx, {} as never),
    );
    await b.settle();
    // MUTATION (laid verbatim over the unsent change): B's later choice undone.
    expect(await b.sync.read("mute", "c1")).toEqual({ muted_until: "2026-12-01T00:00:00.000Z" });
    await flush(fb, b);
    expect(server.rows.get(id)!.version).toBe(2);
    await fa.close();
    await fb.close();
  });

  it("a new device lists every record once and lays them all — a recovery keeps the account's settings", async () => {
    const server = recordServer();
    const fa = await makeLocalDb();
    const a = makeRecords(fa, { userId: USER, rpc: server });
    await fa.db.runInTransaction(async tx => {
      await a.sync.put("mute", "c1", { muted_until: null }, tx);
      await a.sync.put("conv-pin", "c2", { pinned: true, order: 7 }, tx);
      await a.sync.put("block", "u1", { blocked: true }, tx);
    });
    await flush(fa, a);

    // Another phone with nothing but the seed (no device left is not data lost).
    const fn = await makeLocalDb();
    const n = makeRecords(fn, { userId: USER, rpc: server, deviceId: "device-new" });
    n.sync.start();
    await n.settle();

    expect(await n.sync.read("mute", "c1")).toEqual({ muted_until: null });
    expect(await n.sync.read("conv-pin", "c2")).toEqual({ pinned: true, order: 7 });
    expect(
      fn.raw.prepare(`SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = ?`).get(USER),
    ).toEqual({ blocked_user_id: "u1" });
    // Listed once: a second start does not list again.
    server.calls.length = 0;
    const again = makeRecords(fn, { userId: USER, rpc: server, deviceId: "device-new" });
    again.sync.start();
    await again.settle();
    // MUTATION (listing on every start): a list call here.
    expect(server.calls).toEqual([]);
    await fa.close();
    await fn.close();
  });

  it("a record the server no longer holds leaves the cache and its projection", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await f.db.runInTransaction(tx => h.sync.put("conv-pin", "c1", { pinned: true, order: 1 }, tx));
    await flush(f, h);
    const [id] = [...server.rows.keys()];
    server.rows.delete(id);

    await h.sync.listWhole("gap");
    expect(await h.sync.read("conv-pin", "c1")).toBeNull();
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM account_records_local`).get()).toEqual({
      n: 0,
    });
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM conversation_pins`).get()).toEqual({ n: 0 });
    await f.close();
  });

  it("a record that does not open is left as held and said by its reason, never laid as absent", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    await flush(f, h);
    const [id] = [...server.rows.keys()];
    const garbage = new Uint8Array(fromBase64(server.rows.get(id)!.blob));
    garbage[garbage.length - 1] ^= 1;
    server.rows.set(id, { version: 2, blob: toBase64(garbage) });

    await h.sync.listWhole("gap");
    expect(await h.sync.read("mute", "c1")).toEqual({ muted_until: null });
    expect(f.raw.prepare(`SELECT version FROM account_records_local`).get()).toEqual({
      version: 1,
    });
    await f.close();
  });

  it("the primary removes tombstones older than 30 days", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    let clock = 1_762_560_000_000;
    const h = makeRecords(f, { userId: USER, rpc: server, now: () => clock, isPrimary: true });
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { deleted: true }, tx));
    await flush(f, h);
    clock += 31 * 24 * 60 * 60 * 1000;
    h.sync.start();
    await h.settle();
    const deletes = outboxRows(f).filter(r => r.op === "account-record.delete");
    expect(deletes).toHaveLength(1);
    const tombstone = (await h.repo.find(
      (JSON.parse(deletes[0].payload) as { record_id: string }).record_id,
      "fresh",
    ))!;
    await h.sync.send(deletes[0]);
    expect(server.rows.size).toBe(0);
    // MUTATION (the delete without record_digest): the server keys a later delete of another
    // tombstone at this version to this one and answers it "done", the row left standing.
    expect(server.deletes).toEqual([
      {
        record_id: tombstone.recordId,
        expected_version: tombstone.version,
        record_digest: recordDigestOf(tombstone),
      },
    ]);
    // Another tombstone of the record at the same version (deleted, written, deleted again):
    // another digest, so another request.
    expect(recordDigestOf({ ...tombstone, setAt: tombstone.setAt + 1 })).not.toBe(
      recordDigestOf(tombstone),
    );
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM account_records_local`).get()).toEqual({
      n: 0,
    });
    await f.close();
  });
});

describe("the root is not held", () => {
  it("is refused by name without an account or a seed, and wiped after use", async () => {
    await expect(seedRecordsRoot(() => null).withRoot(r => r)).rejects.toBeInstanceOf(
      RecordsRootUnavailableError,
    );
    await expect(
      seedRecordsRoot(
        () => "root-1",
        async () => null,
      ).withRoot(r => r),
    ).rejects.toMatchObject({ reason: "seed-absent" });
    let seen: Uint8Array | null = null;
    const seed = SEED.slice();
    await seedRecordsRoot(
      () => "root-1",
      async () => seed,
    ).withRoot(r => {
      seen = r;
      expect(toHex(r)).toBe(vectors.records_root_hex);
    });
    // MUTATION (the root or seed kept): non-zero bytes after use.
    expect(seen!.every(b => b === 0)).toBe(true);
    expect(seed.every(b => b === 0)).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// 4. Projections
// -----------------------------------------------------------------------------

describe("the projections the screens read", () => {
  let f: LocalDbFixture;
  let h: RecordsHarness;
  beforeEach(async () => {
    f = await makeLocalDb();
    h = makeRecords(f, { userId: USER, rpc: recordServer() });
  });
  afterEach(async () => f.close());

  const filed = () =>
    f.raw.prepare(`SELECT conversation_id, folder_id FROM conversation_folder_items`).all();

  it("a filing whose folder has not arrived files nothing, and is laid when the folder lands", async () => {
    await f.db.runInTransaction(tx =>
      h.sync.put("folder-item", "c1", { folder_id: "fa", folder_pinned: true }, tx),
    );
    expect(filed()).toEqual([]);
    await f.db.runInTransaction(tx => h.sync.put("folder", "fa", { name: "Work", order: 0 }, tx));
    // MUTATION (filings not re-laid with their folder): the chat in no folder for good.
    expect(filed()).toEqual([{ conversation_id: "c1", folder_id: "fa" }]);
  });

  it("a deleted folder takes its filings out of every view", async () => {
    await f.db.runInTransaction(async tx => {
      await h.sync.put("folder", "fa", { name: "Work", order: 0 }, tx);
      await h.sync.put("folder-item", "c1", { folder_id: "fa", folder_pinned: false }, tx);
    });
    await f.db.runInTransaction(tx => h.sync.put("folder", "fa", { deleted: true }, tx));
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM conversation_folders`).get()).toEqual({ n: 0 });
    expect(filed()).toEqual([]);
  });

  it("an erased conversation shows no mute, though its record stays", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at) VALUES ('c1', ?, 'deleted', '')`,
      )
      .run(USER);
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM conversation_mutes`).get()).toEqual({ n: 0 });
    expect(await h.sync.read("mute", "c1")).toEqual({ muted_until: null });
  });

  it("a contact record lays the contacts row", async () => {
    await f.db.runInTransaction(tx =>
      h.sync.put(
        "contact",
        "peer-1",
        {
          conversation_id: "dm-1",
          generation: 2,
          state: "requested_out",
          state_at: 77,
          doors_from_peer: [],
          doors_to_peer: [],
          exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
        },
        tx,
      ),
    );
    expect(f.raw.prepare(`SELECT * FROM contacts`).get()).toEqual({
      peer_user_id: "peer-1",
      conversation_id: "dm-1",
      generation: 2,
      state: "requested_out",
      updated_ms: 77,
      // The groups that make the peer a co-member: none for a plain contact.
      via_groups: "[]",
    });
  });

  describe("this account's own exception row of a DM, from contact.exempt", () => {
    // Device A changes the record; device B lays it as it arrives (a listing), so what B
    // shows is the projection's work alone.
    let fa: LocalDbFixture;
    let fb: LocalDbFixture;
    let a: RecordsHarness;
    let b: RecordsHarness;
    let server: ReturnType<typeof recordServer>;
    beforeEach(async () => {
      server = recordServer();
      fa = await makeLocalDb();
      fb = await makeLocalDb();
      a = makeRecords(fa, { userId: USER, rpc: server });
      b = makeRecords(fb, { userId: USER, rpc: server, deviceId: "device-b" });
    });
    afterEach(async () => {
      await fa.close();
      await fb.close();
    });

    const exemptRow = (conv = "dm-1") =>
      fb.raw
        .prepare(
          `SELECT ghost_trail_exempt AS ghost, wallet_cloak_exempt AS cloak, voice_mask_exempt AS mask,
                  updated_at FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ?`,
        )
        .get(conv, USER);
    const contactWith = (
      exempt: Partial<ContactBody["exempt"]>,
      over: Partial<ContactBody> = {},
    ): ContactBody => ({
      conversation_id: "dm-1",
      generation: 1,
      state: "active",
      state_at: 5,
      doors_from_peer: [],
      doors_to_peer: [],
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1, ...exempt },
      ...over,
    });
    const arrive = async (body: ContactBody) => {
      await fa.db.runInTransaction(tx => a.sync.put("contact", "peer-1", body, tx));
      await flush(fa, a);
      await b.sync.listWhole("gap");
    };

    it.each([
      ["ghost_trail", { ghost: 1, cloak: 0, mask: 0 }],
      ["wallet_cloak", { ghost: 0, cloak: 1, mask: 0 }],
      ["voice_mask", { ghost: 0, cloak: 0, mask: 1 }],
    ] as const)("%s on lays the row, off removes it", async (flag, flags) => {
      // MUTATION (writeOwnExempt not called from the contact projection): no row — the
      // other device's Settings shows no exception and its recorder keeps masking.
      await arrive(contactWith({ [flag]: true, set_at: 1_000 }));
      expect(exemptRow()).toEqual({ ...flags, updated_at: new Date(1_000).toISOString() });
      // MUTATION (the projection lays only a flag turned on): the flag stays on here.
      await arrive(contactWith({ [flag]: false, set_at: 2_000 }));
      expect(exemptRow()).toBeUndefined();
    });

    it("the row follows the record whole: a flag turned off leaves the others standing", async () => {
      await arrive(contactWith({ ghost_trail: true, voice_mask: true, set_at: 1_000 }));
      await arrive(contactWith({ ghost_trail: false, voice_mask: true, set_at: 2_000 }));
      expect(exemptRow()).toEqual({
        ghost: 0,
        cloak: 0,
        mask: 1,
        updated_at: new Date(2_000).toISOString(),
      });
    });

    it("a record that moves to another DM, or leaves, takes the old row with it", async () => {
      await arrive(contactWith({ voice_mask: true, set_at: 1_000 }));
      // MUTATION (the held conversation not read before the contacts row is replaced): the
      // old DM keeps an exception nothing will ever take back.
      await arrive(
        contactWith(
          { voice_mask: true, set_at: 3_000 },
          { conversation_id: "dm-2", generation: 2 },
        ),
      );
      expect(exemptRow("dm-1")).toBeUndefined();
      expect(exemptRow("dm-2")).toMatchObject({ mask: 1 });
      // A contact has no tombstone: it leaves when the server no longer holds it.
      // MUTATION (a record's leaving keeps the exception row): dm-2 stays exempt.
      server.rows.clear();
      await b.sync.listWhole("gap");
      expect(exemptRow("dm-2")).toBeUndefined();
    });

    it("an erased DM shows no exception, though its record stays", async () => {
      fb.raw
        .prepare(
          `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at) VALUES ('dm-1', ?, 'deleted', '')`,
        )
        .run(USER);
      // MUTATION (the erase not honoured): the wiped DM's exception comes back.
      await arrive(contactWith({ ghost_trail: true, set_at: 1_000 }));
      expect(exemptRow()).toBeUndefined();
      expect(await b.sync.read("contact", "peer-1")).toMatchObject({ conversation_id: "dm-1" });
    });
  });

  it("sends a row the flusher hands over and refuses a row that is not a record op", async () => {
    await expect(h.sync.send(makeRow({ op: "message.create" }))).rejects.toThrow(/not a record op/);
  });
});

describe("the seen cursors of a private group", () => {
  it("still go by the account's group-seen record, keyed by the group, and queue no server op", async () => {
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: recordServer() });
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, seq_domain, crypto_model)
         VALUES ('pg', 'GROUP', 'ACTIVE', ?, 't', 't', 'author', 'sender-keys')`,
      )
      .run(USER);
    const { routeSeenCursor } = await import("@/core/use-cases/conversations/seenCursor");
    const at = "2026-12-02T10:00:00.000Z";
    const route = await f.db.runInTransaction(tx =>
      routeSeenCursor(
        tx,
        { outbox: h.outbox, records: h.sync },
        { conversationId: "pg", userId: USER, field: "mention", at },
      ),
    );
    // MUTATION: the record write dropped for groups — a group's cursor reaches no other device.
    expect(route).toBe("account-record");
    expect(await h.sync.read("group-seen", "pg")).toEqual({ mention_at: at, reaction_at: null });
    expect(
      (f.raw.prepare(`SELECT op FROM outbox`).all() as Array<{ op: string }>).map(r => r.op),
    ).toEqual(["account-record.put"]);
    await f.close();
  });
});

describe("a gap of the records topic", () => {
  const TOPIC = recordsTopic(USER);
  const cursorOf = (f: LocalDbFixture): number | null =>
    (
      f.raw.prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`).get(TOPIC) as
        { last_seq: number } | undefined
    )?.last_seq ?? null;
  const listCalls = (server: { calls: string[] }) =>
    server.calls.filter(op => op === "account-records.list").length;

  /** A server whose listing waits until the spec opens it. */
  function gatedServer() {
    const server = recordServer();
    let open: (() => void) | null = null;
    let gate: Promise<void> | null = null;
    return {
      server,
      hold() {
        gate = new Promise<void>(resolve => {
          open = resolve;
        });
      },
      release() {
        open?.();
        gate = null;
      },
      rpc: {
        invoke: (async (op: string, p: Record<string, unknown>) => {
          if (op === "account-records.list" && gate) await gate;
          return server.invoke(op as never, p as never);
        }) as typeof server.invoke,
      },
    };
  }

  async function serving(f: LocalDbFixture, h: RecordsHarness) {
    await f.db.runInTransaction(tx => h.sync.put("mute", "c1", { muted_until: null }, tx));
    await flush(f, h);
    h.sync.start();
    await h.settle();
  }

  it("a whole listing begun after a gap moves the topic's cursor to the mark the gap named", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await serving(f, h);
    await h.syncState.setLastSeq(TOPIC, 3);
    const healed = h.sync.onTopicGap(TOPIC, 7);
    expect(healed).toBeInstanceOf(Promise);
    await h.settle();
    await healed;
    // MUTATION (no cursor write): 3 — the same gap on every pull, for good.
    expect(cursorOf(f)).toBe(7);
    await f.close();
  });

  it("the cursor moves in the listing's own transaction: a failed write leaves neither", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    let failing = false;
    const real = makeRecords(f, { userId: USER, rpc: server }).syncState;
    const h = makeRecords(f, {
      userId: USER,
      rpc: server,
      syncState: {
        setLastSeq: async (topic, seq, tx) => {
          if (failing) throw new Error("the cursor write failed");
          await real.setLastSeq(topic, seq, tx);
        },
      },
    });
    await serving(f, h);
    const listedBefore = f.raw.prepare(`SELECT listed_ms FROM account_records_listed`).get();
    await real.setLastSeq(TOPIC, 3);
    failing = true;
    const healed = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await healed;
    expect(cursorOf(f)).toBe(3);
    // MUTATION (cursor written after the commit): the listing's mark moved without the cursor.
    expect(f.raw.prepare(`SELECT listed_ms FROM account_records_listed`).get()).toEqual(
      listedBefore,
    );
    // The next sighting lists again, and heals.
    failing = false;
    const again = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await again;
    expect(cursorOf(f)).toBe(7);
    await f.close();
  });

  it("a cursor already past the mark is not lowered", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await serving(f, h);
    await h.syncState.setLastSeq(TOPIC, 9);
    await h.sync.listWhole("asked");
    const healed = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await healed;
    expect(cursorOf(f)).toBe(9);
    await f.close();
  });

  it("a gap named before the device serves is healed by the first listing, once, and its answer settles then", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    let settled = false;
    const healed = h.sync.onTopicGap(TOPIC, 7)!.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(server.calls).toEqual([]);
    expect(settled).toBe(false);
    h.sync.start();
    await h.settle();
    await healed;
    // MUTATION (the owed mark forgotten): never listed, the cursor never moves.
    expect(cursorOf(f)).toBe(7);
    // The first listing covered the mark: start lists no second time.
    expect(listCalls(server)).toBe(1);
    await f.close();
  });

  it("the same mark named again while its listing reads starts no second listing", async () => {
    const g = gatedServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: g.rpc });
    await serving(f, h);
    const before = listCalls(g.server);
    g.hold();
    const answers = Array.from({ length: 18 }, () => h.sync.onTopicGap(TOPIC, 7));
    g.release();
    await h.settle();
    await Promise.all(answers);
    // MUTATION (a listing per sighting): 18.
    expect(listCalls(g.server) - before).toBe(1);
    expect(cursorOf(f)).toBe(7);
    await f.close();
  });

  it("a higher mark named while a listing reads is covered by one more listing, never by the one already reading", async () => {
    const g = gatedServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: g.rpc });
    await serving(f, h);
    const before = listCalls(g.server);
    g.hold();
    const first = h.sync.onTopicGap(TOPIC, 7);
    await new Promise(r => setTimeout(r, 0));
    const higher = h.sync.onTopicGap(TOPIC, 12);
    g.release();
    await h.settle();
    await Promise.all([first, higher]);
    expect(listCalls(g.server) - before).toBe(2);
    // MUTATION (the mark read after the pages): 12 from the first listing's pages.
    expect(cursorOf(f)).toBe(12);
    await f.close();
  });

  it("a gap that names no mark lists, moves no cursor and answers nothing", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await serving(f, h);
    const before = listCalls(server);
    expect(h.sync.onTopicGap(TOPIC, null)).toBeUndefined();
    await h.settle();
    expect(listCalls(server) - before).toBe(1);
    expect(cursorOf(f)).toBeNull();
    await f.close();
  });

  it("the stack's end settles a recovery still owed", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    const healed = h.sync.onTopicGap(TOPIC, 7)!;
    h.sync.dispose();
    await expect(healed).resolves.toBeUndefined();
    expect(server.calls).toEqual([]);
    await f.close();
  });

  it("a gap naming a mark a committed listing already covers lists nothing and answers at once", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    await serving(f, h);
    const healed = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await healed;
    const before = listCalls(server);
    const stale = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await expect(stale).resolves.toBeUndefined();
    // MUTATION (listed again): a stale cursor read costs a whole listing.
    expect(listCalls(server) - before).toBe(0);
    await f.close();
  });

  it("a listing asked with no gap covers a mark that stands", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: server });
    const healed = h.sync.onTopicGap(TOPIC, 7)!;
    await h.sync.listWhole("asked");
    await healed;
    expect(cursorOf(f)).toBe(7);
    await f.close();
  });

  it("a device that listed before heals a gap named before it serves, once it starts", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    const before = makeRecords(f, { userId: USER, rpc: server });
    await serving(f, before);
    await before.syncState.setLastSeq(TOPIC, 3);
    // The next launch of the same account: a new stack over the same database.
    const h = makeRecords(f, { userId: USER, rpc: server });
    const lists = listCalls(server);
    let settled = false;
    const healed = h.sync.onTopicGap(TOPIC, 7)!.then(() => {
      settled = true;
    });
    await new Promise(r => setTimeout(r, 0));
    expect(settled).toBe(false);
    expect(listCalls(server) - lists).toBe(0);
    h.sync.start();
    await h.settle();
    await healed;
    // MUTATION (start heals no owed gap): no listing, the cursor stays below the mark for good.
    expect(listCalls(server) - lists).toBe(1);
    expect(cursorOf(f)).toBe(7);
    await f.close();
  });

  it("a listing whose request fails settles the recovery, leaves the cursor, and the next gap lists again", async () => {
    const server = recordServer();
    const f = await makeLocalDb();
    let down = false;
    const h = makeRecords(f, {
      userId: USER,
      rpc: {
        invoke: (async (op: string, p: Record<string, unknown>) => {
          if (down && op === "account-records.list") throw new Error("the network is down");
          return server.invoke(op as never, p as never);
        }) as typeof server.invoke,
      },
    });
    await serving(f, h);
    await h.syncState.setLastSeq(TOPIC, 3);
    down = true;
    const failed = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await expect(failed).resolves.toBeUndefined();
    expect(cursorOf(f)).toBe(3);
    down = false;
    const again = h.sync.onTopicGap(TOPIC, 7);
    await h.settle();
    await again;
    expect(cursorOf(f)).toBe(7);
    await f.close();
  });

  it("another topic's gap is not the records' to answer", async () => {
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: USER, rpc: recordServer() });
    expect(h.sync.onTopicGap(`user/${USER}/profile`, 7)).toBeUndefined();
    await f.close();
  });
});
