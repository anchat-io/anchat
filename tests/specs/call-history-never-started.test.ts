/**
 * Which device keeps a 1:1 call in its history.
 *
 * The history is local to the device the call was on: `saveCallToHistory` writes
 * this device's own row whether it placed the call, answered it, was rung and did
 * not answer (MISSED) or declined it (DECLINED) — never only the caller's, and
 * never on a device where the call was answered elsewhere.
 */
const recorded: unknown[] = [];
jest.mock("@/core/use-cases/calls", () => ({
  recordCallLocal: async (input: unknown) => {
    recorded.push(input);
  },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({ db: {}, callHistoryRepo: {} }),
}));
jest.mock("@/features/subscription", () => ({ getNftCollectionColor: () => undefined }));
jest.mock("@/shared/formatters/userDisplay", () => ({ peerDisplayName: () => "x" }));

import { saveCallToHistory } from "@/calling/services/CallHistoryService";
import { CallEndReason, CallState, CallType, type Call } from "@/calling/types/CallTypes";

const callWith = (over: Partial<Call>): Call =>
  ({
    callId: "call-1",
    conversationId: "dm-1",
    callType: CallType.AUDIO,
    callerId: "alice",
    calleeId: "bob",
    isGroupCall: false,
    state: CallState.ENDED,
    endReason: CallEndReason.ERROR,
    startedAt: Date.now() - 1000,
    endedAt: Date.now(),
    duration: 0,
    participants: new Map(),
    ...over,
  }) as Call;

beforeEach(() => {
  recorded.length = 0;
});

it("a call that failed after its start is still recorded on the placing device, seen", async () => {
  await saveCallToHistory(callWith({}), "alice");
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({ callId: "call-1", status: "FAILED" });
  expect((recorded[0] as { seenAt: string | null }).seenAt).not.toBeNull();
});

it("the callee's device keeps its own row: a missed call there is badged", async () => {
  // MUTATION: "only the caller saves" kept — the callee's device has no history.
  await saveCallToHistory(callWith({ endReason: CallEndReason.CANCELLED }), "bob");
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({
    initiatorUserId: "alice",
    status: "MISSED",
    seenAt: null,
    participants: ["alice", "bob"],
  });
});

it("the declining device keeps the decline", async () => {
  await saveCallToHistory(callWith({ endReason: CallEndReason.DECLINED }), "bob");
  expect(recorded[0]).toMatchObject({ status: "DECLINED" });
});

it("a device where another of the account's devices answered keeps nothing", async () => {
  // MUTATION: the guard removed — the rung device shows the answered call as missed.
  await saveCallToHistory(callWith({ endReason: CallEndReason.ANSWERED_ELSEWHERE }), "bob");
  expect(recorded).toEqual([]);
});
