/**
 * "Delete all" on the Notices page. On real SQLite with the
 * real AccountRecordSync, repository and use case: the keys deleted (migration
 * 0326, `notices_deleted`, the projection of the account's `notices-closed`
 * record) are left out of the list, the Chats banner and the
 * plus button's badge; a notice with a new key shows; the set is only added to,
 * in one put, refused by name past the cap; the write emits `notices_changed`
 * after the commit. And the page asks before it deletes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { NoticesClosedFullError, deleteAllNotices } from "@/core/use-cases/notices/markNoticesSeen";
import { NOTICES_CLOSED_MAX } from "@/data/crypto/v2/accountRecord";
import {
  bannerNoticesOf,
  notDeletedNoticesOf,
  noticesOf,
  unreadCountOf,
  type Notice,
} from "@/features/notices/notices";
import { systemNoticesOf } from "@/features/notices/systemNotices";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords } from "../helpers/accountRecords";
import { subscriptionLine } from "../helpers/subscriptionLine";

/** Past the first-day quiet of the trial's starts_at. */
const LATER = Date.parse("2026-11-04T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function trialNotices(expiresAt = "2026-11-08T00:00:00.000Z", id = "sub-1"): Notice[] {
  const s = subscriptionLine({
    subscription_id: id,
    source: "TRIAL",
    starts_at: "2026-11-01T00:00:00.000Z",
    expires_at: expiresAt,
    access_until: expiresAt,
  });
  return noticesOf({
    subscription: s,
    state: "ACTIVE",
    daysUntilExpiry: 4,
    tier: s.tier,
    nowMs: LATER,
  });
}

function systemNotice(id: string): Notice[] {
  return systemNoticesOf(
    [
      {
        user_id: "me",
        notice_id: id,
        title: "Maintenance",
        body: "Tonight.",
        action: null,
        published_at: LATER - 1000,
        expires_at: LATER + 60_000,
        withdrawn_at: null,
      },
    ] as never,
    LATER,
  );
}

/** The real LocalDb, AccountRecordSync and projections; no server (the puts stay queued). */
const opened: LocalDbFixture[] = [];
afterEach(async () => {
  for (const f of opened.splice(0)) await f.close();
});
async function device(userId = "me") {
  const f = await makeLocalDb();
  opened.push(f);
  const h = makeRecords(f, { userId, deviceId: "device-a", now: () => LATER });
  const repo = new NoticesSeenRepository(f.db as never);
  const del = (notices: ReadonlyArray<{ key: string; endsAt: number }>, now = LATER) =>
    deleteAllNotices({ notices }, { db: f.db, records: h.sync, now: () => now });
  return { f, h, repo, del };
}
const mark = (key: string, endsAt = LATER + 7 * DAY) => ({ key, endsAt });
const recordPuts = (f: LocalDbFixture) =>
  (
    f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'account-record.put'`).get() as {
      n: number;
    }
  ).n;

describe("notices_deleted (migration 0326; the account's notices-closed record)", () => {
  it("is created by the local migrations, keyed by (user, notice key)", async () => {
    const { f } = await device();
    const cols = f.raw.prepare(`PRAGMA table_info(notices_deleted)`).all() as Array<{
      name: string;
      notnull: number;
      pk: number;
    }>;
    expect(cols.map(c => [c.name, c.notnull, c.pk])).toEqual([
      ["user_id", 1, 1],
      ["notice_key", 1, 2],
      ["deleted_at", 1, 0],
    ]);
  });

  it("Delete all is ONE put of the record, naming only its id; the table is its projection", async () => {
    const d = await device();
    expect(await d.del([mark("a"), mark("b")])).toBe(true);
    // MUTATION (the old local insert): nothing queued, the account's other devices keep them.
    expect(recordPuts(d.f)).toBe(1);
    const [row] = d.f.raw
      .prepare(`SELECT payload FROM outbox WHERE op = 'account-record.put'`)
      .all() as Array<{ payload: string }>;
    expect(Object.keys(JSON.parse(row.payload))).toEqual(["record_id"]);
    expect(await d.h.sync.read("notices-closed", "self")).toEqual({
      deleted: [
        { key: "a", until: LATER + 7 * DAY },
        { key: "b", until: LATER + 7 * DAY },
      ],
      dismissed: [],
    });
    expect((await d.repo.readFresh("me")).deleted.sort()).toEqual(["a", "b"]);
  });

  it("is only added to: a second delete keeps the first keys", async () => {
    const d = await device();
    await d.del([mark("a"), mark("a")]);
    await d.del([mark("a"), mark("b")]);
    expect((await d.repo.readFresh("me")).deleted.sort()).toEqual(["a", "b"]);
  });

  it("a delete that changes nothing writes and queues nothing", async () => {
    const d = await device();
    await d.del([mark("a")]);
    // MUTATION (no compare): every tap queues a put.
    expect(await d.del([mark("a")])).toBe(false);
    expect(await d.del([])).toBe(false);
    expect(recordPuts(d.f)).toBe(1);
  });

  it(`refuses by name past ${NOTICES_CLOSED_MAX} live deletes, and writes nothing`, async () => {
    const d = await device();
    const many = Array.from({ length: NOTICES_CLOSED_MAX }, (_, i) => mark(`system:${i}`));
    await d.del(many);
    // MUTATION (truncate to the cap): a delete dropped to make room brings its notice back.
    const err = await d.del([mark("system:one-more")]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoticesClosedFullError);
    expect((err as NoticesClosedFullError).code).toBe("NOTICES_CLOSED_FULL");
    expect((await d.repo.readFresh("me")).deleted).toHaveLength(NOTICES_CLOSED_MAX);
    expect((await d.repo.readFresh("me")).deleted).not.toContain("system:one-more");
    expect(recordPuts(d.f)).toBe(1);
    // An ended notice's mark leaves a day after its end, which makes room again.
    const later = LATER + 7 * DAY + DAY + 1;
    expect(await d.del([mark("system:one-more", later + DAY)], later)).toBe(true);
    expect((await d.repo.readFresh("me")).deleted).toEqual(["system:one-more"]);
  });

  it("never touches another account's rows, nor the seen and dismissed sets", async () => {
    const d = await device();
    await d.del([mark("k2")]);
    expect((await d.repo.readFresh("other")).deleted).toEqual([]);
    expect((await d.repo.readFresh("me")).seen).toEqual([]);
    expect((await d.repo.readFresh("me")).dismissed).toEqual([]);
  });

  it("emits notices_changed once, after the commit; a refusal records nothing and emits nothing", async () => {
    const d = await device();
    const emitted: string[] = [];
    d.f.emitter.on("notices_changed", () => emitted.push("notices_changed"));
    await d.del([mark("old")]);
    await new Promise(r => setImmediate(r));
    expect(emitted).toEqual(["notices_changed"]);
    emitted.length = 0;
    await expect(d.del([mark("new"), { key: "x", endsAt: Number.NaN }])).rejects.toThrow(
      /has no end/,
    );
    await new Promise(r => setImmediate(r));
    expect((await d.repo.readFresh("me")).deleted).toEqual(["old"]);
    expect(emitted).toEqual([]);
  });
});

describe("the deleted keys are left out of the list, the banner and the badge", () => {
  it("every listed notice deleted: nothing listed, no banner, nothing unread", async () => {
    const listed = [...trialNotices(), ...systemNotice("n-1")];
    expect(listed).toHaveLength(2);
    const d = await device();
    await d.del(listed);
    const deleted = new Set((await d.repo.readFresh("me")).deleted);
    // The snapshot states the same notices again: they stay out.
    const shown = notDeletedNoticesOf([...trialNotices(), ...systemNotice("n-1")], deleted);
    expect(shown).toEqual([]);
    expect(
      bannerNoticesOf({
        notices: shown,
        dismissedKeys: new Set(),
        seenKeys: new Set(),
        inFolder: false,
      }),
    ).toEqual([]);
    expect(unreadCountOf(shown, new Set())).toBe(0);
  });

  it("a notice with a new key shows: a new trial, a new system notice", async () => {
    const listed = [...trialNotices(), ...systemNotice("n-1")];
    const d = await device();
    await d.del(listed);
    const deleted = new Set((await d.repo.readFresh("me")).deleted);
    const later = [
      ...trialNotices("2026-11-20T00:00:00.000Z", "sub-2"),
      ...systemNotice("n-1"),
      ...systemNotice("n-2"),
    ];
    const shown = notDeletedNoticesOf(later, deleted);
    expect(shown.map(n => n.key)).toEqual([later[0]!.key, "system:n-2"]);
    expect(
      bannerNoticesOf({
        notices: shown,
        dismissedKeys: new Set(),
        seenKeys: new Set(),
        inFolder: false,
      }).map(n => n.key),
    ).toEqual(shown.map(n => n.key));
    expect(unreadCountOf(shown, new Set())).toBe(2);
  });
});

describe("the Notices page", () => {
  const src = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");
  const screen = src("features/notices/screens/NoticesScreen.tsx");

  it("asks before it deletes: Cancel, and a destructive Delete all that says all your devices", () => {
    const ask = screen.slice(screen.indexOf("const handleDeleteAll"));
    expect(ask).toMatch(
      /showAlert\(\s*"Delete all notices\?",\s*"The notices are removed from all your devices\."/,
    );
    // The cap's refusal is said by name, never as "Try again".
    expect(ask).toMatch(/err instanceof NoticesClosedFullError/);
    expect(ask).toMatch(/\{ text: "Cancel", style: "cancel" \}/);
    expect(ask).toMatch(
      /text: "Delete all",\s*style: "destructive",\s*onPress: \(\) => \{\s*deleteAllListed\(\)/,
    );
    // The control opens the question, never deletes by itself.
    expect(screen).toContain("onPress={handleDeleteAll}");
    expect(screen.match(/deleteAllListed\(\)/g)).toHaveLength(1);
  });

  it("shows the control only beside a non-empty list", () => {
    const empty = screen.indexOf("notices.length === 0 ?");
    const control = screen.indexOf("onPress={handleDeleteAll}");
    const branch = screen.indexOf(") : (", empty);
    expect(empty).toBeGreaterThan(-1);
    expect(control).toBeGreaterThan(branch);
  });

  it("useNotices leaves the deleted keys out once, in the answer every reader shares", () => {
    const hook = src("presentation/hooks/useNotices.ts");
    expect(hook).toContain("infra.noticesSeenRepo.readFresh(userId)");
    expect(hook).toContain("deleted: new Set(facts.deleted)");
    expect(hook.match(/notDeletedNoticesOf\(/g)).toHaveLength(1);
  });
});
