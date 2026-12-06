/**
 * A subscribe the router answers for the DEVICE, not its topics, is held until
 * the device is served again.
 *
 * A phone waiting for approval subscribed to its public
 * group. The router's device check answered the whole frame DEVICE_PENDING,
 * naming no topic; the answer was dropped here — nothing reported, nothing
 * asked again — while the topic stayed subscribed locally, so opening the chat
 * subscribed nothing either. After approval the archive key handed over to the
 * phone was published on a topic it could not hear, and the group sat on
 * "loading" until the screen was left and opened again.
 */
import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";
import { logger } from "@/infrastructure/logger";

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
  answer(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  subscribes() {
    return this.sent.filter(f => f.kind === "subscribe");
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
    deviceId: async () => "android-1",
    pingIntervalMs: 60_000,
  });
  open = client;
  await client.start();
  for (let i = 0; i < 50 && FakeSocket.last?.readyState !== 1; i++) await sleep(5);
  const refused: string[][] = [];
  const held: string[] = [];
  client.onSubscriptionRefused(t => refused.push(t));
  client.onSubscriptionHeld(code => held.push(code));
  return { client, socket: FakeSocket.last!, refused, held };
}

/** The router's answer to a frame from a device it does not serve. */
function answeredForDevice(id: unknown, code: string, retryable = false) {
  return { kind: "rpc_error", id, error: { code, message: "refused", retryable } };
}

it("holds every topic of a frame answered for the device, and says so", async () => {
  const { client, socket, refused, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  client.subscribe("conversation/g2", () => undefined);
  await sleep(5);
  for (const frame of socket.subscribes()) {
    socket.answer(answeredForDevice(frame.id, "DEVICE_PENDING"));
  }

  // MUTATION: dropping the answer (the bug) says nothing.
  expect(held).toEqual(["DEVICE_PENDING", "DEVICE_PENDING"]);
  // Not a refusal of the topic: no membership grant is coming for it.
  expect(refused).toEqual([]);
  // Not a fault either: asking again cannot change the answer.
  await sleep(1_100);
  expect(socket.subscribes()).toHaveLength(2);
});

it("asks again for the held topics when told the device is served, once", async () => {
  const { client, socket } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  client.subscribe("conversation/g2", () => undefined);
  await sleep(5);
  for (const frame of socket.subscribes()) {
    socket.answer(answeredForDevice(frame.id, "DEVICE_PENDING"));
  }

  client.retakeHeldSubscriptions();
  const again = socket.subscribes().slice(2);
  // MUTATION: a retake that sends nothing leaves both topics deaf.
  expect(again).toHaveLength(1);
  expect((again[0].topics as string[]).sort()).toEqual(["conversation/g1", "conversation/g2"]);

  socket.answer({
    kind: "rpc_result",
    id: again[0].id,
    ok: true,
    result: { subscribed: ["conversation/g1", "conversation/g2"], refused: [] },
  });
  client.retakeHeldSubscriptions();
  // MUTATION: a held set never emptied asks again on every admission.
  expect(socket.subscribes()).toHaveLength(3);
});

it("holds them again when the retake is refused for the device again", async () => {
  // A node behind the approval refuses a device its own roster lists: the topic is held again, not lost.
  const { client, socket, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer(answeredForDevice(socket.subscribes()[0].id, "DEVICE_PENDING"));
  client.retakeHeldSubscriptions();
  socket.answer(answeredForDevice(socket.subscribes()[1].id, "DEVICE_PENDING"));
  expect(held).toEqual(["DEVICE_PENDING", "DEVICE_PENDING"]);

  client.retakeHeldSubscriptions();
  expect(socket.subscribes()).toHaveLength(3);
  expect(socket.subscribes()[2].topics).toEqual(["conversation/g1"]);
});

it("asks again on a backoff when the frame's answer is a retryable fault", async () => {
  // The router's device lookup failed (STORAGE_ERROR, retryable): the caller
  // may well be served, and nothing else would ask again.
  const { client, socket, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer(answeredForDevice(socket.subscribes()[0].id, "STORAGE_ERROR", true));

  expect(held).toEqual([]);
  await sleep(1_100);
  // MUTATION: holding a fault waits for an admission that never comes.
  expect(socket.subscribes()).toHaveLength(2);
  expect(socket.subscribes()[1].topics).toEqual(["conversation/g1"]);
});

it("does not ask again for a held topic it has since let go of", async () => {
  const { client, socket } = await connected();
  const off = client.subscribe("conversation/g1", () => undefined);
  client.subscribe("conversation/g2", () => undefined);
  await sleep(5);
  for (const frame of socket.subscribes()) {
    socket.answer(answeredForDevice(frame.id, "DEVICE_PENDING"));
  }
  off();

  client.retakeHeldSubscriptions();
  const last = socket.sent.at(-1)!;
  expect(last.kind).toBe("subscribe");
  expect(last.topics).toEqual(["conversation/g2"]);
});

it("does not hold a topic let go of before the answer came", async () => {
  const { client, socket, held } = await connected();
  const off = client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  off();
  socket.answer(answeredForDevice(socket.subscribes()[0].id, "DEVICE_PENDING"));
  expect(held).toEqual([]);
});

it("still reads a per-topic answer as one — an error naming its topics is not an answer for the device", async () => {
  const { client, socket, refused, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer({
    kind: "rpc_error",
    id: socket.subscribes()[0].id,
    error: {
      code: "SUBSCRIBE_FAILED",
      message: "x",
      retryable: true,
      details: { subscribed: [], refused: ["conversation/g1"], failed: [] },
    },
  });
  expect(refused).toEqual([["conversation/g1"]]);
  expect(held).toEqual([]);
});

it("reads only answers to its own subscribes — a call refused for the device holds nothing", async () => {
  const { client, socket, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  const call = client.invoke("some.op", {});
  await sleep(5);
  const rpc = socket.sent.find(f => f.kind === "rpc")!;
  socket.answer(answeredForDevice(rpc.id, "DEVICE_PENDING"));

  await expect(call).rejects.toMatchObject({ code: "DEVICE_PENDING" });
  expect(held).toEqual([]);
});

it("lets go of a hold that a later frame for the same topic has bridged", async () => {
  // Let go and taken again while the first frame was in flight: the first
  // frame's late answer holds the topic, the second's bridges it.
  const { client, socket } = await connected();
  const off = client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  off();
  client.subscribe("conversation/g1", () => undefined);
  const [first, second] = socket.subscribes();
  socket.answer(answeredForDevice(first.id, "DEVICE_PENDING"));
  socket.answer({
    kind: "rpc_result",
    id: second.id,
    ok: true,
    result: { subscribed: ["conversation/g1"], refused: [] },
  });

  client.retakeHeldSubscriptions();
  // MUTATION: a bridged answer that leaves the hold asks for a live topic again.
  expect(socket.subscribes()).toHaveLength(2);
});

it("asks once for a held topic, however often it is told before the answer comes", async () => {
  // Admission is heard more than once (the standing is read again on every
  // refusal): the frame already in flight answers for the topic.
  const { client, socket } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer(answeredForDevice(socket.subscribes()[0].id, "DEVICE_PENDING"));

  client.retakeHeldSubscriptions();
  client.retakeHeldSubscriptions();
  // MUTATION: a hold kept after the retake asks again on every call.
  expect(socket.subscribes()).toHaveLength(2);
});

it("lets go of every hold on a reconnect — the new socket's batch asks for every topic", async () => {
  const { client, socket } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer(answeredForDevice(socket.subscribes()[0].id, "DEVICE_PENDING"));

  client.forceReconnect();
  for (
    let i = 0;
    i < 50 && (FakeSocket.last === socket || FakeSocket.last?.readyState !== 1);
    i++
  ) {
    await sleep(5);
  }
  const fresh = FakeSocket.last!;
  expect(fresh.subscribes()).toHaveLength(1);

  // Before the batch is answered: the batch already asks for the topic.
  client.retakeHeldSubscriptions();
  // MUTATION: a hold carried over to the new socket asks for it a second time.
  expect(fresh.subscribes()).toHaveLength(1);
});

it("asks again for a frame answered with a transient code that names no `retryable`", async () => {
  // The gateway can leave the field out: retryable is decided as
  // every RpcError decides it, never read as "not retryable".
  const { client, socket, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer({
    kind: "rpc_error",
    id: socket.subscribes()[0].id,
    error: { code: "INVOKE_FAILED", message: "x" },
  });

  expect(held).toEqual([]);
  await sleep(1_100);
  // MUTATION: `retryable === true` holds it until an admission that never comes.
  expect(socket.subscribes()).toHaveLength(2);
});

describe("a topic is never both held and asked again on a backoff", () => {
  // Two frames for one topic in flight: let go and taken again before the
  // first was answered. Whichever answer comes last decides what it waits on.
  async function twoFrames() {
    const ctx = await connected();
    const off = ctx.client.subscribe("conversation/g1", () => undefined);
    await sleep(5);
    off();
    ctx.client.subscribe("conversation/g1", () => undefined);
    const [first, second] = ctx.socket.subscribes();
    return { ...ctx, first, second };
  }

  it("a fault after a hold is retried, and not asked for again by the admission", async () => {
    const { client, socket, first, second } = await twoFrames();
    socket.answer(answeredForDevice(first.id, "DEVICE_PENDING"));
    socket.answer(answeredForDevice(second.id, "STORAGE_ERROR", true));
    client.retakeHeldSubscriptions();
    // MUTATION: a hold kept through the fault asks now AND on the backoff.
    expect(socket.subscribes()).toHaveLength(2);
    await sleep(1_100);
    expect(socket.subscribes()).toHaveLength(3);
  });

  it("a hold after a fault is not retried on the backoff", async () => {
    const { socket, first, second } = await twoFrames();
    socket.answer(answeredForDevice(first.id, "STORAGE_ERROR", true));
    socket.answer(answeredForDevice(second.id, "DEVICE_PENDING"));
    await sleep(1_100);
    // MUTATION: a failure kept through the hold asks while the device is unserved.
    expect(socket.subscribes()).toHaveLength(2);
  });

  it("a refusal after a hold waits for the grant, not the admission", async () => {
    const { client, socket, refused, first, second } = await twoFrames();
    socket.answer(answeredForDevice(first.id, "DEVICE_PENDING"));
    socket.answer({
      kind: "rpc_result",
      id: second.id,
      ok: true,
      result: { subscribed: [], refused: ["conversation/g1"] },
    });
    client.retakeHeldSubscriptions();
    expect(refused).toEqual([["conversation/g1"]]);
    // MUTATION: a hold kept through the refusal asks for it on admission.
    expect(socket.subscribes()).toHaveLength(2);
  });

  it("a per-topic error that bridged it lets go of the hold", async () => {
    const { client, socket, first, second } = await twoFrames();
    socket.answer(answeredForDevice(first.id, "DEVICE_PENDING"));
    socket.answer({
      kind: "rpc_error",
      id: second.id,
      error: {
        code: "SUBSCRIBE_FAILED",
        message: "x",
        retryable: true,
        details: { subscribed: ["conversation/g1"], refused: [], failed: [] },
      },
    });
    client.retakeHeldSubscriptions();
    // MUTATION: the `details.subscribed` branch leaving the hold asks again.
    expect(socket.subscribes()).toHaveLength(2);
  });
});

it("takes the router at its word when it says whether the answer is retryable", async () => {
  // The table of transient codes decides only a field left out.
  const { client, socket, held } = await connected();
  client.subscribe("conversation/g1", () => undefined);
  await sleep(5);
  socket.answer(answeredForDevice(socket.subscribes()[0].id, "STORAGE_ERROR", false));

  // MUTATION: the table alone retries what the router said not to.
  expect(held).toEqual(["STORAGE_ERROR"]);
  await sleep(1_100);
  expect(socket.subscribes()).toHaveLength(1);
});

describe("the gateway's restricted session holds a subscribe on the first refusal", () => {
  // A device joining an account asked again at 1, 2 and 4 s
  // (warn ws.subscribe_failed) for ~15 s, until a sync page said DEVICE_PENDING.
  it("holds at once at info, asks nothing again on a backoff, and retakes when told", async () => {
    const warn = jest.spyOn(logger, "warn");
    const info = jest.spyOn(logger, "info");
    const { client, socket, held } = await connected();
    client.subscribe("conversation/g1", () => undefined);
    await sleep(5);
    // The gateway's own word is transient (isTransientRpcCode): the bug.
    socket.answer(answeredForDevice(socket.subscribes()[0].id, "DEVICE_PENDING_APPROVAL", true));

    expect(held).toEqual(["DEVICE_PENDING_APPROVAL"]);
    expect(info).toHaveBeenCalledWith("ws.subscribe_held", {
      code: "DEVICE_PENDING_APPROVAL",
      topics: ["conversation/g1"],
    });
    await sleep(1_100);
    // MUTATION: leaving the code out of the held refusals retries at 1 s.
    expect(socket.subscribes()).toHaveLength(1);
    expect(warn.mock.calls.filter(([event]) => event === "ws.subscribe_failed")).toEqual([]);

    client.retakeHeldSubscriptions();
    expect(socket.subscribes()).toHaveLength(2);
    expect(socket.subscribes()[1].topics).toEqual(["conversation/g1"]);
    warn.mockRestore();
    info.mockRestore();
  });

  /** The session manager minted a token; the gateway acknowledges the in-place swap. */
  async function swapToken(client: WsRpcClient, socket: FakeSocket, ok = true) {
    (client as unknown as { handleJwtRefreshed(jwt: string): void }).handleJwtRefreshed("jwt-2");
    expect(socket.sent.at(-1)).toMatchObject({ __orama: "auth.refresh", jwt: "jwt-2" });
    socket.answer({ __orama_ack: "auth.refresh", ok });
  }
  const restricted = (socket: FakeSocket, n: number) =>
    socket.answer(answeredForDevice(socket.subscribes()[n].id, "DEVICE_PENDING_APPROVAL", true));

  it("retakes its restricted holds itself once the token swap is acknowledged, whatever listener ran first", async () => {
    const { client, socket } = await connected();
    client.subscribe("conversation/g1", () => undefined);
    await sleep(5);
    restricted(socket, 0);
    expect(socket.subscribes()).toHaveLength(1);

    await swapToken(client, socket);
    // MUTATION: no retake in the swap's ack handler leaves the topic deaf.
    expect(socket.subscribes()).toHaveLength(2);
    expect(socket.subscribes()[1].topics).toEqual(["conversation/g1"]);
  });

  it("does not retake after a swap the gateway rejected", async () => {
    const { client, socket } = await connected();
    client.subscribe("conversation/g1", () => undefined);
    await sleep(5);
    restricted(socket, 0);
    await swapToken(client, socket, false);
    expect(socket.subscribes()).toHaveLength(1);
  });

  it("says a retake refused again at info, keeps the topic held, and does not retake on the next swap", async () => {
    const info = jest.spyOn(logger, "info");
    const { client, socket } = await connected();
    client.subscribe("conversation/g1", () => undefined);
    await sleep(5);
    restricted(socket, 0);
    await swapToken(client, socket);
    restricted(socket, 1); // the gateway has not opened the session yet
    expect(info).toHaveBeenCalledWith("session.restricted_retake_refused", {
      topics: ["conversation/g1"],
    });

    await swapToken(client, socket);
    // MUTATION: no refused-again flag retakes on every token swap.
    expect(socket.subscribes()).toHaveLength(2);

    // The standing moved (admitted): asked again, and the hold starts afresh.
    client.retakeHeldSubscriptions();
    expect(socket.subscribes()).toHaveLength(3);
    info.mockRestore();
  });

  it("does not retake a topic bridged or let go of meanwhile", async () => {
    const { client, socket } = await connected();
    const off = client.subscribe("conversation/g1", () => undefined);
    client.subscribe("conversation/g2", () => undefined);
    await sleep(5);
    restricted(socket, 0);
    restricted(socket, 1);
    off();
    await swapToken(client, socket);
    expect(
      socket
        .subscribes()
        .slice(2)
        .map(f => f.topics),
    ).toEqual([["conversation/g2"]]);
  });
});
