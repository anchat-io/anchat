/**
 * A live call's tick keeps running in Android picture-in-picture: React Native's JS timers stop while the Activity is paused, so on
 * Android the tick is the native CallTicker's event; on iOS, whose timers run
 * in a call's background, a JS interval.
 *
 * MUTATIONS (each fails the named case):
 *   - Android ticking on setInterval                     → "Android: the native ticker's events are the tick…"
 *   - Android with the module absent ticking on a timer   → "Android without anchat-ntfy throws…"
 */

const mockPlatform = { OS: "android" };
const mockNative = {
  start: jest.fn(),
  stop: jest.fn(),
  onTick: null as null | (() => void),
  absent: false,
};
jest.mock("react-native", () => ({
  get Platform() {
    return mockPlatform;
  },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("anchat-ntfy", () => ({
  startNtfyCallTicker: (ms: number, onTick: () => void) => {
    if (mockNative.absent) return null;
    mockNative.start(ms);
    mockNative.onTick = onTick;
    return () => mockNative.stop();
  },
}));

import { startCallTick } from "@/calling/native/callTick";

beforeEach(() => {
  jest.useFakeTimers();
  mockNative.start.mockClear();
  mockNative.stop.mockClear();
  mockNative.onTick = null;
  mockNative.absent = false;
});
afterEach(() => jest.useRealTimers());

it("Android: the native ticker's events are the tick, never a JS interval", () => {
  mockPlatform.OS = "android";
  const onTick = jest.fn();
  const stop = startCallTick(30_000, onTick);
  expect(mockNative.start).toHaveBeenCalledWith(30_000);
  // JS timers are what a paused Activity holds: none may drive the tick.
  jest.advanceTimersByTime(120_000);
  expect(onTick).not.toHaveBeenCalled();
  mockNative.onTick!();
  expect(onTick).toHaveBeenCalledTimes(1);
  stop();
  expect(mockNative.stop).toHaveBeenCalled();
});

it("Android without anchat-ntfy throws: nothing would tick in PiP", () => {
  mockPlatform.OS = "android";
  mockNative.absent = true;
  expect(() => startCallTick(30_000, jest.fn())).toThrow(/absent on Android/);
});

it("iOS: a JS interval, stopped by the answer", () => {
  mockPlatform.OS = "ios";
  const onTick = jest.fn();
  const stop = startCallTick(30_000, onTick);
  jest.advanceTimersByTime(90_000);
  expect(onTick).toHaveBeenCalledTimes(3);
  stop();
  jest.advanceTimersByTime(90_000);
  expect(onTick).toHaveBeenCalledTimes(3);
  expect(mockNative.start).not.toHaveBeenCalled();
});
