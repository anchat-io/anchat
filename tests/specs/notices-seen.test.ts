/**
 * Which notices the user has SEEN (across the account's devices). An XR linked to an account by QR drew every unexpired "From
 * AnChat" notice as new, although the owner had seen them on the account's other phone:
 * the seen set was the device's own. It is now the account's `notices-seen` record,
 * sealed to the account's devices, and `notices_seen` is its projection.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of the headers of
 * markNoticesSeen.ts, NoticesSeenRepository.ts, accountRecord.ts (`NoticesSeenBody`,
 * `mergeNoticesSeen`) or recordProjections.ts ("notices-seen"). Real SQLite, the real
 * AccountRecordSync, repository and projections; the server is a fake of the record wire.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { markNoticesSeen } from "@/core/use-cases/notices/markNoticesSeen";
import {
  AccountRecordError,
  NOTICES_SEEN_MAX,
  NOTICE_SEEN_KEPT_PAST_END_MS,
  mergeNoticesSeen,
  mergeRecord,
  validateRecordBody,
  type NoticeSeenEntry,
} from "@/data/crypto/v2/accountRecord";
import { ACCOUNT_RECORDS_LISTED, RECORD_PUT_OP } from "@/infrastructure/records/AccountRecordSync";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";

const USER = "user-notices";
const NOW = Date.parse("2026-11-26T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const N1 = { key: "system:n1", endsAt: NOW + 30 * DAY };
const N2 = { key: "system:n2", endsAt: NOW + 60 * DAY };
const SUB = { key: "sub_ending:s1:2026-12-01T00:00:00.000Z", endsAt: NOW + 5 * DAY };

/** account-record.put / account-records.list, as the record wire carries them. */
function recordServer() {
  const rows = new Map<string, { version: number; blob: string }>();
  const puts: Record<string, unknown>[] = [];
  return {
    rows,
    puts,
    invoke: (async (op: string, p: Record<string, unknown>) => {
      if (op === "account-record.put") {
        puts.push(p);
        const id = p.record_id as string;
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
        const ids = [...rows.keys()].filter(id => id > after).sort();
        const page = ids.slice(0, p.limit as number);
        return {
          records: page.map(id => ({ record_id: id, ...rows.get(id)! })),
          more: ids.length > page.length,
        };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
}

interface Device {
  f: LocalDbFixture;
  h: RecordsHarness;
  seen: NoticesSeenRepository;
}

async function device(server: ReturnType<typeof recordServer>, deviceId: string): Promise<Device> {
  const f = await makeLocalDb();
  const h = makeRecords(f, { userId: USER, rpc: server, deviceId, now: () => NOW });
  return { f, h, seen: new NoticesSeenRepository(f.db as never) };
}

const mark = (d: Device, notices: Array<{ key: string; endsAt: number }>, now = NOW) =>
  markNoticesSeen({ notices }, { db: d.f.db, records: d.h.sync, now: () => now });

const recordRows = (d: Device) =>
  d.f.raw
    .prepare(`SELECT * FROM outbox WHERE op LIKE 'account-record.%' ORDER BY rowid`)
    .all() as unknown as OutboxRow[];

/** Flush every waiting record row the way the flusher hands them over. */
/** A device serves the account once: from then its records are fetched (AccountRecordSync.start). */
const serving = new WeakSet<Device>();
async function serve(d: Device) {
  if (serving.has(d)) return;
  serving.add(d);
  d.h.sync.start();
  await d.h.settle();
}

async function flush(d: Device) {
  for (const row of recordRows(d).filter(r => r.status === "PENDING")) {
    d.f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(row.outbox_id);
    await d.h.sync.send(row);
    d.f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

const keys = async (d: Device) => (await d.seen.readFresh(USER)).seen.sort();

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof AccountRecordError) return e.reason;
    return `other: ${(e as Error).message}`;
  }
  return "accepted";
};

const open: Device[] = [];
afterEach(async () => {
  for (const d of open.splice(0)) await d.f.close();
});
const track = (d: Device) => {
  open.push(d);
  return d;
};

describe("the notices_seen table (migration 0178) is still the set the screens read", () => {
  it("keyed by (user, notice key)", async () => {
    const d = track(await device(recordServer(), "device-a"));
    const cols = d.f.raw.prepare(`PRAGMA table_info(notices_seen)`).all() as Array<{
      name: string;
      pk: number;
    }>;
    expect(cols.map(c => [c.name, c.pk])).toEqual([
      ["user_id", 1],
      ["notice_key", 2],
      ["seen_at", 0],
    ]);
  });
});

describe("the notices-seen record's body and merge (accountRecord.ts)", () => {
  const e = (key: string, until: number): NoticeSeenEntry => ({ key, until });

  it("is a union by key: a mark is never undone by a copy that lacks it, the later end kept", () => {
    const a = [e("system:a", NOW + DAY), e("system:b", NOW + DAY)];
    const b = [e("system:b", NOW + 3 * DAY), e("system:c", NOW + DAY)];
    // MUTATION (last writer wins): one side's marks only.
    expect(mergeNoticesSeen(a, b, NOW)).toEqual([
      e("system:a", NOW + DAY),
      e("system:b", NOW + 3 * DAY),
      e("system:c", NOW + DAY),
    ]);
    expect(mergeNoticesSeen(b, a, NOW)).toEqual(mergeNoticesSeen(a, b, NOW));
  });

  it("drops a mark only once its notice ended a day before", () => {
    const ended = e("system:old", NOW - NOTICE_SEEN_KEPT_PAST_END_MS - 1);
    const justEnded = e("system:late", NOW - NOTICE_SEEN_KEPT_PAST_END_MS);
    expect(mergeNoticesSeen([ended, justEnded], [], NOW)).toEqual([justEnded]);
  });

  it(`holds at most ${NOTICES_SEEN_MAX}, keeping the notices that end last`, () => {
    const many = Array.from({ length: NOTICES_SEEN_MAX + 2 }, (_, i) =>
      e(`system:${String(i).padStart(4, "0")}`, NOW + (i + 1) * 1000),
    );
    const kept = mergeNoticesSeen(many, [], NOW);
    expect(kept).toHaveLength(NOTICES_SEEN_MAX);
    expect(kept.map(k => k.key)).not.toContain("system:0000");
    expect(kept.map(k => k.key)).not.toContain("system:0001");
  });

  it("the record merge is that union, either way round", () => {
    const rec = (seen: NoticeSeenEntry[], setAt: number) => ({
      kind: "notices-seen" as const,
      key: "self",
      setAt,
      body: { seen },
    });
    const ctx = { nowMs: NOW, ownDeviceId: "device-a" };
    const local = rec([e("system:a", NOW + DAY)], 5);
    const remote = rec([e("system:b", NOW + DAY)], 9);
    // MUTATION (the default last-writer-wins): system:a lost to the later clock.
    expect(mergeRecord(local, remote, ctx).body).toEqual({
      seen: [e("system:a", NOW + DAY), e("system:b", NOW + DAY)],
    });
    expect(mergeRecord(remote, local, ctx).body).toEqual(mergeRecord(local, remote, ctx).body);
  });

  it("has one byte form and refuses everything else by name", () => {
    const ok = { seen: [e("system:a", 1), e("system:b", 2)] };
    expect(reasonOf(() => validateRecordBody("notices-seen", ok))).toBe("accepted");
    expect(
      reasonOf(() =>
        validateRecordBody("notices-seen", { seen: [e("system:b", 1), e("system:a", 1)] }),
      ),
    ).toBe("record-malformed");
    expect(
      reasonOf(() =>
        validateRecordBody("notices-seen", { seen: [e("system:a", 1), e("system:a", 2)] }),
      ),
    ).toBe("record-malformed");
    // A field a later build wrote is kept, never refused.
    expect(reasonOf(() => validateRecordBody("notices-seen", { seen: [], extra: 1 }))).toBe(
      "accepted",
    );
    // No tombstone: the record is never deleted.
    expect(reasonOf(() => validateRecordBody("notices-seen", { deleted: true }))).toBe(
      "record-malformed",
    );
  });
});

describe("markNoticesSeen: one writer, one transaction, the account's record", () => {
  it("writes the record, lays notices_seen and queues ONE put naming only the record id", async () => {
    const d = track(await device(recordServer(), "device-a"));
    const emitted: string[] = [];
    d.f.emitter.on("notices_changed", () => emitted.push("notices_changed"));

    expect(await mark(d, [N1, SUB])).toBe(true);

    expect(await keys(d)).toEqual([N1.key, SUB.key].sort());
    expect(await d.h.sync.read("notices-seen", "self")).toEqual({
      seen: [
        { key: N1.key, until: N1.endsAt },
        { key: SUB.key, until: SUB.endsAt },
      ].sort((a, b) => (a.key < b.key ? -1 : 1)),
    });
    // MUTATION (a payload with the body): the server reads which notice was seen.
    expect(recordRows(d).map(r => [r.op, Object.keys(JSON.parse(r.payload))])).toEqual([
      [RECORD_PUT_OP, ["record_id"]],
    ]);
    await new Promise(r => setImmediate(r));
    expect(emitted).toEqual(["notices_changed"]);
  });

  it("adds, never replaces: a notice seen before stays seen when it is not listed", async () => {
    const d = track(await device(recordServer(), "device-a"));
    await mark(d, [N1]);
    await mark(d, [N2]);
    // MUTATION (the old replace): N1 unseen again, and a sibling's mark lost the same way.
    expect(await keys(d)).toEqual([N1.key, N2.key]);
  });

  it("a call that changes nothing writes and queues nothing", async () => {
    const d = track(await device(recordServer(), "device-a"));
    await mark(d, [N1]);
    await flush(d);
    expect(await mark(d, [N1])).toBe(false);
    expect(await mark(d, [])).toBe(false);
    expect(recordRows(d).filter(r => r.status === "PENDING")).toEqual([]);
  });

  it("nothing to mark on a device with no record writes nothing", async () => {
    const d = track(await device(recordServer(), "device-a"));
    expect(await mark(d, [])).toBe(false);
    expect(await d.h.sync.read("notices-seen", "self")).toBeNull();
    expect(recordRows(d)).toEqual([]);
  });

  it("a mark leaves by its bound alone, a withdrawn notice's included (no withdrawn filter)", async () => {
    const d = track(await device(recordServer(), "device-a"));
    await mark(d, [N1, N2]);
    // N1 withdrawn on the server: the next act keeps its mark (a copy without it would be
    // undone by the union from a sibling's copy).
    await mark(d, [SUB]);
    expect(await keys(d)).toEqual([N1.key, N2.key, SUB.key].sort());
    // A day after N1's end, the next write drops it; N2 has not ended.
    expect(await mark(d, [], N1.endsAt + NOTICE_SEEN_KEPT_PAST_END_MS + 1)).toBe(true);
    expect(await keys(d)).toEqual([N2.key]);
  });

  it("a notice with no end is refused, and nothing of the act lands", async () => {
    const d = track(await device(recordServer(), "device-a"));
    await mark(d, [N1]);
    await expect(mark(d, [N2, { key: "system:x", endsAt: Number.NaN }])).rejects.toThrow(
      /has no end/,
    );
    expect(await keys(d)).toEqual([N1.key]);
  });
});

describe("a notice seen on one device is seen on every device of the account", () => {
  it("a device linked later reads the marks with its first listing, and the server reads no key", async () => {
    const server = recordServer();
    const a = track(await device(server, "device-a"));
    await mark(a, [N1, N2]);
    await flush(a);

    // The server holds a box: no notice key in what it was sent.
    for (const put of server.puts) {
      const text = Buffer.from(put.blob as string, "base64").toString("latin1");
      expect(text).not.toContain("system:n1");
      expect(JSON.stringify(put)).not.toContain("system:n1");
    }

    const xr = track(await device(server, "device-xr"));
    // Before its listing it cannot tell "never seen" from "not read yet".
    expect((await xr.seen.readFresh(USER)).listed).toBe(false);
    const listed: string[] = [];
    xr.f.emitter.on(ACCOUNT_RECORDS_LISTED, () => listed.push("listed"));
    xr.f.emitter.on("notices_changed", () => listed.push("notices_changed"));

    xr.h.sync.start();
    await xr.h.settle();
    await new Promise(r => setImmediate(r));

    // MUTATION (no notices-seen projection): the XR draws both as new.
    expect(await keys(xr)).toEqual([N1.key, N2.key]);
    expect((await xr.seen.readFresh(USER)).listed).toBe(true);
    expect(listed.sort()).toEqual(["listed", "notices_changed"]);
  });

  it("a listing with no notices-seen record says listed, and nothing seen", async () => {
    const server = recordServer();
    const a = track(await device(server, "device-a"));
    await a.f.db.runInTransaction(tx => a.h.sync.put("mute", "c1", { muted_until: null }, tx));
    await flush(a);
    const b = track(await device(server, "device-b"));
    await b.h.sync.listFirst();
    expect((await b.seen.readFresh(USER)).listed).toBe(true);
    expect(await keys(b)).toEqual([]);
  });

  it("an account the server holds no record of is listed once its first listing commits", async () => {
    const d = track(await device(recordServer(), "device-a"));
    expect((await d.seen.readFresh(USER)).listed).toBe(false);
    await d.h.sync.listFirst();
    // MUTATION (listed inferred from a row at a server version): an empty listing lays no row,
    // so "listed" never held and the notices never resolved on this account.
    expect(d.f.raw.prepare(`SELECT COUNT(*) AS n FROM account_records_local`).get()).toEqual({
      n: 0,
    });
    expect((await d.seen.readFresh(USER)).listed).toBe(true);
    // The fact is written by the listing's transaction, and only there.
    expect(d.f.raw.prepare(`SELECT listed_ms FROM account_records_listed`).all()).toEqual([
      { listed_ms: NOW },
    ]);
  });

  it("a device whose own record reached a server version before any listing is not listed", async () => {
    const server = recordServer();
    const a = track(await device(server, "device-a"));
    await mark(a, [N1]);
    await flush(a);
    const xr = track(await device(server, "device-xr"));
    // The XR's own record (a mute), at a server version, before it ever listed. Stated
    // directly: the sync's own sends list first, so this is the state the old inference
    // (`version > 0` = listed) had to be safe against, not one the sync makes today.
    await xr.f.db.runInTransaction(tx => xr.h.sync.put("mute", "c1", { muted_until: null }, tx));
    xr.f.raw.prepare(`UPDATE account_records_local SET version = 1`).run();
    // MUTATION (listed inferred from version > 0): listed with no notices-seen record held,
    // so N1, seen on A, is drawn as new on the XR (the flash).
    expect((await xr.seen.readFresh(USER)).listed).toBe(false);
    expect(await keys(xr)).toEqual([]);
    await xr.h.sync.listWhole("first");
    expect((await xr.seen.readFresh(USER)).listed).toBe(true);
    expect(await keys(xr)).toEqual([N1.key]);
  });

  it("a sibling's later mark is fetched and laid on the topic's change", async () => {
    const server = recordServer();
    const a = track(await device(server, "device-a"));
    await mark(a, [N1]);
    await flush(a);
    const b = track(await device(server, "device-b"));
    await b.h.sync.listFirst();
    expect(await keys(b)).toEqual([N1.key]);

    await mark(a, [N2]);
    await flush(a);
    const [[id, row]] = [...server.rows.entries()];
    await serve(b);
    await b.h.sync.noteChanged(id, row.version);
    await b.h.settle();
    expect(await keys(b)).toEqual([N1.key, N2.key]);
  });

  it("two devices marking at once converge on the union, on both", async () => {
    const server = recordServer();
    const a = track(await device(server, "device-a"));
    const b = track(await device(server, "device-b"));
    // Both listed (an empty account), then each marks a different notice before it hears the other.
    await a.f.db.runInTransaction(tx => a.h.sync.put("mute", "c1", { muted_until: null }, tx));
    await flush(a);
    await b.h.sync.listFirst();
    await mark(a, [N1]);
    await mark(b, [N2]);
    await flush(a);
    // B loses the compare-and-set to A, merges A's marks and puts the union.
    await flush(b);
    expect(await keys(b)).toEqual([N1.key, N2.key]);
    const id = [...server.rows.keys()].find(k => server.rows.get(k)!.version === 2)!;
    await serve(a);
    await a.h.sync.noteChanged(id, 2);
    await a.h.settle();
    expect(await keys(a)).toEqual([N1.key, N2.key]);
  });
});
