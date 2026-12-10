/**
 * The keyguard and App Lock security gaps, held
 * where each lives. Kotlin cannot run under Node and is held at the source; the config plugin
 * and the gate's rule run here for real.
 *
 *  (a) MainActivity is never over the keyguard by declaration: the manifest grants nothing, and
 *      MainActivity is shown or demoted natively at onCreate / onNewIntent / onResume.
 *  (b) The App Lock hold and the keyguard grant end together, only for their own call.
 *  (c) The grant is never an Intent extra any app can set: a per-launch nonce, minted natively.
 *  (d) While the keyguard is locked the app draws only the call surface, the App Lock held at
 *      rest (no prompt, no input), or the neutral cover.
 *  (e) JS arms no timer and reads no clock for the launch: native owns its end.
 *  (f) The lock held under the keyguard starts no prompt from any path; at the release it does.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { AppState } from "react-native";
import { gateSurfaces, type GateInputs } from "@/features/auth/appLock/gateSurfaces";
import { useLockPrompt } from "@/features/auth/appLock/useLockPrompt";

const ROOT = path.join(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main";
const KT_DIR = `${NTFY}/java/expo/modules/anchatntfy`;
const kt = (name: string) => read(`${KT_DIR}/${name}`);
const allKt = () =>
  fs
    .readdirSync(path.join(ROOT, KT_DIR))
    .filter(f => f.endsWith(".kt"))
    .map(f => ({ name: f, src: kt(f) }));
const between = (src: string, from: string, to: string) => {
  const start = src.indexOf(from);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(to, start + from.length);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
};

type Entry = { $: Record<string, string> };
interface Manifest {
  manifest: {
    $: Record<string, string>;
    application: { $: Record<string, string>; activity: Entry[] }[];
  };
}

describe("(a) MainActivity is over the keyguard only by a native grant", () => {
  async function prebuilt(main: Record<string, string>): Promise<Entry> {
    jest.spyOn(console, "log").mockImplementation(() => {});
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { withPlugins } = require(require.resolve("expo/config-plugins", { paths: [ROOT] }));
    const composed = withPlugins(
      {
        name: "x",
        slug: "x",
        android: { package: "com.example.anchat.dev" },
        _internal: { projectRoot: ROOT },
      },
      ["./plugins/withAndroidLaunchMode"].map(p => require(path.join(ROOT, p))),
    );
    const out = await composed.mods.android.manifest({
      ...composed,
      modRequest: { projectRoot: ROOT, platformProjectRoot: "/unused", platform: "android" },
      modResults: {
        manifest: {
          $: {},
          application: [{ $: {}, activity: [{ $: { "android:name": ".MainActivity", ...main } }] }],
        },
      },
    });
    return (out.modResults as Manifest).manifest.application[0].activity[0];
  }

  it("the prebuild takes showWhenLocked and turnScreenOn OFF MainActivity, even if present", async () => {
    // MUTATION: the attributes written (or merely not removed) — every start of the exported
    // MainActivity, any other app's included, comes up over the keyguard.
    const main = await prebuilt({
      "android:showWhenLocked": "true",
      "android:turnScreenOn": "true",
    });
    expect(main.$["android:showWhenLocked"]).toBeUndefined();
    expect(main.$["android:turnScreenOn"]).toBeUndefined();
    expect(main.$["android:launchMode"]).toBe("singleTop");
    expect(main.$["android:supportsPictureInPicture"]).toBe("true");
  });

  it("the call trampoline, never exported, is the only activity declared over the keyguard", () => {
    const manifest = read(`${NTFY}/AndroidManifest.xml`);
    const tramp = between(manifest, 'anchatntfy.CallActionActivity"', "/>");
    expect(tramp).toMatch(/android:exported="false"/);
    expect(manifest.match(/android:showWhenLocked="true"/g)?.length).toBe(1);
  });

  it("the activity is shown or demoted from what holds, at every lifecycle step", () => {
    const grant = kt("KeyguardCallGrant.kt");
    const project = between(grant, "private fun project(target: Activity)", "\n  }\n");
    // MUTATION: `setShowWhenLocked(true)` — a launch with no grant is never demoted.
    expect(project).toMatch(/launchCallId != null \|\| callHeld/);
    expect(project).toMatch(/target\.setShowWhenLocked\(show\)/);
    expect(project).toMatch(/target\.setTurnScreenOn\(show\)/);
    // A launch without a live nonce still projects (and so demotes), it does not return early.
    const onLaunch = between(grant, "fun onLaunchIntent(", "\n  }\n");
    expect(onLaunch.trim().endsWith("project(activity)")).toBe(true);
    expect(between(grant, "fun onResume(activity: Activity)", "\n  }")).toMatch(
      /project\(activity\)/,
    );
    // Projected onto the MainActivity the lifecycle handed over, never "the current activity".
    expect(grant).not.toMatch(/currentActivity/);
  });

  it("JS's grant is native state: nothing is parked for a later resume", () => {
    const mod = kt("AnchatNtfyModule.kt");
    // MUTATION: the parked flag back — a grant asked while no activity resumed is applied to
    // whatever activity resumes next, outside the lifecycle's judgement.
    expect(mod).not.toMatch(/pendingShowWhenLocked|applyShowWhenLocked/);
  });
});

describe("(b) the App Lock hold and the keyguard grant end together, only for their own call", () => {
  it("every end of a launch names its call, and a late end for another call ends nothing", () => {
    const launch = kt("CallLaunch.kt");
    const end = between(launch, "fun end(reason: String, callId: String): Boolean", "\n  }\n");
    // MUTATION: the comparison dropped — call A's late end ends call B's launch and grant.
    expect(end).toMatch(/if \(p\.callId != callId\) return false/);
    // The grant goes in the same step, by the same id (passed on when seated).
    expect(end).toMatch(/KeyguardCallGrant\.promote\(callId\)/);
    expect(end).toMatch(/KeyguardCallGrant\.endLaunch\(callId, reason\)/);
    expect(between(launch, "fun settle(callId: String, seated: Boolean)", "\n  }")).toMatch(
      /end\(if \(seated\) SEATED else "not_seated", callId\)/,
    );
  });

  it("the grant's own ends compare the call id too", () => {
    const grant = kt("KeyguardCallGrant.kt");
    // MUTATION: unconditional — any launch's end drops the grant of the call that rings now.
    expect(between(grant, "fun endLaunch(callId: String", "\n  }\n")).toMatch(
      /if \(launchCallId != callId\) return/,
    );
    expect(between(grant, "fun promote(callId: String)", "\n  }\n")).toMatch(
      /if \(launchCallId != callId\) return/,
    );
    const clear = between(grant, "fun clear(callId: String, reason: String)", "\n  }\n");
    expect(clear).toMatch(/CallLaunch\.end\(reason, callId\)/);
    expect(clear).toMatch(/endLaunch\(callId, reason\)/);
  });

  it("no caller anywhere ends a grant or a launch without naming its call", () => {
    for (const { name, src } of allKt()) {
      // MUTATION: the old `clear()` / `end("…")` — an end for nobody in particular.
      expect({
        name,
        bad: src.match(/KeyguardCallGrant\.clear\(\)|CallLaunch\.end\("[^"]*"\)/g),
      }).toEqual({
        name,
        bad: null,
      });
    }
    expect(kt("CallActionReceiver.kt")).toMatch(/KeyguardCallGrant\.clear\(callId, "declined"\)/);
  });

  it("the ring window's end, native, ends the grant with the hold", () => {
    const launch = kt("CallLaunch.kt");
    // MUTATION: no wake-up — a launch nobody reads holds the cover and the grant past the ring.
    expect(between(launch, "fun begin(", "\n  }\n")).toMatch(/armWindowEnd\(untilMs - nowMs\)/);
    expect(launch).toMatch(
      /private val windowEnd = Runnable \{ judgeWindow\(System\.currentTimeMillis\(\)\) \}/,
    );
    expect(between(launch, "private fun judgeWindow(", "\n  }")).toMatch(/current\(nowMs\)/);
    // The window's end goes through `end`, which takes the grant with it.
    expect(launch).toMatch(/if \(nowMs >= p\.untilMs\) \{\s*end\("ring_window_over", p\.callId\)/);
    // Another call's launch replacing this one ends this one's grant (only its own).
    expect(between(launch, "fun begin(", "\n  }\n")).toMatch(
      /if \(replaced != null\) KeyguardCallGrant\.endLaunch\(replaced\.callId, "launch_replaced"\)/,
    );
  });

  it("JS's release is the seated call's: it never ends a launch JS has not seated", () => {
    const grant = kt("KeyguardCallGrant.kt");
    const held = between(grant, "fun setCallHeld(held: Boolean)", "\n  }");
    // MUTATION: `launchCallId = null` here — a late end of call A drops call B's launch grant.
    expect(held).not.toMatch(/launchCallId|CallLaunch/);
  });

  it("every exit of the overlay's init settles the launch it read before anything could throw", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    const read0 = overlay.indexOf(
      "const launchToSettle = getCallKeepService().pendingCallLaunchId();",
    );
    // MUTATION: read after the manager's init — an init that throws there settles nothing.
    expect(read0).toBeGreaterThan(0);
    expect(read0).toBeLessThan(overlay.indexOf("await initializeCallManager({"));
    // MUTATION: the settle back inside the `try` — a throw or a cut short skips it.
    const fin = overlay.slice(overlay.indexOf("} finally {", read0));
    expect(fin.indexOf("settleCallLaunch(launchToSettle")).toBeGreaterThan(0);
    expect(fin.indexOf("settleCallLaunch(launchToSettle")).toBeLessThan(
      fin.indexOf("initGate.end(userId)"),
    );
    expect(overlay.match(/settleCallLaunch\(/g)?.length).toBe(1);
  });
});

describe("(c) the grant is a per-launch nonce minted natively, never an extra anyone can set", () => {
  it("the trampoline launches MainActivity with the nonce its launch minted", () => {
    const tramp = kt("CallActionActivity.kt");
    expect(tramp).toMatch(
      /nonce = CallLaunch\.begin\(callId, payload, System\.currentTimeMillis\(\)\)/,
    );
    expect(tramp).toMatch(/AppLaunch\.callSurfaceIntent\(this, nonce\)/);
    const app = kt("AppLaunch.kt");
    expect(app).toMatch(/if \(nonce != null\) putExtra\(KeyguardCallGrant\.EXTRA_NONCE, nonce\)/);
    // MUTATION: the boolean mark back — any app can start the exported MainActivity with it.
    for (const { name, src } of allKt()) {
      expect({ name, bool: /getBooleanExtra\(\s*(KeyguardCallGrant\.)?EXTRA\b/.test(src) }).toEqual(
        {
          name,
          bool: false,
        },
      );
    }
    expect(kt("KeyguardCallGrant.kt")).not.toMatch(/const val EXTRA =/);
  });

  it("the nonce is random, minted per launch and claimed once, only while its launch lives", () => {
    const launch = kt("CallLaunch.kt");
    expect(launch).toMatch(/private val random = SecureRandom\(\)/);
    expect(launch).toMatch(/private const val NONCE_BYTES = 16/);
    const claim = between(
      launch,
      "fun claimNonce(nonce: String?, nowMs: Long): String?",
      "\n  }\n",
    );
    // MUTATION: no live-launch check — a nonce outlives its ring.
    expect(claim).toMatch(/val p = current\(nowMs\) \?: return null/);
    // MUTATION: membership dropped — any non-empty extra grants.
    expect(claim).toMatch(/nonce !in now\.nonces\) return null/);
    // MUTATION: not removed — the same intent redelivered grants again.
    expect(claim).toMatch(/pending = now\.copy\(nonces = now\.nonces - nonce\)/);
  });

  it("MainActivity is granted only by a claimed nonce, read off the intent once", () => {
    const grant = kt("KeyguardCallGrant.kt");
    const onLaunch = between(grant, "fun onLaunchIntent(", "\n  }\n");
    expect(onLaunch).toMatch(/intent\?\.removeExtra\(EXTRA_NONCE\)/);
    expect(onLaunch).toMatch(
      /val callId = CallLaunch\.claimNonce\(nonce, System\.currentTimeMillis\(\)\)/,
    );
    expect(onLaunch).toMatch(
      /if \(callId != null\) \{\s*synchronized\(this\) \{ launchCallId = callId \}/,
    );
    // The only writer of the launch grant other than its ends.
    expect(grant.match(/launchCallId = callId/g)?.length).toBe(1);
  });
});

describe("(d) while the keyguard is locked: the call surface, the lock held, or the cover", () => {
  const flags = [
    "isAppAuthenticated",
    "canGate",
    "isResolving",
    "isUnlocked",
    "callSurfaceCoversApp",
    "callLaunchUnsettled",
    "keyguardLocked",
  ] as const;
  /** Every combination of the rule's inputs: its full truth table. */
  const all: GateInputs[] = [];
  for (let m = 0; m < 1 << flags.length; m++) {
    const i = {} as GateInputs;
    flags.forEach((f, b) => (i[f] = (m & (1 << b)) !== 0));
    all.push(i);
  }
  const locked = all.filter(i => i.keyguardLocked);
  const open = all.filter(i => !i.keyguardLocked);

  it("the full truth table", () => {
    // Written out from the rule's terms, independently of its code.
    const expected = (i: GateInputs) => {
      const showLock =
        i.isAppAuthenticated &&
        i.canGate &&
        !i.isResolving &&
        !i.isUnlocked &&
        !i.callSurfaceCoversApp &&
        !i.callLaunchUnsettled;
      const cover =
        i.isAppAuthenticated && i.callLaunchUnsettled && !i.callSurfaceCoversApp
          ? "call_launch"
          : i.keyguardLocked && !i.callSurfaceCoversApp && !showLock
            ? "keyguard"
            : i.isAppAuthenticated && i.isResolving && !i.callSurfaceCoversApp
              ? "resolving"
              : null;
      return { showLock, lockMayPrompt: !i.keyguardLocked, cover };
    };
    expect(all).toHaveLength(128);
    for (const i of all) expect({ i, out: gateSurfaces(i) }).toEqual({ i, out: expected(i) });
  });

  it("no prompt under the keyguard", () => {
    // MUTATION: `lockMayPrompt` ignoring the keyguard (`true`) — the fingerprint or PIN prompt
    // starts over the keyguard.
    for (const i of locked)
      expect({ i, may: gateSurfaces(i).lockMayPrompt }).toEqual({ i, may: false });
    for (const i of open)
      expect({ i, may: gateSurfaces(i).lockMayPrompt }).toEqual({ i, may: true });
  });

  it("opaque always: in every state of the account and its lock, the app itself never shows", () => {
    // MUTATION: the keyguard cover dropped for a lock-off or ungateable account, or for one
    // signed out (the term gated on `canGate` or `isAppAuthenticated`) — the app drawn over the
    // keyguard.
    for (const i of locked.filter(x => !x.callSurfaceCoversApp)) {
      const out = gateSurfaces(i);
      // Exactly one opaque surface: the lock (held, it cannot prompt) or a cover.
      expect({ i, surfaces: Number(out.showLock) + Number(out.cover !== null) }).toEqual({
        i,
        surfaces: 1,
      });
    }
  });

  it("the lock under the keyguard is the engaged lock, drawn held, never the app's own say", () => {
    // MUTATION: the keyguard hiding the lock again — the cover is what the user sees first at
    // the unlock; the lock shown for an account whose lock is off or already unlocked.
    for (const i of locked) {
      const out = gateSurfaces(i);
      expect({ i, lock: out.showLock }).toEqual({
        i,
        lock: gateSurfaces({ ...i, keyguardLocked: false }).showLock,
      });
      if (out.showLock) expect(out.cover).toBeNull();
    }
  });

  it("the call surface is not covered by it", () => {
    for (const i of locked.filter(x => x.callSurfaceCoversApp)) {
      // MUTATION: `keyguardLocked` alone — the cover hides the call over the keyguard.
      expect({ i, out: gateSurfaces(i) }).toEqual({
        i,
        out: { showLock: false, lockMayPrompt: false, cover: null },
      });
    }
  });

  it("with the keyguard unlocked the gate is what it was", () => {
    const off = open.find(
      i =>
        i.isAppAuthenticated &&
        !i.canGate &&
        !i.isResolving &&
        !i.callSurfaceCoversApp &&
        !i.callLaunchUnsettled,
    )!;
    expect(gateSurfaces(off)).toEqual({ showLock: false, lockMayPrompt: true, cover: null });
  });

  it("the gate draws the lock held when it may not prompt, and logs it", () => {
    const gate = read("src/providers/BiometricAuthGate.tsx");
    // MUTATION: `held` not passed, or from anything but the rule — the lock prompts over the
    // keyguard.
    expect(gate).toMatch(/const \{ showLock, lockMayPrompt, cover \} = gateSurfaces\(\{/);
    expect(gate).toMatch(
      /\{showLock && <BiometricLockScreen visible held=\{!lockMayPrompt\} \/>\}/,
    );
    expect(gate.match(/<BiometricLockScreen/g)?.length).toBe(1);
    expect(gate).toMatch(/const held = showLock && !lockMayPrompt;/);
    expect(between(gate, 'logger.info("appLock.surface", {', "});")).toMatch(/\bheld,/);
  });

  it("the keyguard is a native fact read and heard, and the gate decides from it", () => {
    const state = kt("KeyguardState.kt");
    expect(state).toMatch(/km\.isKeyguardLocked/);
    for (const a of ["ACTION_SCREEN_OFF", "ACTION_SCREEN_ON", "ACTION_USER_PRESENT"]) {
      expect(state).toMatch(new RegExp(`addAction\\(Intent\\.${a}\\)`));
    }
    // Every ask is told, changed or not: JS reads the fact directly too, so
    // "the last value told" is not what JS holds, and an unlock judged "no change" against it was
    // never sent. MUTATION: an early return on an unchanged value back.
    const recheck = between(state, "fun recheck() {", "\n  }");
    expect(recheck).not.toMatch(/==\s*now\)\s*return|now\s*==\s*lastTold\)\s*return/);
    expect(recheck).toMatch(/^\s*listener\?\.invoke\(now\)/m);
    expect(recheck).not.toMatch(/if \([^)]*\)\s*listener/);
    // The window's focus asks again: the resume and USER_PRESENT both come
    // while the keyguard is still going away and read it locked; the focus comes after it has gone.
    // MUTATION: the focus listener removed, or no longer asking.
    const pkg = kt("AnchatNtfyPackage.kt");
    expect(between(pkg, "override fun onResume(activity: Activity) {", "\n        }")).toMatch(
      /listenToWindowFocus\(activity\)/,
    );
    expect(between(pkg, "private fun listenToWindowFocus(activity: Activity) {", "\n  }")).toMatch(
      /addOnWindowFocusChangeListener\(\s*ViewTreeObserver\.OnWindowFocusChangeListener \{ KeyguardState\.recheck\(\) \}/,
    );
    const mod = kt("AnchatNtfyModule.kt");
    expect(mod).toMatch(/"onKeyguardChanged",/);
    expect(mod).toMatch(/Function\("isKeyguardLocked"\) \{\s*KeyguardState\.locked\(context\)/);
    expect(mod).toMatch(/KeyguardState\.start\(app\)/);
    const hook = read("src/features/auth/appLock/keyguardLocked.ts");
    expect(hook).toMatch(/useState<boolean>\(getNtfyKeyguardLocked\)/);
    expect(hook).toMatch(/addNtfyKeyguardListener\(setLocked\)/);
    const gate = read("src/providers/BiometricAuthGate.tsx");
    expect(gate).toMatch(/const keyguardLocked = useKeyguardLocked\(\);/);
    expect(between(gate, "gateSurfaces({", "});")).toMatch(/keyguardLocked,/);
  });
});

describe("(e) JS arms no timer and reads no clock for the launch: native owns its end", () => {
  it("the hook only reads the fact and hears its changes", () => {
    const hook = read("src/features/auth/appLock/callLaunchHold.ts");
    const code = hook.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    // MUTATION: the JS timer or the clock read in render back.
    expect(code).not.toMatch(/setTimeout|setInterval|Date\.now|untilMs/);
    expect(code).toMatch(/getNtfyCallLaunch\(\) !== null/);
    expect(code).toMatch(/addNtfyCallLaunchListener\(reread\)/);
  });

  it("native ends it by its own wake-up and tells the listener", () => {
    const launch = kt("CallLaunch.kt");
    expect(between(launch, "private fun armWindowEnd(", "\n  }")).toMatch(
      /main\.postDelayed\(windowEnd, inMs\.coerceAtLeast\(0L\)\)/,
    );
    expect(between(launch, "fun end(reason: String, callId: String): Boolean", "\n  }\n")).toMatch(
      /listener\?\.invoke\(\)/,
    );
    // A wake-up delayed by deep sleep is caught when the screen comes on.
    expect(kt("KeyguardState.kt")).toMatch(/CallLaunch\.current\(System\.currentTimeMillis\(\)\)/);
  });
});

describe("(d) the keyguard fact never defaults to unlocked on Android", () => {
  const INDEX = path.join(ROOT, "modules/anchat-ntfy/src/index.ts");

  /** The real module's JS, loaded on `os`, with the native module present or not. */
  function load(os: string, native: Record<string, unknown> | null) {
    let mod: typeof import("../../modules/anchat-ntfy/src/index") | undefined;
    jest.isolateModules(() => {
      jest.doMock("react-native", () => ({ Platform: { OS: os } }));
      jest.doMock(
        "expo",
        () => ({
          requireNativeModule: () => {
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

  it("Android without the native module: the read and the listener throw by name", () => {
    // MUTATION: `if (!nativeModule) return false` — a broken build reads "unlocked" and the
    // gate draws the app over the keyguard.
    const m = load("android", null);
    expect(() => m.getNtfyKeyguardLocked()).toThrow(m.NtfyNativeModuleMissingError);
    expect(() => m.addNtfyKeyguardListener(() => {})).toThrow(m.NtfyNativeModuleMissingError);
  });

  it("Android with the module: the system's answer, either way", () => {
    expect(load("android", { isKeyguardLocked: () => true }).getNtfyKeyguardLocked()).toBe(true);
    expect(load("android", { isKeyguardLocked: () => false }).getNtfyKeyguardLocked()).toBe(false);
  });

  it("iOS: false by platform, never asked of a module", () => {
    const m = load("ios", null);
    expect(m.getNtfyKeyguardLocked()).toBe(false);
    expect(typeof m.addNtfyKeyguardListener(() => {})).toBe("function");
  });
});

describe("(f) the lock held under the keyguard starts no prompt; the release does", () => {
  // The lock bodies' prompt paths all run through `useLockPrompt`, rendered here for real
  // (react-dom/client over a stub container: the probe renders no host element). The suite has
  // no JSX transform, so the bodies' wiring to it is held at their source below.
  const { createRoot } = jest.requireActual("react-dom/client") as {
    createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
  };
  const act = (React as unknown as { act(fn: () => void): Promise<void> }).act;
  const handlers = new Set<(next: string) => void>();
  const authenticate = jest.fn();
  let root: { render(el: React.ReactElement): void; unmount(): void };
  let listen: jest.SpyInstance;

  function Probe({ held }: { held: boolean }): null {
    useLockPrompt(authenticate, held, 500);
    return null;
  }
  const render = (held: boolean) => act(() => root.render(React.createElement(Probe, { held })));
  const emit = (next: string) =>
    act(() => {
      for (const h of [...handlers]) h(next);
    });
  const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

  beforeEach(() => {
    jest.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    handlers.clear();
    authenticate.mockReset();
    listen = jest.spyOn(AppState, "addEventListener").mockImplementation(((
      _type: string,
      h: (next: string) => void,
    ) => {
      handlers.add(h);
      return { remove: () => handlers.delete(h) };
    }) as never);
    const doc: Record<string, unknown> = { nodeType: 9, activeElement: null, body: null };
    doc.addEventListener = doc.removeEventListener = () => {};
    doc.ownerDocument = doc;
    root = createRoot({
      nodeType: 1,
      nodeName: "DIV",
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: [],
      ownerDocument: doc,
      addEventListener() {},
      removeEventListener() {},
    });
  });

  afterEach(async () => {
    await act(() => root.unmount());
    // Only this spy: restoreAllMocks would also take down the suite's logger spies.
    listen.mockRestore();
    jest.useRealTimers();
  });

  it("held: no authenticate when shown, on a return to the foreground, or ever after", async () => {
    // MUTATION: `held` not stopping the AppState path (or the shown timer) — the prompt starts
    // over the keyguard.
    await render(true);
    await emit("active");
    await wait(5_000);
    await emit("active");
    expect(authenticate).toHaveBeenCalledTimes(0);
    expect(handlers.size).toBe(0);
  });

  it("the release prompts at once, as a return does; returns prompt again", async () => {
    await render(true);
    await render(false);
    // MUTATION: the release waiting for a return that has already happened — no prompt at all
    // once the keyguard opens.
    expect(authenticate).toHaveBeenCalledTimes(1);
    await wait(5_000);
    expect(authenticate).toHaveBeenCalledTimes(1);
    await emit("active");
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("held again: the pending prompt and the listener go", async () => {
    await render(false);
    await render(true);
    await wait(5_000);
    await emit("active");
    expect(authenticate).toHaveBeenCalledTimes(0);
  });

  it("never held: as before, shown after its delay and on every return", async () => {
    await render(false);
    expect(authenticate).toHaveBeenCalledTimes(0);
    await wait(500);
    expect(authenticate).toHaveBeenCalledTimes(1);
    await emit("background");
    await emit("active");
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("every body of the lock screen prompts only through it, and takes no input while held", () => {
    const src = read("src/providers/BiometricLockScreen.tsx")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    // MUTATION: a body's own AppState listener or shown timer back — a path `held` does not stop.
    expect(src).not.toMatch(/AppState\.addEventListener|setTimeout\(triggerAuth/);
    expect(src).toMatch(/useLockPrompt\(triggerAuth, held, 500\);/);
    expect(src).toMatch(/useLockPrompt\(readLockout, held, 0\);/);
    expect(src).toMatch(/useLockPrompt\(retryOnReturn, held, null\);/);
    // Try Again, the escape's Try Again, the PIN pad and the failed check's retry refuse.
    expect(between(src, "const handleRetry = async () => {", "};")).toMatch(/if \(held\) return;/);
    expect(between(src, "const handleEscapeRetry = async () => {", "};")).toMatch(
      /if \(held\) return;/,
    );
    expect(between(src, "const handleComplete = async (pin: string) => {", "};")).toMatch(
      /if \(held\) return;/,
    );
    expect(src).toMatch(/disabled=\{locked \|\| held\}/);
    expect(src).toMatch(/if \(held \|\| retryingRef\.current\) return;/);
    // The shell stays the touch target and swallows; nothing inside it is reached.
    const shell = between(src, "<View style={styles.lockScreen}>", "style={[");
    expect(shell).toMatch(/pointerEvents=\{held \? "none" : "auto"\}/);
    expect(between(src, "lockScreen: {", "},")).toMatch(
      /backgroundColor: theme\.colors\.background/,
    );
    // Each prompting body is given the hold.
    for (const body of ["<CheckFailedBody", "<PinLockBody", "<BiometricLockBody"]) {
      expect(between(src, body, "/>")).toMatch(/held=\{held\}/);
    }
  });
});
