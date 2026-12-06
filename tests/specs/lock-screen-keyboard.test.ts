/**
 * The keyboard of the screen under the App Lock is closed when the lock shows
 * (Pixel: the system keyboard stood over the lock screen).
 *
 * The lock is an in-tree overlay (BiometricAuthGate renders it after the app),
 * so the app stays mounted below it and a field that had focus when the app
 * locked kept its keyboard. Static: this suite renders no React Native.
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = readFileSync(
  join(__dirname, "..", "..", "src/providers/BiometricLockScreen.tsx"),
  "utf8",
);

describe("the App Lock and the keyboard", () => {
  it("dismisses the keyboard whenever the lock becomes visible", () => {
    expect(src).toMatch(
      /useEffect\(\(\) => \{\s*if \(visible\) Keyboard\.dismiss\(\);\s*\}, \[visible\]\);/,
    );
  });

  it("the effect runs before the early return, so it is a hook of every render", () => {
    expect(src.indexOf("Keyboard.dismiss()")).toBeLessThan(
      src.indexOf("if (!visible) return null;"),
    );
  });
});
