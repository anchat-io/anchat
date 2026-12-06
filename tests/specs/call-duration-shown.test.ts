/**
 * The length a call shows is the length it records.
 *
 * A call of 10 minutes and 1 second shows 10:01 on screen, keeps 601 seconds in
 * its history and sends 601 to the server, which bills that. The
 * screen used to count from a start of its own — the moment its store saw
 * CONNECTED, a moment after the call's `connectedAt` that the recorded length
 * is measured from — and the ended screen kept the timer's last tick, up to a
 * second behind: the two disagreed by a second, as they had before.
 */
import { useCallStore } from "@/calling/state/callStore";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";
import { formatCallDuration } from "@/shared/formatters";

function call(overrides: Partial<Call> = {}): Call {
  return {
    callId: "call-1",
    conversationId: "conv-1",
    callType: CallType.AUDIO,
    direction: CallDirection.OUTGOING,
    state: CallState.CONNECTED,
    callerId: "me",
    calleeId: "them",
    isGroupCall: false,
    participants: new Map(),
    startedAt: 0,
    duration: 0,
    isLocalAudioMuted: false,
    isLocalVideoEnabled: false,
    ...overrides,
  } as Call;
}

afterEach(() => {
  useCallStore.getState().stopCallTimer();
  useCallStore.setState({ currentCall: null, callStartTime: null, callDuration: 0 });
  jest.useRealTimers();
});

it("the timer counts from the moment the call connected", () => {
  jest.useFakeTimers();
  jest.setSystemTime(1_000_000);
  // Connected 4.5 s before the store learns of it.
  useCallStore.getState().setCurrentCall(call({ connectedAt: 1_000_000 - 4_500 }));
  useCallStore.getState().setCallState("CONNECTED" as never);

  // MUTATION: a start of the timer's own (Date.now()) — it reads 0 here, and
  // the screen runs behind the length the call records.
  expect(useCallStore.getState().callStartTime).toBe(1_000_000 - 4_500);
  expect(useCallStore.getState().callDuration).toBe(4);
});

it("the ended screen shows the length the call recorded, 10:01 for 601 seconds", () => {
  jest.useFakeTimers();
  jest.setSystemTime(1_000_000);
  useCallStore.getState().setCurrentCall(call({ connectedAt: 1_000_000 }));
  useCallStore.getState().setCallState("CONNECTED" as never);
  jest.advanceTimersByTime(600_001); // the tick for 600 lands a millisecond after it
  // MUTATION: the tick not rescheduling itself — the screen freezes at 0:01.
  expect(useCallStore.getState().callDuration).toBe(600);

  // The call ended at 601.9 s: CallManager records floor → 601.
  useCallStore.getState().settleCallDuration(601);
  useCallStore.getState().setCallState("ENDED" as never);

  // MUTATION: the ended screen keeping the last tick — 10:00 shown, 10:01 kept.
  expect(formatCallDuration(useCallStore.getState().callDuration)).toBe("10:01");
});

it("the call's end sets the ended screen from the recorded length", () => {
  const src = require("node:fs").readFileSync(
    require("node:path").join(
      __dirname,
      "..",
      "..",
      "src",
      "calling",
      "components",
      "GlobalCallOverlay.tsx",
    ),
    "utf8",
  ) as string;
  // MUTATION: the overlay not settling the screen on call:ended — it keeps the
  // timer's last tick.
  expect(src).toMatch(/settleCallDuration\(call\.connectedAt \? \(call\.duration \?\? 0\) : 0\)/);
});

it("each tick lands just after a whole second of the call, however late timers fire", () => {
  // React Native fires a timer at the first frame after its target and
  // reschedules from there: a 1 s interval drifts later every tick.
  const { msToNextWholeSecond } = require("@/calling/state/callStore") as {
    msToNextWholeSecond: (startedAt: number, now: number) => number;
  };
  const start = 1_000_000;
  let now = start;
  let shown = 0;
  for (let i = 0; i < 601; i++) {
    now += msToNextWholeSecond(start, now) + 16; // a frame late, every time
    shown = Math.floor((now - start) / 1000);
  }
  // MUTATION: a fixed 1000 ms step — after 601 late ticks the screen is 9.6 s
  // behind the call.
  expect(shown).toBe(601);
  expect(now - start).toBeLessThan(602_000);
});
