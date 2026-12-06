/**
 * The development-build hook that lowers the sender-key rotation thresholds cannot exist in a production build: every way in is gated on
 * `__DEV__`, which the bundler makes `false` in a release bundle.
 */
import {
  installDevSenderKeyRotationHook,
  senderKeyRotationThresholds,
  setDevSenderKeyRotation,
} from "@/config/senderKeyRotation";
import { PRODUCTION_ROTATION } from "@/data/crypto/v2/senderKeyRotation";

const g = globalThis as unknown as { __DEV__: boolean; senderKeyRotation?: unknown };
const wasDev = g.__DEV__;

afterEach(() => {
  g.__DEV__ = true;
  setDevSenderKeyRotation(null);
  delete g.senderKeyRotation;
  g.__DEV__ = wasDev;
});

describe("the dev rotation hook", () => {
  it("is production's 7 days / 1000 until something lowers it", () => {
    g.__DEV__ = true;
    expect(senderKeyRotationThresholds()).toEqual(PRODUCTION_ROTATION);
  });

  it("lowers one threshold and keeps production's for the other, then resets", () => {
    g.__DEV__ = true;
    expect(setDevSenderKeyRotation({ maxMessages: 3 })).toEqual({
      maxAgeMs: PRODUCTION_ROTATION.maxAgeMs,
      maxMessages: 3,
    });
    expect(senderKeyRotationThresholds().maxMessages).toBe(3);
    // A second call states everything in force: a field left out is production's, not the last override's.
    setDevSenderKeyRotation({ maxAgeMs: 60_000 });
    expect(senderKeyRotationThresholds()).toEqual({
      maxAgeMs: 60_000,
      maxMessages: PRODUCTION_ROTATION.maxMessages,
    });
    setDevSenderKeyRotation(null);
    expect(senderKeyRotationThresholds()).toEqual(PRODUCTION_ROTATION);
  });

  it("refuses thresholds that make no sense", () => {
    g.__DEV__ = true;
    expect(() => setDevSenderKeyRotation({ maxMessages: 0 })).toThrow(/maxMessages/);
    expect(senderKeyRotationThresholds()).toEqual(PRODUCTION_ROTATION);
  });

  it("puts a console handle on the global object, which sets, reads and resets", () => {
    g.__DEV__ = true;
    installDevSenderKeyRotationHook();
    const hook = g.senderKeyRotation as {
      set: (t: { maxMessages: number }) => unknown;
      get: () => { maxMessages: number };
      reset: () => unknown;
    };
    hook.set({ maxMessages: 1 });
    expect(hook.get().maxMessages).toBe(1);
    hook.reset();
    expect(hook.get().maxMessages).toBe(PRODUCTION_ROTATION.maxMessages);
  });

  it("is impossible in a production build: no setter, no handle, no override read", () => {
    // Lowered while in a development build, as the owner would...
    g.__DEV__ = true;
    setDevSenderKeyRotation({ maxMessages: 1 });
    // ...then the same module in a release bundle (`__DEV__` false).
    g.__DEV__ = false;
    // MUTATION: dropping the `__DEV__` guard from any of the three lets a
    // production build rotate on every message, or be told to.
    expect(() => setDevSenderKeyRotation({ maxMessages: 1 })).toThrow(/development build/);
    expect(() => setDevSenderKeyRotation(null)).toThrow(/development build/);
    expect(() => installDevSenderKeyRotationHook()).toThrow(/development builds only/);
    expect(g.senderKeyRotation).toBeUndefined();
    // Even an override that somehow exists is not read.
    expect(senderKeyRotationThresholds()).toEqual(PRODUCTION_ROTATION);
  });
});
