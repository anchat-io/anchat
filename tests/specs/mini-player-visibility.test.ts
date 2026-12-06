/**
 * When the mini player is on screen.
 *
 * The mini player is the ONLY way back to a live call that is not on the call
 * screen, and the only way to hang it up from there. It used to render on
 * `isMinimized` — a flag raised by the minimise button and (later) the hardware
 * back handler. Every other way of leaving the call screen left the flag false,
 * so the surface that exists to rescue the call never appeared: a live call with
 * no UI, unreachable, only endable by force-killing the app. Each report was
 * closed by teaching one more exit to raise the flag, which is a list that can
 * only ever be one exit short.
 *
 * It now derives from what is actually true — a live call whose surface is not
 * mounted — so an exit nobody has thought of yet is already covered. These cases
 * are the ones that made the old gate wrong, plus the one that would make a
 * naive "live and not mounted" rule wrong in the other direction.
 */
import {
  useCallStore,
  selectShouldShowMiniPlayer,
  selectCallSurfaceCoversApp,
  type CallStore,
} from "@/calling/state/callStore";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

function call(overrides: Partial<Call> = {}): Call {
  return {
    callId: "call-1",
    conversationId: "conv-1",
    callType: CallType.AUDIO,
    direction: CallDirection.OUTGOING,
    state: CallState.CALLING,
    callerId: "me",
    calleeId: "them",
    isGroupCall: false,
    participants: new Map(),
    startedAt: 0,
    duration: 0,
    isLocalAudioMuted: false,
    isLocalVideoEnabled: false,
    isSpeakerEnabled: false,
    networkQuality: 5,
    ...overrides,
  };
}

const shown = () => selectShouldShowMiniPlayer(useCallStore.getState() as CallStore);

beforeEach(() => {
  useCallStore.getState().resetCallState();
});

describe("mini player visibility", () => {
  it("stays hidden while an outgoing call is being set up", () => {
    // The call goes CALLING BEFORE the route is pushed — initiateCall is awaited
    // first (UserProfileScreen.handleCall), and media acquisition inside it takes
    // hundreds of milliseconds. So "live and not mounted" is briefly true on the
    // way IN, and a rule that looked only at that would slide the mini player in
    // over the profile screen every time the user places a call.
    useCallStore.getState().setCurrentCall(call());
    useCallStore.getState().setCallState(CallState.CALLING);
    expect(shown()).toBe(false);

    useCallStore.getState().setCallSurfaceMounted(true);
    expect(shown()).toBe(false);
  });

  it("appears when a live call's surface goes away — however it went away", () => {
    useCallStore.getState().setCurrentCall(call({ state: CallState.CONNECTED }));
    useCallStore.getState().setCallState(CallState.CONNECTED);
    useCallStore.getState().setCallSurfaceMounted(true);
    expect(shown()).toBe(false);

    // The route unmounting is the whole signal. This covers the minimise button,
    // the hardware back press, a task swipe that drops the navigation state and
    // anything else that takes the screen away — none of them are distinguished
    // here, which is exactly the point.
    useCallStore.getState().setCallSurfaceMounted(false);
    expect(shown()).toBe(true);
  });

  it("does not depend on the minimise flag in either direction", () => {
    useCallStore.getState().setCurrentCall(call({ state: CallState.CONNECTED }));
    useCallStore.getState().setCallState(CallState.CONNECTED);
    useCallStore.getState().setCallSurfaceMounted(true);

    // Raising the flag while the screen is still up must not paint a mini player
    // over the call screen itself.
    useCallStore.getState().setMinimized(true);
    expect(shown()).toBe(false);

    // And losing the screen must show it even though nothing raised the flag —
    // the bug, stated directly.
    useCallStore.getState().setMinimized(false);
    useCallStore.getState().setCallSurfaceMounted(false);
    expect(shown()).toBe(true);
  });

  it("hides again when the user expands the call back to full screen", () => {
    useCallStore.getState().setCurrentCall(call({ state: CallState.CONNECTED }));
    useCallStore.getState().setCallState(CallState.CONNECTED);
    useCallStore.getState().setCallSurfaceMounted(true);
    useCallStore.getState().setCallSurfaceMounted(false);
    expect(shown()).toBe(true);

    useCallStore.getState().setCallSurfaceMounted(true);
    expect(shown()).toBe(false);
  });

  it("never appears for an incoming call that is still ringing", () => {
    // GlobalCallOverlay renders its own ring modal for an incoming call. A mini
    // player there would compete with it for the same call, so RINGING is
    // excluded even though no surface is mounted.
    useCallStore
      .getState()
      .setCurrentCall(call({ direction: CallDirection.INCOMING, state: CallState.RINGING }));
    useCallStore.getState().setCallState(CallState.RINGING);
    expect(shown()).toBe(false);
  });

  it("goes away with the call, and does not carry over to the next one", () => {
    useCallStore.getState().setCurrentCall(call({ state: CallState.CONNECTED }));
    useCallStore.getState().setCallState(CallState.CONNECTED);
    useCallStore.getState().setCallSurfaceMounted(true);
    useCallStore.getState().setCallSurfaceMounted(false);
    expect(shown()).toBe(true);

    useCallStore.getState().setCallState(CallState.ENDED);
    expect(shown()).toBe(false);

    // A reset must clear the "has been shown" memory too, or the NEXT call would
    // inherit it and flash a mini player during its setup — the first case above,
    // reintroduced one call later.
    useCallStore.getState().resetCallState();
    useCallStore.getState().setCurrentCall(call({ callId: "call-2" }));
    useCallStore.getState().setCallState(CallState.CALLING);
    expect(shown()).toBe(false);
  });
});

/**
 * The app lock stays under a live call only while the call's own surface covers
 * the app — decided by the same fact as the mini player. Seen on an Android
 * phone: a task swipe during a call dropped the call route, the mini player
 * came up over the app, `isMinimized` was still false, and the lock kept hiding
 * under a call screen that was not there — the app open and unlocked for the
 * rest of the call.
 */
describe("whether the call covers the app, for the app lock", () => {
  const covers = (os = "android") =>
    selectCallSurfaceCoversApp(useCallStore.getState() as CallStore, os);
  const connected = () => {
    useCallStore.getState().setCurrentCall(call({ state: CallState.CONNECTED }));
    useCallStore.getState().setCallState(CallState.CONNECTED);
  };

  it("covers while the call screen is up", () => {
    connected();
    useCallStore.getState().setCallSurfaceMounted(true);
    expect(covers()).toBe(true);
  });

  it("does not cover once the call screen is gone without the minimise flag — the task swipe", () => {
    connected();
    useCallStore.getState().setCallSurfaceMounted(true);
    useCallStore.getState().setCallSurfaceMounted(false);
    expect(useCallStore.getState().isMinimized).toBe(false);
    expect(covers()).toBe(false);
  });

  it("does not cover when minimised, even before the screen has gone", () => {
    connected();
    useCallStore.getState().setCallSurfaceMounted(true);
    useCallStore.getState().setMinimized(true);
    expect(covers()).toBe(false);
  });

  it("covers an incoming call's ring on Android, where the app draws the ring itself", () => {
    useCallStore
      .getState()
      .setCurrentCall(call({ direction: CallDirection.INCOMING, state: CallState.RINGING }));
    useCallStore.getState().setCallState(CallState.RINGING);
    expect(covers("android")).toBe(true);
  });

  it("does not cover a ring on iOS — CallKit's banner leaves the app in view", () => {
    // Otherwise anyone who can call this account takes the app lock down for as
    // long as it rings.
    useCallStore
      .getState()
      .setCurrentCall(call({ direction: CallDirection.INCOMING, state: CallState.RINGING }));
    useCallStore.getState().setCallState(CallState.RINGING);
    expect(covers("ios")).toBe(false);
  });

  it("covers on iOS once the answered call's screen is up", () => {
    connected();
    useCallStore.getState().setCallSurfaceMounted(true);
    expect(covers("ios")).toBe(true);
  });

  it("covers nothing with no call", () => {
    expect(covers()).toBe(false);
  });
});
