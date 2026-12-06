/**
 * A socket that stays open and answers nothing is closed and replaced.
 *
 * The 12/06 incident: a gateway node stopped servicing every RPC and delivered
 * no event while its WebSocket stayed open. Reconnect fired only on a close, so
 * the device sat on the dead pipe — call.start timing out three times, presence
 * five — until the app was killed. The ticket asked for a counter of
 * consecutive TIMEOUTs; the keepalive (`probe` in WsRpcClient) is that
 * detector's stricter form and already stands: ONE rule, in one place — nothing
 * at all arrived on the socket within the keepalive window → close it, say why,
 * and fail what was written to it as lost. A counter of timeouts beside it
 * would be a second rule with a second set of timers to be wrong together.
 *
 * What these specs pin, with the real default windows (30 s ping, 10 s pong,
 * 30 s round trip) under fake time:
 *  - N requests timing out on a silent socket end in exactly ONE reconnect, at
 *    the keepalive window and not before, with the reason in the log;
 *  - a request still in flight then fails as lost (`answerLost`), which is the
 *    semantics the outbox already spends an attempt on;
 *  - requests timing out on a socket that still delivers frames (an event, a
 *    pong) do not reconnect — a slow node is not a dead one.
 */
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
}));

import { logger } from "@/infrastructure/logger";
import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";
import { RpcError } from "@/infrastructure/sync/types";

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closes: Array<{ code?: number; reason?: string }> = [];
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
  close(code?: number, reason?: string) {
    this.closes.push({ code, reason });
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
let warn: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  await client?.stop();
  client = null;
  FakeSocket.all = [];
  jest.useRealTimers();
});

/** The defaults the app runs with: 30 s ping, 10 s pong, 30 s round trip. */
async function connected(): Promise<FakeSocket> {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
  });
  await client.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(FakeSocket.all[0].readyState).toBe(1);
  return FakeSocket.all[0];
}

/** A call, with its outcome recorded instead of thrown. */
function call(op: string, timeoutMs?: number) {
  const outcome: { error: RpcError | null; ok: boolean } = { error: null, ok: false };
  client!
    .invoke(op, {}, timeoutMs === undefined ? {} : { timeoutMs })
    .then(() => {
      outcome.ok = true;
    })
    .catch(err => {
      outcome.error = err as RpcError;
    });
  return outcome;
}

const livenessFailures = () => warn.mock.calls.filter(c => c[0] === "ws.liveness_failed");

it("replaces a silent socket once, at the keepalive window, after N timeouts", async () => {
  const first = await connected();

  // The incident's shape: several calls written to a node that answers none.
  const timedOut = [call("call.start"), call("presence.update"), call("turn.credentials")];
  await jest.advanceTimersByTimeAsync(10_000);
  // One whose own budget outlasts the keepalive: still in flight when the verdict comes.
  const inFlight = call("signaling.relay", 120_000);

  // t = 30 s: the three round-trip budgets end, and the keepalive pings. Calls
  // are in flight, so the window is the round-trip budget: 30 s more.
  await jest.advanceTimersByTimeAsync(20_000);
  expect(first.pings()).toBe(1);
  for (const o of timedOut) expect(o.error?.code).toBe("TIMEOUT");
  expect(inFlight.error).toBeNull();

  // Nothing arrived since the ping, yet the socket is not given up on a moment
  // before its window ends: no timer of ours beside the keepalive's.
  await jest.advanceTimersByTimeAsync(29_000);
  expect(FakeSocket.all).toHaveLength(1);
  expect(livenessFailures()).toHaveLength(0);

  // t = 60 s.
  await jest.advanceTimersByTimeAsync(1_000);
  expect(FakeSocket.all).toHaveLength(2);
  expect(first.closes).toEqual([{ code: 4000, reason: "force_reconnect" }]);
  expect(livenessFailures()).toEqual([
    ["ws.liveness_failed", { reason: "keepalive", window_ms: 30_000, pending: 1 }],
  ]);

  // The call written to the dead socket fails as LOST, retryable: the outbox
  // resends it under the same idempotency key.
  expect(inFlight.error).toBeInstanceOf(RpcError);
  expect(inFlight.error?.code).toBe("NOT_CONNECTED");
  expect(inFlight.error?.retryable).toBe(true);
  expect(inFlight.error?.details).toEqual({ answerLost: true });

  // One reconnect, not a cascade.
  await jest.advanceTimersByTimeAsync(5_000);
  expect(FakeSocket.all).toHaveLength(2);
  expect(livenessFailures()).toHaveLength(1);
});

it("gives an idle socket only the pong window", async () => {
  const first = await connected();

  await jest.advanceTimersByTimeAsync(30_000); // the ping
  expect(first.pings()).toBe(1);
  await jest.advanceTimersByTimeAsync(9_900);
  expect(FakeSocket.all).toHaveLength(1);

  await jest.advanceTimersByTimeAsync(100);
  expect(FakeSocket.all).toHaveLength(2);
  expect(livenessFailures()).toEqual([
    ["ws.liveness_failed", { reason: "keepalive", window_ms: 10_000, pending: 0 }],
  ]);
});

it("does not reconnect while events keep arriving, however many calls time out", async () => {
  // A slow node is not a dead one: any frame resets the verdict.
  const first = await connected();
  const timedOut: Array<ReturnType<typeof call>> = [];
  for (let t = 0; t < 300_000; t += 10_000) {
    if (t % 60_000 === 0) timedOut.push(call("presence.update"), call("call.start"));
    first.reply({ kind: "event", topic: "t", seq: 1, type: "x", data: {} });
    await jest.advanceTimersByTimeAsync(10_000);
  }

  for (const o of timedOut) expect(o.error?.code).toBe("TIMEOUT");
  expect(timedOut.length).toBeGreaterThanOrEqual(10);
  expect(FakeSocket.all).toHaveLength(1);
  expect(livenessFailures()).toHaveLength(0);
});

it("does not reconnect while pongs keep arriving, however many calls time out", async () => {
  const first = await connected();
  const timedOut: Array<ReturnType<typeof call>> = [];
  for (let t = 0; t < 300_000; t += 5_000) {
    if (t % 60_000 === 0) timedOut.push(call("presence.update"), call("call.start"));
    if (first.pings() > 0) first.reply({ kind: "pong" });
    await jest.advanceTimersByTimeAsync(5_000);
  }

  for (const o of timedOut) expect(o.error?.code).toBe("TIMEOUT");
  expect(first.pings()).toBeGreaterThanOrEqual(9);
  expect(FakeSocket.all).toHaveLength(1);
  expect(livenessFailures()).toHaveLength(0);
});
