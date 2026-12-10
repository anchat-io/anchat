/**
 * An added person's ring that nobody answers.
 * The ring times out on the invitee's phone after RING_TIMEOUT_MS (30 s) and the
 * phone ends it there, recording MISSED in its own call history (history is
 * local). NOTHING is sent: the seat is anonymous and the server's ring window is
 * the phone's own ring (`GroupCallRingSeconds` = 30 s), so the reaper, which
 * runs every 30 s, marks the seat MISSED itself. A phone that is off and a phone
 * that rang out are the same fact to the server, and neither speaks for it.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the ring timeout ends a mesh ring through the 1:1 path        → "a mesh ring that times out ends here, by missRing"
 *   - missRing sends a decline (or anything) to the server         → "missRing records MISSED locally and sends nothing"
 *   - the ring timeout sends a mesh ring's end for a 1:1 ring too  → "a 1:1 ring that times out is unchanged"
 * Held by reading the sources (no copy can stand in for them):
 *   - the server's ring window equals the phone's ring timeout, and the reaper runs every 30 s.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ startCallMediaService: () => undefined }),
}));
jest.mock("react-native-incall-manager", () => ({}));
jest.mock("@/infrastructure/permissions", () => ({ obtain: jest.fn() }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  RTCRtpSender: class {},
  mediaDevices: {},
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CallManager } from "@/calling/managers/CallManager";
import { MeshCalls } from "@/calling/managers/meshCalls";
import { RING_TIMEOUT_MS } from "@/calling/managers/constants";
import { CallEndReason, CallState } from "@/calling/types/CallTypes";

const ROOT = join(__dirname, "..", "..");

/** CallManager's ring timeout over a stand-in for the manager it runs in. */
function ringing(call: Record<string, unknown>) {
  const self = {
    ringTimeout: null as ReturnType<typeof setTimeout> | null,
    currentCall: call,
    signaling: { sendTimeout: jest.fn(async () => undefined) },
    mesh: { missRing: jest.fn(async () => undefined) },
    endCallInternal: jest.fn(async () => undefined),
    clearRingTimeout(this: { ringTimeout: ReturnType<typeof setTimeout> | null }) {
      if (this.ringTimeout) clearTimeout(this.ringTimeout);
      this.ringTimeout = null;
    },
  };
  (CallManager.prototype as unknown as { startRingTimeout(): void }).startRingTimeout.call(self);
  return self;
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it("a mesh ring that times out ends here, by missRing", () => {
  const call = {
    callId: "g1",
    conversationId: "dm",
    state: CallState.RINGING,
    isGroupCall: false,
    mesh: { originCallId: null, ringConversationId: "dm", ringId: "2026-11-08T14:03:21.517Z" },
  };
  const m = ringing(call);
  jest.advanceTimersByTime(RING_TIMEOUT_MS);
  expect(m.mesh.missRing).toHaveBeenCalledWith(call);
  // missRing ends the ring itself, after the local record.
  expect(m.endCallInternal).not.toHaveBeenCalled();
  expect(m.signaling.sendTimeout).not.toHaveBeenCalled();
});

it("missRing records MISSED locally and sends nothing", async () => {
  const decline = jest.fn(async () => undefined);
  const recordRing = jest.fn(async () => undefined);
  const endCallInternal = jest.fn(async () => undefined);
  const held = { callId: "g1", seat: { seatId: "s1" } };
  const self = {
    rings: new Map([["g1", held]]),
    forgetRing: jest.fn(),
    recordRing,
    // The call's history lane, as MeshCalls queues its writes: here the write at once.
    inHistory: (_callId: string, write: () => Promise<void>) => write(),
    host: {
      endCallInternal,
      groupCalls: () => ({ seats: { decline, leave: decline, join: decline } }),
      getSignaling: () => ({ sendToCall: decline, cancelMeshRings: decline }),
    },
  };
  await (MeshCalls.prototype as unknown as { missRing(c: unknown): Promise<void> }).missRing.call(
    self,
    { callId: "g1" },
  );
  expect(recordRing).toHaveBeenCalledWith(held, "gone", "MISSED");
  expect(endCallInternal).toHaveBeenCalledWith(CallEndReason.NO_ANSWER, { fromServer: true });
  expect(self.rings.has("g1")).toBe(false);
  expect(decline).not.toHaveBeenCalled();
});

it("a 1:1 ring that times out is unchanged", () => {
  const m = ringing({
    callId: "c1",
    conversationId: "dm",
    state: CallState.RINGING,
    isGroupCall: false,
  });
  jest.advanceTimersByTime(RING_TIMEOUT_MS);
  expect(m.mesh.missRing).not.toHaveBeenCalled();
  expect(m.signaling.sendTimeout).toHaveBeenCalledWith("c1", "dm");
  expect(m.endCallInternal).toHaveBeenCalledWith(CallEndReason.NO_ANSWER);
});

it("the server's ring window is the phone's ring, and the reaper reads it every 30 s", () => {
  const go = readFileSync(join(ROOT, "serverless/oramahost/groupcalls.go"), "utf8");
  // Declared alone or inside a `const ( … )` block.
  const seconds = Number(/^\s*(?:const\s+)?GroupCallRingSeconds\s*=\s*(\d+)\s*$/m.exec(go)?.[1]);
  expect(seconds * 1000).toBe(RING_TIMEOUT_MS);
  const triggers = JSON.parse(
    readFileSync(join(ROOT, "serverless/triggers.json"), "utf8"),
  ) as Record<string, string[]>;
  expect(triggers["group-call-reap"]).toEqual(["cron:*/30 * * * * *"]);
});
