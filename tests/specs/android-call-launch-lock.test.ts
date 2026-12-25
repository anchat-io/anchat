/**
 * Seen on an Android phone, Play release build, a TRUE cold start: the call's trampoline
 * launched the app over the keyguard, the JS booted from nothing, and the App Lock showed the
 * system fingerprint prompt in front of the call before the call was seated from the persisted
 * action. A launch for a ringing call now holds the lock (the neutral cover, never the prompt)
 * until a FACT settles it: the replay (seated / refused / stale / dropped), the ring's end, or
 * the ring's own window. Each part held where it lives.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { gateSurfaces, type GateInputs } from "@/features/auth/appLock/gateSurfaces";

const root = path.join(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const kt = (name: string) =>
  read(`modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/${name}`);
const between = (src: string, from: string, to: string) => {
  const start = src.indexOf(from);
  expect(start).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf(to, start + from.length));
};

/** A signed-in, locked, resolved account with no call and the keyguard unlocked. */
const base: GateInputs = {
  isAppAuthenticated: true,
  canGate: true,
  isResolving: false,
  isUnlocked: false,
  callSurfaceCoversApp: false,
  callLaunchUnsettled: false,
  keyguardLocked: false,
};

describe("the App Lock neither prompts nor shows the app while a call launch is unsettled", () => {
  it("the lock (which drives the prompt) is not drawn while the launch holds", () => {
    expect(gateSurfaces(base).showLock).toBe(true);
    // MUTATION: the term dropped — the lock mounts and prompts in front of the call.
    expect(gateSurfaces({ ...base, callLaunchUnsettled: true }).showLock).toBe(false);
    expect(gateSurfaces({ ...base, callSurfaceCoversApp: true }).showLock).toBe(false);
  });

  it("the neutral cover is drawn instead, whatever the lock's method, until the call covers", () => {
    // MUTATION: no cover — the app's chats show over the keyguard while the call seats; the
    // cover gated on `canGate` — not drawn for an account with the lock off.
    expect(gateSurfaces({ ...base, callLaunchUnsettled: true }).cover).toBe("call_launch");
    expect(gateSurfaces({ ...base, canGate: false, callLaunchUnsettled: true }).cover).toBe(
      "call_launch",
    );
    // The seated call's surface takes over: neither lock nor cover.
    const seated = gateSurfaces({ ...base, callLaunchUnsettled: true, callSurfaceCoversApp: true });
    expect(seated).toEqual({ showLock: false, lockMayPrompt: true, cover: null });
  });

  it("the gate draws what the rule says, from the native facts", () => {
    const gate = read("src/providers/BiometricAuthGate.tsx");
    expect(gate).toMatch(/const callLaunchUnsettled = useCallLaunchUnsettled\(\);/);
    expect(gate).toMatch(/const \{ showLock, lockMayPrompt, cover \} = gateSurfaces\(\{/);
    expect(between(gate, "gateSurfaces({", "});")).toMatch(/callLaunchUnsettled,/);
  });
});

describe("the native launch is begun by the call's trampoline and ended by facts", () => {
  it("begun before JS can hear the action, and before the app is launched", () => {
    const tramp = kt("CallActionActivity.kt");
    const begin = tramp.indexOf("nonce = CallLaunch.begin(callId, payload");
    // MUTATION: begun after the dispatch — a live JS settles before the launch begins, which
    // then holds the cover for the whole ring.
    expect(begin).toBeGreaterThan(0);
    expect(begin).toBeLessThan(tramp.indexOf("CallNotifications.dispatchToJs"));
    expect(begin).toBeLessThan(tramp.indexOf("AppLaunch.callSurfaceIntent"));
    expect(kt("MessageTapActivity.kt")).not.toMatch(/CallLaunch/);
  });

  it("its window is the ring's own, from its start, never longer than that from now", () => {
    const launch = kt("CallLaunch.kt");
    // MUTATION: `ringStart` alone — a start stamped in the future stretches the hold.
    expect(launch).toMatch(/if \(ringStart > 0L\) minOf\(ringStart, nowMs\) else nowMs/);
    expect(launch).toMatch(/val untilMs = from \+ CallNotifications\.STALE_INVITE_MS/);
    expect(launch).toMatch(/if \(nowMs >= p\.untilMs\) \{\s*end\("ring_window_over", p\.callId\)/);
  });

  it("the module reads it, reports its changes, and lets JS settle it by its call id", () => {
    const mod = kt("AnchatNtfyModule.kt");
    expect(mod).toMatch(/"onCallLaunchChanged",\n/);
    expect(mod).toMatch(/OnStartObserving\("onCallLaunchChanged"\)/);
    expect(mod).toMatch(/CallLaunch\.current\(System\.currentTimeMillis\(\)\)/);
    expect(mod).toMatch(
      /AsyncFunction\("settleCallLaunch"\) \{ callId: String, seated: Boolean ->\s*CallLaunch\.settle\(callId, seated\)/,
    );
  });
});

describe("JS settles the launch when the replay is over, in every outcome", () => {
  it("the overlay settles after its replay step, from what the manager holds then", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    const settle = overlay.indexOf(
      "settleCallLaunch(launchToSettle, initManager?.isInCall() ?? false)",
    );
    // MUTATION: before the replay — the launch settles not seated while the Accept seats.
    expect(settle).toBeGreaterThan(overlay.indexOf("discardPendingCallActions()"));
    expect(settle).toBeGreaterThan(overlay.indexOf("flushPendingCallActions failed"));
  });

  it("a live notification action settles too, but not an Accept left for the overlay", () => {
    const svc = read("src/calling/native/CallKeepService.android.ts");
    const accept = between(svc, 'case "accept": {', "default:");
    const kept = between(accept, 'if (outcome === "not_ready")', "}");
    expect(kept).not.toMatch(/settleLaunch/);
    const forOverlay = between(accept, 'this.listenerCount("callAnswered") === 0', "}");
    expect(forOverlay).not.toMatch(/settleLaunch/);
    // Refused / failed, and answered: settled.
    // Each by the action's own call id (the id the trampoline began the launch under).
    expect(accept.match(/await this\.settleLaunch\(parsed\.callId\);/g)?.length).toBe(2);
    expect(between(svc, 'case "open": {', 'case "accept": {')).toMatch(
      /settleLaunch\(parsed\.callId\)/,
    );
    // The notification's Decline (its task's, or the start's replay) settles the launch it began.
    expect(
      between(svc, "async declineFromNotification(", "return { callId").match(
        /settleLaunch\(parsed\.callId\)/g,
      )?.length,
    ).toBe(1);
    expect(svc).toMatch(/seated = getCallManager\(\)\.isInCall\(\);/);
  });

  it("iOS has the contract as a no-op", () => {
    const ios = read("src/calling/native/CallKeepService.ios.ts");
    expect(ios).toMatch(
      /async settleCallLaunch\(_callId: string, _seated: boolean\): Promise<void> \{\}/,
    );
    expect(ios).toMatch(/pendingCallLaunchId\(\): string \| null \{\s*return null;/);
  });
});
