/**
 * A Space's room lost, and joined again (Orama 0.3.8).
 *
 *  - Whatever says the room is lost — the socket closing after the welcome,
 *    the SFU letting the person go (`kicked`), the SFU draining, media that
 *    cannot be restarted — starts ONE reconnect, and every try asks the
 *    application to admit this device again first (readmit): an SFU takes
 *    back only an admitted person, and a removal or an end is the
 *    application's refusal, which ends the call. Any other failure is the next
 *    try; the last failing is the room lost.
 *  - A socket this client replaced or closed itself says nothing.
 *  - The SFU's own TURN credentials are not used: the call keeps the
 *    namespace's 24 h credential it was made with.
 *  - The SFU takes the participant from the session's account_id, so a session
 *    naming another account (or none) is refused before any socket opens.
 *
 * The real SFUClient; the connection itself (connect) is scripted.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ startCallMediaService: () => undefined }),
}));
const mockJwtFor = (account: string | null) =>
  `h.${Buffer.from(JSON.stringify(account ? { custom: { account_id: account } } : {})).toString("base64url")}.s`;
const mockToken = jest.fn(async (): Promise<string | null> => mockJwtFor("me"));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: () => mockToken() }));
const mockRefresh = jest.fn(async () => undefined);
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: mockRefresh }),
}));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { SFUClient } from "@/calling/managers/SFUClient";
import { logger } from "@/infrastructure/logger";
import {
  SfuIdentityError,
  SfuReadmitRefusedError,
  SfuServerError,
} from "@/calling/managers/sfuErrors";

type Internals = Record<string, any>;

/** A client in a room: connected, its connection scripted. */
function inRoom() {
  const sfu = new SFUClient("me", {} as never, "https://sfu.test");
  const internals = sfu as unknown as Internals;
  internals.roomId = "room";
  internals.isConnected = true;
  internals.startVADMonitoring = () => undefined;
  const connect = jest.fn(async () => {
    internals.isConnected = true;
  });
  internals.connect = connect;
  const readmit = jest.fn(async () => undefined);
  sfu.setReadmit(readmit);
  const disconnected = jest.fn();
  sfu.on("disconnected", disconnected);
  const deliver = (type: string, data?: unknown) =>
    internals.handleMessage({ type, data }, undefined, undefined);
  return { sfu, internals, connect, readmit, disconnected, deliver };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockToken.mockImplementation(async () => mockJwtFor("me"));
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.useRealTimers());

describe("a room lost", () => {
  it("is joined again after the person is admitted again", async () => {
    const t = inRoom();
    t.internals.connectionLost("socket_closed");
    await jest.advanceTimersByTimeAsync(1000);
    // MUTATION: connect before readmit — an SFU that lost the room, or an
    // admission that ended, refuses the device.
    expect(t.readmit).toHaveBeenCalledTimes(1);
    expect(t.connect).toHaveBeenCalledTimes(1);
    expect(t.readmit.mock.invocationCallOrder[0]).toBeLessThan(
      t.connect.mock.invocationCallOrder[0],
    );
    expect(t.disconnected).not.toHaveBeenCalled();
  });

  it("is tried again after a failed try, not given up on the first (the zombie call)", async () => {
    const t = inRoom();
    t.connect
      .mockRejectedValueOnce(new Error("WebSocket closed before welcome"))
      .mockRejectedValueOnce(new Error("timeout"));
    t.internals.connectionLost("socket_closed");
    await jest.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    // MUTATION: the old early return — one failed reconnect, and nothing
    // tries again while the call shows connected.
    expect(t.connect).toHaveBeenCalledTimes(3);
    expect(t.disconnected).not.toHaveBeenCalled();
    expect(t.internals.reconnecting).toBe(false);
  });

  it("is given up, and said once, when every try failed", async () => {
    const t = inRoom();
    t.connect.mockRejectedValue(new Error("down"));
    t.internals.connectionLost("socket_closed");
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.connect).toHaveBeenCalledTimes(5);
    expect(t.disconnected).toHaveBeenCalledTimes(1);
    expect(t.disconnected.mock.calls[0][0]).toMatchObject({
      roomId: "room",
      reason: "connection_lost",
    });
  });

  it("ends when the application refuses to admit the person again", async () => {
    const t = inRoom();
    const refusal = new SfuReadmitRefusedError(new Error("KICKED"));
    t.readmit.mockRejectedValue(refusal);
    t.internals.connectionLost("socket_closed");
    await jest.advanceTimersByTimeAsync(60_000);
    // MUTATION: a refusal tried again — a removed person's app knocks five
    // times on a room that refuses it.
    expect(t.readmit).toHaveBeenCalledTimes(1);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.disconnected).toHaveBeenCalledTimes(1);
    expect(t.disconnected.mock.calls[0][0]).toMatchObject({ reason: "refused", error: refusal });
  });

  it("reconnects once, whatever else says the room is lost meanwhile", async () => {
    const t = inRoom();
    t.internals.connectionLost("socket_closed");
    t.internals.connectionLost("media_failed");
    t.deliver("server-draining", { timeoutMs: 30000 });
    await jest.advanceTimersByTimeAsync(1000);
    // MUTATION: no guard — two reconnects race, and two connections join.
    expect(t.connect).toHaveBeenCalledTimes(1);
  });

  it("does nothing once this device left", async () => {
    const t = inRoom();
    t.internals.connectionLost("socket_closed");
    await t.sfu.leaveRoom();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.disconnected.mock.calls.map(c => c[0].reason)).toEqual(["user_left"]);
  });
});

describe("what the SFU says before it lets go", () => {
  it("a kick asks the application at once — a removal is its refusal, a seat lost to a silence is taken again", async () => {
    const t = inRoom();
    t.deliver("kicked", { code: "removed", reason: "removed from the room by the namespace" });
    await jest.advanceTimersByTimeAsync(0);
    // MUTATION: a kick taken as the end — a phone whose seat was freed after
    // the app was suspended is put out of a Space it is still a member of.
    expect(t.readmit).toHaveBeenCalledTimes(1);
    expect(t.connect).toHaveBeenCalledTimes(1);
  });

  it("an admission that ended is asked for again", async () => {
    const t = inRoom();
    t.deliver("kicked", { code: "admission_expired" });
    await jest.advanceTimersByTimeAsync(0);
    expect(t.readmit).toHaveBeenCalledTimes(1);
    expect(t.connect).toHaveBeenCalledTimes(1);
  });

  it("a draining SFU is left for another at once, not after its socket drops", async () => {
    const t = inRoom();
    t.deliver("server-draining", { reason: "shutdown", timeoutMs: 30000 });
    await jest.advanceTimersByTimeAsync(0);
    expect(t.connect).toHaveBeenCalledTimes(1);
  });

  it("the SFU's own TURN credentials leave the call's ICE servers as they were", () => {
    const t = inRoom();
    const setConfiguration = jest.fn();
    t.internals.peerConnection = { setConfiguration, close: () => undefined };
    t.deliver("turn-credentials", { username: "u", password: "p", ttl: 600, uris: ["turn:x"] });
    t.deliver("refresh-credentials", {
      username: "u2",
      password: "p2",
      ttl: 600,
      uris: ["turn:x"],
    });
    // MUTATION: the old setConfiguration — the 24 h credential replaced by a
    // 10-minute one the client never renews.
    expect(setConfiguration).not.toHaveBeenCalled();
  });

  it("a forced state is passed on with whose it is", () => {
    const t = inRoom();
    const state = jest.fn();
    t.sfu.on("participant:state", state);
    t.deliver("participant-state", {
      peerId: "p1",
      userId: "bob",
      kind: "audio",
      enabled: false,
      forced: true,
    });
    t.deliver("participant-state", {
      peerId: "p2",
      userId: "carol",
      kind: "screen",
      enabled: false,
    });
    expect(state.mock.calls.map(c => c[0])).toEqual([
      { userId: "bob", kind: "audio", enabled: false, forced: true },
    ]);
  });
});

describe("joining", () => {
  it("a refusal before the welcome is the join's, with the SFU's code", () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    const rejected = jest.fn();
    internals.handleMessage(
      { type: "error", data: { code: "room_mismatch", message: "join roomId must equal" } },
      () => undefined,
      rejected,
    );
    const err = rejected.mock.calls[0][0];
    expect(err).toBeInstanceOf(SfuServerError);
    expect(err.code).toBe("room_mismatch");
  });

  it("a welcome to another room, or naming no peer, is not this join's", () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    internals.startVADMonitoring = () => undefined;
    for (const data of [
      { peerId: "p-me", roomId: "other", participants: [] },
      { participantId: "p-me", roomId: "room", participants: [] },
    ]) {
      const rejected = jest.fn();
      const resolved = jest.fn();
      internals.handleMessage({ type: "welcome", data }, resolved, rejected);
      expect(resolved).not.toHaveBeenCalled();
      expect(rejected.mock.calls[0][0]).toBeInstanceOf(SfuServerError);
    }
    expect(internals.isConnected).toBe(false);
  });

  it("sends the room and the session, nothing the client says of itself", async () => {
    const urls: string[] = [];
    const sent: string[] = [];
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      readyState = 1;
      onopen: (() => void) | null = null;
      constructor(url: string) {
        urls.push(url);
        setTimeout(() => this.onopen?.(), 0);
      }
      send(m: string) {
        sent.push(m);
      }
      close() {}
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    void internals.connectWebSocket("room-1").catch(() => undefined);
    await jest.advanceTimersByTimeAsync(10);
    // MUTATION: userId / displayName back on the wire — ignored by the SFU,
    // but a name every proxy log keeps.
    expect(urls[0]).toMatch(/\/v1\/webrtc\/signal\?room=room-1&jwt=[^&]+$/);
    expect(JSON.parse(sent[0])).toEqual({ type: "join", data: { roomId: "room-1" } });
    await sfu.leaveRoom();
    await jest.advanceTimersByTimeAsync(20_000);
  });

  it("refuses a session naming another account, after one refresh", async () => {
    mockToken.mockImplementation(async () => mockJwtFor("someone-else"));
    const sockets = jest.fn();
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      constructor(url: string) {
        sockets(url);
      }
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    const connecting = internals.connectWebSocket("room-1");
    // MUTATION: no account check — the room shows this device as another
    // person, or refuses it with no word of why.
    await expect(connecting).rejects.toBeInstanceOf(SfuIdentityError);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(sockets).not.toHaveBeenCalled();
  });

  it("takes a session that names the account once refreshed (minted before the account existed)", async () => {
    mockToken.mockImplementationOnce(async () => mockJwtFor(null));
    const sockets = jest.fn();
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      constructor(url: string) {
        sockets(url);
      }
      close() {}
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    void internals.connectWebSocket("room-1").catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveBeenCalledTimes(1);
    await sfu.leaveRoom();
    await jest.advanceTimersByTimeAsync(20_000);
  });
});

describe("sockets", () => {
  it("a socket this client replaced says nothing when it closes", async () => {
    const created: Array<{ onclose?: (e: unknown) => void; onmessage?: (e: unknown) => void }> = [];
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      readyState = 1;
      onclose?: (e: unknown) => void;
      onmessage?: (e: unknown) => void;
      constructor() {
        created.push(this);
      }
      send() {}
      close() {}
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    internals.startVADMonitoring = () => undefined;
    internals.createAndSendOffer = () => Promise.resolve();
    const lost = jest.spyOn(internals, "connectionLost");
    const first = internals.connectWebSocket("room");
    await jest.advanceTimersByTimeAsync(0);
    created[0].onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        data: { peerId: "p1", roomId: "room", participants: [] },
      }),
    });
    await first;
    // Replaced by a reconnect's socket, then the old one closes late.
    internals.socket = { close: () => undefined };
    created[0].onclose?.({ code: 1006 });
    // MUTATION: no per-socket guard — the old socket's late close tears down
    // the connection that replaced it.
    expect(lost).not.toHaveBeenCalled();
  });
});

describe("a join that fails before the welcome", () => {
  it("closes its socket and loses no room — the join's own failure says it", async () => {
    const created: Array<{
      closed: boolean;
      onclose?: (e: unknown) => void;
      onmessage?: (e: unknown) => void;
    }> = [];
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      readyState = 1;
      closed = false;
      onclose?: (e: unknown) => void;
      onmessage?: (e: unknown) => void;
      constructor() {
        created.push(this);
      }
      send() {}
      close() {
        this.closed = true;
      }
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    const lost = jest.spyOn(internals, "connectionLost");
    const joining = internals.connectWebSocket("room");
    await jest.advanceTimersByTimeAsync(0);
    created[0].onmessage?.({
      data: JSON.stringify({ type: "error", data: { code: "join_failed", message: "room full" } }),
    });
    await expect(joining).rejects.toBeInstanceOf(SfuServerError);
    // MUTATION: the failed socket kept — its later close is read as a room
    // lost, and a reconnect races the caller's teardown.
    expect(created[0].closed).toBe(true);
    expect(internals.socket).toBeNull();
    created[0].onclose?.({ code: 1006 });
    expect(lost).not.toHaveBeenCalled();
    expect(internals.reconnecting).toBe(false);
  });

  it("a kick before the welcome starts no reconnect", () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    internals.handleMessage({ type: "kicked", data: { code: "removed" } }, undefined, undefined);
    // MUTATION: no welcome check — a join still under way starts a second,
    // racing connection of its own.
    expect(internals.reconnecting).toBe(false);
  });

  it("a peer connection made after the leave is closed, not leaked", async () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    const close = jest.fn();
    internals.initializePeerConnection = async () => {
      // The leave lands while TURN is fetched; the connection comes after it.
      await sfu.leaveRoom();
      internals.peerConnection = { close };
    };
    await expect(internals.connect()).rejects.toThrow();
    // MUTATION: left to the join's catch — a reconnect's connection, made
    // after the call ended, is never closed.
    expect(close).toHaveBeenCalled();
    expect(internals.peerConnection).toBeNull();
  });
});

// A close the client knows is coming is an outcome, not a
// failure — and a `leave` has no socket to go on once the room let go.
describe("a socket the room closes", () => {
  type FakeSocket = {
    readyState: number;
    sent: string[];
    onclose?: (e: unknown) => void;
    onerror?: (e: unknown) => void;
    onmessage?: (e: unknown) => void;
  };

  /** A client welcomed on a scripted socket; the room's words go through `say`. */
  async function welcomed() {
    const created: FakeSocket[] = [];
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      sent: string[] = [];
      onclose?: (e: unknown) => void;
      onerror?: (e: unknown) => void;
      onmessage?: (e: unknown) => void;
      constructor() {
        created.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Internals;
    internals.roomId = "room";
    internals.startVADMonitoring = () => undefined;
    internals.createAndSendOffer = () => Promise.resolve();
    const joining = internals.connectWebSocket("room");
    await jest.advanceTimersByTimeAsync(0);
    const say = (type: string, data?: unknown) =>
      created[0].onmessage?.({ data: JSON.stringify({ type, data }) });
    say("welcome", { peerId: "p1", roomId: "room", participants: [] });
    await joining;
    return { sfu, internals, socket: created[0], say };
  }

  const errorCalls = () => (logger.error as jest.Mock).mock.calls.map(c => c[0]);
  const infoCalls = (msg: string) =>
    (logger.info as jest.Mock).mock.calls.filter(c => c[0] === msg).map(c => c[1]);

  it("a kick, then the socket's error and close, are said as info with the reason — not as an error", async () => {
    const t = await welcomed();
    t.sfu.setReadmit(async () => {
      throw new SfuReadmitRefusedError(new Error("KICKED"));
    });
    t.say("kicked", { code: "removed" });
    await jest.advanceTimersByTimeAsync(0);

    t.socket.onerror?.({ message: "closed" });
    t.socket.onclose?.({ code: 1006 });

    // MUTATION: the drop not recording its reason — the error event of a socket
    // this client let go of is told as a failure again.
    expect(errorCalls()).not.toContain("sfu.socket_error");
    expect(infoCalls("sfu.closed")).toEqual([
      { reason: "kicked:removed", event: "error" },
      { reason: "kicked:removed", event: "close", code: 1006 },
    ]);
  });

  it("the room's drain is announced the same way, even while the socket is still the current one", async () => {
    const t = await welcomed();
    // The room says it will drop the socket; the client has not dropped it
    // yet when the error arrives (connectionLost declined to start: a reconnect
    // already runs).
    t.internals.reconnecting = true;
    t.say("server-draining", { timeoutMs: 30000 });
    t.socket.onerror?.({});
    // MUTATION: announceClose removed — a drain the room announced is an error.
    expect(errorCalls()).not.toContain("sfu.socket_error");
    expect(infoCalls("sfu.closed")).toEqual([{ reason: "server_draining", event: "error" }]);
  });

  it("an error nobody announced stays an error", async () => {
    const t = await welcomed();
    t.socket.onerror?.({ message: "boom" });
    // MUTATION: every socket error read as expected — a real fault is hidden.
    expect(errorCalls()).toContain("sfu.socket_error");
    expect(infoCalls("sfu.closed")).toEqual([]);
  });

  it("no `leave` goes on a socket the room closed: skipped, said with the reason, not warned", async () => {
    const t = await welcomed();
    const warn = jest.spyOn(console, "warn");
    t.sfu.setReadmit(async () => {
      throw new SfuReadmitRefusedError(new Error("KICKED"));
    });
    t.say("kicked", { code: "removed" });
    await jest.advanceTimersByTimeAsync(0);

    await t.sfu.leaveRoom();

    // MUTATION: sendMessage({ type: "leave" }) — "WebSocket not open, can't
    // send: leave" is back.
    expect(t.socket.sent.map(m => JSON.parse(m).type)).not.toContain("leave");
    expect(infoCalls("sfu.leave_skipped")).toEqual([
      { reason: "kicked:removed", socketState: null },
    ]);
    expect(logger.warn).not.toHaveBeenCalledWith("sfu.send_socket_not_open", expect.anything());
    expect(warn.mock.calls.filter(c => String(c[0]).includes("can't send"))).toEqual([]);
  });

  it("a `leave` on a socket that is open still goes", async () => {
    const t = await welcomed();
    await t.sfu.leaveRoom();
    // MUTATION: the leave dropped for every socket — the room keeps a ghost.
    expect(t.socket.sent.map(m => JSON.parse(m).type)).toEqual(["leave"]);
    expect(infoCalls("sfu.leave_skipped")).toEqual([]);
  });

  it("a socket this client closed itself says so when it closes", async () => {
    const t = await welcomed();
    await t.sfu.leaveRoom();
    t.socket.onerror?.({});
    t.socket.onclose?.({ code: 1000 });
    expect(errorCalls()).not.toContain("sfu.socket_error");
    expect(infoCalls("sfu.closed").map(f => f.reason)).toEqual(["user_left", "user_left"]);
  });
});
