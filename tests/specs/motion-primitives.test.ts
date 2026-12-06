/**
 * The motion primitives' contracts (`src/ui/motion/`).
 *
 *   1. Haptics fire on COMMIT only: never on press-in, never for a refused
 *      (disabled or busy) press, and on Android through the View's haptic
 *      feedback with constants the installed expo-haptics defines.
 *   2. Reduced motion: nothing travels or scales, only a 100 ms opacity fade is
 *      left, and the spinner's sweep (a pulse) stops.
 *   3. A busy state is shown only after 300 ms, then held 400 ms.
 *   4. A busy button keeps its width: the label is always laid out, the spinner
 *      takes no room.
 *   5. The theme carries the tokens and its mode; the old `animations` is gone.
 *
 * This suite renders nothing (node, no JSX): the primitives keep their behaviour
 * in plain modules, which these tests run, and the views are read as source.
 * reanimated and expo-haptics are the recording stubs (tests/stubs).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";
import { ANDROID_HAPTIC, fireHaptic } from "@/ui/motion/haptics";
import {
  composeTransform,
  createPressHandlers,
  pressBoxStyle,
  pressOverlayOpacity,
} from "@/ui/motion/pressFeedback";
import { reducedFade, ReduceMotion, timingFor } from "@/ui/motion/reducedMotion";
import { DelayedFlag } from "@/ui/motion/delayedFlag";
import { BUSY_LABEL_LAYOUT, busyLabelOpacity } from "@/ui/motion/busyLabelLayout";
import {
  SWEEP_CIRCUMFERENCE,
  SWEEP_RESTING,
  sweepFrame,
  sweepStroke,
} from "@/ui/motion/spinnerSweep";
import { rowEntering, rowExiting, stepEntering, stepExiting } from "@/ui/motion/presets";
import { motion } from "@/ui/theme/motion";
import { darkTheme } from "@/ui/theme/darkTheme";

// The recording stub (tests/stubs/expo-haptics.js), reached through the mapped name.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const hapticsStub = require("expo-haptics") as {
  __calls: [string, unknown][];
  __failNext: (error: Error) => void;
};

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const event = {} as never;
const flush = () => new Promise(resolve => setImmediate(resolve));

interface Recorded {
  animation: "timing" | "spring";
  toValue: number;
  config: { duration?: number; reduceMotion?: string };
}

function handlers(over: Partial<Parameters<typeof createPressHandlers>[0]> = {}) {
  const progress = { value: 0 as unknown };
  const onPress = jest.fn();
  const made = createPressHandlers({
    progress: progress as { value: number },
    reduced: false,
    haptic: "light",
    blocked: false,
    onPress,
    ...over,
  });
  return { made, progress, onPress };
}

beforeEach(() => {
  hapticsStub.__calls.length = 0;
});

/** A caller that sets no opacity and no transform of its own. */
const plain = { opacity: 1, transform: undefined, disabledOpacity: motion.disabled.opacity };

describe("haptics fire on commit, never on press-in", () => {
  it("press-in and press-out play nothing; the commit plays the role once and then calls onPress", () => {
    const { made, onPress } = handlers({ haptic: "light" });
    made.onPressIn(event);
    made.onPressOut(event);
    expect(hapticsStub.__calls).toEqual([]);
    expect(onPress).not.toHaveBeenCalled();

    made.onPress(event);
    expect(hapticsStub.__calls).toEqual([["impactAsync", "light"]]);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("a refused press (disabled or busy) neither moves, buzzes nor commits", () => {
    const { made, progress, onPress } = handlers({ blocked: true, haptic: "success" });
    made.onPressIn(event);
    expect(progress.value).toBe(0);
    made.onPress(event);
    expect(hapticsStub.__calls).toEqual([]);
    expect(onPress).not.toHaveBeenCalled();
  });

  it("the role none plays nothing, and the commit still goes through", () => {
    const { made, onPress } = handlers({ haptic: "none" });
    made.onPress(event);
    expect(hapticsStub.__calls).toEqual([]);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("iOS: each role plays its expo-haptics call", () => {
    for (const role of ["selection", "light", "success", "warning", "error"] as const) {
      fireHaptic(role);
    }
    expect(hapticsStub.__calls).toEqual([
      ["selectionAsync", undefined],
      ["impactAsync", "light"],
      ["notificationAsync", "success"],
      ["notificationAsync", "warning"],
      ["notificationAsync", "error"],
    ]);
  });

  it("Android: every role goes through performAndroidHapticsAsync, never the vibrator", () => {
    const platform = Platform as { OS: string };
    const before = platform.OS;
    platform.OS = "android";
    try {
      for (const role of ["selection", "light", "success", "warning", "error"] as const) {
        fireHaptic(role);
      }
    } finally {
      platform.OS = before;
    }
    expect(hapticsStub.__calls).toEqual([
      ["performAndroidHapticsAsync", "segment-tick"],
      ["performAndroidHapticsAsync", "virtual-key"],
      ["performAndroidHapticsAsync", "confirm"],
      ["performAndroidHapticsAsync", "reject"],
      ["performAndroidHapticsAsync", "reject"],
    ]);
  });

  it("the Android constants are ones the installed expo-haptics defines", () => {
    const types = read("node_modules/expo-haptics/build/Haptics.types.d.ts");
    const pkg = JSON.parse(read("node_modules/expo-haptics/package.json")) as { version: string };
    expect(pkg.version.startsWith("57.")).toBe(true);
    for (const value of Object.values(ANDROID_HAPTIC)) {
      expect(types).toMatch(new RegExp(`= "${value}"`));
    }
  });

  it("a haptic that fails is logged by name", async () => {
    hapticsStub.__failNext(new Error("no motor"));
    fireHaptic("selection");
    await flush();
    expect(logger.warn).toHaveBeenCalledWith(
      "haptics.failed",
      expect.objectContaining({ role: "selection", error: "no motor" }),
    );
  });

  it("the press primitive takes no gesture-handler Tap", () => {
    const source = read("src/ui/motion/Pressable.tsx");
    expect(source).not.toMatch(/react-native-gesture-handler/);
    expect(source).toMatch(/Pressable as RNPressable/);
  });
});

describe("reduced motion leaves a 100 ms opacity fade and nothing else", () => {
  it("the reduced fade is 100 ms and is not skipped by the system setting", () => {
    expect(reducedFade()).toMatchObject({ duration: 100, reduceMotion: ReduceMotion.Never });
    expect(timingFor(true, motion.duration.slow)).toMatchObject({ duration: 100 });
    expect(timingFor(false, motion.duration.slow)).toMatchObject({
      duration: 360,
      reduceMotion: ReduceMotion.System,
    });
  });

  it("a press: full motion times in and springs out; reduced fades both ways in 100 ms", () => {
    const full = handlers({ reduced: false });
    full.made.onPressIn(event);
    expect(full.progress.value).toMatchObject({
      animation: "timing",
      toValue: 1,
      config: { duration: 80 },
    });
    full.made.onPressOut(event);
    expect((full.progress.value as Recorded).animation).toBe("spring");

    const reduced = handlers({ reduced: true });
    reduced.made.onPressIn(event);
    expect(reduced.progress.value).toMatchObject({
      animation: "timing",
      toValue: 1,
      config: { duration: 100, reduceMotion: "never" },
    });
    reduced.made.onPressOut(event);
    expect(reduced.progress.value).toMatchObject({
      animation: "timing",
      toValue: 0,
      config: { duration: 100 },
    });
  });

  it("a pressed button scales and dims; under reduced motion it only dims", () => {
    const pressed = pressBoxStyle(1, "scale", false, false, plain);
    expect(pressed).toEqual({ opacity: motion.press.opacity, transform: [{ scale: 0.97 }] });
    const reduced = pressBoxStyle(1, "scale", true, false, plain);
    expect(reduced).toEqual({ opacity: motion.press.opacity, transform: [{ scale: 1 }] });
  });

  it("a full-width row never scales: its press is the overlay", () => {
    expect(pressBoxStyle(1, "overlay", false, false, plain).transform).toEqual([{ scale: 1 }]);
    expect(pressOverlayOpacity(1, "overlay")).toBe(1);
    expect(pressOverlayOpacity(1, "scale")).toBe(0);
    expect(pressOverlayOpacity(1, "none")).toBe(0);
  });

  it("the press composes onto the caller's opacity and transform, never replaces them", () => {
    const base = {
      opacity: 0.5,
      transform: [{ rotate: "10deg" }],
      disabledOpacity: motion.disabled.opacity,
    };
    expect(pressBoxStyle(1, "scale", false, false, base)).toEqual({
      opacity: 0.5 * motion.press.opacity,
      transform: [{ rotate: "10deg" }, { scale: 0.97 }],
    });
    expect(pressBoxStyle(0, "scale", false, true, base)).toEqual({
      opacity: 0.5 * motion.disabled.opacity,
      transform: [{ rotate: "10deg" }, { scale: 1 }],
    });
    expect(composeTransform("rotate(10deg)", 0.97)).toBe("rotate(10deg) scale(0.97)");
    expect(composeTransform(undefined, 1)).toEqual([{ scale: 1 }]);
  });

  it("the disabled opacity is the theme's token, read through the theme", () => {
    const source = read("src/ui/motion/Pressable.tsx");
    expect(source).toMatch(/disabledOpacity: theme\.motion\.disabled\.opacity/);
    expect(source).toMatch(/const callerOpacity = flat\.opacity \?\? 1;/);
  });

  it("a full-width row shows its press only after the row delay, so a scroll draws nothing", () => {
    expect(motion.press.rowDelay).toBe(100);
    expect(read("src/ui/motion/Pressable.tsx")).toMatch(
      /unstable_pressDelay \?\? \(feedback === "overlay" \? theme\.motion\.press\.rowDelay : undefined\)/,
    );
  });

  it("the presets keep only a 100 ms fade under reduced motion, no rise and no scale", () => {
    for (const preset of [rowEntering, rowExiting, stepEntering, stepExiting]) {
      const reduced = preset(true) as unknown as {
        frames: Record<number, Record<string, unknown>>;
        durationMs: number;
        reduceMotionV: string;
      };
      expect(reduced.durationMs).toBe(100);
      expect(reduced.reduceMotionV).toBe("never");
      for (const frame of Object.values(reduced.frames)) {
        expect(Object.keys(frame)).toEqual(["opacity"]);
      }
      const full = preset(false) as unknown as { reduceMotionV: string; durationMs: number };
      expect(full.reduceMotionV).toBe("system");
      expect(full.durationMs).toBeGreaterThan(100);
    }
  });

  it("an exit is shorter than its enter", () => {
    const ms = (p: unknown) => (p as { durationMs: number }).durationMs;
    expect(ms(rowExiting(false))).toBeLessThan(ms(rowEntering(false)));
    expect(ms(stepExiting(false))).toBeLessThan(ms(stepEntering(false)));
  });

  it("the spinner's sweep stops under reduced motion: a still arc, no rotation", () => {
    const source = read("src/ui/motion/Spinner.tsx");
    expect(source).toMatch(/reduced \? SWEEP_RESTING : sweepFrame\(t\.value\)/);
    expect(source).toMatch(/const rotate = reduced \? 0 :/);
    expect(source).toMatch(/cancelAnimation\(t\)/);
  });
});

describe("the sweep's geometry", () => {
  const small = SWEEP_CIRCUMFERENCE - 88;

  it("grows to 70 units by mid-period, then shrinks from its tail to the small end", () => {
    const start = sweepFrame(0);
    expect(start.dash).toBeCloseTo(small, 6);
    const mid = sweepFrame(0.5);
    expect(mid.dash).toBeCloseTo(70, 5);
    expect(mid.shift).toBeCloseTo(15, 5);
    const end = sweepFrame(0.999999);
    expect(end.shift).toBeCloseTo(88, 2);
    expect(end.dash).toBeCloseTo(small, 2);
    // The head never passes the ring's end in the second half.
    for (let t = 0.5; t < 1; t += 0.01) {
      const f = sweepFrame(t);
      expect(f.shift + f.dash).toBeLessThanOrEqual(SWEEP_CIRCUMFERENCE + 1e-9);
    }
  });

  it("is continuous across the period boundary and at mid-period: no pop", () => {
    // Tail and head as angles on the screen (the ring's own turn included), mod 360.
    const ends = (t: number) => {
      const f = sweepFrame(t);
      const { rotate } = sweepStroke(t, f);
      const head = rotate + (f.dash / SWEEP_CIRCUMFERENCE) * 360;
      const mod = (a: number) => ((a % 360) + 360) % 360;
      return { dash: f.dash, tail: mod(rotate), head: mod(head) };
    };
    const near = (a: number, b: number) => {
      const d = Math.abs(a - b) % 360;
      return Math.min(d, 360 - d);
    };
    for (const [before, after] of [
      [1 - 1e-7, 0],
      [0.5 - 1e-7, 0.5],
    ]) {
      const a = ends(before);
      const b = ends(after);
      expect(Math.abs(a.dash - b.dash)).toBeLessThan(1e-3);
      expect(near(a.tail, b.tail)).toBeLessThan(1e-3);
      expect(near(a.head, b.head)).toBeLessThan(1e-3);
    }
    // And no frame-to-frame jump anywhere in the period.
    let previous = sweepFrame(0).dash;
    for (let t = 0.001; t < 1; t += 0.001) {
      const dash = sweepFrame(t).dash;
      expect(Math.abs(dash - previous)).toBeLessThan(1);
      previous = dash;
    }
  });

  it("draws the arc with a fixed dash pattern: only the offset and the rotation move", () => {
    const stroke = sweepStroke(0.25, { dash: 40, shift: 10 });
    expect(stroke.dashOffset).toBeCloseTo(SWEEP_CIRCUMFERENCE - 40, 6);
    expect(stroke.rotate).toBeCloseTo(90 + (10 / SWEEP_CIRCUMFERENCE) * 360, 6);
    expect(SWEEP_RESTING).toEqual({ dash: 70, shift: 0 });
  });

  it("has no head point", () => {
    expect(read("src/ui/motion/Spinner.tsx").match(/<(Animated)?Circle\b/g)).toHaveLength(2);
  });
});

describe("a busy state shows only after 300 ms, then holds 400 ms", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function gate() {
    const changes: boolean[] = [];
    const flag = new DelayedFlag({
      showAfter: motion.spinner.showAfter,
      holdFor: motion.spinner.holdFor,
      onChange: shown => changes.push(shown),
    });
    return { flag, changes };
  }

  it("the tokens are 300 and 400, and the hook defaults to them", () => {
    expect(motion.spinner.showAfter).toBe(300);
    expect(motion.spinner.holdFor).toBe(400);
    const hook = read("src/ui/motion/useDelayedFlag.ts");
    expect(hook).toMatch(/showAfter: number = motion\.spinner\.showAfter/);
    expect(hook).toMatch(/holdFor: number = motion\.spinner\.holdFor/);
  });

  it("a state that ends within 300 ms is never shown", () => {
    const { flag, changes } = gate();
    flag.set(true);
    jest.advanceTimersByTime(299);
    flag.set(false);
    jest.advanceTimersByTime(2000);
    expect(changes).toEqual([]);
  });

  it("a state that lasts is shown at 300 ms", () => {
    const { flag, changes } = gate();
    flag.set(true);
    jest.advanceTimersByTime(299);
    expect(changes).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(changes).toEqual([true]);
  });

  it("once shown it stays 400 ms even if the state ends at once", () => {
    const { flag, changes } = gate();
    flag.set(true);
    jest.advanceTimersByTime(300);
    jest.advanceTimersByTime(50);
    flag.set(false);
    jest.advanceTimersByTime(349);
    expect(changes).toEqual([true]);
    jest.advanceTimersByTime(1);
    expect(changes).toEqual([true, false]);
  });

  it("a state that ends after the hold hides at once", () => {
    const { flag, changes } = gate();
    flag.set(true);
    jest.advanceTimersByTime(300 + 500);
    flag.set(false);
    expect(changes).toEqual([true, false]);
  });

  it("back on during the hold: stays shown, no flicker", () => {
    const { flag, changes } = gate();
    flag.set(true);
    jest.advanceTimersByTime(300);
    flag.set(false);
    jest.advanceTimersByTime(100);
    flag.set(true);
    jest.advanceTimersByTime(2000);
    expect(changes).toEqual([true]);
  });

  it("dispose drops a pending change", () => {
    const { flag, changes } = gate();
    flag.set(true);
    flag.dispose();
    jest.advanceTimersByTime(2000);
    expect(changes).toEqual([]);
  });
});

describe("a busy button keeps its width", () => {
  it("the label slot is always in the flow: no display, position or size of its own", () => {
    for (const key of ["display", "position", "width", "height", "flex"]) {
      expect(BUSY_LABEL_LAYOUT.label).not.toHaveProperty(key);
      expect(BUSY_LABEL_LAYOUT.box).not.toHaveProperty(key);
    }
  });

  it("the spinner slot is laid over the box and takes no room", () => {
    expect(BUSY_LABEL_LAYOUT.spinnerSlot).toMatchObject({
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });
  });

  it("busy changes opacity only", () => {
    expect(busyLabelOpacity(0)).toEqual({ label: 1, spinner: 0 });
    expect(busyLabelOpacity(1)).toEqual({ label: 0, spinner: 1 });
  });

  it("the label is rendered unconditionally, and the spinner only after the 300 ms wait", () => {
    const source = read("src/ui/motion/BusyLabel.tsx");
    expect(source.match(/\{children\}/g)).toHaveLength(1);
    expect(source).toMatch(
      /<Animated\.View style=\{\[BUSY_LABEL_LAYOUT\.label, labelStyle\]\}>\{children\}<\/Animated\.View>/,
    );
    expect(source).toMatch(/const spinnerShown = useDelayedFlag\(busy\)/);
    // The spinner fades out before it leaves: it unmounts when its fade has finished.
    expect(source).toMatch(/\{spinnerMounted && <Spinner/);
    expect(source).toMatch(/if \(finished\) runOnJS\(setSpinnerMounted\)\(false\)/);
  });
});

describe("the theme carries the motion tokens", () => {
  it("dark mode, the tokens, and no `animations`", () => {
    expect(darkTheme.mode).toBe("dark");
    expect(darkTheme.motion).toBe(motion);
    expect(darkTheme).not.toHaveProperty("animations");
    expect(motion.duration).toEqual({ press: 80, fast: 150, normal: 240, slow: 360, reduced: 100 });
  });

  it("the chat-list row presses through the primitive, with no wash", () => {
    const row = read("src/features/chats/components/ChatListItem/ChatListItem.tsx");
    expect(row).toMatch(/import \{ Pressable \} from "@\/ui\/motion";/);
    expect(row).toMatch(/<Pressable\s+feedback="none"/);
    // MUTATION: the wash back on the Chats and Friends rows.
    expect(row).not.toMatch(/feedback="overlay"|styles\.pressOverlay/);
    // The whole width stays tappable: the gutters are the container's margin,
    // inside the Pressable, as before the primitive.
    expect(row).toMatch(
      /feedback="none"\s+onPress=\{[^\n]*\}\s*>\s*<View style=\{styles\.container\}>/,
    );
    expect(row).not.toMatch(/style=\{styles\.container\}\s+onPress/);
    expect(row).not.toMatch(/usePressAnimation/);
    expect(fs.existsSync(path.join(ROOT, "src/features/chats/hooks/usePressAnimation.ts"))).toBe(
      false,
    );
  });
});
