/**
 * The native wake timeline (`WakeTimeline.kt`), the measurement of a background message
 * notification's way from the push to the post. Kotlin cannot run under Node, so its half is held
 * at the source; the JavaScript half is run.
 *
 *   - the nineteen marks, one list, in order: four native, fifteen the JavaScript's, each emitted
 *     at its step (WakeDispatch for both transports, the task services, the post; the headless
 *     task, the account restore, the database, the stack, the kept binding, the
 *     binding, the socket, the mailbox, the wake's own pull, the judgement in the
 *     page's commit and a page that owed nothing, the page, a judgement that waited or
 *     was thrown away, the posts beginning) and nowhere else;
 *   - the three marks that tell apart why a page's notification came late are made by the teller
 *     in exactly those cases (run);
 *   - the line prints a missing mark as `null`, never 0;
 *   - the JavaScript's mark is a no-op on iOS, and a mark that fails never throws to its step.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { NTFY_WAKE_JS_MARKS } from "../../modules/anchat-ntfy/src/AnchatNtfy.types";
import { OpenedTeller } from "@/infrastructure/delivery/openedTeller";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

import * as ntfy from "anchat-ntfy";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
const kt = (name: string) => read(`${NTFY}/${name}`);
const timeline = kt("WakeTimeline.kt");

/** The body of Kotlin function `name`, from its signature to the line that closes it. */
function fun_(src: string, name: string): string {
  const at = src.indexOf(`fun ${name}(`);
  if (at < 0) throw new Error(`no fun ${name}`);
  const close = src.indexOf("\n  }\n", at);
  return src.slice(at, close);
}

/** The names in `WakeTimeline.MARKS`, constants resolved. */
function nativeMarks(): string[] {
  const list = timeline.slice(timeline.indexOf("val MARKS"), timeline.indexOf("\n  )\n"));
  const consts = new Map(
    [...timeline.matchAll(/const val (\w+) = "([a-z_.]+)"/g)].map(m => [m[1], m[2]]),
  );
  return [...list.matchAll(/^\s+(?:"([a-z_]+)"|([A-Z_]+)),$/gm)].map(
    m => m[1] ?? consts.get(m[2])!,
  );
}

const EXPECTED = [
  "wake_received",
  "process_start",
  "task_service_started",
  "js_task_entered",
  "account_restored",
  "db_open",
  "stack_built",
  "binding_reused",
  "session_bound",
  "socket_connected",
  "mailbox_serving",
  "wake_pull_ready",
  "owed_judged",
  "page_owed_nothing",
  "first_page_committed",
  "judged_page_waited",
  "judgement_discarded",
  "posting",
  "notification_posted",
];

/** Where each JavaScript mark is made: the one file, and the step it follows there. */
const JS_SITES: Record<string, { file: string; after: RegExp; count?: number }> = {
  js_task_entered: {
    file: "src/headless/registerHeadlessTasks.ts",
    after:
      /registerHeadlessTask\((MAILBOX_DEPOSIT_TASK|WAKE_POSITION_TASK), \(\) => async \(data: unknown\) => \{\s*(\/\/[^\n]*\n\s*)?$/,
    count: 2,
  },
  account_restored: {
    file: "src/infrastructure/sync/headlessPrekeyLookDeps.ts",
    after: /no refresh token is stored for the account" \};\s*\}\s*$/,
  },
  db_open: {
    file: "src/infrastructure/CompositionRoot.ts",
    after: /await db\.initialize\(\);\s*(\/\/[^\n]*\n\s*)?$/,
  },
  stack_built: {
    file: "src/infrastructure/infraLifecycle.ts",
    after: /currentUserId: userId,\s*\}\);\s*(\/\/[^\n]*\n\s*)?$/,
  },
  session_bound: {
    file: "src/infrastructure/CompositionRoot.ts",
    after: /membership\.setSessionBound\(true\);\s*(\/\/[^\n]*\n\s*)?$/,
  },
  socket_connected: {
    file: "src/infrastructure/sync/WsRpcClient.ts",
    after: /this\.setState\("connected"\);\s*(\/\/[^\n]*\n\s*)?$/,
  },
  mailbox_serving: {
    file: "src/infrastructure/CompositionRoot.ts",
    after: /mailboxServed = true;\s*(\/\/[^\n]*\n\s*)?$/,
  },
  first_page_committed: {
    file: "src/infrastructure/delivery/MailboxPuller.ts",
    after:
      /await this\.deps\.told\?\.inCommit\?\.\(tx\);\s*\}\);\s*after = settled;\s*(\/\/[^\n]*\n\s*)?$/,
  },
  posting: {
    file: "src/infrastructure/delivery/openedTeller.ts",
    after: /if \(owed !== null\) \{\s*(\/\/[^\n]*\n\s*)*if \(owed\.length > 0\) $/,
  },
  page_owed_nothing: {
    file: "src/infrastructure/delivery/openedTeller.ts",
    after:
      /wakeMark\("owed_judged"\);\s*(\/\/[^\n]*\n\s*)*if \(owed === null \|\| owed\.length === 0\) $/,
  },
  judged_page_waited: {
    file: "src/infrastructure/delivery/openedTeller.ts",
    after: /if \(this\.telling\) \{\s*(\/\/[^\n]*\n\s*)*if \(this\.judged !== null\) $/,
  },
  judgement_discarded: {
    file: "src/infrastructure/delivery/openedTeller.ts",
    after:
      /const fromCommit = judged !== null && judged\.from === from \? judged : null;\s*(\/\/[^\n]*\n\s*)*if \(judged !== null && fromCommit === null\) $/,
  },
  binding_reused: {
    file: "src/infrastructure/auth/DeviceSessionBinder.ts",
    after:
      /this\.bound = \{ deviceId, did \};\s*logger\.info\("device_session\.bound_kept"[^;]*;\s*(\/\/[^\n]*\n\s*)?$/,
  },
  wake_pull_ready: {
    file: "src/infrastructure/delivery/wakePull.ts",
    after: /await deps\.buildRelations\(\);\s*(\/\/[^\n]*\n\s*)?$/,
  },
  owed_judged: {
    file: "src/infrastructure/delivery/openedTeller.ts",
    after: /this\.judged = \{ from, to, invited, owed \};\s*(\/\/[^\n]*\n\s*)?$/,
  },
};

function srcFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return srcFiles(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe("the nineteen marks", () => {
  it("are one list, in order: the native four and the JavaScript's fifteen", () => {
    // MUTATION: a mark dropped or moved — the line no longer reads as the way a cold start goes.
    expect(nativeMarks()).toEqual(EXPECTED);
    expect([...NTFY_WAKE_JS_MARKS]).toEqual(EXPECTED.slice(3, 18));
  });

  it("wake_received: read first in the dispatch both transports hand their wakes to", () => {
    const handle = fun_(kt("WakeDispatch.kt"), "handle");
    // MUTATION: read after the parse — the line starts late by what it measures.
    expect(handle.indexOf("val receivedAt = SystemClock.elapsedRealtime()")).toBeLessThan(
      handle.indexOf("PrekeysLowWake.parse"),
    );
    expect(handle).toContain("WakeTimeline.begin(receivedAt)");
    // The timeline opens for the wakes that may become a message notification, after the tag.
    expect(handle.indexOf("WakeTimeline.begin(receivedAt)")).toBeGreaterThan(
      handle.indexOf("val account = tagAccount("),
    );
    expect(handle.indexOf("WakeTimeline.begin(receivedAt)")).toBeLessThan(
      handle.indexOf("DepositWake.handle("),
    );
    // Both transports reach it.
    expect(kt("NtfyForegroundService.kt")).toContain(
      "WakeDispatch.handle(this, WakeTransport.NTFY, body, msgId)",
    );
    expect(
      read(
        "modules-play/anchat-fcm/android/src/main/java/expo/modules/anchatfcm/AnchatFcmService.kt",
      ),
    ).toContain("WakeDispatch.handle(this, WakeTransport.FCM, wake, message.messageId");
  });

  it("process_start: the process's own start, set when the timeline opens", () => {
    expect(fun_(timeline, "begin")).toContain(
      "fresh[MARKS.indexOf(PROCESS_START)] = Process.getStartElapsedRealtime()",
    );
  });

  it("task_service_started: both headless task services, at the task's config", () => {
    for (const file of ["AnchatMailboxTaskService.kt", "AnchatWakePositionTaskService.kt"]) {
      const config = fun_(kt(file), "getTaskConfig");
      expect(config).toContain("WakeTimeline.mark(WakeTimeline.TASK_SERVICE_STARTED)");
      // The task's end with nothing posted closes the timeline.
      expect(fun_(kt(file), "onHeadlessJsTaskFinish")).toMatch(
        /super\.onHeadlessJsTaskFinish\(taskId\)\s*WakeTimeline\.end\("task_end_nothing_posted"\)/,
      );
    }
  });

  it("notification_posted: the one post every message notification goes through, after notify", () => {
    const post = fun_(kt("MessageNotifications.kt"), "post");
    expect(post).toMatch(/nm\.notify\(id, n\)\s*(\/\/[^\n]*\n\s*)*WakeTimeline\.posted\(\)/);
    expect(fun_(timeline, "posted")).toMatch(/mark\(NOTIFICATION_POSTED\)\s*end\("posted"\)/);
  });

  it("a wake that started no task closes its timeline in the dispatch", () => {
    const handle = fun_(kt("WakeDispatch.kt"), "handle");
    expect(handle).toContain('if (!tasked) WakeTimeline.end("deposit_no_task")');
    expect(handle).toContain('if (!tasked) WakeTimeline.end("position_no_task")');
    expect(handle).toMatch(
      /notifSeq\.incrementAndGet\(\),\s*\)\s*(\/\/[^\n]*\n\s*)*WakeTimeline\.end\("composed_nothing_posted"\)/,
    );
  });

  it("each JavaScript mark is made at its step, and nowhere else", () => {
    const calls = new Map<string, string[]>();
    for (const file of srcFiles(join(ROOT, "src"))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/wakeMark\("([a-z_]+)"\)/g)) {
        calls.set(m[1], [...(calls.get(m[1]) ?? []), relative(ROOT, file)]);
      }
    }
    expect([...calls.keys()].sort()).toEqual([...NTFY_WAKE_JS_MARKS].sort());
    for (const [name, site] of Object.entries(JS_SITES)) {
      // MUTATION: a mark moved away from its step, or made twice elsewhere.
      expect(calls.get(name)).toEqual(Array(site.count ?? 1).fill(site.file));
      const text = read(site.file);
      const at = [...text.matchAll(new RegExp(`wakeMark\\("${name}"\\)`, "g"))].map(m => m.index!);
      for (const i of at) expect(text.slice(0, i)).toMatch(site.after);
    }
  });
});

/**
 * A page's notification came 2.9 s after its commit on the Seeker, and the
 * timeline could not say why. Three causes, each its own mark, made by the teller run here:
 * the page owed nothing (its message comes later), the page's judgement waited behind an
 * interval already being told, or it was thrown away and its interval read afresh.
 */
describe("why a page's notification is late: the teller's marks", () => {
  const ME = "me";
  const BOB = "bob";
  let f: LocalDbFixture;
  /** Every mark the JavaScript made, in order (the native module's `markNtfyWake`, recorded). */
  const marks: string[] = [];
  let spy: jest.SpyInstance;
  beforeEach(async () => {
    f = await makeLocalDb();
    marks.length = 0;
    spy = jest.spyOn(ntfy, "markNtfyWake").mockImplementation(name => {
      marks.push(name);
    });
  });
  afterEach(async () => {
    spy.mockRestore();
    await f.close();
  });
  const dm = (id: string) => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(id, BOB);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, ?, ?, 'ACCEPTED', 't')`,
      )
      .run(`p-${id}`, id, ME);
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES (?, ?, ?, 'x', 't')`,
      )
      .run(`m-${id}`, id, BOB);
  };
  const teller = (post: () => Promise<void> = async () => undefined) => {
    const posted: string[] = [];
    const t = new OpenedTeller({
      db: f.db,
      selfUserId: ME,
      inFront: () => false,
      post: async n => {
        await post();
        marks.push(`post:${n.conversationId}`);
        posted.push(n.conversationId);
      },
    });
    return { t, posted };
  };
  const ofTeller = () => marks.filter(m => m !== "owed_judged");

  it("a page that owes a message: its posts begin at once, nothing else is marked", async () => {
    const { t } = teller();
    await t.before();
    dm("a");
    await f.db.runInTransaction(tx => t.inCommit(tx));
    await t.after("push");
    // MUTATION: `posting` marked after the post — the line puts the judgement after the post.
    // MUTATION: `posting` for an interval that owes nothing — the mark reads as a post that never was.
    expect(ofTeller()).toEqual(["posting", "post:a"]);
  });

  it("a page that owes nothing says so in its commit, and no post begins", async () => {
    const { t } = teller();
    await t.before();
    await f.db.runInTransaction(tx => t.inCommit(tx));
    await t.after("push");
    // MUTATION: not marked — a wake whose message came on a later page reads as a slow teller.
    expect(ofTeller()).toEqual(["page_owed_nothing"]);
  });

  it("a judgement that waits behind a retry pass's interval, then is thrown away, says both", async () => {
    let release!: () => void;
    let gate: Promise<void> | null = new Promise(r => (release = r));
    const { t, posted } = teller(async () => {
      if (gate) await gate;
    });
    await t.before();
    dm("one");
    // A retry pass is telling dm-one, its post held.
    const telling = t.after("retry");
    await new Promise(r => setTimeout(r, 10));
    // A page lays dm-two in and judges from the mark the retry pass is moving past.
    dm("two");
    await f.db.runInTransaction(tx => t.inCommit(tx));
    marks.length = 0;
    const page = t.after("push");
    // MUTATION: not marked at the join — the wait behind the retry pass is invisible.
    expect(marks).toEqual(["judged_page_waited"]);
    gate = null;
    release();
    await Promise.all([telling, page]);
    // MUTATION: not marked — an interval read afresh behind the lane looks like the judged one.
    expect(marks).toEqual([
      "judged_page_waited",
      "post:one",
      "judgement_discarded",
      "posting",
      "post:two",
    ]);
    expect(posted).toEqual(["one", "two"]);
  });
});

describe("the line", () => {
  const write = fun_(timeline, "write");

  it("prints a missing mark as null, never 0", () => {
    // MUTATION: `?: 0` — a step that never happened reads as instant.
    expect(write).toContain('?.let { (it - received).toString() } ?: "null"');
    expect(timeline).not.toMatch(/\?:\s*0L?\b/);
    // Every mark, in the list's order, relative to the wake.
    expect(write).toMatch(/for \(\(i, name\) in MARKS\.withIndex\(\)\)/);
    expect(write).toContain('.append(" cold=").append(cold)');
    expect(write).toContain("Log.i(TAG, line.toString())");
    expect(timeline).toContain('const val LINE = "wake.timeline"');
  });

  it("names no id and no content: names and times only", () => {
    expect(timeline).not.toMatch(/userId|conversationId|messageId|body/);
  });

  it("is a measurement: a failure is said and never reaches the wake", () => {
    for (const f of ["begin", "mark", "end"]) {
      expect(timeline).toMatch(new RegExp(`fun ${f}\\([^)]*\\) = diagnostic\\("${f}"\\)`));
    }
    expect(fun_(timeline, "diagnostic")).toMatch(/catch \(e: Exception\) \{\s*Log\.w\(TAG/);
    // The module's function only marks.
    expect(kt("AnchatNtfyModule.kt")).toMatch(
      /Function\("wakeMark"\) \{ name: String ->\s*WakeTimeline\.mark\(name\)\s*\}/,
    );
  });
});

describe("the JavaScript's mark", () => {
  const INDEX = join(ROOT, "modules/anchat-ntfy/src/index.ts");

  function load(os: string, native: Record<string, unknown> | null, asked: jest.Mock) {
    let mod: typeof import("../../modules/anchat-ntfy/src/index") | undefined;
    jest.isolateModules(() => {
      jest.doMock("react-native", () => ({ Platform: { OS: os } }));
      jest.doMock(
        "expo",
        () => ({
          requireNativeModule: () => {
            asked();
            if (!native) throw new Error("Cannot find native module 'AnchatNtfy'");
            return native;
          },
        }),
        { virtual: true },
      );
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require(INDEX);
    });
    return mod!;
  }

  it("is a no-op on iOS: no module is asked, nothing throws", () => {
    const asked = jest.fn();
    const m = load("ios", null, asked);
    // MUTATION: a throw when the module is absent — every iOS step that marks would fail.
    expect(() => m.markNtfyWake("db_open")).not.toThrow();
    expect(asked).not.toHaveBeenCalled();
  });

  it("on Android hands the name to the native module", () => {
    const wakeMarkNative = jest.fn();
    const m = load("android", { wakeMark: wakeMarkNative }, jest.fn());
    m.markNtfyWake("socket_connected");
    expect(wakeMarkNative).toHaveBeenCalledWith("socket_connected");
  });

  it("a mark that fails natively is said and never throws to its step", () => {
    jest.isolateModules(() => {
      const warn = jest.fn();
      jest.doMock("anchat-ntfy", () => ({
        markNtfyWake: () => {
          throw new Error("bridge gone");
        },
      }));
      jest.doMock("@/infrastructure/logger", () => ({ logger: { warn } }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { wakeMark } = require("@/infrastructure/notify/wakeMark");
      // MUTATION: the failure carried on — the pull or the post a mark follows would fail.
      expect(() => wakeMark("posting")).not.toThrow();
      expect(warn).toHaveBeenCalledWith("wake.mark_failed", {
        name: "posting",
        error: "bridge gone",
      });
    });
  });
});
