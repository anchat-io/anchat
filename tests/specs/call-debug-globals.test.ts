/**
 * The call console helper (`debugCallSignaling`) exists in development builds
 * only: it is installed when `__DEV__`, which the bundler makes `false` in a
 * release bundle, and GlobalCallOverlay installs it nowhere else.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installCallDebugGlobals } from "@/calling/dev/callDebugGlobals";

const ROOT = join(__dirname, "..", "..");
const g = globalThis as unknown as {
  __DEV__: boolean;
  debugCallSignaling?: () => void;
};
const wasDev = g.__DEV__;

afterEach(() => {
  delete g.debugCallSignaling;
  g.__DEV__ = wasDev;
});

describe("the call console helper", () => {
  it("is installed in a development build and reaches the signaling", () => {
    g.__DEV__ = true;
    const debugSubscriptions = jest.fn();
    expect(installCallDebugGlobals(() => ({ signaling: { debugSubscriptions } }))).toBe(true);
    g.debugCallSignaling!();
    expect(debugSubscriptions).toHaveBeenCalledTimes(1);
  });

  it("is not installed in a release build", () => {
    g.__DEV__ = false;
    const getManager = jest.fn();
    // MUTATION: the `__DEV__` guard dropped — a release build carries a
    // console handle into the call manager.
    expect(installCallDebugGlobals(getManager)).toBe(false);
    expect(g.debugCallSignaling).toBeUndefined();
    expect(getManager).not.toHaveBeenCalled();
  });

  it("is installed by GlobalCallOverlay under __DEV__ alone, and no global is set there directly", () => {
    const overlay = readFileSync(
      join(ROOT, "src/calling/components/GlobalCallOverlay.tsx"),
      "utf8",
    );
    expect(overlay).toMatch(/^if \(__DEV__\) installCallDebugGlobals\(getCallManager\);$/m);
    expect(overlay.match(/installCallDebugGlobals\(/g)).toHaveLength(1);
    // MUTATION: a helper put back on the global object at module level, outside the guard.
    expect(overlay).not.toMatch(/\(global as any\)\.\w+\s*=/);
    expect(overlay).not.toMatch(/\bdebugCallSignaling\s*=|\btestPubSubConnectivity\s*=/);
  });
});
