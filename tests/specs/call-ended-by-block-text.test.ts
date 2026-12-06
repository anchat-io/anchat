/**
 * What a call ended by a block is called on screen, in the history and by the
 * audio (a calls-only block too): its own reasons,
 * never a generic error — and never a decline or a missed call.
 */
import { CallEndReason } from "@/calling/types/CallTypes";
import { callEndedText } from "@/calling/callEndedText";
import { deriveDesiredAudio } from "@/calling/audio/audioReconcile";
import { deriveStatus } from "@/calling/services/CallHistoryService";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/features/subscription", () => ({ getNftCollectionColor: () => null }));
jest.mock("@react-native-async-storage/async-storage", () => ({}));

describe("the toast", () => {
  it("tells the blocker their own act, and the person blocked only that it ended", () => {
    expect(callEndedText(false, CallEndReason.BLOCKED_BY_YOU)).toBe(
      "Call ended: you blocked this person",
    );
    expect(callEndedText(false, CallEndReason.BLOCKED_BY_THEM)).toBe("Call Ended");
    // A calls-only block says what was blocked; the person blocked never reads it.
    expect(callEndedText(false, CallEndReason.CALLS_BLOCKED_BY_YOU)).toBe(
      "Call ended: you blocked calls from this person",
    );
    expect(callEndedText(false, CallEndReason.REMOTE_HANGUP)).toBe("Call Ended");
  });

  it("a Space is left, whatever the reason", () => {
    expect(callEndedText(true, CallEndReason.BLOCKED_BY_YOU)).toBe("Left Space");
    expect(callEndedText(true, CallEndReason.CALLS_BLOCKED_BY_YOU)).toBe("Left Space");
  });
});

describe("the history status", () => {
  const call = (endReason: CallEndReason, connectedAt: number | null) =>
    ({ endReason, connectedAt }) as unknown as Call;

  it("a call that never connected is FAILED: not declined, not missed", () => {
    expect(deriveStatus(call(CallEndReason.BLOCKED_BY_YOU, null))).toBe("FAILED");
    expect(deriveStatus(call(CallEndReason.BLOCKED_BY_THEM, null))).toBe("FAILED");
    expect(deriveStatus(call(CallEndReason.CALLS_BLOCKED_BY_YOU, null))).toBe("FAILED");
  });

  it("a call that connected is COMPLETED — the status the server records", () => {
    expect(deriveStatus(call(CallEndReason.BLOCKED_BY_YOU, 1))).toBe("COMPLETED");
    expect(deriveStatus(call(CallEndReason.BLOCKED_BY_THEM, 1))).toBe("COMPLETED");
    expect(deriveStatus(call(CallEndReason.CALLS_BLOCKED_BY_YOU, 1))).toBe("COMPLETED");
  });
});

describe("the tone", () => {
  const ended = (endReason: CallEndReason) =>
    deriveDesiredAudio({
      state: CallState.ENDED,
      direction: CallDirection.OUTGOING,
      callType: CallType.AUDIO,
      isGroupCall: false,
      endReason,
      wasConnected: false,
    } as never).feedbackTone;

  it("the caller hears the call was ended on them, as for a decline; their own block is silent", () => {
    expect(ended(CallEndReason.BLOCKED_BY_THEM)).toBe("ended");
    expect(ended(CallEndReason.BLOCKED_BY_YOU)).toBe("none");
    expect(ended(CallEndReason.CALLS_BLOCKED_BY_YOU)).toBe("none");
  });
});
