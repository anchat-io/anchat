/**
 * A notice deleted, or its banner closed, on one device is deleted or
 * closed on every device of the account; so is the requests row's close.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of the headers of markNoticesSeen.ts
 * (`closeNotices`), markRequestsSeen.ts (`dismissRequestsRow`), accountRecord.ts
 * (`NoticesClosedBody`, `RequestsClosedBody`, `mergeNoticeMarks`), recordProjections.ts
 * ("notices-closed", "requests-closed") or local migration 0332. Real SQLite, the real
 * AccountRecordSync, repositories and projections; the server is a fake of the record wire.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { RequestsSeenRepository } from "@/data/repositories/RequestsSeenRepository";
import { deleteAllNotices, dismissNoticeBanners } from "@/core/use-cases/notices/markNoticesSeen";
import {
  RequestsClosedFullError,
  dismissRequestsRow,
} from "@/core/use-cases/requests/markRequestsSeen";
import {
  AccountRecordError,
  MAX_RECORD_BLOB_BASE64,
  NOTICES_CLOSED_MAX,
  NOTICE_CLOSED_KEY_MAX,
  NOTICE_SEEN_KEPT_PAST_END_MS,
  REQUESTS_CLOSED_MAX,
  REQUESTS_CLOSED_RECORD_MAX,
  REQUEST_CLOSED_KEY_MAX,
  deriveRecordsRoot,
  mergeNoticeMarks,
  mergeRecord,
  mergeRequestsClosed,
  sealRecord,
  validateRecordBody,
  type NoticeMark,
} from "@/data/crypto/v2/accountRecord";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";
import { TEST_SEED } from "../helpers/accountRecords";
import { joinRequestKey } from "@/shared/requestKeys";
import { requestsEntryOf } from "@/features/chats/requestsEntry";

const USER = "user-closed";
const NOW = Date.parse("2026-11-27T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const N1 = { key: "system:n1", endsAt: NOW + 30 * DAY };
const N2 = { key: "system:n2", endsAt: NOW + 60 * DAY };
const TRIAL = { key: "sub_ending:s1:2026-12-01T00:00:00.000Z", endsAt: NOW + 4 * DAY };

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
  notices: NoticesSeenRepository;
  requests: RequestsSeenRepository;
}

const open: Device[] = [];
afterEach(async () => {
  for (const d of open.splice(0)) await d.f.close();
});

async function device(server: ReturnType<typeof recordServer>, deviceId: string): Promise<Device> {
  const f = await makeLocalDb();
  const h = makeRecords(f, { userId: USER, rpc: server, deviceId, now: () => NOW });
  const d = {
    f,
    h,
    notices: new NoticesSeenRepository(f.db as never),
    requests: new RequestsSeenRepository(f.db as never),
  };
  open.push(d);
  return d;
}

const deps = (d: Device, now = NOW) => ({ db: d.f.db, records: d.h.sync, now: () => now });
const del = (d: Device, notices: Array<{ key: string; endsAt: number }>, now = NOW) =>
  deleteAllNotices({ notices }, deps(d, now));
const closeBanners = (d: Device, notices: Array<{ key: string; endsAt: number }>) =>
  dismissNoticeBanners({ notices }, deps(d));
const closeRow = (d: Device, receivedKeys: string[]) =>
  dismissRequestsRow({ receivedKeys }, { db: d.f.db, records: d.h.sync });

const recordRows = (d: Device) =>
  d.f.raw
    .prepare(`SELECT * FROM outbox WHERE op LIKE 'account-record.%' ORDER BY rowid`)
    .all() as unknown as OutboxRow[];

/** Flush every waiting record row the way the flusher hands them over. */
async function flush(d: Device) {
  for (const row of recordRows(d).filter(r => r.status === "PENDING")) {
    d.f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(row.outbox_id);
    await d.h.sync.send(row);
    d.f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

/** B hears every record the server changed (the topic's wake), and lays it. */
/** A device serves the account once: from then its records are fetched (AccountRecordSync.start). */
const serving = new WeakSet<Device>();
async function serve(d: Device) {
  if (serving.has(d)) return;
  serving.add(d);
  d.h.sync.start();
  await d.h.settle();
}

async function hear(d: Device, server: ReturnType<typeof recordServer>) {
  await serve(d);
  for (const [id, row] of server.rows) await d.h.sync.noteChanged(id, row.version);
  await d.h.settle();
}

const deleted = async (d: Device) => (await d.notices.readFresh(USER)).deleted.sort();
const dismissed = async (d: Device) => (await d.notices.readFresh(USER)).dismissed.sort();
const rowClosed = async (d: Device) => (await d.requests.readFresh(USER)).dismissed.sort();

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof AccountRecordError) return e.reason;
    return `other: ${(e as Error).message}`;
  }
  return "accepted";
};

describe("the records' bodies and merge (accountRecord.ts)", () => {
  const m = (key: string, until: number): NoticeMark => ({ key, until });

  it("notices-closed: two lists of marks, one byte form, no tombstone, refused by name otherwise", () => {
    const ok = { deleted: [m("system:a", 1)], dismissed: [m("system:a", 1), m("system:b", 2)] };
    expect(reasonOf(() => validateRecordBody("notices-closed", ok))).toBe("accepted");
    // A field a later build wrote is kept, never refused.
    expect(reasonOf(() => validateRecordBody("notices-closed", { ...ok, extra: 1 }))).toBe(
      "accepted",
    );
    for (const bad of [
      { deleted: [m("system:b", 1), m("system:a", 1)], dismissed: [] },
      { deleted: [m("system:a", 1), m("system:a", 2)], dismissed: [] },
      { deleted: [] },
      { deleted: [m("x".repeat(NOTICE_CLOSED_KEY_MAX + 1), 1)], dismissed: [] },
      {
        deleted: Array.from({ length: NOTICES_CLOSED_MAX + 1 }, (_, i) =>
          m(`system:${String(i).padStart(3, "0")}`, 1),
        ),
        dismissed: [],
      },
      { deleted: true },
    ]) {
      expect(reasonOf(() => validateRecordBody("notices-closed", bad))).toBe("record-malformed");
    }
  });

  it("requests-closed: request keys by key, once, bounded; no tombstone", () => {
    expect(REQUESTS_CLOSED_RECORD_MAX).toBe(2 * REQUESTS_CLOSED_MAX);
    expect(
      reasonOf(() => validateRecordBody("requests-closed", { closed: ["direct:a", "join:g:u"] })),
    ).toBe("accepted");
    expect(
      reasonOf(() => validateRecordBody("requests-closed", { closed: ["direct:a"], extra: 1 })),
    ).toBe("accepted");
    for (const bad of [
      { closed: ["join:g:u", "direct:a"] },
      { closed: ["direct:a", "direct:a"] },
      { closed: [""] },
      { closed: ["x".repeat(REQUEST_CLOSED_KEY_MAX + 1)] },
      {
        closed: Array.from(
          { length: REQUESTS_CLOSED_RECORD_MAX + 1 },
          (_, i) => `direct:${1000 + i}`,
        ),
      },
      { deleted: true },
    ]) {
      expect(reasonOf(() => validateRecordBody("requests-closed", bad))).toBe("record-malformed");
    }
  });

  it("both keys are 'self'", () => {
    const root = deriveRecordsRoot(TEST_SEED);
    for (const kind of ["notices-closed", "requests-closed"] as const) {
      const body = kind === "notices-closed" ? { deleted: [], dismissed: [] } : { closed: [] };
      expect(() => sealRecord({ root, userId: USER, kind, key: "other", setAt: 1, body })).toThrow(
        /the key is "self"/,
      );
    }
  });

  it("a full body at every bound seals under the server's blob bound", () => {
    // MUTATION (NOTICE_CLOSED_KEY_MAX at notices-seen's 200): two full lists seal past 32 KiB.
    const root = deriveRecordsRoot(TEST_SEED);
    const longest = (i: number) => `system:${String(i).padStart(NOTICE_CLOSED_KEY_MAX - 7, "0")}`;
    const full = Array.from({ length: NOTICES_CLOSED_MAX }, (_, i) =>
      m(longest(i), Number.MAX_SAFE_INTEGER),
    );
    const notices = sealRecord({
      root,
      userId: USER,
      kind: "notices-closed",
      key: "self",
      setAt: Number.MAX_SAFE_INTEGER,
      body: { deleted: full, dismissed: full },
    });
    expect(Math.ceil(notices.blob.length / 3) * 4).toBeLessThanOrEqual(MAX_RECORD_BLOB_BASE64);
    const requests = sealRecord({
      root,
      userId: USER,
      kind: "requests-closed",
      key: "self",
      setAt: Number.MAX_SAFE_INTEGER,
      body: {
        // MUTATION (REQUEST_CLOSED_KEY_MAX at 120): a full union record seals past 32 KiB.
        closed: Array.from(
          { length: REQUESTS_CLOSED_RECORD_MAX },
          (_, i) => `join:${String(i).padStart(REQUEST_CLOSED_KEY_MAX - 5, "0")}`,
        ),
      },
    });
    expect(Math.ceil(requests.blob.length / 3) * 4).toBeLessThanOrEqual(MAX_RECORD_BLOB_BASE64);
  });

  it("mergeNoticeMarks is symmetric, idempotent, keeps the later end, drops a day past it", () => {
    const a = [m("a", NOW + DAY), m("b", NOW + DAY)];
    const b = [
      m("b", NOW + 3 * DAY),
      m("c", NOW + DAY),
      m("old", NOW - NOTICE_SEEN_KEPT_PAST_END_MS - 1),
    ];
    const ab = mergeNoticeMarks(a, b, NOW, 64);
    expect(ab).toEqual([m("a", NOW + DAY), m("b", NOW + 3 * DAY), m("c", NOW + DAY)]);
    expect(mergeNoticeMarks(b, a, NOW, 64)).toEqual(ab);
    expect(mergeNoticeMarks(ab, ab, NOW, 64)).toEqual(ab);
  });

  it("notices-closed merges each list as that union: an older copy removes nothing", () => {
    const rec = (deleted: NoticeMark[], dismissed: NoticeMark[], setAt: number) => ({
      kind: "notices-closed" as const,
      key: "self",
      setAt,
      body: { deleted, dismissed },
    });
    const ctx = { nowMs: NOW, ownDeviceId: "device-a" };
    // The later copy (setAt 9) lacks what the older one holds.
    const older = rec([m("a", NOW + DAY)], [m("x", NOW + DAY)], 5);
    const later = rec([m("b", NOW + DAY)], [], 9);
    // MUTATION (the default last-writer-wins): "a" deleted on the older copy comes back.
    expect(mergeRecord(older, later, ctx).body).toEqual({
      deleted: [m("a", NOW + DAY), m("b", NOW + DAY)],
      dismissed: [m("x", NOW + DAY)],
    });
    expect(mergeRecord(later, older, ctx).body).toEqual(mergeRecord(older, later, ctx).body);
  });

  it("requests-closed merges as a union: a concurrent close is never lost, whichever clock is later", () => {
    const rec = (closed: string[], setAt: number) => ({
      kind: "requests-closed" as const,
      key: "self",
      setAt,
      body: { closed },
    });
    const ctx = { nowMs: NOW, ownDeviceId: "device-a" };
    // The EARLIER clock holds the larger set.
    const earlier = rec(["direct:a", "direct:b", "join:g:u"], 5);
    const later = rec(["direct:c"], 9);
    // MUTATION (last writer wins): the earlier close's three requests draw the row again.
    expect(mergeRecord(earlier, later, ctx).body).toEqual({
      closed: ["direct:a", "direct:b", "direct:c", "join:g:u"],
    });
    expect(mergeRecord(later, earlier, ctx).body).toEqual(mergeRecord(earlier, later, ctx).body);
  });

  it(`requests-closed's merge is bounded at ${REQUESTS_CLOSED_RECORD_MAX}, the first by key kept, deterministically`, () => {
    const keys = (from: number) =>
      Array.from({ length: REQUESTS_CLOSED_RECORD_MAX }, (_, i) => `direct:${from + i}`);
    const ab = mergeRequestsClosed(keys(1000), keys(2000));
    expect(ab).toHaveLength(REQUESTS_CLOSED_RECORD_MAX);
    expect(ab).toEqual(keys(1000));
    expect(mergeRequestsClosed(keys(2000), keys(1000))).toEqual(ab);
    expect(reasonOf(() => validateRecordBody("requests-closed", { closed: ab }))).toBe("accepted");
  });

  it(`notices-closed's merge keeps the ${NOTICES_CLOSED_MAX} that end last (named: the soonest come back)`, () => {
    // The record cannot hold more (NOTICES_CLOSED_MAX's doc): two devices' union past the bound
    // drops the marks that end soonest, the same on every device.
    const marks = (from: number) =>
      Array.from({ length: NOTICES_CLOSED_MAX }, (_, i) =>
        m(`system:${from + i}`, NOW + (from + i) * 1000),
      );
    const rec = (deleted: NoticeMark[], setAt: number) => ({
      kind: "notices-closed" as const,
      key: "self",
      setAt,
      body: { deleted, dismissed: [] },
    });
    const ctx = { nowMs: NOW, ownDeviceId: "device-a" };
    const merged = mergeRecord(rec(marks(1000), 5), rec(marks(2000), 9), ctx).body as {
      deleted: NoticeMark[];
    };
    expect(merged.deleted.map(e => e.key)).toEqual(marks(2000).map(e => e.key));
    expect(mergeRecord(rec(marks(2000), 9), rec(marks(1000), 5), ctx).body).toEqual(merged);
  });
});

describe("a delete or a close on one device is one on every device of the account", () => {
  it("A deletes, closes a banner and closes the row; B lays all three, the server reads no key", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    const b = await device(server, "device-b");
    await b.h.sync.listFirst();

    await closeBanners(a, [TRIAL]);
    await del(a, [N1, N2]);
    await closeRow(a, ["direct:c2", "direct:c1"]);
    await flush(a);

    for (const put of server.puts) {
      const text = Buffer.from(put.blob as string, "base64").toString("latin1");
      for (const leak of ["system:n1", "sub_ending", "direct:c1"]) {
        expect(text).not.toContain(leak);
        expect(JSON.stringify(put)).not.toContain(leak);
      }
    }

    await hear(b, server);
    // MUTATION (no notices-closed projection): B keeps both notices and the banner.
    expect(await deleted(b)).toEqual([N1.key, N2.key]);
    expect(await dismissed(b)).toEqual([TRIAL.key]);
    // MUTATION (no requests-closed projection): B still draws the row.
    expect(await rowClosed(b)).toEqual(["direct:c1", "direct:c2"]);
  });

  it("B offline: both act, then converge on the union of the notices, the later close of the row", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    const b = await device(server, "device-b");
    await b.h.sync.listFirst();
    await del(a, [N1]);
    await closeRow(a, ["direct:c1"]);
    // B, offline, deletes another notice and closes the row over another set, later.
    await del(b, [N2]);
    await closeRow(b, ["direct:c2"]);
    await flush(a);
    // B loses both compare-and-sets, merges A's copies and puts the result.
    await flush(b);
    expect(await deleted(b)).toEqual([N1.key, N2.key]);
    // The union of both closes (a concurrent close is never lost).
    expect(await rowClosed(b)).toEqual(["direct:c1", "direct:c2"]);
    await hear(a, server);
    expect(await deleted(a)).toEqual([N1.key, N2.key]);
    expect(await rowClosed(a)).toEqual(["direct:c1", "direct:c2"]);
  });

  it("a device linked later lays everything deleted with its first listing", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    await del(a, [N1]);
    await flush(a);
    const c = await device(server, "device-c");
    expect((await c.notices.readFresh(USER)).listed).toBe(false);
    expect(await deleted(c)).toEqual([]);
    await c.h.sync.listFirst();
    expect((await c.notices.readFresh(USER)).listed).toBe(true);
    expect(await deleted(c)).toEqual([N1.key]);
  });

  it("an act that adds nothing does not put, even when the record holds marks past their bound", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    await del(a, [TRIAL, N1]);
    await flush(a);
    // A day after the trial notice ended, the same act again: nothing added, so no put to prune.
    const later = TRIAL.endsAt + NOTICE_SEEN_KEPT_PAST_END_MS + 1;
    // MUTATION (compared after the prune): a put that only drops the ended mark.
    expect(await del(a, [TRIAL, N1], later)).toBe(false);
    expect(recordRows(a).filter(r => r.status === "PENDING")).toEqual([]);
    // The next act that adds a mark prunes it.
    expect(await del(a, [N2], later)).toBe(true);
    expect(await deleted(a)).toEqual([N1.key, N2.key]);
  });

  it("the row's projection lays an invitation or join-request key only while its request stands", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    const raw = a.f.raw;
    for (const g of ["g-live", "g-ended"]) {
      raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES (?, 'GROUP', 'owner', 't', 't')`,
        )
        .run(g);
    }
    const participant = (g: string, user: string, status: string) =>
      raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
           VALUES (?, ?, ?, ?, 't')`,
        )
        .run(`${g}-${user}`, g, user, status);
    participant("g-live", USER, "PENDING");
    participant("g-live", "u-asks", "PENDING");
    participant("g-ended", USER, "ACCEPTED");
    participant("g-ended", "u-answered", "ACCEPTED");
    await closeRow(a, [
      "direct:c1",
      "invite:g-live:unknown",
      "invite:g-ended:unknown",
      "join:g-live:u-asks",
      "join:g-ended:u-answered",
    ]);
    // MUTATION (every key laid): the stale keys would hide a new invitation or a new request
    // by the same person.
    expect(await rowClosed(a)).toEqual([
      "direct:c1",
      "invite:g-live:unknown",
      "join:g-live:u-asks",
    ]);
  });

  it("a join request is closed by its ask: the same person asking again draws the row again", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    const raw = a.f.raw;
    raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('g', 'GROUP', 'owner', 't', 't')`,
      )
      .run();
    // The person's PENDING row as the admins' topic laid it: the ask at seq 5.
    raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, acceptance_status, requested_by, joined_at, server_seq)
         VALUES ('g-u', 'g', 'u', 'PENDING', 'u', 't', 5)`,
      )
      .run();
    const firstAsk = joinRequestKey("g", "u", { kind: "row", seq: 5 });
    await closeRow(a, [firstAsk]);
    expect(await rowClosed(a)).toEqual([firstAsk]);

    // Rejected, then asked again: the server writes the row afresh at a new seq.
    raw
      .prepare(`UPDATE conversation_participants SET server_seq = 9 WHERE participant_id = 'g-u'`)
      .run();
    const secondAsk = joinRequestKey("g", "u", { kind: "row", seq: 9 });
    // MUTATION (the person alone in the key): both asks are `join:g:u`, the second is hidden.
    expect(secondAsk).not.toBe(firstAsk);
    expect(
      requestsEntryOf({
        receivedKeys: [secondAsk],
        seenKeys: new Set(),
        dismissedKeys: new Set(await rowClosed(a)),
        inFolder: false,
        recordsListed: true,
      }).showsRow,
    ).toBe(true);

    // The record still names the first ask; laid again (a sibling's close, a listing), the key
    // is kept, and it cannot hide the second ask, which has its own.
    await closeRow(a, [firstAsk, "direct:c1"]);
    expect(await rowClosed(a)).toEqual(["direct:c1", firstAsk].sort());
    expect(
      requestsEntryOf({
        receivedKeys: [secondAsk],
        seenKeys: new Set(),
        dismissedKeys: new Set(await rowClosed(a)),
        inFolder: false,
        recordsListed: true,
      }).showsRow,
    ).toBe(true);
  });

  it("a key that names its request is laid before the request's row arrives (a sibling's order)", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    const b = await device(server, "device-b");
    await b.h.sync.listFirst();
    // Device A closes the row over an ask and an invitation it holds.
    const ask = joinRequestKey("g", "u", { kind: "row", seq: 7 });
    const invitation = "invite:g2:s4";
    await closeRow(a, [ask, invitation]);
    await flush(a);
    // Device B lays the record before the admins' topic or the snapshot gave it either row.
    await hear(b, server);
    // MUTATION (a request-named key filtered by what B holds yet): both are dropped, B draws the
    //   closed requests again, and its X, finding the record unchanged, puts nothing.
    expect(await rowClosed(b)).toEqual([ask, invitation].sort());
    expect(
      requestsEntryOf({
        receivedKeys: [ask, invitation],
        seenKeys: new Set(),
        dismissedKeys: new Set(await rowClosed(b)),
        inFolder: false,
        recordsListed: true,
      }).showsRow,
    ).toBe(false);
  });

  it("a close that changes nothing writes and queues nothing, on either record", async () => {
    const server = recordServer();
    const a = await device(server, "device-a");
    await closeRow(a, ["direct:c1"]);
    await closeBanners(a, [TRIAL]);
    await flush(a);
    expect(await closeRow(a, ["direct:c1", "direct:c1"])).toBe(false);
    expect(await closeBanners(a, [TRIAL])).toBe(false);
    expect(await closeRow(a, [])).toBe(true);
    expect(await rowClosed(a)).toEqual([]);
    expect(recordRows(a).filter(r => r.status === "PENDING")).toHaveLength(1);
  });

  it(`the row's close refuses by name past ${REQUESTS_CLOSED_MAX} requests, and writes nothing`, async () => {
    const a = await device(recordServer(), "device-a");
    const many = Array.from({ length: REQUESTS_CLOSED_MAX + 1 }, (_, i) => `direct:${i}`);
    const err = await closeRow(a, many).catch((e: unknown) => e);
    // MUTATION (truncate): a request the user closed the row over draws it again.
    expect(err).toBeInstanceOf(RequestsClosedFullError);
    expect((err as RequestsClosedFullError).code).toBe("REQUESTS_CLOSED_FULL");
    expect(recordRows(a)).toEqual([]);
  });
});

describe("the projection is the only writer of the three tables (0332)", () => {
  const ROOT = join(__dirname, "..", "..");
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
    });
  }
  const writes = (table: string) =>
    new RegExp(`(INSERT\\s+(OR\\s+\\w+\\s+)?INTO|DELETE\\s+FROM|UPDATE)\\s+${table}\\b`, "i");

  it("names only recordProjections.ts (and forgetEndedInvitationKeys' delete of an ended invitation)", () => {
    const found: Record<string, string[]> = {};
    for (const file of walk(join(ROOT, "src"))) {
      const text = readFileSync(file, "utf8");
      for (const table of ["notices_deleted", "notices_dismissed", "requests_dismissed"]) {
        if (writes(table).test(text)) (found[table] ??= []).push(relative(ROOT, file));
      }
    }
    // MUTATION (a repository writer left behind): a second writer the record never hears of.
    expect(found).toEqual({
      notices_deleted: ["src/infrastructure/records/recordProjections.ts"],
      notices_dismissed: ["src/infrastructure/records/recordProjections.ts"],
      requests_dismissed: [
        "src/data/repositories/RequestsSeenRepository.ts",
        "src/infrastructure/records/recordProjections.ts",
      ],
    });
    const repo = readFileSync(
      join(ROOT, "src/data/repositories/RequestsSeenRepository.ts"),
      "utf8",
    );
    expect(repo.match(/(INSERT\s+INTO|DELETE\s+FROM)\s+requests_dismissed/g)).toEqual([
      "DELETE FROM requests_dismissed",
    ]);
  });
});
