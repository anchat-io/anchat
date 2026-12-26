/**
 * Android: a placed call the other side answered is told so (its system call becomes active),
 * at the moment it leaves CALLING — never for a call this device answered, and never on iOS,
 * whose driver has no such step (CallKit is told the call connected, as before).
 *
 * Runs the REAL CallAudioController; the platform drivers are recording fakes.
 */
const mockAnswered: Array<{ callId: string; platform: string }> = [];
jest.mock("@/calling/audio/AndroidCallAudioDriver", () => ({
  AndroidCallAudioDriver: class {
    ensureSession() {}
    reportConnected() {}
    reportAnswered(ctx: { callId: string }) {
      mockAnswered.push({ callId: ctx.callId, platform: "android" });
    }
    releaseSession() {}
    startTone() {}
    stopTone() {}
    setRoute() {}
    resetIdleSession() {}
    dispose() {}
  },
}));
jest.mock("@/calling/audio/IosCallAudioDriver", () => ({
  IosCallAudioDriver: class {
    ensureSession() {}
    reportConnected() {}
    releaseSession() {}
    startTone() {}
    stopTone() {}
    setRoute() {}
    resetIdleSession() {}
    dispose() {}
  },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { EventEmitter } from "events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Platform } from "react-native";
import { CallAudioController } from "@/calling/audio/CallAudioController";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

function run(platform: "android" | "ios", direction: CallDirection, path: CallState[]) {
  (Platform as { OS: string }).OS = platform;
  const call = {
    callId: "c1",
    state: CallState.IDLE,
    direction,
    callType: CallType.AUDIO,
    isGroupCall: false,
    callerId: direction === CallDirection.OUTGOING ? "me" : "u2",
    calleeId: direction === CallDirection.OUTGOING ? "u2" : "me",
    participants: new Map(),
    connectedAt: null,
  } as unknown as Call;
  const source = Object.assign(new EventEmitter(), {
    getCurrentCall: () => call,
    getUserId: () => "me",
  });
  const controller = new CallAudioController(source as never);
  controller.attach();
  for (const state of path) {
    const previousState = call.state;
    call.state = state;
    source.emit("call:state_changed", { call, previousState });
  }
}

beforeEach(() => {
  mockAnswered.length = 0;
});
afterAll(() => {
  (Platform as { OS: string }).OS = "ios";
});

it("a placed call that leaves CALLING is told answered, once", () => {
  run("android", CallDirection.OUTGOING, [
    CallState.CALLING,
    CallState.CONNECTING,
    CallState.CONNECTED,
    CallState.RECONNECTING,
    CallState.CONNECTED,
  ]);
  // MUTATION: never told — the system's call stays "dialing" and its watchdog ends it.
  expect(mockAnswered).toEqual([{ callId: "c1", platform: "android" }]);
});

it("a call this device answered is not", () => {
  run("android", CallDirection.INCOMING, [
    CallState.RINGING,
    CallState.CONNECTING,
    CallState.CONNECTED,
  ]);
  // MUTATION: told on any CONNECTING — an answered call is asked to become active again.
  expect(mockAnswered).toEqual([]);
});

it("iOS's driver has no such step and is never asked", () => {
  run("ios", CallDirection.OUTGOING, [CallState.CALLING, CallState.CONNECTING]);
  expect(mockAnswered).toEqual([]);
  const ios = readFileSync(
    join(__dirname, "..", "..", "src/calling/audio/IosCallAudioDriver.ts"),
    "utf8",
  );
  expect(ios).not.toMatch(/reportAnswered/);
});
