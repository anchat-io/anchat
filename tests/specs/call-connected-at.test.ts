/**
 * A reconnect resumes the call; it does not restart it.
 *
 * The recorded duration is `endedAt − connectedAt`. `connectedAt` was moved
 * forward on every RECONNECTING → connected, so a call of minutes with one
 * network blip near the end was saved as a few seconds, while the on-screen
 * timer, which runs continuously, showed the right value.
 *
 * Runs the REAL P2PCallHandler connection-state logic; the WebRTC manager and
 * the native bridges are fakes, because this suite runs under Node.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */

jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureMediaPermissions: async () => true,
}));
jest.mock("@/calling/native/CallKeepService", () => ({ getCallKeepService: () => ({}) }));
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { CallState } from "@/calling/types/CallTypes";

type StateHandler = (e: { peerId: string; state: string }) => void;

function setup() {
  const call: { state: CallState; connectedAt?: number } = { state: CallState.CONNECTING };
  const manager = {
    getSignaling: () => null,
    getCurrentCall: () => call,
    getUserId: () => "me",
    updateCallState: (s: CallState) => {
      call.state = s;
    },
    clearReconnectTimeout: () => undefined,
    clearIceRestartTimeout: () => undefined,
    endCallInternal: () => undefined,
    checkSignalingLiveness: () => undefined,
  };
  const handlers: Record<string, StateHandler> = {};
  const webrtc = {
    on: (event: string, cb: StateHandler) => {
      handlers[event] = cb;
    },
    resetIceRestartAttempts: () => undefined,
    applyVideoSenderPolicy: async () => undefined,
    canAttemptIceRestart: () => true,
    startQualityMonitoring: () => undefined,
  };

  const handler = new P2PCallHandler(manager as never);
  // The restart itself is WebRTC work with timers; what is under test is what
  // the handler records about the call around it.
  (handler as unknown as { attemptIceRestart: () => void }).attemptIceRestart = () => undefined;
  (handler as unknown as { setupWebRTCHandlers: (w: unknown) => void }).setupWebRTCHandlers(webrtc);

  const emit = (state: string) => handlers["connection:state_changed"]({ peerId: "peer", state });
  return { call, emit };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("P2P connectedAt", () => {
  it("is set when the call first connects", () => {
    const { call, emit } = setup();
    jest.spyOn(Date, "now").mockReturnValue(1_000);

    emit("connected");

    expect(call.state).toBe(CallState.CONNECTED);
    expect(call.connectedAt).toBe(1_000);
  });

  it("does NOT move when a reconnect completes", () => {
    const { call, emit } = setup();
    const now = jest.spyOn(Date, "now");

    now.mockReturnValue(1_000);
    emit("connected");

    // Four minutes in, the network blips.
    now.mockReturnValue(241_000);
    emit("disconnected");
    expect(call.state).toBe(CallState.RECONNECTING);

    now.mockReturnValue(245_000);
    emit("connected");

    // The call is connected again, and still started at 1_000: a hang-up now
    // records four minutes, not the four seconds since the reconnect.
    expect(call.state).toBe(CallState.CONNECTED);
    expect(call.connectedAt).toBe(1_000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => {});
  });
});
