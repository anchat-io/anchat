/**
 * The motion system's live parts: reduced motion follows the OS
 * setting while the app runs, and SheetModal's exit and drag decisions.
 *
 * Plain modules run here (node, no JSX); the views are read as source.
 * motion-primitives.test.ts holds the rest of the primitives.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { AccessibilityInfo } from "react-native";
import { reducedMotionKnown, subscribeReducedMotion } from "@/ui/motion/reducedMotionSetting";
import { dragAsksToClose, dragTravel, handOverClosed } from "@/ui/motion/sheetExit";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const sourceFilesOf = (rel: string) =>
  fs.readdirSync(path.join(ROOT, rel)).map(name => path.join(rel, name));
const flush = () => new Promise(resolve => setImmediate(resolve));

describe("reduced motion follows the OS setting while the app runs", () => {
  it("reads the setting, then follows each change; a change before the first answer wins", async () => {
    let changed: ((enabled: boolean) => void) | null = null;
    let answer: (enabled: boolean) => void = () => {};
    jest.spyOn(AccessibilityInfo, "addEventListener").mockImplementation(((
      _event: string,
      handler: (enabled: boolean) => void,
    ) => {
      changed = handler;
      return { remove: () => {} };
    }) as never);
    jest
      .spyOn(AccessibilityInfo, "isReduceMotionEnabled")
      .mockImplementation(() => new Promise<boolean>(resolve => (answer = resolve)));

    const listener = jest.fn();
    const unsubscribe = subscribeReducedMotion(listener);
    expect(reducedMotionKnown()).toBeNull();

    changed!(true);
    expect(reducedMotionKnown()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // The first read answers late, with what was true before the change: ignored.
    answer(false);
    await flush();
    expect(reducedMotionKnown()).toBe(true);

    changed!(false);
    expect(reducedMotionKnown()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("keeps reanimated's ReduceMotion.System on the live setting, mounted at the root", () => {
    const sync = read("src/ui/motion/ReducedMotionSync.tsx");
    expect(sync).toMatch(
      /<ReducedMotionConfig mode=\{reduced \? ReduceMotion\.Always : ReduceMotion\.Never\} \/>/,
    );
    expect(sync).toMatch(/from "\.\/reducedMotionSetting"/);
    expect(read("src/providers/AppProviders.tsx")).toMatch(/<ReducedMotionSync \/>/);
    // Every primitive reads the live hook, never reanimated's start-time constant.
    expect(read("src/ui/motion/reducedMotion.ts")).toMatch(
      /import \{ useReducedMotion \} from "\.\/reducedMotionSetting";/,
    );
    for (const file of sourceFilesOf("src/ui/motion")) {
      if (file.endsWith("reducedMotionSetting.ts")) continue;
      expect(read(file)).not.toMatch(
        /import \{[^}]*\buseReducedMotion\b[^}]*\} from "react-native-reanimated"/,
      );
    }
  });
});

describe("SheetModal's exit and drag", () => {
  it("onClosed waits for the Modal's dismissal while the Modal is presented", () => {
    const closed = jest.fn();
    const after = jest.fn();
    handOverClosed(false, closed, after);
    expect(after).toHaveBeenCalledWith(closed);
    expect(closed).not.toHaveBeenCalled();
  });

  it("closed under the app lock (the Modal already hidden): onClosed runs at once, never never", () => {
    const closed = jest.fn();
    const after = jest.fn();
    handOverClosed(true, closed, after);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(after).not.toHaveBeenCalled();
    expect(read("src/ui/motion/SheetModal.tsx")).toMatch(
      /handOverClosed\(appLockedRef\.current, closed, afterModalDismiss\)/,
    );
  });

  it("a release closes past the distance or on a fling, and the card springs back either way", () => {
    const thresholds = { dismissDistance: 120, flingVelocity: 800 };
    expect(dragAsksToClose(121, 0, thresholds)).toBe(true);
    expect(dragAsksToClose(10, 900, thresholds)).toBe(true);
    expect(dragAsksToClose(100, 100, thresholds)).toBe(false);
    const source = read("src/ui/motion/SheetModal.tsx");
    const onEnd = source.slice(source.indexOf(".onEnd("));
    expect(onEnd.indexOf("withSpring(0, settle)")).toBeLessThan(onEnd.indexOf("dragAsksToClose("));
    expect(onEnd).not.toMatch(/\} else \{/);
  });

  it("under reduced motion the card does not travel while dragged", () => {
    expect(dragTravel(80, true)).toBe(0);
    expect(dragTravel(80, false)).toBe(80);
    expect(dragTravel(-30, false)).toBe(0);
  });
});
