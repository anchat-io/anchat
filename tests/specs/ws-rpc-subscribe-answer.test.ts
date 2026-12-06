/**
 * A subscribe is answered with the topics the router did NOT bridge.
 *
 * A member re-admitted to a group opened it before
 * their acceptance landed. The router refused the subscription and answered
 * "subscribed"; the answer was dropped here as an unknown id anyway, so nothing
 * could tell a refused subscription from a live one, and a key handed over to
 * the member was published on a topic they could not hear.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { SUBSCRIBE_FRAME_TOPICS, WsRpcClient } from "@/infrastructure/sync/WsRpcClient";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static last: FakeSocket | null = null;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(_url: string) {
    FakeSocket.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  /** A frame from the router. */
  answer(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  subscribeFor(topic: string) {
    return this.sent.find(
      f => f.kind === "subscribe" && (f.topics as string[] | undefined)?.includes(topic),
    );
  }
}

let open: WsRpcClient | null = null;
afterEach(async () => {
  await open?.stop();
  open = null;
});

async function connected() {
  const client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
  });
  open = client;
  await client.start();
  for (let i = 0; i < 50 && FakeSocket.last?.readyState !== 1; i++) await sleep(5);
  const reported: string[][] = [];
  client.onSubscriptionRefused(topics => reported.push(topics));
  return { client, socket: FakeSocket.last!, reported };
}

it("reports the topics a subscribe was refused", async () => {
  const { client, socket, reported } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);

  socket.answer({
    kind: "rpc_result",
    id: socket.subscribeFor("conversation/g1")!.id,
    ok: true,
    result: { subscribed: [], refused: ["conversation/g1"] },
  });

  expect(reported).toEqual([["conversation/g1"]]);
});

it("reports nothing when every topic was bridged", async () => {
  const { client, socket, reported } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);

  socket.answer({
    kind: "rpc_result",
    id: socket.subscribeFor("conversation/g1")!.id,
    ok: true,
    result: { subscribed: ["conversation/g1"], refused: [] },
  });

  expect(reported).toEqual([]);
});

it("reports only what was refused when a subscribe failed — a failure is not a refusal", async () => {
  const { client, socket, reported } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  client.subscribe("conversation/g2", () => undefined);
  await sleep(5);

  socket.answer({
    kind: "rpc_error",
    id: socket.subscribeFor("conversation/g2")!.id,
    error: {
      code: "SUBSCRIBE_FAILED",
      message: "failed to bridge conversation/g2",
      retryable: true,
      details: { subscribed: [], refused: ["conversation/g1"], failed: ["conversation/g2"] },
    },
  });

  expect(reported).toEqual([["conversation/g1"]]);
});

it("asks again for a topic whose subscribe failed, until it is bridged — no grant is coming for it", async () => {
  // A failed membership read is said as `failed`: the caller may well be a
  // member, so waiting for a grant would leave the topic deaf for good.
  const { client, socket, reported } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  const failedFrame = (id: unknown) => ({
    kind: "rpc_error",
    id,
    error: {
      code: "SUBSCRIBE_FAILED",
      message: "failed to bridge conversation/g1",
      retryable: true,
      details: { subscribed: [], refused: [], failed: ["conversation/g1"] },
    },
  });
  socket.answer(failedFrame(socket.subscribeFor("conversation/g1")!.id));

  await sleep(1_100);
  const asked = socket.sent.filter(
    f => f.kind === "subscribe" && (f.topics as string[]).includes("conversation/g1"),
  );
  expect(asked).toHaveLength(2);

  socket.answer({
    kind: "rpc_result",
    id: asked[1].id,
    ok: true,
    result: { subscribed: ["conversation/g1"], refused: [] },
  });
  await sleep(2_100);
  expect(
    socket.sent.filter(
      f => f.kind === "subscribe" && (f.topics as string[]).includes("conversation/g1"),
    ),
  ).toHaveLength(2);
  expect(reported).toEqual([]);
});

it("does not ask again for a failed topic it has since let go of", async () => {
  const { client, socket } = await connected();
  const off = client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer({
    kind: "rpc_error",
    id: socket.subscribeFor("conversation/g1")!.id,
    error: {
      code: "SUBSCRIBE_FAILED",
      message: "x",
      retryable: true,
      details: { subscribed: [], refused: [], failed: ["conversation/g1"] },
    },
  });
  off();

  await sleep(1_100);
  expect(
    socket.sent.filter(
      f => f.kind === "subscribe" && (f.topics as string[]).includes("conversation/g1"),
    ),
  ).toHaveLength(1);
});

it("does not report a topic this client let go of before the answer came", async () => {
  const { client, socket, reported } = await connected();
  const off = client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  off();

  socket.answer({
    kind: "rpc_result",
    id: socket.subscribeFor("conversation/g1")!.id,
    ok: true,
    result: { subscribed: [], refused: ["conversation/g1"] },
  });

  expect(reported).toEqual([]);
});

it("reads only answers to its own subscribes — a call's result naming `refused` is not one", async () => {
  const { client, socket, reported } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  const call = client.invoke("some.op", {});
  await sleep(5);
  const rpc = socket.sent.find(f => f.kind === "rpc")!;

  socket.answer({
    kind: "rpc_result",
    id: rpc.id,
    ok: true,
    result: { refused: ["conversation/g1"] },
  });

  await expect(call).resolves.toEqual({ refused: ["conversation/g1"] });
  expect(reported).toEqual([]);
});

it("asks again only for what is still failing — a topic bridged since is left alone", async () => {
  const { client, socket } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  client.subscribe("conversation/g2", () => undefined);
  await sleep(5);
  const fail = (id: unknown, topic: string) =>
    socket.answer({
      kind: "rpc_error",
      id,
      error: {
        code: "SUBSCRIBE_FAILED",
        message: "x",
        retryable: true,
        details: { subscribed: [], refused: [], failed: [topic] },
      },
    });

  fail(socket.subscribeFor("conversation/g1")!.id, "conversation/g1");
  await sleep(1_100);
  const retry = socket.sent.filter(f => f.kind === "subscribe").at(-1)!;
  socket.answer({
    kind: "rpc_result",
    id: retry.id,
    ok: true,
    result: { subscribed: ["conversation/g1"], refused: [] },
  });

  fail(socket.subscribeFor("conversation/g2")!.id, "conversation/g2");
  await sleep(1_100);
  expect(socket.sent.filter(f => f.kind === "subscribe").at(-1)!.topics).toEqual([
    "conversation/g2",
  ]);
});

describe("torn-down bridges and the router's frame bound", () => {
  it("a bridge the router tore down is reported as refused, so it is taken again once it may be read", async () => {
    const { client, socket, reported } = await connected();
    client.subscribe("conversation/g1", () => undefined);
    client.subscribe("conversation/g2", () => undefined);
    await sleep(5);

    socket.answer({
      kind: "subscriptions_ended",
      topics: ["conversation/g2", "conversation/never-held"],
      reasons: { "conversation/g2": "not_a_reader" },
    });

    // MUTATION: the frame dropped as unknown — a member removed and re-added in
    // the minute stays deaf on g2 until the next reconnect.
    expect(reported).toEqual([["conversation/g2"]]);
  });

  it("a reconnect's topics go in frames the router takes, every topic in one of them", async () => {
    const { client, socket } = await connected();
    const topics = Array.from({ length: 450 }, (_, i) => `conversation/c${i}`);
    for (const t of topics) client.subscribe(t, () => undefined);
    socket.sent.length = 0;
    // The reconnect sends every held topic again.
    socket.onclose?.({ code: 1006, reason: "gone" });
    // The first reconnect waits RECONNECT_BACKOFF_MS[0] ± 20 % jitter: wait past
    // its longest, not one second (which the jitter overran about one run in two).
    for (let i = 0; i < 200 && FakeSocket.last === socket; i++) await sleep(10);
    expect(FakeSocket.last).not.toBe(socket);
    const next = FakeSocket.last!;
    // The frames go out one after another: wait until every held topic has gone
    // (or the bound passes), not for the first frame alone — reading after the
    // first frame failed whenever the rest had not been written yet.
    const sentTopics = () =>
      next.sent.filter(f => f.kind === "subscribe").flatMap(f => f.topics as string[]).length;
    for (let i = 0; i < 300 && sentTopics() < topics.length; i++) await sleep(10);
    const frames = next.sent.filter(f => f.kind === "subscribe");
    const sizes = frames.map(f => (f.topics as string[]).length);
    // MUTATION: one frame of 450 — refused whole by the router's bound.
    expect(Math.max(...sizes)).toBeLessThanOrEqual(200);
    expect(frames.flatMap(f => f.topics as string[]).sort()).toEqual([...topics].sort());
  });

  it("the client's frame bound is the router's", () => {
    const router = readFileSync(
      join(__dirname, "..", "..", "serverless", "rpc-router", "function.go"),
      "utf8",
    );
    expect(router).toMatch(
      new RegExp(`const maxTopicsPerSubscribe = ${SUBSCRIBE_FRAME_TOPICS}\\b`),
    );
  });
});
