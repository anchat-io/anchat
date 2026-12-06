/**
 * Every frame names the device it is sent from.
 *
 * The router refuses a device its account removed on every call and every
 * subscription (`oh.ConnectionRefusal`) — which it can do only if the frame
 * says which device it is. A frame without it is an unprovisioned install's,
 * and is not refused.
 */
import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";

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
}

let open: WsRpcClient | null = null;
afterEach(async () => {
  // Stopped even when an assertion failed, or its timers hold the run open.
  await open?.stop();
  open = null;
});

async function connected(deviceId: () => Promise<string | null>) {
  const client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => "jwt",
    WebSocketImpl: FakeSocket as never,
    deviceId,
    pingIntervalMs: 60_000,
  });
  open = client;
  await client.start();
  for (let i = 0; i < 50 && FakeSocket.last?.readyState !== 1; i++) await sleep(5);
  return client;
}

it("states this device on every call and subscription", async () => {
  const client = await connected(async () => "android-1f2e");
  client.subscribe("user/me/feed", () => undefined);
  void client.invoke("conversation.update", { conversation_id: "c" }).catch(() => undefined);
  await sleep(10);

  const frames = FakeSocket.last!.sent.filter(f => f.kind === "rpc" || f.kind === "subscribe");
  expect(frames.map(f => f.kind).sort()).toEqual(["rpc", "subscribe"]);
  for (const f of frames) expect(f.device_id).toBe("android-1f2e");
});

it("states none before the install has provisioned", async () => {
  const client = await connected(async () => null);
  void client.invoke("user.create", {}).catch(() => undefined);
  await sleep(10);

  const rpc = FakeSocket.last!.sent.find(f => f.kind === "rpc");
  expect(rpc).toBeDefined();
  expect(rpc).not.toHaveProperty("device_id");
});
