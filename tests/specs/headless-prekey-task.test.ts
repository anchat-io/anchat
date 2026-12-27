/**
 * The Android wake for a low one-time prekey pool reaches an app that is not in
 * front: closed, or alive behind with its timers stopped.
 *
 * Four pieces in three languages have to agree for it to work, and none of them
 * can import another: the server's ntfy envelope (Go), the native subscriber and
 * the headless task service (Kotlin), the task's registration in the app's entry
 * file, and the run it calls (TypeScript, run-headless-prekey-look.test.ts). A
 * rename on any one is a push that arrives and starts nothing — or, worse, a body
 * the subscriber renders as a notification. They are held to each other here as
 * text, because the native half cannot run under Jest. The run beside the app's
 * live stack is exercised here with fakes (the no-app run:
 * run-headless-prekey-look.test.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { logger } from "@/infrastructure/logger";
import {
  HEADLESS_LOOK_BUDGET_MS,
  runHeadlessPrekeyLook,
  type HeadlessLiveLook,
  type HeadlessLookDeps,
  type HeadlessLookInfra,
} from "@/infrastructure/sync/runHeadlessPrekeyLook";
import type { OneTimePrekeyLookOutcome } from "@/infrastructure/sync/OneTimePrekeyKeeper";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const NTFY = ["modules", "anchat-ntfy", "android", "src", "main"];
const kotlin = (file: string) => read(...NTFY, "java", "expo", "modules", "anchatntfy", file);
const goConst = (src: string, name: string): string => {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(src);
  if (!m) throw new Error(`no constant ${name}`);
  return m[1];
};
const ktConst = (src: string, name: string): string => {
  const m = new RegExp(`const val ${name}\\s*=\\s*"([^"]*)"`).exec(src);
  if (!m) throw new Error(`no Kotlin constant ${name}`);
  return m[1];
};

describe("the task is registered where the bundle loads, before the root component", () => {
  it("the app's entry is index.js, which registers the tasks and then the router's entry", () => {
    const pkg = JSON.parse(read("package.json")) as { main: string };
    // MUTATION: main back to expo-router/entry — the task is never registered and
    // the native service starts a task the JS side has no name for.
    expect(pkg.main).toBe("index.js");
    const entry = read("index.js");
    const registers = entry.indexOf('import "./src/headless/registerHeadlessTasks"');
    const router = entry.indexOf('import "expo-router/entry"');
    expect(registers).toBeGreaterThan(-1);
    // MUTATION: the order swapped — the router's entry registers the root first.
    expect(router).toBeGreaterThan(registers);
  });

  describe("registerHeadlessTasks", () => {
    afterEach(() => jest.resetModules());

    function load() {
      const registered: Record<string, () => (data: unknown) => Promise<void>> = {};
      const run = jest.fn(async () => ({ outcome: "published" }));
      jest.doMock("react-native", () => ({
        AppRegistry: {
          registerHeadlessTask: (
            name: string,
            provider: () => (data: unknown) => Promise<void>,
          ) => {
            registered[name] = provider;
          },
        },
      }));
      jest.doMock("@/infrastructure/sync/runHeadlessPrekeyLook", () => ({
        runHeadlessPrekeyLook: run,
        HEADLESS_LOOK_BUDGET_MS: 45_000,
      }));
      jest.doMock("@/infrastructure/sync/headlessPrekeyLookDeps", () => ({
        headlessLookDeps: () => ({ budgetMs: 45_000 }),
      }));
      let mod!: typeof import("@/headless/registerHeadlessTasks");
      jest.isolateModules(() => {
        mod = require("@/headless/registerHeadlessTasks");
      });
      return { registered, run, mod };
    }

    it("registers the task under the name the native service starts", () => {
      const { registered, mod } = load();
      const native = ktConst(kotlin("PrekeysLowWake.kt"), "TASK_NAME");
      // MUTATION: a different name on either side — Android starts a task that
      // AppRegistry does not know ("no task registered").
      expect(mod.PREKEYS_LOW_TASK).toBe(native);
      expect(Object.keys(registered)).toContain(native);
    });

    it("hands the run the account and the device it was started with — one call", async () => {
      const { registered, run } = load();
      await registered.AnchatPrekeysLow()({ user_id: "u1", device_id: "d1" });
      // MUTATION: the ids swapped or dropped — the look is for nobody's pool.
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(
        { userId: "u1", deviceId: "d1" },
        expect.objectContaining({ budgetMs: expect.any(Number) }),
      );
    });

    it("refuses to run when it was started without both ids, and says so", async () => {
      const { registered, run } = load();
      await expect(registered.AnchatPrekeysLow()({ user_id: "u1" })).rejects.toThrow(
        /without an account and a device/,
      );
      await expect(registered.AnchatPrekeysLow()(null)).rejects.toThrow();
      expect(run).not.toHaveBeenCalled();
    });
  });
});

describe("the server's envelope and the subscriber that reads it agree", () => {
  const wake = read("serverless", "oramahost", "prekeywake.go");
  // Every push is built by the one wake builder.
  const builder = read("serverless", "oramahost", "pushwake.go");
  const wakeKt = kotlin("PrekeysLowWake.kt");

  it("kind and type are the same strings", () => {
    // MUTATION: either renamed — the body falls through to the plain branch and
    // is RENDERED as a notification with raw JSON in it.
    expect(ktConst(wakeKt, "KIND")).toBe(goConst(builder, "WakeKindNtfy"));
    expect(ktConst(wakeKt, "TYPE")).toBe(goConst(wake, "PrekeysLowPushType"));
  });

  it("the handler's Android leg is the ntfy provider, with the envelope in the body", () => {
    // The builder's ntfy leg: Body left empty, so the provider posts the Data
    // JSON (kind + type + ids) as the body the subscriber parses.
    // The envelope is built once for both Android transports (androidData): ntfy
    // posts it as its body, the FCM leg carries its JSON text under `wake`.
    const bodyOf = (signature: string) => {
      const from = builder.indexOf(signature);
      expect(from).toBeGreaterThan(-1);
      return builder.slice(from, builder.indexOf("\n}", from));
    };
    expect(bodyOf("func (w Wake) androidData")).toMatch(/data\["kind"\] = WakeKindNtfy/);
    const leg = bodyOf("func (w Wake) ntfyLeg");
    expect(leg).toMatch(/TargetProvider: "ntfy"/);
    expect(leg).not.toMatch(/Body:/);
    // MUTATION: the FCM leg built from a map of its own — the Google Play
    // phones parse a wake the ntfy ones never see.
    expect(builder).toMatch(/data := w\.androidData\(o\)\s+fcm, err := w\.fcmLeg\(channel, data\)/);
    expect(builder).toMatch(/w\.ntfyLeg\(channel, data\)/);
    const handler = read("serverless", "prekey-low-push-handler", "function.go");
    expect(handler).toMatch(/oh\.Wake\{|SendWake/);
  });

  it("the dispatch decides the wake BEFORE any branch that could render the body", () => {
    // Both transports (the APK's ntfy stream, the Play build's FCM) hand a wake
    // to WakeDispatch, so the order is held there for both.
    const dispatch = kotlin("WakeDispatch.kt");
    const wakeAt = dispatch.indexOf("PrekeysLowWake.parse(body)");
    // MUTATION: the branch moved below any of these — the wake meets a branch that
    // posts a notification first.
    // Every other push is a wake the composer names; the raw
    // message, system and call branches are gone (wake-composer-source.test.ts).
    for (const later of ["WakeComposer.parse(body)", "WakeComposer.handle("]) {
      expect(dispatch.indexOf(later)).toBeGreaterThan(wakeAt);
    }
    expect(wakeAt).toBeGreaterThan(-1);
    // And it returns: a wake never falls through to the composer, which would post it.
    expect(dispatch).toMatch(
      /PrekeysLowWake\.handle\(ctx, account, prekeysLowEnvelope, activeUser\(ctx\)\)\s*\n\s*return/,
    );
    // The ntfy service is a transport: every message's body goes to the dispatch.
    expect(kotlin("NtfyForegroundService.kt")).toContain(
      "WakeDispatch.handle(this, WakeTransport.NTFY, body, msgId)",
    );
  });

  it("the wake handler shows nothing, ever", () => {
    for (const file of [
      "PrekeysLowWake.kt",
      "AnchatPrekeysLowTaskService.kt",
      "PrekeysLowBus.kt",
    ]) {
      const src = kotlin(file);
      // MUTATION: a notification built or posted on any path of the wake.
      expect(src).not.toMatch(
        /NotificationCompat|MessageNotifications\.post|\.notify\(|startForeground/,
      );
    }
  });

  it("a wake for another account on this device is dropped before it starts anything", () => {
    const src = kotlin("PrekeysLowWake.kt");
    const guard = src.indexOf("userId != activeUserId");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(src.indexOf("PrekeysLowBus.dispatch"));
    expect(guard).toBeLessThan(src.indexOf("ctx.startService"));
  });
});

describe("the native side starts the task whenever the app is not in front", () => {
  const wakeKt = kotlin("PrekeysLowWake.kt");

  it("hands the wake to JS only with the app in front; behind, it starts the task, listener or not", () => {
    const handle = wakeKt.slice(wakeKt.indexOf("fun handle("));
    const front = handle.indexOf("if (AppVisibility.visible)");
    const bus = handle.indexOf("PrekeysLowBus.dispatch(payload)");
    const start = handle.indexOf("ctx.startService(intent)");
    // MUTATION: the bus asked first — a live listener behind takes the wake, its
    // timers are stopped (the socket closed, nothing reopens it), the count has
    // no connection to be asked on and the pool stays low until the app is
    // opened (the deposit wake's same flaw).
    expect(front).toBeGreaterThan(-1);
    expect(bus).toBeGreaterThan(front);
    expect(start).toBeGreaterThan(bus);
    // The front branch ends there: nothing in front starts the task.
    expect(handle.slice(front, start)).toMatch(/return\s*\n\s*}\s*\n\s*val intent/);
  });

  it("a refused start is logged, not swallowed", () => {
    expect(wakeKt).toMatch(
      /catch \(e: Exception\) \{[\s\S]{0,400}Log\.e\(TAG, "wake: headless task could not be started/,
    );
  });

  it("the task is allowed in the foreground (a start beside a coming-forward app must not crash it) and is bounded at 60 s", () => {
    const svc = kotlin("AnchatPrekeysLowTaskService.kt");
    // MUTATION: false — the app coming forward between the check and the start
    // (or during the creation of the JS context) makes React Native throw from the
    // UI thread: the app crashes for a wake.
    expect(svc).toMatch(
      /HeadlessJsTaskConfig\(\s*PrekeysLowWake\.TASK_NAME,\s*data,\s*PrekeysLowWake\.TASK_TIMEOUT_MS,\s*true,\s*\)/,
    );
    // And a task that is not started stops its own service.
    expect(svc).toMatch(/names no account or device"\)[\s\S]{0,200}stopSelf\(\)/);
    const timeout = Number(
      /const val TASK_TIMEOUT_MS = ([\d_]+)L/.exec(wakeKt)?.[1].replace(/_/g, ""),
    );
    expect(timeout).toBe(60_000);
    // The JS gives the look what is left after the stack's own shutdown (10 s,
    // infraLifetime IDLE_BUDGET_MS): both fit inside Android's end.
    // MUTATION: a JS budget at the full 60 s — Android cuts the process while the
    // stack is closing its database.
    expect(HEADLESS_LOOK_BUDGET_MS + 10_000).toBeLessThan(timeout);
  });

  it("the service is declared, private, and plain (the ntfy foreground service keeps the process up)", () => {
    const manifest = read(...NTFY, "AndroidManifest.xml");
    expect(manifest).toMatch(
      /<service\s+android:name="expo\.modules\.anchatntfy\.AnchatPrekeysLowTaskService"\s+android:exported="false"\s*\/>/,
    );
  });

  it("the module has its own bus and event for a running app, apart from the tap's", () => {
    const module = kotlin("AnchatNtfyModule.kt");
    expect(module).toMatch(/Events\([^)]*"onPrekeysLow"/);
    expect(module).toMatch(/OnStartObserving\("onPrekeysLow"\)\s*\{\s*PrekeysLowBus\.listener/);
    expect(module).toMatch(
      /OnStopObserving\("onPrekeysLow"\)\s*\{\s*PrekeysLowBus\.listener = null/,
    );
  });
});

describe("the running app hears the wake", () => {
  it("the account's stack subscribes to it and hands it to the keeper, and lets go at shutdown", () => {
    const root = read("src", "infrastructure", "CompositionRoot.ts");
    // MUTATION: no subscription — the app in front never hears the wake ("in
    // front with no listener") and its pool waits for its next connect.
    expect(root).toMatch(
      /addNtfyPrekeysLowListener\(wake => oneTimePrekeyKeeper\.pushed\(wake\)\)/,
    );
    expect(root).toMatch(/opkPushed: unwireOpkPushed/);
  });
});

describe("the look beside the app's live stack (the app alive, behind)", () => {
  const TARGET = { userId: "u1", deviceId: "d1" };
  const lookedWith = (keys: number, server: "counted" | "unknown" = "counted") =>
    ({
      kind: "looked",
      result: {
        server,
        ...(server === "unknown" ? { detail: "prekeys.count failed: NOT_CONNECTED" } : {}),
        pools: [{ pool: "msg", server: 5, inFlight: 0, local: 100, batches: keys ? [keys] : [] }],
      },
    }) as unknown as OneTimePrekeyLookOutcome;

  function fakes(
    over: {
      app?: boolean;
      live?: Partial<HeadlessLiveLook> | { absent: string };
      now?: () => number;
    } = {},
  ) {
    const calls: string[] = [];
    const look = {
      deviceId: async () => "d1",
      standing: async () => "member",
      look: async () => {
        calls.push("look");
        return lookedWith(100);
      },
      drain: async (budgetMs: number) => {
        calls.push(`drain:${budgetMs}`);
      },
      unsettledKeys: async () => ({ msg: 0, call: 0 }),
    };
    const live: HeadlessLiveLook | { absent: string } =
      over.live === undefined
        ? { absent: "being-built" }
        : "absent" in over.live
          ? (over.live as { absent: string })
          : {
              ...look,
              sessionBound: () => true,
              proveConnected: async maxWaitMs => {
                calls.push(`prove:${maxWaitMs}`);
                return true;
              },
              ...over.live,
            };
    const infra: HeadlessLookInfra = { ...look, whenSessionBound: async () => "bound" };
    const deps: HeadlessLookDeps = {
      appOwnsInfra: () => over.app ?? true,
      liveStack: userId => {
        calls.push(`live:${userId}`);
        return live;
      },
      restoreAccount: async () => {
        calls.push("restore");
        return { kind: "account", userId: "u1" };
      },
      withInfra: async (userId, work) => {
        calls.push(`build:${userId}`);
        const value = await work(infra);
        calls.push("down");
        return { ran: true, value };
      },
      now: over.now ?? (() => 0),
      budgetMs: HEADLESS_LOOK_BUDGET_MS,
    };
    return { deps, calls };
  }

  let info: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    jest.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it("proves the connection, then looks and waits for the drain, through the app's stack", async () => {
    const { deps, calls } = fakes({ live: {} });
    expect(await runHeadlessPrekeyLook(TARGET, deps)).toEqual({
      outcome: "published_live",
      published: 100,
      detail: null,
    });
    // MUTATION: the look before the proof — behind, the socket is closed and no
    // timer reopens it: the count cannot be asked and the pool stays low until
    // the app is opened.
    // MUTATION: a stack built beside the app's — two stacks for one account in
    // one process.
    expect(calls).toEqual(["live:u1", "prove:45000", "look", "drain:45000"]);
    expect(info.mock.calls.filter(c => c[0] === "opk.headless_look")).toHaveLength(1);
  });

  it("the proof and the drain get what is left of the budget, not all of it", async () => {
    let t = 0;
    const { deps, calls } = fakes({
      now: () => t,
      live: {
        deviceId: async () => {
          t = 5_000;
          return "d1";
        },
        proveConnected: async maxWaitMs => {
          calls.push(`prove:${maxWaitMs}`);
          t = 15_000;
          return true;
        },
      },
    });
    await runHeadlessPrekeyLook(TARGET, deps);
    // MUTATION: the full budget handed on — the task outlives Android's end.
    expect(calls).toEqual(["live:u1", "prove:40000", "look", "drain:30000"]);
  });

  it("names every way it does not look, and none of them looks or builds", async () => {
    const run = async (live: Partial<HeadlessLiveLook> | { absent: string } | undefined) => {
      const { deps, calls } = fakes({ live });
      const r = await runHeadlessPrekeyLook(TARGET, deps);
      expect(calls.filter(c => c === "look" || c === "restore" || c.startsWith("build"))).toEqual(
        [],
      );
      return [r.outcome, r.detail];
    };
    // The app owns the stack but none is live yet: its own connect looks.
    expect(await run(undefined)).toEqual(["app_running", "being-built"]);
    expect(await run({ absent: "not-live" })).toEqual(["app_running", "not-live"]);
    // MUTATION: another account's stack looked through — a look at a pool the
    // wake did not name.
    expect(await run({ absent: "other-account" })).toEqual(["live_not_serving", "other-account"]);
    expect(await run({ deviceId: async () => null })).toEqual(["no_device_identity", null]);
    expect(await run({ deviceId: async () => "d2" })).toEqual(["other_device", null]);
    // MUTATION: the gates dropped — a pending or unbound device asks and is
    // refused, said as a look that could not count.
    expect(await run({ standing: async () => "pending" })).toEqual(["live_not_serving", "pending"]);
    expect(await run({ sessionBound: () => false })).toEqual([
      "live_not_serving",
      "session-unbound",
    ]);
    expect(await run({ proveConnected: async () => false })).toEqual(["live_unreachable", null]);
  });

  it("names each end of a look made through the app's stack apart from the no-app run's", async () => {
    const end = async (live: Partial<HeadlessLiveLook>) =>
      (await runHeadlessPrekeyLook(TARGET, fakes({ live }).deps)).outcome;
    expect(await end({ look: async () => lookedWith(0) })).toBe("pool_ok_live");
    expect(await end({ look: async () => lookedWith(0, "unknown") })).toBe("count_unknown_live");
    expect(await end({ look: async () => ({ kind: "skipped", reason: "not_acting" }) })).toBe(
      "skipped_live",
    );
    // MUTATION: `published_live` on the draw — keys the server never acknowledged read as done.
    expect(await end({ unsettledKeys: async () => ({ msg: 100, call: 0 }) })).toBe("queued_live");
    expect(await end({ look: async () => ({ kind: "stopped" }) })).toBe("failed");
  });

  it("with no app in the process nothing asks for a live stack: the run builds its own, as before", async () => {
    const { deps, calls } = fakes({ app: false, live: {} });
    expect((await runHeadlessPrekeyLook(TARGET, deps)).outcome).toBe("published");
    expect(calls).toEqual(["restore", "build:u1", "look", "drain:45000", "down"]);
  });

  it("the real deps read the app's stack from the lifecycle and prove it under this wake's own name", () => {
    const deps = read("src", "infrastructure", "sync", "headlessPrekeyLookDeps.ts");
    expect(deps).toMatch(/const app = appInfraState\(\);/);
    expect(deps).toMatch(/if \(app\.userId !== userId\) return \{ absent: "other-account" \}/);
    expect(deps).toMatch(/infra\.rpc\.proveAlive\("prekeys_low_wake", maxWaitMs\)/);
    // The live view waits for no binding and builds nothing.
    const liveView = deps.slice(
      deps.indexOf("function liveViewOf"),
      deps.indexOf("export function headlessLookDeps"),
    );
    expect(liveView).toMatch(/sessionBound: \(\) => infra\.hasBoundSession\(\)/);
    expect(liveView).not.toMatch(/runWithTemporaryInfra/);
  });
});

describe("the push service comes back after an update, as after a boot", () => {
  it("the receiver lists MY_PACKAGE_REPLACED and starts the service for it under the same topic check", () => {
    const manifest = read(...NTFY, "AndroidManifest.xml");
    const receiver = /<receiver[^>]*BootReceiver[\s\S]*?<\/receiver>/.exec(manifest);
    if (!receiver) throw new Error("no BootReceiver in the manifest");
    // MUTATION: the action dropped from the filter — an update leaves the push
    // service dead until the app is opened.
    for (const action of [
      "android.intent.action.BOOT_COMPLETED",
      "android.intent.action.QUICKBOOT_POWERON",
      "android.intent.action.MY_PACKAGE_REPLACED",
    ]) {
      expect(receiver[0]).toContain(`android:name="${action}"`);
    }
    const boot = kotlin("BootReceiver.kt");
    // MUTATION: the receiver ignores the action the filter delivers.
    expect(boot).toContain("Intent.ACTION_MY_PACKAGE_REPLACED");
    expect(boot).toMatch(
      /NtfyForegroundService\.hasSavedConfig\(context\)[\s\S]*startForegroundService\(svc\)/,
    );
  });
});
