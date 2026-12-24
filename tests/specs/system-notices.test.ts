/**
 * AnChat's own notices to one account or many.
 *
 * The server half (who may publish, the audience, the copies, the snapshot read,
 * the vanish) is held by Go tests: serverless/system-notice-admin,
 * serverless/oramahost/systemnotices_test.go, sync-backfill, account-vanish.
 * Here, the device's half and the admin script:
 *
 * - a notice off the wire is checked field by field, and one of another account
 *   is refused;
 * - the one writer is order-free: a late copy of the publish never brings a
 *   withdrawn notice back, and the text is the first delivery's — on real
 *   SQLite, through the live handler and the snapshot;
 * - the list shows a notice while it is neither expired nor withdrawn, newest
 *   first, and its button opens only a place in the app this build knows (the
 *   same rules as the server's and the script's, one case table for all three:
 *   serverless/oramahost/testdata/system_notice_actions.json): the Plans screen,
 *   or a public group by its slug, by the route a group link opens;
 * - only the admin path writes one: the function is internal and nothing in the
 *   app names it;
 * - the script's command line.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  applySystemNotice,
  systemNoticeOf,
  type SystemNoticeRow,
} from "@/data/repositories/SystemNoticeRepository";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { applySystemNoticeEvent } from "@/infrastructure/sync/applyHandlers/systemNotices";
import { applyUserGlobalSets, newHeldRows } from "@/infrastructure/sync/backfillSnapshot";
import {
  SYSTEM_NOTICE_TARGETS,
  systemNoticeActionOf,
  systemNoticesOf,
} from "@/features/notices/systemNotices";
import {
  noticeActionHref,
  noticeBannerTap,
  type InAppNoticeAction,
} from "@/features/notices/notices";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

interface Lib {
  TARGETS: string[];
  actionProblem(action: string): string;
  audienceOf(to: string | undefined): Record<string, string>;
  publishRequest(o: Record<string, unknown>): Record<string, unknown>;
  argumentProblems(argv: string[]): string[];
  daysOf(raw: string | undefined): number;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/system-notice-lib.cjs");

const ROOT = join(__dirname, "..", "..");
const ME = "user-1";
const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);

const wire = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  notice_id: "n-1",
  user_id: ME,
  title: "Maintenance tonight",
  body: "AnChat may be slow.",
  action: null,
  published_at: NOW - 1000,
  expires_at: NOW + 7 * 86_400_000,
  withdrawn_at: null,
  ...over,
});

describe("a notice off the wire", () => {
  it("is read whole", () => {
    expect(systemNoticeOf(wire({ action: "plans:VIP" }), "t")).toEqual({
      ...wire({ action: "plans:VIP" }),
    });
  });

  it.each([
    ["no title", { title: "" }],
    ["no user", { user_id: undefined }],
    ["a time that is text", { expires_at: "soon" }],
    ["a withdrawal that is not a time", { withdrawn_at: "yes" }],
    ["an action that is not text", { action: 7 }],
  ])("%s is the server's bug, said", (_name, over) => {
    // MUTATION: a field defaulted — a notice drawn with a guess in it.
    expect(() => systemNoticeOf(wire(over as Record<string, unknown>), "t")).toThrow();
  });

  it("a notice without withdrawn_at is refused, never read as shown", () => {
    const w = wire();
    delete w.withdrawn_at;
    expect(() => systemNoticeOf(w, "t")).toThrow(/withdrawn_at/);
  });
});

describe("the one writer is order-free (real SQLite)", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    // The live handler and the snapshot judge an end by the wall clock; the fixtures are dated
    // NOW, so the clock is held there: real time would end the 7-day fixture.
    jest.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await f.close();
  });
  const rows = async () => (await new NoticesSeenRepository(f.db as never).readFresh(ME)).system;
  const lay = (raw: Record<string, unknown>, nowMs = NOW) =>
    f.db.runInTransaction(tx => applySystemNotice(tx, systemNoticeOf(raw, "t"), nowMs));

  it("a withdrawal then a late publish: the notice stays withdrawn", async () => {
    await lay(wire({ withdrawn_at: NOW }));
    await lay(wire());
    // MUTATION: withdrawn_at = excluded.withdrawn_at — the late publish reopens it.
    expect((await rows())[0].withdrawn_at).toBe(NOW);
  });

  it("a publish then its withdrawal: withdrawn; the text is the first delivery's", async () => {
    await lay(wire());
    await lay(wire({ withdrawn_at: NOW, title: "Changed" }));
    const [r] = await rows();
    expect(r.withdrawn_at).toBe(NOW);
    // MUTATION: the text overwritten — a notice's words change under the reader.
    expect(r.title).toBe("Maintenance tonight");
  });

  it("deletes the account's expired rows when a notice lands", async () => {
    await lay(wire({ notice_id: "old", expires_at: NOW - 1 }), NOW - 10);
    await lay(wire());
    expect((await rows()).map(r => r.notice_id)).toEqual(["n-1"]);
  });

  it("the live handler lays it in, emits notices_changed, and refuses another account's", async () => {
    const seen: string[] = [];
    f.emitter.on("notices_changed", () => void seen.push("notices_changed"));
    const handler = applySystemNoticeEvent("system_notice.published", { selfUserId: () => ME });
    await f.db.runInTransaction(tx => handler(wire(), tx, {} as never));
    await new Promise(r => setImmediate(r));
    expect((await rows()).map(r => r.notice_id)).toEqual(["n-1"]);
    expect(seen).toEqual(["notices_changed"]);
    // MUTATION: the account check dropped — another account's notice is listed here.
    await expect(
      f.db.runInTransaction(tx =>
        handler(wire({ notice_id: "n-2", user_id: "u-2" }), tx, {} as never),
      ),
    ).rejects.toThrow(/another account/);
    expect((await rows()).map(r => r.notice_id)).toEqual(["n-1"]);
  });

  it("the snapshot lays the same rows through the same writer, a withdrawal included", async () => {
    await lay(wire());
    await applyUserGlobalSets(
      {
        system_notices: [wire({ withdrawn_at: NOW }), wire({ notice_id: "n-2" })],
        cursor: null,
      } as never,
      { db: f.db, emitter: { emit: () => undefined } } as never,
      ME,
      newHeldRows(),
    );
    const got = await rows();
    // MUTATION: the key not read — a device back after 7 days never learns the withdrawal.
    expect(got.find(r => r.notice_id === "n-1")?.withdrawn_at).toBe(NOW);
    expect(got.map(r => r.notice_id).sort()).toEqual(["n-1", "n-2"]);
    await expect(
      applyUserGlobalSets(
        { system_notices: [wire({ user_id: "u-2" })], cursor: null } as never,
        { db: f.db, emitter: { emit: () => undefined } } as never,
        ME,
        newHeldRows(),
      ),
    ).rejects.toThrow(/another account/);
  });
});

describe("what the Notices list shows", () => {
  const row = (over: Partial<SystemNoticeRow> = {}): SystemNoticeRow =>
    ({ ...wire(), ...over }) as SystemNoticeRow;

  it("shows a notice neither expired nor withdrawn, newest first, keyed for the seen set", () => {
    const listed = systemNoticesOf(
      [
        row({ notice_id: "older", published_at: NOW - 5000 }),
        row({ notice_id: "newer", published_at: NOW - 10 }),
        // MUTATION: the withdrawal ignored.
        row({ notice_id: "withdrawn", withdrawn_at: NOW - 1 }),
        // MUTATION: the expiry ignored, or judged with <=.
        row({ notice_id: "expired", expires_at: NOW }),
      ],
      NOW,
    );
    expect(listed.map(n => n.key)).toEqual(["system:newer", "system:older"]);
    expect(listed.every(n => n.source === "system")).toBe(true);
  });

  it("a button only for a place in the app this build knows", () => {
    const [vip] = systemNoticesOf([row({ action: "plans:VIP" })], NOW);
    expect(vip.action).toEqual({ kind: "plans", label: "Get VIP", prompt: "", tier: "VIP" });
    for (const action of [
      "https://example.com",
      "toString",
      "__proto__",
      "plans:GOLD",
      "group:https://x y",
      "group:support",
    ]) {
      const [n] = systemNoticesOf([row({ action })], NOW);
      // MUTATION: a plain index — "toString" is drawn as a button.
      expect(n.action).toBeUndefined();
    }
  });

  it("the places are the same on the phone, the server and the script", () => {
    const go = readFileSync(join(ROOT, "serverless/oramahost/systemnotices.go"), "utf8");
    const block = go.slice(
      go.indexOf("var SystemNoticeActions"),
      go.indexOf("}", go.indexOf("var SystemNoticeActions")),
    );
    const server = [...block.matchAll(/"([^"]+)":\s*true/g)].map(m => m[1]).sort();
    expect(server).toEqual(Object.keys(SYSTEM_NOTICE_TARGETS).sort());
    expect([...lib.TARGETS].sort()).toEqual(server);
  });

  it("a public group's button says its label and opens the group's in-app route", () => {
    const [n] = systemNoticesOf([row({ action: "group:support Join AnChat Support" })], NOW);
    // MUTATION: the group form not parsed — AnChat's notice draws no button.
    expect(n.action).toEqual({ kind: "group", slug: "support", label: "Join AnChat Support" });
    // MUTATION: the route not the group link's — the button opens another screen.
    expect(noticeActionHref(n.action as InAppNoticeAction)).toBe("/g/support");
    // The Chats banner (owner): the group button is the card's alone; the
    // banner has no button and opens the Notices list, where the card carries it.
    // MUTATION: the target the group's route — the banner skips the card.
    expect(noticeBannerTap(n)).toEqual({ target: { kind: "notices" } });
    // The plans actions are unchanged.
    expect(noticeActionHref(SYSTEM_NOTICE_TARGETS["plans:VIP"])).toBe("/plans?tier=VIP");
  });

  it("the Notices list opens a group by the guarded router; the banner never does", () => {
    const screen = readFileSync(
      join(ROOT, "src/features/notices/screens/NoticesScreen.tsx"),
      "utf8",
    );
    const banner = readFileSync(
      join(ROOT, "src/features/notices/components/NoticeBanner.tsx"),
      "utf8",
    );
    // MUTATION: the page's button still opens Plans on a tier — a group button does nothing.
    expect(screen).toContain("router.push(noticeActionHref(action))");
    // MUTATION: a group route on the banner — the button shows outside its card.
    expect(banner).not.toContain("publicGroupHref");
    for (const src of [screen, banner]) expect(src).toContain("useGuardedRouter()");
  });
});

/** The one case table the server's Go test reads too. */
const TABLE_PATH = "serverless/oramahost/testdata/system_notice_actions.json";
const TABLE: Array<{ action: string; ok: boolean }> = JSON.parse(
  readFileSync(join(ROOT, TABLE_PATH), "utf8"),
).cases;

describe("the server, the script and the phone take the same actions", () => {
  it("the server's test reads this very table", () => {
    const goTest = readFileSync(join(ROOT, "serverless/oramahost/systemnotices_test.go"), "utf8");
    // MUTATION: the Go test given its own list — the three drift apart unseen.
    expect(goTest).toContain(`os.ReadFile("${TABLE_PATH.replace("serverless/oramahost/", "")}")`);
    expect(goTest).toContain("SystemNoticeActionProblem(c.Action)");
    expect(TABLE.length).toBeGreaterThanOrEqual(30);
    expect(TABLE.some(c => c.ok && c.action.startsWith("group:"))).toBe(true);
  });

  it.each(TABLE.map(c => [JSON.stringify(c.action), c.action, c.ok] as const))(
    "%s",
    (_name, action, ok) => {
      // MUTATION: a rule dropped on one side (the slug, the one space, the length in
      // code points, a control, format, separator or blank character, a space at an end,
      // no letter or digit) — that side flips.
      expect(lib.actionProblem(action) === "").toBe(ok);
      expect(systemNoticeActionOf(action) !== undefined).toBe(ok);
    },
  );
});

// A call: the function's name, or an op of it, as a string the app could send.
const CALLS_THE_ADMIN_PATH =
  /["'`]system-notice-admin["'`]|["'`]system[-_.]notices?[-_.](publish|withdraw|count|list)["'`]/;

describe("only the admin path publishes", () => {
  it("the function is internal, not public, and named by nothing in the app", () => {
    const yaml = readFileSync(join(ROOT, "serverless/system-notice-admin/function.yaml"), "utf8");
    // MUTATION: internal dropped — a client reaches the publish.
    expect(yaml).toMatch(/^internal: true$/m);
    expect(yaml).toMatch(/^public: false$/m);
    expect(yaml).not.toMatch(/invocable_by/);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name) && CALLS_THE_ADMIN_PATH.test(readFileSync(p, "utf8")))
          offenders.push(p);
      }
    };
    walk(join(ROOT, "src"));
    expect(offenders).toEqual([]);
    const router = readFileSync(join(ROOT, "serverless/rpc-router/function.go"), "utf8");
    expect(router).not.toMatch(/system-notice/);
  });
});

describe("the admin script's command line", () => {
  it("reads every audience, and refuses anything else", () => {
    expect(lib.audienceOf("everyone")).toEqual({ kind: "everyone" });
    expect(lib.audienceOf("trial")).toEqual({ kind: "trial" });
    expect(lib.audienceOf("tier:FREE")).toEqual({ kind: "tier", tier: "FREE" });
    expect(lib.audienceOf("user:alice_1")).toEqual({ kind: "user", username: "alice_1" });
    for (const bad of [undefined, "tier:GOLD", "user:9x", "user:", "friends"]) {
      expect(() => lib.audienceOf(bad)).toThrow();
    }
  });

  it("builds the publish, with its expiry, and refuses a link out of the app", () => {
    const req = lib.publishRequest({
      id: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c",
      to: "tier:PREMIUM",
      title: "Hello",
      body: "Line one\nline two",
      open: "plans:VIP",
      days: "3",
      nowMs: NOW,
    });
    expect(req).toEqual({
      action: "publish",
      notice_id: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c",
      title: "Hello",
      body: "Line one\nline two",
      target: "plans:VIP",
      expires_at: NOW + 3 * 86_400_000,
      audience: { kind: "tier", tier: "PREMIUM" },
    });
    const base = {
      id: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c",
      to: "everyone",
      title: "T",
      body: "B",
      nowMs: NOW,
    };
    expect(() => lib.publishRequest({ ...base, open: "https://anchat.io" })).toThrow(
      /never a link/,
    );
    expect(() => lib.publishRequest({ ...base, title: "a".repeat(81) })).toThrow(/80/);
    expect(() => lib.publishRequest({ ...base, title: "two\nlines" })).toThrow(/one line/);
    expect(() => lib.publishRequest({ ...base, body: "" })).toThrow(/body/);
    expect(() => lib.publishRequest({ ...base, days: "91" })).toThrow(/90/);
    expect(lib.daysOf(undefined)).toBe(14);
  });

  it("publishes under the id it is given (a retry's --id), and refuses one the server would not take", () => {
    const base = { to: "everyone", title: "T", body: "B", nowMs: NOW };
    const id = "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c";
    expect(lib.publishRequest({ ...base, id }).notice_id).toBe(id);
    for (const bad of [undefined, "x", id.toUpperCase(), `${id}0`]) {
      expect(() => lib.publishRequest({ ...base, id: bad })).toThrow(/--id/);
    }
    expect(lib.argumentProblems(["publish", "--id", id])).toEqual([]);
    expect(lib.argumentProblems(["publish", "--id"])).toContain("--id needs a value");
  });

  it("says the id before it sends, and reads the answer's published_now", () => {
    const src = readFileSync(join(ROOT, "scripts/system-notice.mjs"), "utf8");
    const said = src.indexOf("run this again with --id");
    const sent = src.indexOf("publishNotice(target");
    expect(said).toBeGreaterThan(0);
    expect(said).toBeLessThan(sent);
    expect(src).toContain("id: retry ?? randomUUID()");
    expect(src).toContain("published_now: publishedNow");
  });

  it("--open group:<slug> --label: the button's words, sent as one action", () => {
    const base = {
      id: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c",
      to: "everyone",
      title: "T",
      body: "B",
      nowMs: NOW,
    };
    // MUTATION: the label dropped or joined another way — the server refuses, or the button is wordless.
    expect(
      lib.publishRequest({ ...base, open: "group:support", label: "Join AnChat Support" }).target,
    ).toBe("group:support Join AnChat Support");
    // MUTATION: --label optional with group: — "group:support" is sent and refused by the server.
    expect(() => lib.publishRequest({ ...base, open: "group:support" })).toThrow(/--label/);
    // MUTATION: --label taken beside plans: or alone — words the button never shows.
    expect(() => lib.publishRequest({ ...base, open: "plans:VIP", label: "Get it" })).toThrow(
      /--label goes with --open group/,
    );
    expect(() => lib.publishRequest({ ...base, label: "Join" })).toThrow(
      /--label goes with --open group/,
    );
    for (const [open, label, why] of [
      ["group:Support", "Join", /slug/],
      ["group:sup--port", "Join", /slug/],
      ["group:support Join", "now", /slug/],
      ["group:https://x", "y", /slug/],
      ["group:support", "a".repeat(33), /1-32/],
      ["group:support", "two\nlines", /one line/],
      ["group:support", " Join", /either end/],
      // MUTATION: the Cf check dropped — a bidi override reorders the button's words.
      ["group:support", "Join\u202eroppuS", /format character/],
      // MUTATION: the separator check dropped — a line separator breaks the button in two.
      ["group:support", "Join\u2028now", /U\+0020/],
      // MUTATION: the blank check dropped — a Hangul filler draws an empty button.
      ["group:support", "\u3164", /draws nothing/],
      // MUTATION: the letter-or-digit check dropped — a button of punctuation.
      ["group:support", "!!!", /letter or a digit/],
      ["group:support", "Join ", /either end/],
      ["group:support", "", /1-32/],
    ] as const) {
      expect(() => lib.publishRequest({ ...base, open, label })).toThrow(why);
    }
    expect(() => lib.publishRequest({ ...base, open: "https://x" })).toThrow(/never a link/);
    expect(lib.argumentProblems(["publish", "--label", "Join"])).toEqual([]);
    expect(lib.argumentProblems(["publish", "--label"])).toContain("--label needs a value");
  });

  it("the usage says the group form", () => {
    const src = readFileSync(join(ROOT, "scripts/system-notice.mjs"), "utf8");
    expect(src).toContain('[--open group:<slug> --label "<button text>"]');
    expect(src).toContain('label: opt("--label")');
  });

  it("names a bad command line before it reaches the namespace", () => {
    expect(lib.argumentProblems(["list"])).toEqual([]);
    expect(lib.argumentProblems(["publish", "--to"])).toContain("--to needs a value");
    expect(lib.argumentProblems(["publish", "--link", "x"])).toContain("unknown flag --link");
    expect(lib.argumentProblems(["send"]).join()).toMatch(/the command is/);
  });
});
