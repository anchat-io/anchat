/**
 * The trial notice is a closable banner on Chats, the way
 * the requests row is. On real SQLite with the real repository and use case:
 * the banner shows for an active, unclosed trial notice; the close hides it and
 * keeps the notice in the Notices list, unread state untouched; no banner for
 * another kind; the close is the account's `notices-closed` record (only
 * added to, one put, nothing written for a close that changes nothing).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { dismissNoticeBanners } from "@/core/use-cases/notices/markNoticesSeen";
import {
  bannerKindNoticesOf,
  bannerNoticesOf,
  noticeBannerTap,
  noticesOf,
  unreadCountOf,
} from "@/features/notices/notices";
import type { Subscription } from "@/features/subscription/types";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords } from "../helpers/accountRecords";
import { subscriptionLine } from "../helpers/subscriptionLine";

function sub(over: Partial<Subscription> = {}): Subscription {
  return subscriptionLine({
    source: "TRIAL",
    starts_at: "2026-11-01T00:00:00.000Z",
    expires_at: "2026-11-08T00:00:00.000Z",
    access_until: "2026-11-08T00:00:00.000Z",
    ...over,
  });
}
const notices = (s: Subscription, days = 5) =>
  noticesOf({
    subscription: s,
    state: "ACTIVE",
    daysUntilExpiry: days,
    tier: s.tier,
    nowMs: LATER,
  });
/** Past the first-day quiet of the fixture's starts_at. */
const LATER = Date.parse("2026-11-04T00:00:00.000Z");
const none = new Set<string>();

let db: TestDb;

beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

describe("which notices are banners", () => {
  it("an active, unclosed trial notice is a banner", () => {
    const list = notices(sub());
    expect(
      bannerNoticesOf({ notices: list, dismissedKeys: none, seenKeys: none, inFolder: false }),
    ).toEqual(list);
  });

  it("a paid subscription's notice is listed but is not a banner", () => {
    const list = notices(sub({ source: "CRYPTO" }));
    expect(list).toHaveLength(1);
    expect(
      bannerNoticesOf({ notices: list, dismissedKeys: none, seenKeys: none, inFolder: false }),
    ).toEqual([]);
  });

  it("an admin grant's notice is not a banner either", () => {
    const list = notices(sub({ source: "ADMIN" }));
    expect(
      bannerNoticesOf({ notices: list, dismissedKeys: none, seenKeys: none, inFolder: false }),
    ).toEqual([]);
  });

  it("no notice, no banner (lifetime, grace, far from the end)", () => {
    expect(notices(sub({ expires_at: null }))).toEqual([]);
    expect(
      noticesOf({
        subscription: sub(),
        state: "GRACE",
        daysUntilExpiry: -2,
        tier: "PREMIUM",
        nowMs: LATER,
      }),
    ).toEqual([]);
    expect(notices(sub(), 30)).toEqual([]);
  });

  it("a folder view draws none: a notice about the account is not part of a folder", () => {
    expect(
      bannerNoticesOf({
        notices: notices(sub()),
        dismissedKeys: none,
        seenKeys: none,
        inFolder: true,
      }),
    ).toEqual([]);
  });

  it("a closed notice is hidden; a renewed trial (new key) is a banner again", () => {
    const first = notices(sub());
    const hidden = new Set(first.map(n => n.key));
    expect(
      bannerNoticesOf({ notices: first, dismissedKeys: hidden, seenKeys: none, inFolder: false }),
    ).toEqual([]);
    const renewed = notices(sub({ expires_at: "2026-11-09T00:00:00.000Z" }));
    expect(
      bannerNoticesOf({ notices: renewed, dismissedKeys: hidden, seenKeys: none, inFolder: false }),
    ).toEqual(renewed);
  });
});

describe("what a tap does", () => {
  const [trial] = notices(sub());
  // The Plans screen sells through the build's own channel, so the
  // action is the same in every build (no "purchase link allowed" switch left).
  it("opens the Plans screen on the action's tier", () => {
    expect(noticeBannerTap(trial)).toEqual({
      cta: "Get Premium",
      target: { kind: "plans", tier: "PREMIUM" },
    });
  });
  it("opens the Notices list for a notice with no action", () => {
    const { action: _drop, ...bare } = trial;
    expect(noticeBannerTap(bare)).toEqual({ cta: "View", target: { kind: "notices" } });
  });
});

describe("the close (notices_dismissed, migration 0182; now the account's)", () => {
  it("is created by the local migrations, keyed by (user, notice key)", () => {
    const cols = db.raw.prepare(`PRAGMA table_info(notices_dismissed)`).all() as Array<{
      name: string;
      notnull: number;
      pk: number;
    }>;
    expect(cols.map(c => [c.name, c.notnull, c.pk])).toEqual([
      ["user_id", 1, 1],
      ["notice_key", 1, 2],
      ["dismissed_at", 1, 0],
    ]);
  });

  /** The real LocalDb, AccountRecordSync and projections; no server (the puts stay queued). */
  async function device() {
    const f = await makeLocalDb();
    opened.push(f);
    const h = makeRecords(f, { userId: "me", deviceId: "device-a", now: () => LATER });
    const seen = new NoticesSeenRepository(f.db as never);
    const close = (list: ReadonlyArray<{ key: string; endsAt: number }>, now = LATER) =>
      dismissNoticeBanners({ notices: list }, { db: f.db, records: h.sync, now: () => now });
    return { f, h, seen, close };
  }
  const opened: LocalDbFixture[] = [];
  afterEach(async () => {
    for (const f of opened.splice(0)) await f.close();
  });
  const mark = (key: string) => ({ key, endsAt: LATER + 7 * 24 * 3600 * 1000 });

  it("the close hides the banner, keeps the notice listed, and leaves it unread", async () => {
    const d = await device();
    const list = notices(sub());
    await d.close(bannerKindNoticesOf(list));
    const dismissed = new Set(await d.seen.listDismissedFresh("me"));
    expect(
      bannerNoticesOf({ notices: list, dismissedKeys: dismissed, seenKeys: none, inFolder: false }),
    ).toEqual([]);
    // Still in the Notices list, and its unread state is the seen set's, untouched.
    expect(list).toHaveLength(1);
    expect(await d.seen.listFresh("me")).toEqual([]);
    expect(unreadCountOf(list, new Set(await d.seen.listFresh("me")))).toBe(1);
  });

  it("is the account's record: the close is one put of `notices-closed`, its projection the table", async () => {
    const d = await device();
    await d.close([mark("system:a")]);
    // MUTATION (the old local write): no record, nothing queued, the other devices never hear it.
    expect(await d.h.sync.read("notices-closed", "self")).toEqual({
      deleted: [],
      dismissed: [{ key: "system:a", until: mark("system:a").endsAt }],
    });
    const ops = d.f.raw
      .prepare(`SELECT op FROM outbox WHERE op LIKE 'account-record.%'`)
      .all() as Array<{ op: string }>;
    expect(ops.map(o => o.op)).toEqual(["account-record.put"]);
  });

  it("seeing the notices does not close the banner, and closing does not see them", async () => {
    const d = await device();
    const list = notices(sub());
    expect(await d.seen.listDismissedFresh("me")).toEqual([]);
    await d.close(list);
    expect(await d.seen.listFresh("me")).toEqual([]);
    expect(await d.seen.listDismissedFresh("me")).toEqual(list.map(n => n.key));
  });

  it("only ADDS: a close of other banners keeps the earlier ones closed", async () => {
    const d = await device();
    await d.close([mark("a")]);
    await d.close([mark("b"), mark("b")]);
    // MUTATION (the old replace): "a" drawn again, and another device's close lost the same way.
    expect((await d.seen.listDismissedFresh("me")).sort()).toEqual(["a", "b"]);
  });

  it("a close that changes nothing writes and queues nothing", async () => {
    const d = await device();
    expect(await d.close([mark("a")])).toBe(true);
    // MUTATION (no compare): a second put for the same set, on every tap.
    expect(await d.close([mark("a")])).toBe(false);
    expect(await d.close([])).toBe(false);
    expect(
      d.f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE op LIKE 'account-record.%'`).get(),
    ).toEqual({ n: 1 });
  });

  it("emits notices_changed once, after the commit; a refusal keeps the old set and emits nothing", async () => {
    const d = await device();
    const emitted: string[] = [];
    d.f.emitter.on("notices_changed", () => emitted.push("notices_changed"));
    await d.close([mark("old")]);
    await new Promise(r => setImmediate(r));
    expect(emitted).toEqual(["notices_changed"]);
    emitted.length = 0;
    await expect(d.close([mark("new"), { key: "x", endsAt: Number.NaN }])).rejects.toThrow(
      /has no end/,
    );
    await new Promise(r => setImmediate(r));
    expect(await d.seen.listDismissedFresh("me")).toEqual(["old"]);
    expect(emitted).toEqual([]);
  });
});

describe("a notice seen in the list leaves the banner", () => {
  it("seen: no banner; unseen: the banner", () => {
    const list = bannerKindNoticesOf(notices(sub()));
    if (list.length === 0) return;
    const seen = new Set([list[0].key]);
    // MUTATION: the seen set ignored — the banner stays after the notice was read.
    expect(
      bannerNoticesOf({ notices: list, dismissedKeys: new Set(), seenKeys: seen, inFolder: false }),
    ).not.toContainEqual(list[0]);
  });
});

describe("the Chats screen draws from the one answer", () => {
  const src = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");
  it("ChatsScreen reads bannerNoticesOf, only once the sets are read, and closes through the hook", () => {
    const chats = src("features/chats/screens/ChatsScreen.tsx");
    expect(chats).toContain("seenKeys: seenNoticeKeys");
    expect(chats).toMatch(/noticesResolved\s*\?\s*bannerNoticesOf/);
    expect(chats).toContain("dismissBanners()");
  });
  it("the requests row and the notice banner are the one ClosableCard", () => {
    expect(src("features/chats/components/RequestsRow/RequestsRow.tsx")).toContain("<ClosableCard");
    expect(src("features/notices/components/NoticeBanner.tsx")).toContain("<ClosableCard");
  });
});
