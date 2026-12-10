/**
 * Seen on a phone (Pixel 10, Android 16): a call answered on a locked phone, then
 * minimised. The grant was released (`setShowWhenLocked(false)`), yet the keyguard stayed
 * occluded by the resumed MainActivity, and the user saw only the neutral cover's spinner and
 * "Unlock your device to continue", with no way on. Each part of the fix held where it lives:
 *
 *  (1) the grant taken off an activity it had shown, while the keyguard is locked, sends the
 *      task to the back (Kotlin, held at the source);
 *  (2) the cover says WHY it is up, and the keyguard's reason draws its own surface;
 *  (3) the keyguard's surface has no spinner, no button and no sentence;
 *  (4) the one expand of a minimised call holds the grant again.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { gateSurfaces, type GateInputs } from "@/features/auth/appLock/gateSurfaces";

const mockSetShowWhenLocked = jest.fn();

jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ setShowWhenLocked: mockSetShowWhenLocked }),
}));

const ROOT = path.join(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const KT_DIR = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
const kt = (name: string) => read(`${KT_DIR}/${name}`);
const between = (src: string, from: string, to: string) => {
  const start = src.indexOf(from);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(to, start + from.length);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
};
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("(1) a grant withdrawn while the keyguard is locked sends the task back", () => {
  const grant = kt("KeyguardCallGrant.kt");
  const project = between(grant, "private fun project(target: Activity)", "\n  }\n");

  it("only when no grant holds, this grant had shown that activity, and the keyguard is locked", () => {
    // MUTATION: `!show` alone, or `wasShown` dropped — a plain launch or resume on a locked
    // phone (the unlock's own resume included) throws the user out of the app; `show` — a
    // ringing call's locked launch, which holds a grant, goes back.
    expect(project).toMatch(
      /if \(!show && wasShown && KeyguardState\.locked\(target\)\) \{\s*val moved = target\.moveTaskToBack\(true\)\s*Log\.i\(TAG, "call\.keyguard_task_to_back moved=\$moved"\)/,
    );
    // After the grant is applied: the activity is demoted first, then sent back.
    expect(project.indexOf("target.setShowWhenLocked(show)")).toBeLessThan(
      project.indexOf("moveTaskToBack"),
    );
  });

  it("'had shown' is this activity's own last projection, recorded under the lock", () => {
    // MUTATION: the identity check dropped — a NEW activity (created after another was shown)
    // is taken as shown and sent back on its first projection.
    expect(project).toMatch(/wasShown = shownOnActivity && activity\?\.get\(\) === target/);
    expect(project).toMatch(/shownOnActivity = now/);
    expect(project).toMatch(/val now = launchCallId != null \|\| callHeld/);
  });

  it("the locked read is the system's answer at that moment, never a cached flag", () => {
    expect(
      between(kt("KeyguardState.kt"), "fun locked(context: Context): Boolean", "\n  }"),
    ).toMatch(/return km\.isKeyguardLocked/);
  });

  it("project is the one place: every withdrawal reaches it, nothing else sends the task back", () => {
    const all = fs
      .readdirSync(path.join(ROOT, KT_DIR))
      .filter(f => f.endsWith(".kt"))
      .map(f => code(kt(f)).match(/moveTaskToBack/g)?.length ?? 0)
      .reduce((a, b) => a + b, 0);
    expect(all).toBe(1);
    // The minimise (setCallHeld false), a launch's end and a call's end all project again.
    expect(between(grant, "fun setCallHeld(held: Boolean)", "\n  }")).toMatch(/reproject\(\)/);
    expect(between(grant, "fun endLaunch(callId: String", "\n  }\n")).toMatch(/reproject\(\)/);
  });
});

describe("(2) the cover's reason, in precedence call_launch > keyguard > resolving", () => {
  const none: GateInputs = {
    isAppAuthenticated: true,
    canGate: true,
    isResolving: false,
    isUnlocked: true,
    callSurfaceCoversApp: false,
    callLaunchUnsettled: false,
    keyguardLocked: false,
  };

  it("each reason alone", () => {
    expect(gateSurfaces(none).cover).toBeNull();
    expect(gateSurfaces({ ...none, isResolving: true }).cover).toBe("resolving");
    expect(gateSurfaces({ ...none, keyguardLocked: true }).cover).toBe("keyguard");
    expect(gateSurfaces({ ...none, callLaunchUnsettled: true }).cover).toBe("call_launch");
  });

  it("several at once: the first in the order wins", () => {
    // MUTATION: resolving before keyguard — a locked phone whose resolve hangs (SecureStore is
    // not served while locked) shows the spinner again, with no way on.
    expect(gateSurfaces({ ...none, isResolving: true, keyguardLocked: true }).cover).toBe(
      "keyguard",
    );
    expect(gateSurfaces({ ...none, callLaunchUnsettled: true, keyguardLocked: true }).cover).toBe(
      "call_launch",
    );
    expect(
      gateSurfaces({ ...none, callLaunchUnsettled: true, keyguardLocked: true, isResolving: true })
        .cover,
    ).toBe("call_launch");
  });

  it("signed out under a locked keyguard: the keyguard's, never nothing", () => {
    expect(gateSurfaces({ ...none, isAppAuthenticated: false, keyguardLocked: true }).cover).toBe(
      "keyguard",
    );
    expect(
      gateSurfaces({
        ...none,
        isAppAuthenticated: false,
        keyguardLocked: true,
        callLaunchUnsettled: true,
      }).cover,
    ).toBe("keyguard");
  });

  it("the gate draws one surface per reason and logs the reason", () => {
    const gate = read("src/providers/BiometricAuthGate.tsx");
    expect(gate).toMatch(/\{cover === "keyguard" && <KeyguardCover \/>\}/);
    expect(gate).toMatch(
      /\{\(cover === "call_launch" \|\| cover === "resolving"\) && <ResolveCover \/>\}/,
    );
    expect(gate.match(/<ResolveCover \/>/g)?.length).toBe(1);
    expect(between(gate, 'logger.info("appLock.surface", {', "});")).toMatch(/\bcover,/);
  });
});

describe("(3) the keyguard cover: no spinner, no button, no sentence, opaque", () => {
  // The suite has no JSX transform (tests/babel.config.cjs), so the component is held at its
  // source, as the Kotlin is.
  const src = code(read("src/features/auth/appLock/KeyguardCover.tsx"));

  it("draws only an empty View", () => {
    // MUTATION: the ResolveCover's spinner, an Unlock / Back to call button, or a sentence back
    // on it (one the user can only read once the phone is already unlocked).
    expect(src).not.toMatch(/ActivityIndicator|Pressable|Touchable|Button|onPress|onLongPress/);
    const tags = [...src.matchAll(/<([A-Z][A-Za-z.]*)/g)].map(m => m[1]).sort();
    expect(tags).toEqual(["View"]);
    expect(src).toMatch(/<View[^>]*\/>/);
  });

  it("opaque and swallowing every touch, above the app like the other cover", () => {
    const view = between(src, "<View", ">");
    expect(view).toMatch(/pointerEvents="auto"/);
    expect(view).toMatch(/backgroundColor: theme\.colors\.background/);
    const style = between(src, "cover: {", "},");
    expect(style).toMatch(/\.\.\.StyleSheet\.absoluteFill/);
    expect(style).toMatch(/zIndex: 9998/);
    // No timer: nothing about it changes until the keyguard does.
    expect(src).not.toMatch(/setTimeout|useEffect|useState/);
  });
});

describe("(4) the one expand holds the grant again", () => {
  it("expandCall holds the grant, un-minimises and focuses the call route", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { expandCall } = require("@/calling/expandCall");
    const setMinimized = jest.fn();
    const navigate = jest.fn();
    expandCall(
      {
        callId: "c1",
        conversationId: "v1",
        callType: "AUDIO",
        callerId: "them",
        calleeId: "me",
        direction: "INCOMING",
      },
      { setMinimized, router: { navigate } },
    );
    // MUTATION: the grant line dropped — minimise→expand leaves the call with no grant, and a
    // phone locked mid-call shows the keyguard over it.
    expect(mockSetShowWhenLocked).toHaveBeenCalledTimes(1);
    expect(mockSetShowWhenLocked).toHaveBeenCalledWith(true);
    expect(setMinimized).toHaveBeenCalledWith(false);
    expect(navigate).toHaveBeenCalledWith({
      pathname: "/call/[id]",
      params: { id: "c1", conversationId: "v1", callId: "c1", callType: "AUDIO", calleeId: "them" },
    });
  });

  it("the mini player expands through it, and nothing else un-minimises a call", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    expect(between(overlay, "const handleExpandCall = useCallback(", "}, [")).toMatch(
      /expandCall\(currentCall, \{ setMinimized, router \}\)/,
    );
    const walkSrc = (dir: string): string[] =>
      fs
        .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
        .flatMap(d =>
          d.isDirectory()
            ? walkSrc(`${dir}/${d.name}`)
            : /\.tsx?$/.test(d.name)
              ? [`${dir}/${d.name}`]
              : [],
        );
    // MUTATION: a second expand path — one that never holds the grant again.
    const offenders = walkSrc("src").filter(f => /setMinimized\(false\)/.test(code(read(f))));
    expect(offenders).toEqual(["src/calling/expandCall.ts"]);
  });
});
