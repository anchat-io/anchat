/**
 * AUTH_REQUIRED opens a new socket; it never freezes the client.
 *
 * It used to PAUSE the client until a `resume()` nothing ever called, so one
 * AUTH_REQUIRED froze every later call for the rest of the session — "not sent
 * — no connection". A device whose account was vanished from another device
 * sat exactly there. Now the session is refreshed and a new socket opened on
 * it: an expired session gets a fresh token, and a wallet with no account is
 * told so by name (ACCOUNT_NOT_FOUND) by the router.
 */
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
}));

import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static all: FakeSocket[] = [];
  static openDelayMs = 0;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(_url: string) {
    FakeSocket.all.push(this);
    // Fires even if close() already ran, as a real socket's open event can
    // when it was on its way before the close: the client has to ignore it.
    setTimeout(() => {
      if (this.readyState === 0) this.readyState = 1;
      this.onopen?.();
    }, FakeSocket.openDelayMs);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  reply(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

let client: WsRpcClient | null = null;
afterEach(async () => {
  await client?.stop();
  client = null;
  FakeSocket.all = [];
  FakeSocket.openDelayMs = 0;
});

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await sleep(5);
}

it("refreshes and reconnects on AUTH_REQUIRED, and the next call is still sent", async () => {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
  });
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);

  const first = client.invoke("presence.update", {});
  await until(() => FakeSocket.all[0].sent.some(f => f.kind === "rpc"));
  const id = FakeSocket.all[0].sent.find(f => f.kind === "rpc")!.id;
  FakeSocket.all[0].reply({
    kind: "rpc_error",
    id,
    error: { code: "AUTH_REQUIRED", message: "missing or invalid auth", retryable: false },
  });
  await expect(first).rejects.toMatchObject({ code: "AUTH_REQUIRED" });

  // A new socket, and a call made after the refusal leaves on it.
  await until(() => FakeSocket.all.length === 2 && FakeSocket.all[1].readyState === 1);
  expect(FakeSocket.all).toHaveLength(2);
  void client
    .invoke("account.vanish-status", { user_id: "u", after_version: 0 })
    .catch(() => undefined);
  await until(() => FakeSocket.all[1].sent.some(f => f.kind === "rpc"));
  expect(FakeSocket.all[1].sent.find(f => f.kind === "rpc")?.op).toBe("account.vanish-status");
});

it("rejects the calls already sent on the socket it closes, and keeps none waiting", async () => {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    defaultTimeoutMs: 60_000,
  });
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);

  const sent = client.invoke("sync.deltas", {});
  await until(() => FakeSocket.all[0].sent.some(f => f.kind === "rpc"));

  const started = Date.now();
  client.forceReconnect();

  // Its answer could only come on the closed socket: rejected at once, as
  // retryable and as a lost answer — not a 60 s TIMEOUT.
  await expect(sent).rejects.toMatchObject({
    code: "NOT_CONNECTED",
    retryable: true,
    details: { answerLost: true },
  });
  expect(Date.now() - started).toBeLessThan(1_000);
});

it("rejects the calls sent on a socket the server closed, the same way", async () => {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    defaultTimeoutMs: 60_000,
  });
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);

  const sent = client.invoke("sync.deltas", {});
  await until(() => FakeSocket.all[0].sent.some(f => f.kind === "rpc"));
  FakeSocket.all[0].readyState = 3;
  FakeSocket.all[0].onclose?.({ code: 1006, reason: "", wasClean: false });

  await expect(sent).rejects.toMatchObject({
    code: "NOT_CONNECTED",
    details: { answerLost: true },
  });
});

it("keeps a call still queued across forceReconnect, and sends it on the new socket", async () => {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
  });
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  // Close the first socket underneath the client so the next call queues.
  FakeSocket.all[0].readyState = 3;
  let settled = false;
  const queued = client.invoke("presence.update", {}).finally(() => {
    settled = true;
  });
  queued.catch(() => undefined);

  client.forceReconnect();
  await until(() => FakeSocket.all.some((s, i) => i > 0 && s.sent.some(f => f.kind === "rpc")));

  expect(settled).toBe(false);
  const fresh = FakeSocket.all[FakeSocket.all.length - 1];
  expect(fresh.sent.find(f => f.kind === "rpc")?.op).toBe("presence.update");
});

it("opens no socket when stopped while the connect is still waiting for its token", async () => {
  let giveToken: (t: string) => void = () => undefined;
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: () => new Promise<string>(r => (giveToken = r)),
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
  });
  await client.start();
  await client.stop();
  giveToken("jwt");
  await sleep(20);

  // It used to open one anyway — after the stop, on the old session's token,
  // with a ping interval nothing would ever clear.
  expect(FakeSocket.all).toHaveLength(0);
});

it("opens one socket, not two, when forceReconnect supersedes a connect in progress", async () => {
  const tokens: Array<(t: string) => void> = [];
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: () => new Promise<string>(r => tokens.push(r)),
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
  });
  await client.start();
  await until(() => tokens.length === 1);
  client.forceReconnect();
  await until(() => tokens.length === 2);
  tokens.forEach(give => give("jwt"));
  await until(() => FakeSocket.all[0]?.readyState === 1);
  await sleep(20);

  expect(FakeSocket.all).toHaveLength(1);
});

it("ignores an open event from a socket it already closed", async () => {
  FakeSocket.openDelayMs = 30;
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
  });
  await client.start();
  // Constructed, not yet open: its open event is already scheduled.
  await until(() => FakeSocket.all.length === 1);
  await client.stop();
  await sleep(60);

  expect(client.getConnectionState()).toBe("disconnected");
});
