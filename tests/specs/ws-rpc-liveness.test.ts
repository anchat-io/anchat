/**
 * A socket that reads "connected" is not taken on its word.
 *
 * The keepalive's watchdog was skipped whenever an RPC was in flight, because
 * the single-threaded router can hold a pong behind a slow invoke. A call keeps
 * RPCs in flight continuously — every ICE candidate is one — so a socket the
 * network killed mid-call was never found dead, the recovery frames went into
 * it, and the call stuck in "reconnecting" until the app was killed. Now the
 * watchdog always runs; with RPCs in flight its window is their round-trip
 * budget, and any frame that arrives proves the socket as well as a pong does.
 */
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
}));

import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  /** False: a socket that never finishes connecting. */
  static autoOpen = true;
  constructor(_url: string) {
    FakeSocket.all.push(this);
    if (!FakeSocket.autoOpen) return;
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
  pings(): number {
    return this.sent.filter(f => f.kind === "ping").length;
  }
}

let client: WsRpcClient | null = null;
afterEach(async () => {
  await client?.stop();
  client = null;
  FakeSocket.all = [];
  FakeSocket.autoOpen = true;
  jest.useRealTimers();
});

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await sleep(5);
}

async function connected(opts: Partial<ConstructorParameters<typeof WsRpcClient>[0]> = {}) {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    pongTimeoutMs: 40,
    defaultTimeoutMs: 60_000,
    ...opts,
  });
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  return FakeSocket.all[0];
}

it("replaces a connected socket that answers nothing when asked to prove itself", async () => {
  const first = await connected();
  client!.checkLiveness("network_back");
  expect(first.pings()).toBe(1);

  await until(() => FakeSocket.all.length === 2);
  expect(FakeSocket.all).toHaveLength(2);
});

it("keeps a socket that answers the probe", async () => {
  const first = await connected();
  client!.checkLiveness("network_back");
  first.reply({ kind: "pong" });

  await sleep(100);
  expect(FakeSocket.all).toHaveLength(1);
});

it("counts any frame after the ping as proof, not only the pong", async () => {
  // A busy router answers results and events while the pong waits behind them.
  const first = await connected();
  client!.checkLiveness("network_back");
  first.reply({ kind: "event", topic: "t", seq: 1, type: "x", data: {} });

  await sleep(100);
  expect(FakeSocket.all).toHaveLength(1);
});

it("gives a socket busy with an RPC its round-trip window on a weak hint", async () => {
  // Coming to the foreground: the router may be holding the pong behind a
  // slow invoke, and most sockets survive a foreground.
  const first = await connected({ defaultTimeoutMs: 300 });
  void client!.invoke("sync.deltas", {}, { timeoutMs: 60_000 }).catch(() => undefined);
  await until(() => first.sent.some(f => f.kind === "rpc"));

  client!.checkLiveness("foreground");
  await sleep(120); // three pong windows
  expect(FakeSocket.all).toHaveLength(1);
});

it("gives it only the pong window when the network changed under it", async () => {
  const first = await connected({ defaultTimeoutMs: 60_000 });
  void client!.invoke("signaling.relay", {}, { timeoutMs: 60_000 }).catch(() => undefined);
  await until(() => first.sent.some(f => f.kind === "rpc"));

  client!.checkLiveness("call_media_dropped");
  await until(() => FakeSocket.all.length === 2);
  expect(FakeSocket.all).toHaveLength(2);
});

it("finds a dead socket while RPCs are in flight, after their round-trip window", async () => {
  // The case the old watchdog skipped: the keepalive with an RPC in flight.
  // The RPC's own budget is longer than the test: it stays in flight, as
  // a call's do, and cannot end by timing out.
  await connected({ pingIntervalMs: 30, defaultTimeoutMs: 80 });
  void client!.invoke("signaling.relay", {}, { timeoutMs: 60_000 }).catch(() => undefined);

  await until(() => FakeSocket.all.length === 2);
  expect(FakeSocket.all).toHaveLength(2);
});

it("does not let the next keepalive push an armed probe out", async () => {
  // A window as long as the ping interval was re-armed by every ping and so
  // never reached its verdict.
  await connected({ pingIntervalMs: 30, defaultTimeoutMs: 45 });
  void client!.invoke("signaling.relay", {}, { timeoutMs: 60_000 }).catch(() => undefined);

  await until(() => FakeSocket.all.length === 2);
  expect(FakeSocket.all).toHaveLength(2);
});

it("stops waiting out a reconnect backoff when asked", async () => {
  const first = await connected();
  first.readyState = 3;
  first.onclose?.({ code: 1006, reason: "" });
  expect(client!.getConnectionState()).toBe("reconnecting");

  // The first backoff is a second; the hint that the network is back is the
  // reason not to sit it out.
  // Connecting now, not "reconnecting" until the backoff runs out.
  client!.checkLiveness("network_back");
  expect(client!.getConnectionState()).toBe("connecting");
  await until(() => FakeSocket.all.length === 2 && FakeSocket.all[1].readyState === 1);
  expect(client!.getConnectionState()).toBe("connected");
});

/** The verdict, or "slow" when it is not there within a fraction of any proof's bound. */
const soon = (p: Promise<boolean>) => Promise.race([p, sleep(300).then(() => "slow" as const)]);

describe("proveAlive: the probe with a verdict", () => {
  it("is true on the first frame that comes back", async () => {
    const first = await connected({ pongTimeoutMs: 1_000 });
    const proof = client!.proveAlive("call_answer", 5_000);
    first.reply({ kind: "event", topic: "t", seq: 1, type: "x", data: {} });
    await expect(proof).resolves.toBe(true);
    expect(first.pings()).toBe(1);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("is true on the pong", async () => {
    const first = await connected({ pongTimeoutMs: 1_000 });
    const proof = client!.proveAlive("call_answer", 5_000);
    first.reply({ kind: "pong" });
    await expect(proof).resolves.toBe(true);
  });

  /** The real defaults (pong window 10 s), time under the test's control. */
  async function fakeConnected() {
    jest.useFakeTimers();
    client = new WsRpcClient({
      url: "wss://gateway.test/ws",
      getAuthToken: async () => "jwt",
      WebSocketImpl: FakeSocket as never,
      deviceId: async () => "ios-1",
    });
    await client.start();
    await jest.advanceTimersByTimeAsync(1);
    return FakeSocket.all[0];
  }

  it("replaces a silent socket and proves the new one inside the bound, on the real defaults", async () => {
    const first = await fakeConnected();
    expect(first.readyState).toBe(1);
    const started = Date.now();
    const proof = client!.proveAlive("call_answer", 4_000);
    await jest.advanceTimersByTimeAsync(2_000); // half the bound: silence
    await jest.advanceTimersByTimeAsync(1);
    await expect(proof).resolves.toBe(true);
    // MUTATION: the probe's own pong window (10 s) instead of half the bound —
    // the bound passes with the dead socket still in use and the verdict is false.
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(FakeSocket.all).toHaveLength(2);

    void client!.invoke("message.create", {}, { timeoutMs: 60_000 }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all[1].sent.some(f => f.kind === "rpc")).toBe(true);
    expect(first.sent.some(f => f.kind === "rpc")).toBe(false);
  });

  it("is false when the silent socket is replaced and the replacement never connects", async () => {
    await fakeConnected();
    FakeSocket.autoOpen = false;
    const proof = client!.proveAlive("call_answer", 4_000);
    await jest.advanceTimersByTimeAsync(4_000);
    await expect(proof).resolves.toBe(false);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("does not count a frame from the socket it replaced", async () => {
    const first = await fakeConnected();
    FakeSocket.autoOpen = false;
    const proof = client!.proveAlive("call_answer", 4_000);
    await jest.advanceTimersByTimeAsync(2_500); // replaced
    first.reply({ kind: "pong" }); // a late frame of the old socket
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(proof).resolves.toBe(false);
  });

  it("is false at once for a client that is stopping", async () => {
    await connected({ pongTimeoutMs: 1_000 });
    const proof = client!.proveAlive("call_answer", 4_000);
    await client!.stop();
    await expect(soon(proof)).resolves.toBe(false);
    await expect(soon(client!.proveAlive("call_answer", 4_000))).resolves.toBe(false);
  });

  it("is false for a device that was removed, mid-proof and after", async () => {
    await connected({ pongTimeoutMs: 1_000 });
    const proof = client!.proveAlive("call_answer", 4_000);
    // MUTATION: no deviceRemoved check — the proof ends in the reconnect a
    // removed device must never make, or on the bound.
    client!.markDeviceRemoved();
    // Answered at once, not by the bound: a removed device has nothing to wait for.
    await expect(soon(proof)).resolves.toBe(false);
    await expect(soon(client!.proveAlive("call_answer", 4_000))).resolves.toBe(false);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("shares one probe between concurrent callers", async () => {
    const first = await connected({ pongTimeoutMs: 1_000 });
    const a = client!.proveAlive("call_answer", 5_000);
    const b = client!.proveAlive("call_answer", 5_000);
    expect(b).toBe(a);
    first.reply({ kind: "pong" });
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
    expect(first.pings()).toBe(1);
  });
});
