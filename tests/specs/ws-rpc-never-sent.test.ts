/**
 * The transport says which requests never left the device.
 *
 * `NOT_CONNECTED` is the code of two different facts: "no connection, nothing
 * was written" and "written, and the socket closed before the answer". The
 * transport raises the first as its own class, `RequestNeverSentError`, which
 * no frame from the server can be; the flusher asks `spentNothing` and never
 * the code alone. A call that was written (stopped under, lost with its
 * socket, timed out) is a plain `RpcError`.
 */
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
}));

import { WsRpcClient, type WsRpcClientOptions } from "@/infrastructure/sync/WsRpcClient";
import { RpcError, spentNothing } from "@/infrastructure/sync/types";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(_url: string) {
    FakeSocket.all.push(this);
    setTimeout(() => {
      if (this.readyState === 0) this.readyState = 1;
      this.onopen?.();
    }, 0);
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
});

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await sleep(5);
}

/** A client whose socket never opens: the token is never given, so every call queues. */
function offlineClient(extra: Partial<WsRpcClientOptions> = {}) {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: () => new Promise<string>(() => undefined),
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    ...extra,
  });
  return client;
}

async function onlineClient(extra: Partial<WsRpcClientOptions> = {}) {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    defaultTimeoutMs: 60_000,
    ...extra,
  });
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  return client;
}

it("marks a call that waited out the queue bound with no connection as never sent", async () => {
  const c = offlineClient({ queueTimeoutMs: 30 });
  await c.start();
  const err = await c.invoke("message.create", {}).catch((e: unknown) => e);
  // MUTATION: the queue-wait rejection loses its marker — the outbox spends an attempt per offline minute.
  expect(err).toBeInstanceOf(RpcError);
  expect(spentNothing(err as RpcError, 0)).toBe(true);
  expect((err as RpcError).code).toBe("NOT_CONNECTED");
  expect((err as RpcError).retryable).toBe(true);
});

it("marks a call refused because the queue is full as never sent", async () => {
  const c = offlineClient({ maxQueuedRpcs: 1, queueTimeoutMs: 60_000 });
  await c.start();
  void c.invoke("message.create", {}).catch(() => undefined);
  const err = await c.invoke("message.create", {}).catch((e: unknown) => e);
  expect(spentNothing(err as RpcError, 0)).toBe(true);
});

it("marks a call still queued when the client stops as never sent, and a call made after the stop", async () => {
  const c = offlineClient({ queueTimeoutMs: 60_000 });
  await c.start();
  const waiting = c.invoke("message.create", {}).catch((e: unknown) => e);
  await c.stop();
  expect(spentNothing((await waiting) as RpcError, 0)).toBe(true);
  const late = await c.invoke("message.create", {}).catch((e: unknown) => e);
  expect(spentNothing(late as RpcError, 0)).toBe(true);
});

it("does NOT mark a call already written to the socket when the client stops", async () => {
  const c = await onlineClient();
  const sent = c.invoke("message.create", {}).catch((e: unknown) => e);
  await until(() => FakeSocket.all[0].sent.some(f => f.kind === "rpc"));
  await c.stop();
  const err = (await sent) as RpcError;
  // The server may have run it: its attempt stays spent.
  expect(err.code).toBe("NOT_CONNECTED");
  expect(spentNothing(err, 0)).toBe(false);
});

it("does NOT mark a call whose answer was lost with its socket", async () => {
  const c = await onlineClient();
  const sent = c.invoke("message.create", {}).catch((e: unknown) => e);
  await until(() => FakeSocket.all[0].sent.some(f => f.kind === "rpc"));
  c.forceReconnect();
  const err = (await sent) as RpcError;
  expect(err.details?.answerLost).toBe(true);
  // MUTATION: spentNothing answers true for any NOT_CONNECTED.
  expect(spentNothing(err, 0)).toBe(false);
});

it("does NOT mark a TIMEOUT after the call was sent", async () => {
  const c = await onlineClient();
  const err = (await c
    .invoke("message.create", {}, { timeoutMs: 30 })
    .catch((e: unknown) => e)) as RpcError;
  expect(err.code).toBe("TIMEOUT");
  expect(spentNothing(err, 0)).toBe(false);
});

it("a SERVER error frame cannot claim 'never sent', whatever its code and details say", async () => {
  const c = await onlineClient();
  const sent = c.invoke("message.create", {}).catch((e: unknown) => e);
  await until(() => FakeSocket.all[0].sent.some(f => f.kind === "rpc"));
  const id = FakeSocket.all[0].sent.find(f => f.kind === "rpc")!.id;
  FakeSocket.all[0].reply({
    kind: "rpc_error",
    id,
    error: {
      code: "NOT_CONNECTED",
      message: "forged",
      retryable: true,
      details: { neverSent: true, earlierCallsLeft: false },
    },
  });
  const err = (await sent) as RpcError;
  expect(err.code).toBe("NOT_CONNECTED");
  // MUTATION: `details` read as the proof — the server decides what this device sent.
  expect(spentNothing(err, 0)).toBe(false);
});

it("stop() drops the queued calls it rejected: a later start() flushes none of them", async () => {
  let token: string | null = null;
  const sockets: FakeSocket[] = [];
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => token,
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    queueTimeoutMs: 60_000,
  });
  await client.start();
  const queued = client.invoke("message.create", { message_id: "m-1" }).catch((e: unknown) => e);
  await client.stop();
  expect(spentNothing((await queued) as RpcError, 0)).toBe(true);

  token = "jwt";
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  await sleep(50);
  sockets.push(...FakeSocket.all);
  // MUTATION: `this.queued` left populated by stop() — the call the caller was
  // told was never sent goes out on the next socket.
  expect(sockets.length).toBeGreaterThan(0);
  expect(sockets.flatMap(s => s.sent).filter(f => f.kind === "rpc")).toHaveLength(0);
});
