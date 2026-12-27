/**
 * The APK's deposit wake. Every
 * deposit push names nothing, so the device pulls and opens its mailbox and
 * composes from what it opened:
 *
 *  - the ntfy subscriber routes `deposit` to DepositWake (WakeComposer), which
 *    hands it to a running app's JS (its bus), declines beside an app in front,
 *    or starts the headless task `AnchatMailboxDeposit`;
 *  - the task restores the account, waits for the app's gates and the mailbox,
 *    pulls once and posts what the opened deposits are owed;
 *  - what is owed: a DM message from someone else in a chat not muted (one per
 *    chat, its newest), a DM request that arrived; nothing else.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  runHeadlessMailboxPull,
  type HeadlessPullDeps,
  type HeadlessLiveStack,
  type HeadlessPullInfra,
} from "@/infrastructure/delivery/runHeadlessMailboxPull";
import {
  notificationMark,
  owedNotifications,
} from "@/infrastructure/delivery/depositNotifications";
import { OpenedTeller } from "@/infrastructure/delivery/openedTeller";
import { wakePull } from "@/infrastructure/delivery/wakePull";
import { RpcError } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const NTFY = ["modules", "anchat-ntfy", "android", "src", "main"];
const kotlin = (file: string) => read(...NTFY, "java", "expo", "modules", "anchatntfy", file);
const ktConst = (src: string, name: string): string => {
  const m = new RegExp(`const val ${name}\\s*=\\s*"([^"]*)"`).exec(src);
  if (!m) throw new Error(`no Kotlin constant ${name}`);
  return m[1];
};

describe("the native side (anchat-ntfy)", () => {
  it("the subscriber routes the server's `deposit` wake to DepositWake, never to the composer", () => {
    const composer = kotlin("WakeComposer.kt");
    expect(ktConst(kotlin("DepositWake.kt"), "TYPE")).toBe(
      /WakeDeposit\s*=\s*"([^"]*)"/.exec(read("serverless", "oramahost", "pushwake.go"))?.[1],
    );
    // MUTATION: no branch for it — "wake dropped: type=deposit is unknown", every DM silent. The
    // dispatch routes it, by its tag, before the composer (whose guard needs an account).
    const dispatch = kotlin("WakeDispatch.kt");
    expect(dispatch).toMatch(/if \(wakeType == DepositWake\.TYPE\)/);
    expect(dispatch).toMatch(
      /DepositWake\.handle\(ctx, account, wake\.optBoolean\(DepositWake\.KEY_BACKGROUND, false\), activeUser\(ctx\)\)/,
    );
    expect(composer).not.toMatch(/DepositWake\.handle/);
  });

  it("hands the wake to JS only with the app in front; behind, it starts the task, listener or not", () => {
    const wake = kotlin("DepositWake.kt");
    const handle = wake.slice(wake.indexOf("fun handle("), wake.indexOf("fun postMessage("));
    const front = handle.indexOf("if (AppVisibility.visible)");
    const bus = handle.indexOf("DepositWakeBus.dispatch(payload)");
    const start = handle.indexOf("ctx.startService(intent)");
    // MUTATION: the bus asked first — a live listener behind takes the wake, its
    // timers are stopped (the socket closed, nothing reopens it), and the request
    // is told only when the app is opened.
    expect(front).toBeGreaterThan(-1);
    expect(bus).toBeGreaterThan(front);
    expect(start).toBeGreaterThan(bus);
    // The front branch ends there: nothing in front starts the task.
    // (`false`: no task was requested, so the wake's timeline closes.)
    expect(handle.slice(front, start)).toMatch(/return false\s*\n\s*}\s*\n\s*val intent/);
    expect(wake).toMatch(
      /userId != activeUserId\) \{\s*Log\.i\(TAG, "wake dropped: not the active account's \(cross-account\)"\)/,
    );
  });

  it("the task service is declared and private, the module has its own event and its post", () => {
    const manifest = read(...NTFY, "AndroidManifest.xml");
    expect(manifest).toMatch(
      /android:name="expo\.modules\.anchatntfy\.AnchatMailboxTaskService"\s+android:exported="false"/,
    );
    const mod = kotlin("AnchatNtfyModule.kt");
    expect(mod).toContain('"onDepositWake"');
    expect(mod).toMatch(/OnStartObserving\("onDepositWake"\) \{\s*DepositWakeBus\.listener =/);
    expect(mod).toContain('AsyncFunction("postOpenedMessage")');
    // MUTATION: the room not carried across the bridge — a room's message is titled by the room
    // alone, with no group before it ("Group · Room" is what `main` showed).
    expect(mod).toMatch(
      /AsyncFunction\("postOpenedMessage"\) \{ m: OpenedMessage ->\s*DepositWake\.postMessage\(context, m\.recipientUserId, m\.conversationId, m\.messageId, m\.kind, m\.roomConversationId, m\.senderUserId, m\.personName, m\.groupName, m\.roomName, m\.update\)/,
    );
    expect(kotlin("DepositWake.kt")).toMatch(
      /if \(roomConversationId\.isNotEmpty\(\)\) env\.put\("roomConversationId", roomConversationId\)/,
    );
    expect(read("modules", "anchat-ntfy", "src", "index.ts")).toMatch(
      /nativeModule\.postOpenedMessage\(\{\s*recipientUserId,\s*conversationId,\s*messageId: messageId \?\? "",\s*kind,\s*roomConversationId: roomConversationId \?\? "",\s*senderUserId: senderUserId \?\? "",\s*personName: names\.personName \?\? "",\s*groupName: names\.groupName \?\? "",\s*roomName: names\.roomName \?\? "",\s*update: names\.update,\s*\}\)/,
    );
    // MUTATION: the sender dropped on the way: from the owed row to the post in the composition
    // root, then onto the envelope — and only for the envelope built from an opened row.
    expect(read("src", "infrastructure", "CompositionRoot.ts")).toMatch(
      /n\.roomConversationId,\s*n\.senderUserId,\s*\{\s*personName: n\.personName,\s*groupName: n\.groupName,\s*roomName: n\.roomName,\s*update: options\.update,\s*\},\s*\)/,
    );
    expect(kotlin("DepositWake.kt")).toMatch(
      /if \(senderUserId\.isNotEmpty\(\)\) env\.put\(WakeComposer\.KEY_SENDER, senderUserId\)/,
    );
    const composer = kotlin("WakeComposer.kt");
    expect(composer).toMatch(/compose\(env, type, directory, appName, fromOpenedRow\)/);
    // A group only (a DM's title is the person), an opened row only: the name the opened row
    // gave, else the one the directory knows.
    expect(composer).toMatch(
      /val sender = if \(fromOpenedRow && !direct\) \{\s*openedPerson \?: dir\?\.userName\(env\.optString\(KEY_SENDER\)\)/,
    );
    // Both platforms read alike (`DepositTeller.messageFromSuffix` / `pinnedSuffix`).
    expect(composer).toContain('SUFFIX_MESSAGE_FROM = ": New message"');
    expect(composer).toContain('SUFFIX_PINNED_BY = " pinned a message"');
    expect(composer).toMatch(/sender != null && pinned -> sender \+ SUFFIX_PINNED_BY/);
    expect(composer).toMatch(/sender != null -> sender \+ SUFFIX_MESSAGE_FROM/);
    const ios = read("native", "ios-nse", "DepositTeller.swift");
    expect(ios).toContain('messageFromSuffix = ": New message"');
    expect(ios).toContain('pinnedSuffix = " pinned a message"');
    expect(kotlin("AnchatMailboxTaskService.kt")).toMatch(
      /HeadlessJsTaskConfig\(DepositWake\.TASK_NAME, data, DepositWake\.TASK_TIMEOUT_MS, true\)/,
    );
  });

  it("the stack hands each invitation laid in to its teller, as a command that keeps its id", () => {
    const root = read("src", "infrastructure", "CompositionRoot.ts");
    const block = root.slice(root.indexOf("new OpenedTeller({"), root.indexOf("wireDelivery({"));
    // MUTATION: not declared a command — inside a coalescing batch the payload is dropped and
    // the invitation is said with no conversation.
    expect(block).toContain("emitter.declareCommand(GROUP_INVITATION_LAID_IN);");
    // MUTATION: not listened to — the runtime says it and nobody tells the person.
    expect(block).toMatch(
      /emitter\.on\(GROUP_INVITATION_LAID_IN,[\s\S]*openedTeller\.invitationLaidIn\(conversationId, inviterUserId\)/,
    );
    expect(root).toContain("invitationLaidIn: unwireInvitationLaidIn,");
  });

  it("Android tells a message of another chat while the app is in front, and withholds only the chat on screen", () => {
    const root = read("src", "infrastructure", "CompositionRoot.ts");
    const block = root.slice(root.indexOf("new OpenedTeller({"), root.indexOf("wireDelivery({"));
    // MUTATION: `inFront` read from AppState again — nothing is posted while the
    // app is open, so a message in ANOTHER chat (which main showed) arrives silently.
    expect(block).toMatch(/inFront: \(\) => Platform\.OS !== "android",/);
    expect(block).not.toContain("AppState");
    const composer = kotlin("WakeComposer.kt");
    const viewing = composer.slice(composer.indexOf("private fun isViewing"));
    // MUTATION: the open chat not withheld (or every chat withheld in front): the
    // chat on screen announces what it is already drawing, or no other chat does.
    expect(viewing).toMatch(
      /c\.notifType == TYPE_MESSAGE && WakeDispatch\.appForeground &&\s*c\.conversationId\.isNotBlank\(\) && c\.conversationId == WakeDispatch\.activeConversationId/,
    );
    // The one the JS side reports from the open screen, the one the composer reads.
    expect(read("src", "services", "PushNotificationService.ts")).toContain(
      "setNtfyActiveConversation",
    );
    expect(kotlin("AnchatNtfyModule.kt")).toMatch(
      /WakeDispatch\.activeConversationId = conversationId\?\.ifBlank \{ null \}/,
    );
  });

  it("one sound per chat per minute: a follow-up inside the window is posted quiet", () => {
    const messages = kotlin("MessageNotifications.kt");
    // MUTATION: the window changed — follow-ups sound sooner (or never again) than main's minute.
    expect(messages).toMatch(/const val ONE_SOUND_WINDOW_MS = 60_000L/);
    const post = messages.slice(
      messages.indexOf("fun post("),
      messages.indexOf("fun dismissMessage"),
    );
    // MUTATION: the sound recorded before the notification, or for a quiet one —
    // a message suppressed or posted quiet would hush the next that never sounded.
    expect(post).toMatch(
      /nm\.notify\(id, n\)[\s\S]*if \(!silent && conversationId\.isNotBlank\(\)\) \{\s*lastSoundMs\[conversationId\] = SystemClock\.elapsedRealtime\(\)/,
    );
    const wake = kotlin("DepositWake.kt");
    const send = wake.slice(wake.indexOf("fun postMessage("));
    // MUTATION: the decision left out — every DM of a burst sounds.
    expect(send).toMatch(
      /env\.put\("silent", update \|\| MessageNotifications\.soundedRecently\(conversationId\)\)\s*WakeComposer\.handle\(/,
    );
    // The composer's quiet channel is what `silent` means: a flag, not a setSilent.
    expect(kotlin("WakeComposer.kt")).toMatch(/val silent = env\.optBoolean\("silent", false\)/);
  });

  it("registers the task under the name the native service starts", () => {
    jest.isolateModules(() => {
      const registered: string[] = [];
      jest.doMock("react-native", () => ({
        AppRegistry: { registerHeadlessTask: (name: string) => registered.push(name) },
      }));
      const mod =
        require("@/headless/registerHeadlessTasks") as typeof import("@/headless/registerHeadlessTasks");
      // MUTATION: a different name on either side — "no task registered", nothing pulled.
      expect(mod.MAILBOX_DEPOSIT_TASK).toBe(ktConst(kotlin("DepositWake.kt"), "TASK_NAME"));
      expect(registered).toContain(mod.MAILBOX_DEPOSIT_TASK);
    });
  });
});

describe("runHeadlessMailboxPull", () => {
  function fakes(
    over: Partial<HeadlessPullInfra> & {
      account?: string;
      app?: boolean;
      live?: Partial<HeadlessLiveStack> | { absent: string };
    } = {},
  ) {
    const calls: string[] = [];
    let posted = 1;
    const infra: HeadlessPullInfra = {
      standing: async () => "member",
      whenSessionBound: async () => "bound",
      whenMailboxServing: async () => true,
      posted: () => {
        calls.push(`posted:${posted}`);
        return posted;
      },
      pull: async () => {
        calls.push("pull");
        posted += 2;
      },
      passesSettled: async () => void calls.push("passes"),
      lateNoticesSettled: async () => void calls.push("late_notices"),
      // The wake's own way: pulled through the same pull, unless a spec says otherwise.
      wakePull: async () => {
        calls.push("wake_pull");
        await infra.pull();
        return "pulled";
      },
      endWakeProfile: async () => void calls.push("end_wake"),
      drainOutbox: async () => void calls.push("drain"),
      ...over,
    };
    const live: HeadlessLiveStack | { absent: string } =
      over.live === undefined
        ? { absent: "being-built" }
        : "absent" in over.live
          ? (over.live as { absent: string })
          : {
              serving: () => true,
              proveConnected: async maxWaitMs => {
                calls.push(`prove:${maxWaitMs}`);
                return true;
              },
              posted: infra.posted,
              pull: infra.pull,
              passesSettled: infra.passesSettled,
              lateNoticesSettled: infra.lateNoticesSettled,
              ...over.live,
            };
    const deps: HeadlessPullDeps = {
      appOwnsInfra: () => over.app ?? false,
      liveStack: userId => {
        calls.push(`live:${userId}`);
        return live;
      },
      restoreAccount: async () => ({ kind: "account", userId: over.account ?? "u1" }),
      withInfra: async (_u, work) => ({ ran: true, value: await work(infra) }),
      now: () => 0,
      budgetMs: 45_000,
    };
    return { deps, calls };
  }

  it("reads what was posted first, then pulls, and reports what the run posted", async () => {
    const { deps, calls } = fakes();
    expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toEqual({
      outcome: "pulled",
      posted: 2,
      detail: null,
    });
    // MUTATION: the count read after the gates — what the serving pull posted is not this run's.
    expect(calls).toEqual([
      "posted:1",
      "wake_pull",
      "pull",
      "end_wake",
      "drain",
      "passes",
      "late_notices",
      "posted:3",
    ]);
  });

  it("beside the app's live stack: proves its connection, then pulls through it", async () => {
    const { deps, calls } = fakes({ app: true, live: {} });
    expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toEqual({
      outcome: "pulled_live",
      posted: 2,
      detail: null,
    });
    // MUTATION: the pull before the proof — behind, the socket is closed and no
    // timer reopens it: the pull waits out its request and tells nothing.
    expect(calls).toEqual([
      "live:u1",
      "prove:45000",
      "posted:1",
      "pull",
      "passes",
      "late_notices",
      "posted:3",
    ]);
  });

  it("waits for the late rings' notices the pull started, live and temporary", async () => {
    // A late ring on a page posts its notice only after the pull's read: the task is what keeps
    // JS running for it (Android stops the app's timers behind; the stack goes after this run).
    for (const app of [false, true]) {
      const told: string[] = [];
      const lateNoticesSettled = async () => {
        await new Promise(r => setTimeout(r, 5));
        told.push("missed-call");
      };
      const { deps } = fakes({
        lateNoticesSettled,
        app,
        live: app ? { lateNoticesSettled } : undefined,
      });
      await runHeadlessMailboxPull({ userId: "u1" }, deps);
      // MUTATION: not waited for — the run answers, the task ends, and the call is never told.
      expect(told).toEqual(["missed-call"]);
    }
    // One that outlives the budget is said by name.
    const never = () => new Promise<void>(() => undefined);
    const { deps } = fakes({ lateNoticesSettled: never });
    expect(await runHeadlessMailboxPull({ userId: "u1" }, { ...deps, budgetMs: 0 })).toMatchObject({
      outcome: "pulled",
      detail: "late_notices_unsettled",
    });
  });

  it("a pull that never settles is named pull_timeout, live and temporary", async () => {
    const never = () => new Promise<void>(() => undefined);
    // MUTATION: the pull awaited unbounded — the task is held to the platform's
    // kill and the wake reports nothing.
    const temporary = fakes({ pull: never });
    expect(
      await runHeadlessMailboxPull({ userId: "u1" }, { ...temporary.deps, budgetMs: 0 }),
    ).toEqual({ outcome: "pull_timeout", posted: null, detail: null });
    const live = fakes({ app: true, live: { pull: never } });
    expect(await runHeadlessMailboxPull({ userId: "u1" }, { ...live.deps, budgetMs: 0 })).toEqual({
      outcome: "pull_timeout",
      posted: null,
      detail: null,
    });
  });

  it("waits for the retry pass a page asked for, and counts what that pass posted", async () => {
    // A page files a stale sender's deposit for a pass it does not wait for; the pass reads the
    // door, opens the message and posts it.
    let posted = 0;
    let pass: Promise<void> | null = null;
    const pull = async () => {
      pass = new Promise<void>(r => setTimeout(r, 5)).then(() => void (posted += 1));
    };
    const passesSettled = async () => void (await pass);
    for (const app of [false, true]) {
      posted = 0;
      const { deps } = fakes({
        posted: () => posted,
        pull,
        passesSettled,
        app,
        live: app ? { posted: () => posted, pull, passesSettled } : undefined,
      });
      // MUTATION (the pass not waited for): posted 0, and the OS suspends before the pass posts.
      expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toEqual({
        outcome: app ? "pulled_live" : "pulled",
        posted: 1,
        detail: null,
      });
    }
  });

  it("a pass still running at the budget is said, with what was posted by then", async () => {
    const never = () => new Promise<void>(() => undefined);
    const { deps } = fakes({ passesSettled: never });
    expect(await runHeadlessMailboxPull({ userId: "u1" }, { ...deps, budgetMs: 0 })).toEqual({
      outcome: "pulled",
      posted: 2,
      detail: "retry_pass_unsettled",
    });
  });

  it("names every way it does not pull", async () => {
    const run = (over: Parameters<typeof fakes>[0]) =>
      runHeadlessMailboxPull({ userId: "u1" }, fakes(over).deps).then(r => r.outcome);
    // The app owns the stack but none is live yet (being built).
    expect(await run({ app: true })).toBe("app_running");
    expect(await run({ app: true, live: { absent: "not-live" } })).toBe("app_running");
    expect(await run({ app: true, live: { absent: "other-account" } })).toBe("live_not_serving");
    expect(await run({ app: true, live: { serving: () => false } })).toBe("live_not_serving");
    expect(await run({ app: true, live: { proveConnected: async () => false } })).toBe(
      "live_unreachable",
    );
    expect(await run({ account: "u2" })).toBe("other_account");
    expect(await run({ standing: async () => "pending" })).toBe("not_serving");
    expect(await run({ whenSessionBound: async () => "deadline" })).toBe("session_unbound");
    expect(await run({ whenSessionBound: async () => "app_wanted" })).toBe("yielded_to_app");
    // MUTATION: pulled with no mailbox registered — "pulled, 0" for a pull that read nothing.
    expect(
      await run({ wakePull: async () => "serve_first", whenMailboxServing: async () => false }),
    ).toBe("no_mailbox");
  });

  describe("a killed app's wake goes straight to its mailbox", () => {
    it("the wake's own pull: no wait for the serving run, then the rest of the start", async () => {
      const { deps, calls } = fakes({
        whenMailboxServing: async () => {
          calls.push("serving");
          return true;
        },
      });
      expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toMatchObject({
        outcome: "pulled",
        posted: 2,
      });
      // MUTATION: the serving run waited for first — records, register, pull, retry pass.
      expect(calls).not.toContain("serving");
      // MUTATION: the wake profile never ended — what the pull queued waits for the next start.
      expect(calls.indexOf("end_wake")).toBeGreaterThan(calls.indexOf("pull"));
    });

    it("after the post, the whole start is waited for, THEN the outbox drained, before the teardown", async () => {
      // The race: the run answered while the whole start was at its first await,
      // the teardown stopped the RPC, and the outbox — not started — drained nothing.
      let started = false;
      const order: string[] = [];
      const { deps } = fakes({
        pull: async () => void order.push("post"),
        endWakeProfile: async () => {
          order.push("end_wake");
          await new Promise(r => setTimeout(r, 5));
          started = true;
        },
        drainOutbox: async budgetMs => {
          // MUTATION: the start not waited for — the outbox is not running yet: nothing sent.
          order.push(started ? `drain:${budgetMs}` : "drain:outbox_not_started");
        },
        passesSettled: async () => void order.push("passes"),
      });
      expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toMatchObject({
        outcome: "pulled",
        detail: null,
      });
      // The post first: nothing of the start stands before the notification.
      expect(order).toEqual(["post", "end_wake", "drain:45000", "passes"]);
    });

    it("a whole start that fails is said, and nothing is drained; the post stands", async () => {
      const { deps, calls } = fakes({
        endWakeProfile: async () => {
          throw new Error("start failed");
        },
      });
      expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toEqual({
        outcome: "pulled",
        posted: 2,
        detail: "live_start_failed",
      });
      expect(calls).not.toContain("drain");
    });

    it("serve_first: the admission released BEFORE the serving run is waited for, then pulled", async () => {
      const { deps, calls } = fakes({
        wakePull: async () => {
          calls.push("wake_pull");
          return "serve_first";
        },
        whenMailboxServing: async () => {
          calls.push("serving");
          return true;
        },
      });
      expect(await runHeadlessMailboxPull({ userId: "u1" }, deps)).toMatchObject({
        outcome: "pulled",
        posted: 2,
      });
      // MUTATION: not released — the serving run waits on a held admission until the budget.
      expect(calls).toEqual([
        "posted:1",
        "wake_pull",
        "end_wake",
        "serving",
        "pull",
        "drain",
        "passes",
        "late_notices",
        "posted:3",
      ]);
    });
  });
});

describe("the headless task's stack goes live as a wake", () => {
  it("asks for the wake profile, which the lifecycle hands to goLive", () => {
    // MUTATION: the task's stack taken live whole — the catch-up competes with the pull again.
    expect(read("src", "infrastructure", "delivery", "headlessMailboxPullDeps.ts")).toMatch(
      /runWithTemporaryInfra\([\s\S]*"wake",\s*\)/,
    );
    expect(read("src", "infrastructure", "infraLifecycle.ts")).toContain(
      "await built.goLive(profile);",
    );
  });
});

describe("wakePull: the kept mailbox, once the records were listed", () => {
  const way = (over: Partial<Parameters<typeof wakePull>[0]> = {}) => {
    const calls: string[] = [];
    const deps = {
      listed: async () => true,
      keptMailbox: async () => true,
      buildRelations: async () => void calls.push("relations"),
      pull: async () => void calls.push("pull"),
      ...over,
    };
    return { run: () => wakePull(deps), calls };
  };

  it("relations built, then pulled, with nothing else asked", async () => {
    const w = way();
    expect(await w.run()).toBe("pulled");
    // MUTATION: pulled before the relations — a deposit has nothing to open through.
    expect(w.calls).toEqual(["relations", "pull"]);
  });

  it("not listed, or no kept mailbox: the serving run first, nothing pulled", async () => {
    // MUTATION: pulled unlisted — a DM's deposit is dropped for good.
    const unlisted = way({ listed: async () => false });
    expect(await unlisted.run()).toBe("serve_first");
    expect(unlisted.calls).toEqual([]);
    const unregistered = way({ keptMailbox: async () => false });
    expect(await unregistered.run()).toBe("serve_first");
    expect(unregistered.calls).toEqual([]);
  });

  it("a binding the server lost is the serving run's; any other failure is thrown", async () => {
    const lost = way({
      pull: async () => {
        throw new RpcError({ code: "DEVICE_UNBOUND", message: "unbound", retryable: false });
      },
    });
    // MUTATION: thrown as any failure — the wake fails and the binding is never taken again.
    expect(await lost.run()).toBe("serve_first");
    const broken = way({
      pull: async () => {
        throw new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true });
      },
    });
    await expect(broken.run()).rejects.toThrow("boom");
  });
});

describe("what a pull owes the person", () => {
  const ME = "me";
  const BOB = "bob";
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const conv = (id: string, type: string, mine: string | null) => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't')`,
      )
      .run(id, type, BOB);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, ?, ?, ?, 't')`,
      )
      .run(`p-${id}`, id, ME, mine);
  };
  const msg = (id: string, c: string, sender: string) =>
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES (?, ?, ?, 'x', 't')`,
      )
      .run(id, c, sender);

  it("a DM's newest message from someone else per chat, a request; not a muted chat, an own message or a group", async () => {
    conv("dm-old", "DIRECT", "ACCEPTED");
    msg("m-before", "dm-old", BOB);
    const mark = await notificationMark(f.db);
    conv("dm-1", "DIRECT", "ACCEPTED");
    conv("dm-muted", "DIRECT", "ACCEPTED");
    conv("grp", "GROUP", "ACCEPTED");
    // A PUBLIC group (archive) never arrives as a deposit; a private one does (group-notifications.test.ts).
    f.raw
      .prepare(`UPDATE conversations SET crypto_model = 'archive' WHERE conversation_id = 'grp'`)
      .run();
    conv("req", "DIRECT", "PENDING");
    f.raw
      .prepare(
        `INSERT INTO conversation_mutes (mute_id, conversation_id, user_id, muted_until, muted_at) VALUES ('mu', 'dm-muted', ?, NULL, 't')`,
      )
      .run(ME);
    msg("m1", "dm-1", BOB);
    msg("m2", "dm-1", BOB);
    msg("m-own", "dm-old", ME);
    msg("m-muted", "dm-muted", BOB);
    msg("m-grp", "grp", BOB);
    // MUTATION: the mute not read (the device's now) — a muted chat rings;
    // the request dropped — a stranger's request never shows.
    const to = await notificationMark(f.db);
    expect(await owedNotifications(f.db, ME, mark, to)).toEqual([
      {
        kind: "request",
        conversationId: "req",
        roomConversationId: null,
        messageId: null,
        senderUserId: null,
      },
      {
        kind: "message",
        conversationId: "dm-1",
        roomConversationId: null,
        messageId: "m2",
        senderUserId: BOB,
      },
    ]);
    // A row past the interval's end is the next interval's.
    msg("m3", "dm-1", BOB);
    expect((await owedNotifications(f.db, ME, mark, to)).at(-1)?.messageId).toBe("m2");
    expect(await owedNotifications(f.db, ME, to, await notificationMark(f.db))).toEqual([
      {
        kind: "message",
        conversationId: "dm-1",
        roomConversationId: null,
        messageId: "m3",
        senderUserId: BOB,
      },
    ]);
  });

  it("a pin made by someone else in a DM, in a chat not muted; not an own pin, a muted chat, a group or an unpin", async () => {
    const pin = (id: string, c: string, by: string) =>
      f.raw
        .prepare(
          `INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
           VALUES (?, ?, ?, ?, 't')`,
        )
        .run(`pin-${id}`, c, id, by);
    conv("dm-p", "DIRECT", "ACCEPTED");
    conv("dm-pm", "DIRECT", "ACCEPTED");
    conv("grp-p", "GROUP", "ACCEPTED");
    f.raw
      .prepare(`UPDATE conversations SET crypto_model = 'archive' WHERE conversation_id = 'grp-p'`)
      .run();
    f.raw
      .prepare(
        `INSERT INTO conversation_mutes (mute_id, conversation_id, user_id, muted_until, muted_at) VALUES ('mu-p', 'dm-pm', ?, NULL, 't')`,
      )
      .run(ME);
    pin("old", "dm-p", BOB);
    const mark = await notificationMark(f.db);
    pin("p1", "dm-p", BOB);
    pin("p2", "dm-p", BOB);
    pin("p-own", "dm-p", ME);
    pin("p-muted", "dm-pm", BOB);
    pin("p-grp", "grp-p", BOB);
    pin("p-gone", "dm-p", BOB);
    f.raw.prepare(`DELETE FROM message_pins WHERE message_id = 'p-gone'`).run();
    const to = await notificationMark(f.db);
    // MUTATION: the mute not read, `pinned_by` not compared with the account, the
    // group filter dropped, or the interval's lower bound ignored (`old` told again).
    expect(await owedNotifications(f.db, ME, mark, to)).toEqual([
      {
        kind: "pin",
        conversationId: "dm-p",
        roomConversationId: null,
        messageId: "p2",
        senderUserId: BOB,
      },
    ]);
    // A pin in the chat that also got a message is a notification of its own.
    const before = await notificationMark(f.db);
    msg("m-pin-chat", "dm-p", BOB);
    pin("p3", "dm-p", BOB);
    // MUTATION: pins and messages keyed together per chat — one drops the other.
    expect(
      (await owedNotifications(f.db, ME, before, await notificationMark(f.db))).map(o => o.kind),
    ).toEqual(["message", "pin"]);
  });

  describe("OpenedTeller: the rows are told, whichever pull laid them in", () => {
    const teller = (inFront: () => boolean, post = async (_c: string) => undefined) => {
      const posted: string[] = [];
      const t = new OpenedTeller({
        db: f.db,
        selfUserId: ME,
        inFront,
        post: async n => {
          await post(n.conversationId);
          posted.push(n.conversationId);
        },
      });
      return { t, posted };
    };

    it("posts what landed while the app is behind, for any reason, once", async () => {
      let front = true;
      const { t, posted } = teller(() => front);
      await t.before();
      // The pull began in front; the person left before its rows landed.
      front = false;
      conv("req", "DIRECT", "PENDING");
      // MUTATION: only a wake's or a push's pull tells — this one says nothing.
      await t.after("interval");
      expect(posted).toEqual(["req"]);
      expect(t.posted()).toBe(1);
      await t.after("push");
      expect(posted).toEqual(["req"]);
    });

    it("a pin that landed while the app is behind is posted as a pin", async () => {
      const kinds: string[] = [];
      const t = new OpenedTeller({
        db: f.db,
        selfUserId: ME,
        inFront: () => false,
        post: async n => {
          kinds.push(n.kind);
        },
      });
      conv("dm-tp", "DIRECT", "ACCEPTED");
      await t.before();
      f.raw
        .prepare(
          `INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
           VALUES ('pin-t', 'dm-tp', 'mt', ?, 't')`,
        )
        .run(BOB);
      // MUTATION: the pins mark left out of the "nothing moved" test — a pin alone
      // moves no message or conversation row and is passed over.
      await t.after("push");
      expect(kinds).toEqual(["pin"]);
    });

    it("hands the sender of the opened message to the post, null for a request", async () => {
      const seen: Array<[string, string | null]> = [];
      const t = new OpenedTeller({
        db: f.db,
        selfUserId: ME,
        inFront: () => false,
        post: async n => {
          seen.push([n.kind, n.senderUserId]);
        },
      });
      conv("dm-s", "DIRECT", "ACCEPTED");
      await t.before();
      conv("req-s", "DIRECT", "PENDING");
      msg("ms", "dm-s", BOB);
      // MUTATION: the owed notification handed to `post` without its sender.
      await t.after("push");
      expect(seen).toEqual([
        ["request", null],
        ["message", BOB],
      ]);
    });

    it("passes over what landed in front, and never tells it later", async () => {
      let front = true;
      const { t, posted } = teller(() => front);
      await t.before();
      conv("req", "DIRECT", "PENDING");
      await t.after("wake");
      front = false;
      await t.after("push");
      expect(posted).toEqual([]);
      expect(t.posted()).toBe(0);
    });

    it("a post that fails is owed again by the next pull", async () => {
      let fail = true;
      const { t, posted } = teller(
        () => false,
        async () => {
          if (fail) throw new Error("the notification was refused");
        },
      );
      await t.before();
      conv("req", "DIRECT", "PENDING");
      await expect(t.after("wake")).rejects.toThrow("refused");
      fail = false;
      // MUTATION: the mark moved before the posts — a failed post is lost.
      await t.after("interval");
      expect(posted).toEqual(["req"]);
    });

    it("a third post that throws does not post the first two again", async () => {
      const { t, posted } = teller(
        () => false,
        async c => {
          if (c === "req-3" && failThird) throw new Error("the notification was refused");
        },
      );
      let failThird = true;
      await t.before();
      conv("req-1", "DIRECT", "PENDING");
      conv("req-2", "DIRECT", "PENDING");
      conv("req-3", "DIRECT", "PENDING");
      await expect(t.after("wake")).rejects.toThrow("refused");
      expect(posted).toEqual(["req-1", "req-2"]);
      failThird = false;
      // MUTATION: nothing remembered per notification — the next pull posts
      // req-1 and req-2 a second time.
      await t.after("interval");
      expect(posted).toEqual(["req-1", "req-2", "req-3"]);
      expect(t.posted()).toBe(3);
    });

    it("a private group's invitation laid in is posted once, as an invitation; its later projection posts nothing", async () => {
      const told: Array<[string, string]> = [];
      let fail = true;
      const t = new OpenedTeller({
        db: f.db,
        selfUserId: ME,
        inFront: () => false,
        post: async n => {
          if (fail) throw new Error("the notification was refused");
          told.push([n.kind, n.conversationId]);
        },
      });
      await t.before();
      // The deposit's transaction laid the invitation in: no message, conversation or pin row.
      t.invitationLaidIn("g-w3", BOB);
      await expect(t.after("push")).rejects.toThrow("refused");
      fail = false;
      // MUTATION: the invitation forgotten before its post landed — a refused post is lost.
      await t.after("push");
      expect(told).toEqual([["invitation", "g-w3"]]);
      await t.after("interval");
      // The follow projects the group and this account's PENDING row, outside the pull.
      f.raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
           VALUES ('g-w3', 'GROUP', 'ACTIVE', ?, 't', 't', 'sender-keys')`,
        )
        .run(BOB);
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, invited_by)
           VALUES ('p-g-w3', 'g-w3', ?, 'PENDING', 't', ?)`,
        )
        .run(ME, BOB);
      await t.after("interval");
      // MUTATION: the projection's PENDING row told — the invitation posts twice.
      expect(told).toEqual([["invitation", "g-w3"]]);
      expect(t.posted()).toBe(1);
    });

    it("an invitation laid in while the app is in front (iOS) is passed over and never told later", async () => {
      let front = true;
      const { t, posted } = teller(() => front);
      await t.before();
      t.invitationLaidIn("g-front", BOB);
      await t.after("wake");
      front = false;
      await t.after("push");
      expect(posted).toEqual([]);
    });

    describe("judged in the page's commit", () => {
      /** The teller over `f.db`, counting the fresh reads it takes outside a transaction. */
      const counted = (post: (c: string) => Promise<void> = async () => undefined) => {
        const log: string[] = [];
        const db = {
          getFresh: <T>(sql: string, args?: readonly (string | number | null)[]) => {
            log.push("read");
            return f.db.getFresh<T>(sql, args as never);
          },
          getAllFresh: <T>(sql: string, args?: readonly (string | number | null)[]) => {
            log.push("read");
            return f.db.getAllFresh<T>(sql, args as never);
          },
        };
        const t = new OpenedTeller({
          db,
          selfUserId: ME,
          inFront: () => false,
          post: async n => {
            await post(n.conversationId);
            log.push(`post:${n.conversationId}`);
          },
        });
        return { t, log };
      };

      it("posts what the commit judged with no read of its own, then looks once more afresh", async () => {
        const { t, log } = counted();
        await t.before();
        log.length = 0;
        conv("dm-j", "DIRECT", "ACCEPTED");
        msg("m-j", "dm-j", BOB);
        await f.db.runInTransaction(tx => t.inCommit(tx));
        await t.after("push");
        // MUTATION: the judgement not used — nine fresh reads, each its own turn on the lane,
        //   before the post (3.1-5.5 s on the Seeker behind a catch-up).
        expect(log[0]).toBe("post:dm-j");
        // The fresh look after the post: the mark only, nothing moved.
        expect(log.slice(1)).toEqual(["read"]);
        expect(t.posted()).toBe(1);
        await t.after("interval");
        expect(log.filter(l => l.startsWith("post"))).toEqual(["post:dm-j"]);
      });

      it("rows a retry pass laid in after the commit are told, once, by the fresh look", async () => {
        const { t, log } = counted();
        await t.before();
        conv("dm-a", "DIRECT", "ACCEPTED");
        msg("m-a", "dm-a", BOB);
        await f.db.runInTransaction(tx => t.inCommit(tx));
        // A retry pass opens a waiting deposit and tells it before the page's `after` runs.
        conv("dm-b", "DIRECT", "ACCEPTED");
        msg("m-b", "dm-b", BOB);
        await t.after("retry");
        // MUTATION: no fresh look after a judged interval — dm-b is never notified.
        expect(log.filter(l => l.startsWith("post"))).toEqual(["post:dm-a", "post:dm-b"]);
        await t.after("push");
        expect(t.posted()).toBe(2);
      });

      it("a judgement made from a mark another interval moved past is not used", async () => {
        let release!: () => void;
        let gate: Promise<void> | null = new Promise(r => (release = r));
        const { t, log } = counted(async () => {
          if (gate) await gate;
        });
        await t.before();
        conv("dm-1", "DIRECT", "ACCEPTED");
        msg("m-1", "dm-1", BOB);
        // A retry pass is telling dm-1, its post held.
        const telling = t.after("retry");
        await new Promise(r => setTimeout(r, 10));
        // Meanwhile a page lays dm-2 in, commits, and judges from the mark the retry pass is
        // moving past: its interval holds dm-1 too.
        conv("dm-2", "DIRECT", "ACCEPTED");
        msg("m-2", "dm-2", BOB);
        await f.db.runInTransaction(tx => t.inCommit(tx));
        const page = t.after("push");
        gate = null;
        release();
        await Promise.all([telling, page]);
        // MUTATION: used whatever its `from` — dm-1 posted a second time.
        expect(log.filter(l => l.startsWith("post"))).toEqual(["post:dm-1", "post:dm-2"]);
      });
    });

    it("refuses to tell with no mark taken", async () => {
      await expect(teller(() => false).t.after("wake")).rejects.toThrow("no mark");
    });
  });
});
