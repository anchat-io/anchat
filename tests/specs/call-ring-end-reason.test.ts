/**
 * A ring ended from outside this device is kept as what happened, never as this user's hang-up
 * (the Pixel).
 *
 * A call rang on two phones of one account and was answered on the other one. The Pixel's ring
 * was ended by the ring's end push; the native surface's "call ended" reached the overlay with no
 * reason, the overlay hung up (LOCAL_HANGUP), and a call that was never answered here and never
 * hung up here was kept as MISSED, with a missed-call notice that stayed until the Calls tab was
 * opened.
 *
 * The ring's end comes under one of two seals:
 *  - the account's own ring key: only another device of the account that answered sends it —
 *    answered elsewhere, nothing kept here;
 *  - the caller's: one seal for a cancel, for "taken" and for "declined elsewhere" — the ring
 *    stops at once, and it is kept as missed unless the account's word (`call.ring-word`) comes
 *    within the window: answered takes the row back, declined keeps it as a decline.
 *
 * Runs the REAL CallManager and the REAL history writer; native bridges, the composition root,
 * the local record and the notice are fakes. The fake root is swappable: an account switch puts
 * the NEXT account's stack in its place, and nothing of the ring may land there.
 */

interface MockRow {
  stack: string;
  callId: string;
  status: string;
  seen: boolean;
}
const mockRecorded: MockRow[] = [];
const mockNoticed: string[] = [];
const mockLateNoticed: string[] = [];
const mockDismissed: string[] = [];
const mockTakenBack: { stack: string; callId: string }[] = [];
const mockDeclinedBack: { stack: string; callId: string }[] = [];
const mockHeld: Promise<void>[] = [];
const mockBackgroundHeld: string[] = [];
const mockRingWordPulls: string[] = [];

function mockStack(name: string) {
  const stack = {
    name,
    closing: false,
    db: { runInTransaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) },
    callHistoryRepo: {
      isUnseenMissed: async (callId: string) =>
        mockRecorded.some(r => r.stack === name && r.callId === callId && !r.seen),
      deleteUnseenMissed: async (callId: string) => {
        mockTakenBack.push({ stack: name, callId });
        const at = mockRecorded.findIndex(r => r.stack === name && r.callId === callId);
        if (at >= 0) mockRecorded.splice(at, 1);
        return at >= 0;
      },
      declineUnseenMissed: async (callId: string) => {
        mockDeclinedBack.push({ stack: name, callId });
        const row = mockRecorded.find(
          r => r.stack === name && r.callId === callId && r.status === "MISSED" && !r.seen,
        );
        if (row) Object.assign(row, { status: "DECLINED", seen: true });
        return row !== undefined;
      },
    },
    conversationRepo: {},
    mailboxNotifications: {
      pullForRingWord: () => void mockRingWordPulls.push(name),
    },
    noticeLateMissedCall: async ({ callId }: { callId: string }) => {
      mockLateNoticed.push(callId);
    },
    holdMissedNotice: (work: (gone: () => boolean) => Promise<void>) => {
      const job = work(() => stack.closing);
      mockHeld.push(job);
      return job;
    },
  };
  return stack;
}
let mockInfra = mockStack("A");

jest.mock("@/core/use-cases/calls", () => ({
  // Kept by the stack it was written into: an account switch must never move a row.
  recordCallLocal: async (input: { callId: string; status: string; seenAt: string | null }) => {
    mockRecorded.push({
      stack: mockInfra.name,
      callId: input.callId,
      status: input.status,
      seen: input.seenAt !== null,
    });
    // As the real one: owed only for a MISSED row written unseen.
    return { noticeOwed: input.status === "MISSED" && input.seenAt === null };
  },
  hideCall: async () => undefined,
}));
jest.mock("@/calling/missedCallNotice", () => ({
  noticeMissedCallUnlessSeen: async ({ callId }: { callId: string }) => {
    mockNoticed.push(callId);
  },
  dismissMissedCallNotices: async (ids?: ReadonlySet<string>) => {
    mockDismissed.push(...(ids ?? []));
    return ids?.size ?? 0;
  },
}));
jest.mock("@/calling/endBackgroundTime", () => ({
  holdBackgroundTimeUntil: (name: string) => {
    mockBackgroundHeld.push(name);
  },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra,
  tryGetLocalFirstInfra: () => mockInfra,
  subscribeInfraChange: () => () => undefined,
}));
jest.mock("@/features/subscription", () => ({ getNftCollectionColor: () => undefined }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: {},
}));

import { CallManager } from "@/calling/managers/CallManager";
import { RING_END_WORD_MS } from "@/calling/managers/constants";
import { saveCallToHistory } from "@/calling/services/CallHistoryService";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
  type CallInvitePayload,
} from "@/calling/types/CallTypes";

function setup(state: CallState = CallState.RINGING) {
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: async () => ({}) }) as never,
    hasInfra: () => true,
  } as never);
  const signaling = {
    hasCallContext: () => true,
    sendEnd: jest.fn(async () => undefined),
    sendReject: jest.fn(async () => undefined),
    sendParticipantLeave: jest.fn(async () => undefined),
    clearPeer: jest.fn(),
    cleanup: jest.fn(),
    selfDeviceId: async () => "pixel",
  };
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  const call: Call = manager.createCallObject({
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.AUDIO,
    direction: CallDirection.INCOMING,
    callerId: "bob",
    calleeId: "me",
    isGroupCall: false,
  });
  call.state = state;
  if (state !== CallState.RINGING) call.connectedAt = Date.now();
  manager.setCurrentCall(call);
  const ended = jest.fn();
  // What the overlay does on call:ended: read the ring end's word, keep the call at once.
  let saved: Promise<void> = Promise.resolve();
  manager.on("call:ended", ({ call: c }: { call: Call }) => {
    saved = saveCallToHistory(c, "me", { ringEndWord: manager.ringEndWord(c.callId) });
  });
  manager.on("call:ended", ended);
  /** The row's write (at once), then the held notice's wait run out. */
  const kept = async () => {
    await saved;
    await jest.advanceTimersByTimeAsync(RING_END_WORD_MS);
    await Promise.all(mockHeld);
  };
  return { manager, signaling, call, ended, kept, written: () => saved };
}

const reasonOf = (ended: jest.Mock) => (ended.mock.calls[0]?.[0] as { reason: string }).reason;
const rowsOf = (stack: string) => mockRecorded.filter(r => r.stack === stack);

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(() => {
  jest.useFakeTimers();
  mockInfra = mockStack("A");
  for (const list of [
    mockRecorded,
    mockNoticed,
    mockLateNoticed,
    mockDismissed,
    mockTakenBack,
    mockDeclinedBack,
    mockHeld,
    mockBackgroundHeld,
    mockRingWordPulls,
  ] as unknown[][])
    list.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
});

describe("a ring's end under the account's own seal (another device of it answered)", () => {
  it("ends the ring as answered elsewhere: no history row, no notice, nothing to the caller", async () => {
    const t = setup();

    await t.manager.ringEndedFromPush("c1", true);
    await t.kept();

    // MUTATION: ended with endCall() — LOCAL_HANGUP, kept as missed, the caller told.
    expect(reasonOf(t.ended)).toBe(CallEndReason.ANSWERED_ELSEWHERE);
    expect(mockRecorded).toEqual([]);
    expect(mockNoticed).toEqual([]);
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
  });
});

describe("a ring's end under the caller's seal", () => {
  it("a cancel: the ring stops and is kept as missed at once; its notice follows the window", async () => {
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    // Stopped now, not after the window.
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(t.manager.getCurrentCall()).toBeNull();
    await t.written();
    // The row is in before any wait (a locked phone is suspended at any moment after), and the
    // OS's time is held on the notice's wait.
    // MUTATION: the row written after the word's wait — a suspended app loses the missed call.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "MISSED", seen: false }]);
    expect(mockNoticed).toEqual([]);
    expect(mockBackgroundHeld).toContain("missed-call-notice");
    await t.kept();

    expect(reasonOf(t.ended)).not.toBe(CallEndReason.LOCAL_HANGUP);
    expect(rowsOf("A")).toHaveLength(1);
    expect(mockNoticed).toEqual(["c1"]);
    // MUTATION: the end frames sent — a ring this device never answered tells the caller.
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
  });

  it("the wait for the account's word pulls the mailbox at once, once", async () => {
    // The word rides a quiet wake, which iOS may hold back past the window.
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);

    // MUTATION: no pull — on a throttled iPhone the word lands after the window, and a call
    //   declined on the other phone posts a missed-call notice here.
    expect(mockRingWordPulls).toEqual(["A"]);
    await t.kept();
    expect(mockRingWordPulls).toEqual(["A"]);
  });

  it("a word that came first waits for nothing, and pulls nothing", async () => {
    const t = setup();

    t.manager.noteOwnWord("c1", "declined");
    await t.manager.ringEndedFromPush("c1", false);

    expect(mockRingWordPulls).toEqual([]);
  });

  it("the account's word that it was answered, inside the window, takes the row back unnoticed", async () => {
    // The order on the Pixel: the caller's end first, the sibling's own seal a moment later.
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    await t.written();
    await jest.advanceTimersByTimeAsync(RING_END_WORD_MS / 2);
    await t.manager.ringEndedFromPush("c1", true);
    await Promise.all(mockHeld);

    // MUTATION: the word not read once the call is gone — kept as missed, with its notice.
    expect(mockTakenBack).toEqual([{ stack: "A", callId: "c1" }]);
    expect(mockRecorded).toEqual([]);
    expect(mockNoticed).toEqual([]);
    expect(mockDismissed).toEqual(["c1"]);
  });

  it("the word over the live channel (the caller's or the sibling's call.taken) counts too", async () => {
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    t.manager.noteTakenElsewhere("c1");
    await t.kept();

    expect(mockRecorded).toEqual([]);
    expect(mockNoticed).toEqual([]);
  });

  it("a word later than the window takes back the row and the notice already posted", async () => {
    // The own `call.taken` is best effort: it can come after the window.
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    await t.kept();
    expect(mockNoticed).toEqual(["c1"]);
    expect(rowsOf("A")).toHaveLength(1);

    t.manager.noteTakenElsewhere("c1");
    await jest.advanceTimersByTimeAsync(0);

    // MUTATION: nothing after settlement — the missed row and its notice stay.
    expect(mockTakenBack).toEqual([{ stack: "A", callId: "c1" }]);
    expect(mockRecorded).toEqual([]);
    expect(mockDismissed).toEqual(["c1"]);
  });

  it("the word that came first ends it as answered elsewhere at once", async () => {
    const t = setup();

    t.manager.noteTakenElsewhere("c1");
    await t.manager.ringEndedFromPush("c1", false);
    await t.kept();

    expect(reasonOf(t.ended)).toBe(CallEndReason.ANSWERED_ELSEWHERE);
    expect(mockRecorded).toEqual([]);
  });

  it("does not end a call this device has answered", async () => {
    // A sibling's word racing this device's answer.
    const t = setup(CallState.CONNECTING);

    await t.manager.ringEndedFromPush("c1", false);

    expect(t.ended).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()?.callId).toBe("c1");
  });

  it("leaves no waiting entry behind once its window passed, whoever reads it", async () => {
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    await jest.advanceTimersByTimeAsync(RING_END_WORD_MS);

    // MUTATION: kept until a reader takes it — an end with no listener leaks it forever.
    expect(t.manager.ringEndWord("c1")).toBeNull();
  });

  it("an account switch inside the window: the row stays where it was written, nothing lands in the next account", async () => {
    const t = setup();
    const first = mockInfra;

    await t.manager.ringEndedFromPush("c1", false);
    await t.written();
    // Sign-out: the stack closes, the manager resets, the next account's stack comes.
    first.closing = true;
    t.manager.cleanup();
    mockInfra = mockStack("B");
    // Its word, late, reaches the next account's manager state as nothing.
    t.manager.noteTakenElsewhere("c1");
    await t.kept();

    // MUTATION: the write after the wait, against whatever stack runs then — the row lands in B.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "MISSED", seen: false }]);
    expect(rowsOf("B")).toEqual([]);
    expect(mockTakenBack.filter(r => r.stack === "B")).toEqual([]);
  });
});

describe("declined on another device of the account", () => {
  // Declined on the Pixel, the iPhone's ring stopped at the caller's end and
  // was kept as missed, with a notice. The Pixel's `call.ring-word` now says what happened.

  it("the word before the caller's end: the ring ends as declined elsewhere, kept seen, nothing to the caller", async () => {
    const t = setup();

    await t.manager.ownWordArrived("c1", "declined");
    await t.manager.ringEndedFromPush("c1", false);
    await t.kept();

    // MUTATION: CANCELLED — a call declined on the other phone is kept here as missed.
    expect(reasonOf(t.ended)).toBe(CallEndReason.DECLINED_ELSEWHERE);
    expect(t.ended).toHaveBeenCalledTimes(1);
    // MUTATION: written unseen — a call turned down on the other phone is badged here.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "DECLINED", seen: true }]);
    expect(mockNoticed).toEqual([]);
    // MUTATION: the end frames sent — the caller hears a second decline, or a hang-up, from here.
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(t.signaling.sendReject).not.toHaveBeenCalled();
  });

  it("the word held before the caller's end (no ring live to end) still decides it", async () => {
    const t = setup();

    t.manager.noteOwnWord("c1", "declined");
    await t.manager.ringEndedFromPush("c1", false);
    await t.kept();

    expect(reasonOf(t.ended)).toBe(CallEndReason.DECLINED_ELSEWHERE);
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "DECLINED", seen: true }]);
    expect(mockNoticed).toEqual([]);
  });

  it("the word after the caller's end, inside the window: kept as the decline, no notice", async () => {
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    await t.written();
    await jest.advanceTimersByTimeAsync(RING_END_WORD_MS / 2);
    await t.manager.ownWordArrived("c1", "declined");
    await Promise.all(mockHeld);

    // MUTATION: the decline read as "answered" — the row is taken back and the decline lost.
    expect(mockDeclinedBack).toEqual([{ stack: "A", callId: "c1" }]);
    expect(mockTakenBack).toEqual([]);
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "DECLINED", seen: true }]);
    expect(mockNoticed).toEqual([]);
    expect(mockDismissed).toEqual(["c1"]);
  });

  it("a word later than the window keeps the row as the decline and takes the notice down", async () => {
    const t = setup();

    await t.manager.ringEndedFromPush("c1", false);
    await t.kept();
    expect(mockNoticed).toEqual(["c1"]);

    await t.manager.ownWordArrived("c1", "declined");
    await jest.advanceTimersByTimeAsync(0);

    // MUTATION: nothing after settlement — the missed row and its notice stay.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "DECLINED", seen: true }]);
    expect(mockDismissed).toEqual(["c1"]);
  });

  it("the caller's end over a live session waits for the word as its push does", async () => {
    const t = setup();

    await t.manager.ringEndedByCaller("c1");
    await t.written();
    t.manager.noteOwnWord("c1", "declined");
    await Promise.all(mockHeld);

    // MUTATION: CANCELLED at once with its notice — the socket's cancel skips the word.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "DECLINED", seen: true }]);
    expect(mockNoticed).toEqual([]);
  });

  it("a ring over before it was seated is not kept when the decline came first", async () => {
    const t = setup();
    t.manager.markCallIdCancelled("c2");
    t.manager.noteOwnWord("c2", "declined");

    await t.manager.processIncomingInvite({
      callId: "c2",
      conversationId: "dm-1",
      callerId: "bob",
      callType: CallType.AUDIO,
      isGroupCall: false,
      timestamp: Date.now(),
    });
    await jest.advanceTimersByTimeAsync(0);

    // MUTATION: the word not read — a call declined on the other phone is kept here as missed.
    expect(mockRecorded).toEqual([]);
  });

  it("does not end a call this device has answered", async () => {
    // A sibling's decline racing this device's answer: the answer here stands.
    const t = setup(CallState.CONNECTING);

    await t.manager.ownWordArrived("c1", "declined");

    expect(t.ended).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()?.callId).toBe("c1");
  });

  it("an answer elsewhere still ends it as answered elsewhere, and wins over a decline", async () => {
    const t = setup();

    t.manager.noteOwnWord("c1", "declined");
    await t.manager.ownWordArrived("c1", "answered");
    await t.kept();

    // MUTATION: the decline read first — a call answered on another device is kept as declined.
    expect(reasonOf(t.ended)).toBe(CallEndReason.ANSWERED_ELSEWHERE);
    expect(mockRecorded).toEqual([]);
    expect(mockNoticed).toEqual([]);
  });

  it("a caller's cancel with no word is still a missed call with its notice", async () => {
    const t = setup();

    await t.manager.ringEndedByCaller("c1");
    await t.kept();

    expect(reasonOf(t.ended)).toBe(CallEndReason.CANCELLED);
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "MISSED", seen: false }]);
    expect(mockNoticed).toEqual(["c1"]);
  });
});

describe("one reading of the id a sibling's word names", () => {
  // A ring whose native id is not the call's own (a mesh ring: its origin call's id).
  function meshRing() {
    const t = setup();
    t.call.mesh = { originCallId: "o1", ringConversationId: null, ringId: null };
    return t;
  }

  for (const id of ["c1", "o1"]) {
    it(`an answer naming ${id} ends the ring`, async () => {
      const t = meshRing();
      await t.manager.answeredElsewhere(id, null);
      // MUTATION: `call.callId` alone — a word naming the ring's native id leaves it sounding here.
      expect(reasonOf(t.ended)).toBe(CallEndReason.ANSWERED_ELSEWHERE);
    });

    it(`a decline naming ${id} ends the ring`, async () => {
      const t = meshRing();
      await t.manager.declinedElsewhere(id);
      // MUTATION: `nativeCallIdOf` alone — a decline naming the call's own id leaves it sounding.
      expect(reasonOf(t.ended)).toBe(CallEndReason.DECLINED_ELSEWHERE);
    });
  }
});

describe("a ring over before it was seated", () => {
  const invite = (): CallInvitePayload => ({
    callId: "c2",
    conversationId: "dm-1",
    callerId: "bob",
    callType: CallType.AUDIO,
    isGroupCall: false,
    timestamp: Date.now(),
  });

  it("is kept as missed when the caller cancelled it", async () => {
    const t = setup();
    t.manager.markCallIdCancelled("c2");

    const out = await t.manager.processIncomingInvite(invite());
    await jest.advanceTimersByTimeAsync(0);

    expect(out).toMatchObject({ dropped: true });
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c2", status: "MISSED", seen: false }]);
  });

  it("is not kept when the account's word that another device answered came before it", async () => {
    // The own `call.taken` over the WebSocket or the mailbox, ahead of the invite.
    const t = setup();
    t.manager.markCallIdCancelled("c2");
    t.manager.noteTakenElsewhere("c2");

    const out = await t.manager.processIncomingInvite(invite());
    await jest.advanceTimersByTimeAsync(0);

    expect(out).toMatchObject({ dropped: true });
    // MUTATION: the word not read — a call answered on the other phone is kept here as missed.
    expect(mockRecorded).toEqual([]);
    expect(mockLateNoticed).toEqual([]);
  });

  it("is taken back when that word comes after it was kept", async () => {
    const t = setup();
    t.manager.markCallIdCancelled("c2");
    await t.manager.processIncomingInvite(invite());
    await jest.advanceTimersByTimeAsync(0);
    expect(rowsOf("A")).toHaveLength(1);

    t.manager.noteTakenElsewhere("c2");
    await jest.advanceTimersByTimeAsync(0);

    expect(mockRecorded).toEqual([]);
    expect(mockDismissed).toEqual(["c2"]);
  });
});

describe("a native end that says nothing of who ended it", () => {
  it("of a ring never answered here is not this user's hang-up", async () => {
    const t = setup();

    await t.manager.endedOnNativeSurface("c1");
    await t.kept();

    // MUTATION: endCall() — LOCAL_HANGUP for a call nobody hung up here.
    expect(reasonOf(t.ended)).not.toBe(CallEndReason.LOCAL_HANGUP);
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(rowsOf("A")[0]).toMatchObject({ status: "MISSED", seen: false });
  });

  it("of a ring answered on CallKit whose accept is still under way is the user's hang-up", async () => {
    // Answer, then End, while acceptCall still awaits: the call is still RINGING here.
    const t = setup();
    (t.manager as unknown as { accepting: unknown }).accepting = {
      callId: "c1",
      promise: new Promise<void>(() => undefined),
    };

    await t.manager.endedOnNativeSurface("c1");
    await t.kept();

    // MUTATION: the accept in flight not read — CANCELLED, nothing sent, the caller rings out.
    expect(reasonOf(t.ended)).toBe(CallEndReason.LOCAL_HANGUP);
    expect(t.signaling.sendEnd).toHaveBeenCalled();
    expect(t.manager.ringEndWord("c1")).toBeNull();
    // The user's own act, seen here: kept, but seen — no notice, no red dot.
    // MUTATION: written unseen — the user's own hang-up comes back as a missed-call notice.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "MISSED", seen: true }]);
    expect(mockNoticed).toEqual([]);
  });

  it("a ring this user hung up here is kept seen, while a caller's cancel stays unseen and noticed", async () => {
    const hungUp = setup();
    await hungUp.manager.endCall();
    await hungUp.kept();
    expect(reasonOf(hungUp.ended)).toBe(CallEndReason.LOCAL_HANGUP);
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "MISSED", seen: true }]);
    expect(mockNoticed).toEqual([]);

    mockRecorded.length = 0;
    const cancelled = setup();
    await cancelled.manager.ringEndedFromPush("c1", false);
    await cancelled.kept();
    // MUTATION: seen for every unanswered end — a real missed call loses its notice.
    expect(rowsOf("A")).toEqual([{ stack: "A", callId: "c1", status: "MISSED", seen: false }]);
    expect(mockNoticed).toEqual(["c1"]);
  });

  it("of a call answered here is the user's hang-up", async () => {
    const t = setup(CallState.CONNECTED);

    await t.manager.endedOnNativeSurface("c1");

    expect(reasonOf(t.ended)).toBe(CallEndReason.LOCAL_HANGUP);
  });

  it("of another call ends nothing", async () => {
    const t = setup();

    await t.manager.endedOnNativeSurface("c-other");

    expect(t.ended).not.toHaveBeenCalled();
  });
});
