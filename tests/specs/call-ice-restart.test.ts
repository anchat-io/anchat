/**
 * A call recovers from a network change instead of sitting in "reconnecting".
 *
 * An ICE restart is needed exactly when the network changed, and the same
 * change kills the signaling socket the restart offer goes out on. That offer
 * was rejected when the socket was replaced and never sent again, so the peer
 * never saw it and the call waited out its reconnect timeout on a network that
 * had come back seconds in. And restarts asked for by poor quality spent the
 * restart budget without ever giving it back, so the first real drop after
 * three of them found none left and ended the call.
 *
 * Runs the REAL P2PCallHandler; the WebRTC manager and native bridges are
 * fakes, because this suite runs under Node.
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
import { CallDirection, CallState } from "@/calling/types/CallTypes";
import { RpcError } from "@/infrastructure/sync/types";

const OFFER = { type: "offer", sdp: "v=0\r\na=ice-ufrag:r1\r\n" } as const;
/** The same restart, after react-native-webrtc added a late candidate to it. */
const OFFER_LATER = { type: "offer", sdp: "v=0\r\na=ice-ufrag:r1\r\na=candidate:late\r\n" };

type Handler = (e: { peerId: string; state?: string }) => void;

function setup() {
  const call = { callId: "c1", conversationId: "dm-1", state: CallState.CONNECTED };
  const pc = {
    signalingState: "have-local-offer",
    localDescription: { ...OFFER } as { type: string; sdp: string },
  };
  const webrtc = {
    handlers: {} as Record<string, Handler>,
    on(event: string, cb: Handler) {
      this.handlers[event] = cb;
    },
    getPeerConnection: () => pc,
    attemptIceRestart: jest.fn(async () => OFFER),
    resetIceRestartAttempts: () => undefined,
    applyVideoSenderPolicy: async () => undefined,
    canAttemptIceRestart: (_p: string, _reason?: string) => true,
    startQualityMonitoring: () => undefined,
  };
  const sendOffer = jest.fn<Promise<void>, unknown[]>(async () => undefined);
  let current: typeof call | null = call;
  const manager = {
    getCurrentCall: () => current,
    isLive: (c: unknown) => c === current,
    getWebRTCManager: () => webrtc,
    getSignaling: () => ({ sendOffer }),
    getUserId: () => "me",
    updateCallState: (s: CallState) => {
      call.state = s;
    },
    clearIceRestartTimeout: () => undefined,
    setIceRestartTimeout: () => undefined,
    clearReconnectTimeout: () => undefined,
    startReconnectTimeout: jest.fn(),
    endCallInternal: () => undefined,
    checkSignalingLiveness: jest.fn(),
    waitForSignalingConnected: jest.fn(async (): Promise<void> => undefined),
    extendConnectTimeoutForRestart: jest.fn(),
  };
  const handler = new P2PCallHandler(manager as never);
  const send = (
    handler as unknown as {
      sendRestartOffer: (c: unknown, p: string, o: unknown) => Promise<void>;
    }
  ).sendRestartOffer.bind(handler);
  return {
    call,
    pc,
    webrtc,
    manager,
    handler,
    sendOffer,
    send: () => send(call, "peer", OFFER),
    end: () => {
      current = null;
    },
  };
}

const lost = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "socket closed",
    retryable: true,
    details: { answerLost: true },
  });

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("the restart offer", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Run the send to completion, through its retransmit waits. */
  const run = async (t: ReturnType<typeof setup>) => {
    const sending = t.send();
    await jest.advanceTimersByTimeAsync(60_000);
    return sending;
  };

  /** The peer answers the Nth offer that reaches it. */
  const answerOn = (t: ReturnType<typeof setup>, nth: number) => {
    let delivered = 0;
    t.sendOffer.mockImplementation(async () => {
      delivered++;
      if (delivered >= nth) t.pc.signalingState = "stable";
    });
  };

  it("is sent again once signaling is back, when the socket it went on was lost", async () => {
    const t = setup();
    answerOn(t, 1);
    t.sendOffer.mockRejectedValueOnce(lost());

    await run(t);

    expect(t.manager.waitForSignalingConnected).toHaveBeenCalledTimes(1);
    expect(t.sendOffer).toHaveBeenCalledTimes(2);
    // The same offer — this device is still waiting for an answer to it.
    expect(t.sendOffer.mock.calls[1][2]).toBe(t.sendOffer.mock.calls[0][2]);
  });

  it("is sent again while unanswered — a peer offline when it went out gets it on return", async () => {
    // The send succeeded, the peer's socket was down,
    // and the offer was never delivered. Both ends restarting then deadlocked.
    const t = setup();
    answerOn(t, 3);

    await run(t);

    expect(t.sendOffer).toHaveBeenCalledTimes(3);
  });

  it("stops the moment it is answered", async () => {
    const t = setup();
    answerOn(t, 1);

    await run(t);

    expect(t.sendOffer).toHaveBeenCalledTimes(1);
  });

  it("is still the same offer after candidates were added to it, and goes with them", async () => {
    // react-native-webrtc rewrites localDescription with every late candidate:
    // the text changed, the restart did not.
    const t = setup();
    answerOn(t, 1);
    t.sendOffer.mockRejectedValueOnce(lost());
    t.manager.waitForSignalingConnected.mockImplementationOnce(async () => {
      t.pc.localDescription = { ...OFFER_LATER };
    });

    await run(t);

    expect(t.sendOffer).toHaveBeenCalledTimes(2);
    expect(t.sendOffer.mock.calls[1][2]).toContain("a=candidate:late");
  });

  it("is not sent again once it is no longer the offer outstanding", async () => {
    const t = setup();
    t.sendOffer.mockRejectedValueOnce(lost());
    // Glare or a newer restart replaced it while signaling was down.
    t.manager.waitForSignalingConnected.mockImplementationOnce(async () => {
      t.pc.localDescription = { type: "offer", sdp: "v=0\r\na=ice-ufrag:r2\r\n" };
    });

    await run(t);
    expect(t.sendOffer).toHaveBeenCalledTimes(1);
  });

  it("is not sent again for a call that has ended", async () => {
    const t = setup();
    t.sendOffer.mockRejectedValueOnce(lost());
    t.manager.waitForSignalingConnected.mockImplementationOnce(async () => t.end());

    await run(t);
    expect(t.sendOffer).toHaveBeenCalledTimes(1);
  });

  it("is not sent again for a refusal — only for a lost transport", async () => {
    const t = setup();
    t.sendOffer.mockRejectedValueOnce(
      new RpcError({ code: "AUTH_FORBIDDEN", message: "no", retryable: false }),
    );

    const sending = t.send();
    const settled = expect(sending).rejects.toMatchObject({ code: "AUTH_FORBIDDEN" });
    await jest.advanceTimersByTimeAsync(60_000);
    await settled;
    expect(t.sendOffer).toHaveBeenCalledTimes(1);
  });

  it("gives up after a bounded number of tries, the reconnect timeout's span", async () => {
    const t = setup();

    await run(t);

    expect(t.sendOffer).toHaveBeenCalledTimes(10);
  });
});

describe("when the media path drops", () => {
  it("asks the signaling socket to prove it is alive", () => {
    const t = setup();
    (t.handler as unknown as { attemptIceRestart: () => void }).attemptIceRestart = () => undefined;
    (t.handler as unknown as { setupWebRTCHandlers: (w: unknown) => void }).setupWebRTCHandlers(
      t.webrtc,
    );

    t.webrtc.handlers["connection:state_changed"]({ peerId: "peer", state: "disconnected" });

    expect(t.call.state).toBe(CallState.RECONNECTING);
    expect(t.manager.checkSignalingLiveness).toHaveBeenCalledTimes(1);
  });
});

describe("when the connection fails", () => {
  // Every failure a restart then recovered was ALSO
  // reported as a call error — red on screen, for a call that connected a
  // second later.
  const failWith = (restartsLeft: boolean) => {
    const t = setup();
    const errors = jest.fn();
    const ended = jest.fn();
    const restarts = jest.fn();
    Object.assign(t.manager, {
      emit: (event: string, e: unknown) => event === "call:error" && errors(e),
      endCallInternal: ended,
    });
    t.webrtc.canAttemptIceRestart = () => restartsLeft;
    (t.handler as unknown as { attemptIceRestart: () => void }).attemptIceRestart = restarts;
    (t.handler as unknown as { setupWebRTCHandlers: (w: unknown) => void }).setupWebRTCHandlers(
      t.webrtc,
    );
    t.webrtc.handlers["connection:state_changed"]({ peerId: "peer", state: "failed" });
    return { errors, ended, restarts, extended: t.manager.extendConnectTimeoutForRestart };
  };

  it("restarts, and says nothing is wrong, while a restart is left", () => {
    const r = failWith(true);

    expect(r.restarts).toHaveBeenCalledTimes(1);
    expect(r.errors).not.toHaveBeenCalled();
    expect(r.ended).not.toHaveBeenCalled();
    // The connect deadline makes room for the restart.
    // MUTATION: dropping the call ends the call two seconds into the callee's restart.
    expect(r.extended).toHaveBeenCalledTimes(1);
  });

  it("reports the failure, then ends the call, once none is left", () => {
    const r = failWith(false);

    expect(r.errors).toHaveBeenCalledWith(
      expect.objectContaining({ error: new Error("WebRTC connection failed") }),
    );
    expect(r.ended).toHaveBeenCalledWith("CONNECTION_FAILED");
    expect(r.errors.mock.invocationCallOrder[0]).toBeLessThan(r.ended.mock.invocationCallOrder[0]);
  });
});

describe("restarts poor quality asks for", () => {
  it("start one at a time, not one per quality sample", () => {
    const t = setup();
    const restarts = jest.fn(() => {
      // As the real one does: a restart is scheduled until it runs.
      scheduled = true;
    });
    let scheduled = false;
    (t.manager as unknown as { hasIceRestartTimeout: () => boolean }).hasIceRestartTimeout = () =>
      scheduled;
    (t.handler as unknown as { attemptIceRestart: () => void }).attemptIceRestart = restarts;
    (t.handler as unknown as { setupWebRTCHandlers: (w: unknown) => void }).setupWebRTCHandlers(
      t.webrtc,
    );

    t.pc.signalingState = "stable";
    t.webrtc.handlers["ice:restart_needed"]({ peerId: "peer" });
    // Scheduled, not yet run: the next poor samples must not push it back.
    t.webrtc.handlers["ice:restart_needed"]({ peerId: "peer" });
    expect(restarts).toHaveBeenCalledTimes(1);

    // It ran and its offer is out; the samples are still poor.
    scheduled = false;
    t.pc.signalingState = "have-local-offer";
    t.webrtc.handlers["ice:restart_needed"]({ peerId: "peer" });
    expect(restarts).toHaveBeenCalledTimes(1);

    // Answered. Poor again, and within the quality limit: the next one runs.
    t.pc.signalingState = "stable";
    t.webrtc.handlers["ice:restart_needed"]({ peerId: "peer" });
    expect(restarts).toHaveBeenCalledTimes(2);
    expect(restarts).toHaveBeenLastCalledWith("peer", "quality");
  });

  it("stop at the quality limit", () => {
    const t = setup();
    const restarts = jest.fn();
    (t.handler as unknown as { attemptIceRestart: () => void }).attemptIceRestart = restarts;
    (t.manager as unknown as { hasIceRestartTimeout: () => boolean }).hasIceRestartTimeout = () =>
      false;
    t.webrtc.canAttemptIceRestart = (_p: string, reason?: string) => reason !== "quality";
    (t.handler as unknown as { setupWebRTCHandlers: (w: unknown) => void }).setupWebRTCHandlers(
      t.webrtc,
    );

    t.pc.signalingState = "stable";
    t.webrtc.handlers["ice:restart_needed"]({ peerId: "peer" });

    expect(restarts).not.toHaveBeenCalled();
  });
});

describe("who starts a restart", () => {
  // Both sides restarted, the offers collided, and the
  // iPhone — the polite side — rolled its own back and sent no audio for the
  // rest of the call. One side starts a restart; the other answers it.
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const restartFrom = async (
    direction: CallDirection,
    state: CallState,
    reason: "drop" | "quality" = "drop",
  ) => {
    const t = setup();
    Object.assign(t.call, { direction, state, isGroupCall: false });
    t.handler.attemptIceRestart("peer", reason);
    await jest.advanceTimersByTimeAsync(5_000);
    return t;
  };

  it("is the caller once the call has connected", async () => {
    const t = await restartFrom(CallDirection.OUTGOING, CallState.RECONNECTING);
    expect(t.webrtc.attemptIceRestart).toHaveBeenCalledTimes(1);
  });

  it("is not the callee once the call has connected — it answers, bounded", async () => {
    const t = await restartFrom(CallDirection.INCOMING, CallState.RECONNECTING);
    expect(t.webrtc.attemptIceRestart).not.toHaveBeenCalled();
    expect(t.manager.startReconnectTimeout).toHaveBeenCalledTimes(1);
  });

  it("leaves a quality restart to the caller without arming the drop timeout", async () => {
    const t = await restartFrom(CallDirection.INCOMING, CallState.CONNECTED, "quality");
    expect(t.webrtc.attemptIceRestart).not.toHaveBeenCalled();
    expect(t.manager.startReconnectTimeout).not.toHaveBeenCalled();
  });

  it("is the callee while the call is being set up", async () => {
    // It learns first that nothing arrived: its answer went out while the
    // caller was offline (the same run on phones).
    const t = await restartFrom(CallDirection.INCOMING, CallState.CONNECTING);
    expect(t.webrtc.attemptIceRestart).toHaveBeenCalledTimes(1);
  });

  it("is not the caller while the call is being set up", async () => {
    const t = await restartFrom(CallDirection.OUTGOING, CallState.CONNECTING);
    expect(t.webrtc.attemptIceRestart).not.toHaveBeenCalled();
  });
});

describe("a trickle candidate lost with its socket is sent again", () => {
  const lost = () =>
    new RpcError({ code: "NOT_CONNECTED", message: "lost its answer", retryable: true });
  const PAYLOAD = {
    callId: "c1",
    conversationId: "dm-1",
    senderId: "me",
    candidate: "{}",
    timestamp: 1,
  };
  const withSignaling = (sendIceCandidate: jest.Mock) => {
    const t = setup();
    Object.assign(t.manager, {
      getSignaling: () => ({ sendOffer: t.sendOffer, sendIceCandidate }),
    });
    const sendCandidate = (
      t.handler as unknown as { sendCandidate: (p: unknown) => Promise<void> }
    ).sendCandidate.bind(t.handler);
    return { t, sendCandidate };
  };

  it("waits for signaling to come back, then sends it once more", async () => {
    const sendIceCandidate = jest
      .fn()
      .mockRejectedValueOnce(lost())
      .mockResolvedValueOnce(undefined);
    const { t, sendCandidate } = withSignaling(sendIceCandidate);
    await sendCandidate(PAYLOAD);
    // MUTATION: rethrowing a NOT_CONNECTED loses the candidate, and the lock-screen answer never connects.
    expect(t.manager.waitForSignalingConnected).toHaveBeenCalledTimes(1);
    expect(sendIceCandidate).toHaveBeenCalledTimes(2);
  });

  it("not for a call that is over, and never for another failure", async () => {
    const overSend = jest.fn().mockRejectedValueOnce(lost());
    const over = withSignaling(overSend);
    over.t.end();
    await over.sendCandidate(PAYLOAD);
    expect(overSend).toHaveBeenCalledTimes(1);

    const refused = new RpcError({ code: "AUTH_FORBIDDEN", message: "no", retryable: false });
    const otherSend = jest.fn().mockRejectedValueOnce(refused);
    const other = withSignaling(otherSend);
    await expect(other.sendCandidate(PAYLOAD)).rejects.toBe(refused);
    expect(otherSend).toHaveBeenCalledTimes(1);
  });
});
