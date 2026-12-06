/**
 * A removed device's socket is not reopened.
 *
 * Once the gateway has revoked a removed device's session, every reconnect is
 * refused with a 401 — measured: `ws.connecting` attempts 1..4+ each answered
 * 401, each asking the session manager for another sign-in the gateway answers
 * with DEVICE_REVOKED. `markDeviceRemoved` (called once the device's own roster
 * records the removal) ends the connection for good, in a state of its own:
 * `revoked`, which is neither `disconnected` (a socket that is down) nor
 * `reconnecting` (one that is trying).
 */
const mockManager = {
  refreshes: 0,
  handlers: new Set<(payload: { jwt?: string }) => void>(),
  requestRefresh: async () => {
    mockManager.refreshes++;
  },
  on: (_event: string, h: (payload: { jwt?: string }) => void) => mockManager.handlers.add(h),
  off: (_event: string, h: (payload: { jwt?: string }) => void) => mockManager.handlers.delete(h),
  emitRefreshed: (jwt: string) => mockManager.handlers.forEach(h => h({ jwt })),
};
jest.mock("@/infrastructure/auth", () => ({ getJwtSessionManager: () => mockManager }));

import { WsRpcClient, type WsRpcClientOptions } from "@/infrastructure/sync/WsRpcClient";
import { RpcError, WS_CLOSE } from "@/infrastructure/sync/types";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
    setTimeout(() => {
      if (this.readyState === 0) this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send() {}
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
  /** The network drops it, or the gateway refuses it: no handshake, no clean close. */
  dropped(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "", wasClean: false });
  }
  closedByGateway(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: true });
  }
}

let client: WsRpcClient | null = null;
let token: string | null = "jwt-1";

function newClient(extra: Partial<WsRpcClientOptions> = {}) {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => token,
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    // A reconnect after a drop lands within this: a test waits just past it.
    reconnectMaxMs: 40,
    ...extra,
  });
  return client;
}

async function connected(extra: Partial<WsRpcClientOptions> = {}) {
  const c = newClient(extra);
  await c.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  return { c, socket: FakeSocket.all[0] };
}

async function until(check: () => boolean, ms = 500) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

afterEach(async () => {
  await client?.stop();
  client = null;
  FakeSocket.all = [];
  mockManager.refreshes = 0;
  mockManager.handlers.clear();
  token = "jwt-1";
});

it("CONTROL: a plain drop reconnects, so the tests below can tell a stop from a slow reconnect", async () => {
  const { socket } = await connected();
  socket.dropped();

  await until(() => FakeSocket.all.length === 2, 400);
  expect(FakeSocket.all).toHaveLength(2);
});

it("closes the socket and does not reconnect after its close arrives", async () => {
  const { c, socket } = await connected();

  c.markDeviceRemoved();
  socket.dropped(); // the close the client asked for, delivered late
  await sleep(200);

  // MUTATION: scheduleReconnect not guarded — the close schedules another try.
  expect(FakeSocket.all).toHaveLength(1);
  expect(socket.closedWith?.code).toBe(1000);
  expect(c.getConnectionState()).toBe("revoked");
});

it("cancels a reconnect already waiting out its backoff", async () => {
  const { c, socket } = await connected({ reconnectMaxMs: 150 });
  socket.dropped();
  expect(c.getConnectionState()).toBe("reconnecting");

  c.markDeviceRemoved();
  await sleep(350);

  // MUTATION: the pending timer not cleared.
  expect(FakeSocket.all).toHaveLength(1);
  expect(c.getConnectionState()).toBe("revoked");
});

it("opens no socket for a connect that was still reading its token", async () => {
  let release: (t: string) => void = () => undefined;
  const c = newClient({ getAuthToken: () => new Promise<string>(r => (release = r)) });
  await c.start();

  c.markDeviceRemoved();
  release("jwt-1");
  await sleep(100);

  // MUTATION: the in-flight attempt not superseded.
  expect(FakeSocket.all).toHaveLength(0);
  expect(c.getConnectionState()).toBe("revoked");
});

it("is a state of its own: not disconnected, not reconnecting", async () => {
  const { c } = await connected();
  const seen: string[] = [];
  c.onStateChange(s => void seen.push(s));

  c.markDeviceRemoved();

  expect(seen).toEqual(["revoked"]);
  expect(c.getConnectionState()).not.toBe("disconnected");
  expect(c.getConnectionState()).not.toBe("reconnecting");
});

it("stays revoked once stopped: stopping does not undo the account's refusal", async () => {
  const { c } = await connected();
  c.markDeviceRemoved();

  await c.stop();

  expect(c.getConnectionState()).toBe("revoked");
});

it("nothing reopens it: not a forced reconnect, a liveness check, or a renewed session", async () => {
  const { c } = await connected();
  c.markDeviceRemoved();

  c.forceReconnect();
  c.checkLiveness("network_back");
  mockManager.emitRefreshed("jwt-2");
  await sleep(100);

  expect(FakeSocket.all).toHaveLength(1);
  expect(c.getConnectionState()).toBe("revoked");
});

it("fails what is in flight and what comes next with DEVICE_REVOKED, not retryable", async () => {
  const { c } = await connected();
  const inFlight = c.invoke("message.create", {}, { timeoutMs: 5_000 });
  const settled = inFlight.then(
    () => null,
    (e: unknown) => e,
  );

  c.markDeviceRemoved();

  const early = (await settled) as RpcError;
  expect(early).toBeInstanceOf(RpcError);
  expect(early.code).toBe("DEVICE_REVOKED");
  expect(early.retryable).toBe(false);

  const later = await c.invoke("sync.deltas", {}).then(
    () => null,
    (e: unknown) => e as RpcError,
  );
  expect(later?.code).toBe("DEVICE_REVOKED");
  expect(later?.retryable).toBe(false);
});

it("is final for this client: start() does not reopen it", async () => {
  const { c } = await connected();
  c.markDeviceRemoved();

  await c.start();
  await sleep(100);

  expect(FakeSocket.all).toHaveLength(1);
});

it("does nothing on a client that was already stopped", async () => {
  const { c } = await connected();
  await c.stop();

  c.markDeviceRemoved();

  expect(c.getConnectionState()).toBe("disconnected");
});

describe("`revoked` is terminal", () => {
  it("a late close after stop() does not read disconnected", async () => {
    const { c, socket } = await connected();
    c.markDeviceRemoved();
    await c.stop();

    socket.dropped(); // the close of the socket the client closed, arriving after the stop
    await sleep(100);

    // MUTATION: `setState` open to any transition — the stop's own
    // "disconnected" (or the late close's) overwrites the fact.
    expect(c.getConnectionState()).toBe("revoked");
    expect(FakeSocket.all).toHaveLength(1);
  });

  it.each([
    ["4403 (session revoked)", WS_CLOSE.REVOKED],
    ["4401 (token expired)", WS_CLOSE.EXPIRED],
    ["4503 (could not be checked)", WS_CLOSE.UNAVAILABLE],
    ["1006 (dropped)", 1006],
  ])(
    "a %s close after the removal changes nothing: no state, no refresh, no reconnect",
    async (_name, code) => {
      const { c, socket } = await connected();
      c.markDeviceRemoved();

      socket.closedByGateway(code);
      await sleep(150);

      // MUTATION: the close handler's `deviceRemoved` return dropped — a 4401
      // asks the session manager for a renewal the gateway answers with
      // DEVICE_REVOKED, and a 4403 waits on a new session.
      expect(mockManager.refreshes).toBe(0);
      expect(FakeSocket.all).toHaveLength(1);
      expect(c.getConnectionState()).toBe("revoked");
    },
  );

  it("closes with the normal-closure code, named", async () => {
    const { c, socket } = await connected();

    c.markDeviceRemoved();

    expect(socket.closedWith?.code).toBe(WS_CLOSE.NORMAL);
  });

  it("clears the reconnect timer it was waiting on", async () => {
    const timers: Array<{ id: unknown; ms: number | undefined }> = [];
    const realSet = global.setTimeout;
    const setSpy = jest.spyOn(global, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const id = realSet(fn, ms);
      timers.push({ id, ms });
      return id;
    }) as never);
    const clearSpy = jest.spyOn(global, "clearTimeout");
    try {
      const { c, socket } = await connected({ reconnectMaxMs: 170 });
      socket.dropped();
      const reconnect = timers.find(t => t.ms === 170);
      expect(reconnect).toBeDefined();

      c.markDeviceRemoved();

      // MUTATION: the timer left to fire (harmless today only because the open
      // path refuses; a leaked timer is still a leak).
      expect(clearSpy).toHaveBeenCalledWith(reconnect!.id);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
