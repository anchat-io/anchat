/**
 * The rpc-router socket answers each way the gateway closes it (Orama 0.3,
 * `pkg/gateway/wssession`):
 *   - 4401, the token expired unrefreshed: renew, and reconnect at once;
 *   - 4403, revoked: the same token is refused again — wait for a different
 *     one from the session manager, and open nothing before it;
 *   - 4503, the session could not be checked: the usual backoff;
 *   - 4403 with an attestation policy's final code: said
 *     to the app, and no renewal asked for — none admits the build or device.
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
import { WS_CLOSE } from "@/infrastructure/sync/types";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static all: FakeSocket[] = [];
  /** How many of the next sockets the gateway refuses at their upgrade (1006, never open). */
  static refuseUpgrades = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
    if (FakeSocket.refuseUpgrades > 0) {
      FakeSocket.refuseUpgrades--;
      setTimeout(() => {
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: "", wasClean: false });
      }, 0);
      return;
    }
    setTimeout(() => {
      if (this.readyState === 0) this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  closedByGateway(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: true });
  }
}

let token = "jwt-1";
let client: WsRpcClient | null = null;
let refusals: string[] = [];
let probes: string[] = [];
let probeAnswer: string | null = null;
let probeFails = 0;

function newClient(extra: Partial<WsRpcClientOptions> = {}) {
  client = new WsRpcClient({
    onPolicyRefused: code => void refusals.push(code),
    upgradeRefusal: async t => {
      probes.push(t);
      if (probeFails > 0) {
        probeFails--;
        throw new Error("offline");
      }
      return probeAnswer;
    },
    url: "wss://gateway.test/ws",
    getAuthToken: async () => token,
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "ios-1",
    pingIntervalMs: 60_000,
    ...extra,
  });
  return client;
}

async function connected(extra: Partial<WsRpcClientOptions> = {}) {
  client = newClient(extra);
  await client.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  return FakeSocket.all[0];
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
  refusals = [];
  probes = [];
  probeAnswer = null;
  probeFails = 0;
  FakeSocket.refuseUpgrades = 0;
});

it("on 4401 renews the session and reconnects at once, on the new token", async () => {
  const first = await connected();
  token = "jwt-2";
  first.closedByGateway(WS_CLOSE.EXPIRED);

  // Under the 800 ms a backoff reconnect takes at the least (1 s − 20 %).
  await until(() => FakeSocket.all.length === 2, 600);
  expect(mockManager.refreshes).toBe(1);
  expect(FakeSocket.all).toHaveLength(2);
  expect(FakeSocket.all[1].url).toContain("jwt=jwt-2");
});

it("on 4403 opens nothing on the revoked token, and reconnects on a different one", async () => {
  const first = await connected();
  first.closedByGateway(WS_CLOSE.REVOKED);

  await sleep(1_500); // past the 1 s backoff a plain drop would reconnect after
  expect(mockManager.refreshes).toBe(1);
  expect(FakeSocket.all).toHaveLength(1);
  expect(client!.getConnectionState()).toBe("disconnected");

  // The manager hands out the same token again: still nothing.
  mockManager.emitRefreshed("jwt-1");
  await sleep(50);
  expect(FakeSocket.all).toHaveLength(1);

  token = "jwt-2";
  mockManager.emitRefreshed("jwt-2");
  await until(() => FakeSocket.all[1]?.readyState === 1);
  expect(FakeSocket.all).toHaveLength(2);
  expect(FakeSocket.all[1].url).toContain("jwt=jwt-2");
});

it("on 4503 reconnects after the usual backoff, on the same credential", async () => {
  const first = await connected();
  first.closedByGateway(WS_CLOSE.UNAVAILABLE);

  await sleep(100);
  expect(FakeSocket.all).toHaveLength(1);
  expect(mockManager.refreshes).toBe(0);

  await until(() => FakeSocket.all.length === 2, 2_000);
  expect(FakeSocket.all).toHaveLength(2);
  expect(FakeSocket.all[1].url).toContain("jwt=jwt-1");
});

it("after 4403, a socket reopened another way on a new token stops the wait", async () => {
  const first = await connected();
  first.closedByGateway(WS_CLOSE.REVOKED);
  await sleep(20);

  // The app comes to the foreground with a different session already in hand.
  token = "jwt-2";
  client!.forceReconnect();
  await until(() => FakeSocket.all[1]?.readyState === 1);
  expect(FakeSocket.all).toHaveLength(2);

  // A later renewal is handed to the open socket in place, not a third socket.
  mockManager.emitRefreshed("jwt-3");
  await sleep(50);
  expect(FakeSocket.all).toHaveLength(2);
});

it("on 4403 with a policy's final code, says it and asks for no renewal", async () => {
  const first = await connected();
  first.closedByGateway(WS_CLOSE.REVOKED, "APP_UPDATE_REQUIRED");

  await sleep(1_500);
  expect(refusals).toEqual(["APP_UPDATE_REQUIRED"]);
  // MUTATION: renewing anyway — a new token the policy refuses again, every
  // quarter hour, each one a socket opened for nothing.
  expect(mockManager.refreshes).toBe(0);
  expect(FakeSocket.all).toHaveLength(1);
  expect(client!.getConnectionState()).toBe("disconnected");

  // The next scheduled renewal's token is tried once.
  token = "jwt-2";
  mockManager.emitRefreshed("jwt-2");
  await until(() => FakeSocket.all.length === 2);
  expect(FakeSocket.all[1].url).toContain("jwt=jwt-2");
});

it("on 4403 ATTESTATION_REQUIRED hands the attestation to the app, and reopens on its token", async () => {
  const first = await connected();
  first.closedByGateway(WS_CLOSE.REVOKED, "ATTESTATION_REQUIRED");
  await until(() => refusals.length === 1);
  // MUTATION: renewed instead — the renewal judges the attestation by this
  // app's reckoning, finds none owed, and the socket waits forever.
  expect(refusals).toEqual(["ATTESTATION_REQUIRED"]);
  expect(mockManager.refreshes).toBe(0);

  token = "jwt-attested";
  mockManager.emitRefreshed("jwt-attested");
  await until(() => FakeSocket.all[1]?.readyState === 1);
  expect(FakeSocket.all[1].url).toContain("jwt=jwt-attested");
});

it("with nobody to attest, a 4403 ATTESTATION_REQUIRED renews — the renewal attests by need", async () => {
  const first = await connected({ onPolicyRefused: undefined });
  first.closedByGateway(WS_CLOSE.REVOKED, "ATTESTATION_REQUIRED");
  await until(() => mockManager.refreshes === 1);
  expect(mockManager.refreshes).toBe(1);
});

it("asks the gateway why a socket never opened, once per token, and acts on the policy's answer", async () => {
  FakeSocket.refuseUpgrades = 1;
  probeAnswer = "ATTESTATION_INVALID";
  await newClient().start();
  await until(() => refusals.length === 1);
  // MUTATION: a refused upgrade read as a network drop — "Reconnecting…"
  // forever, and the user never told why.
  expect(probes).toEqual(["jwt-1"]);
  expect(refusals).toEqual(["ATTESTATION_INVALID"]);
  await sleep(1_500);
  expect(FakeSocket.all).toHaveLength(1);
  expect(client!.getConnectionState()).toBe("disconnected");
});

it("a socket that never opened for any other reason reconnects as usual, and is asked about once", async () => {
  FakeSocket.refuseUpgrades = 2;
  await newClient().start();
  await until(() => FakeSocket.all.length === 3, 5_000);
  expect(FakeSocket.all).toHaveLength(3);
  // MUTATION: asked on every failed open — offline, one request per backoff
  // step for nothing.
  expect(probes).toEqual(["jwt-1"]);
  expect(refusals).toEqual([]);
});

it("a question about a refused upgrade that got no answer is asked again", async () => {
  FakeSocket.refuseUpgrades = 2;
  probeFails = 1;
  probeAnswer = "APP_UPDATE_REQUIRED";
  await newClient().start();
  await until(() => refusals.length === 1, 5_000);
  // MUTATION: counted as asked before the answer — offline once, and the
  // refusal of this token is never read.
  expect(probes).toEqual(["jwt-1", "jwt-1"]);
  expect(refusals).toEqual(["APP_UPDATE_REQUIRED"]);
});

it("an answer about a refused upgrade that a renewal overtook reopens on the new token", async () => {
  FakeSocket.refuseUpgrades = 1;
  probeAnswer = "ATTESTATION_INVALID";
  let release!: () => void;
  const answered = new Promise<void>(r => (release = r));
  client = newClient({
    upgradeRefusal: async t => {
      probes.push(t);
      await answered;
      return probeAnswer;
    },
  });
  await client.start();
  await until(() => probes.length === 1);
  token = "jwt-2";
  mockManager.emitRefreshed("jwt-2");
  release();
  await until(() => FakeSocket.all[1]?.readyState === 1);
  // MUTATION: the old token's refusal acted on — the socket waits for a
  // token that already came.
  expect(refusals).toEqual([]);
  expect(FakeSocket.all[1].url).toContain("jwt=jwt-2");
});

it("an upgrade refused as DEVICE_REVOKED stops reconnecting and asks for one forced refresh", async () => {
  // Recovery.cancel denied the recovering phone's session; every upgrade was
  // refused 403 DEVICE_REVOKED, read as no answer, and the socket reconnected for ever while the
  // recovery screen said "Couldn't check on the recovery" (ADM-009). The refresh is where the
  // gateway's word is judged (and a stopped recovery is said on its own screen).
  FakeSocket.refuseUpgrades = 1;
  probeAnswer = "DEVICE_REVOKED";
  await newClient().start();
  await until(() => mockManager.refreshes === 1);
  // MUTATION: DEVICE_REVOKED left to the generic branch — a second socket on the same token.
  expect(mockManager.refreshes).toBe(1);
  await sleep(1_500);
  expect(FakeSocket.all).toHaveLength(1);
  // Not a policy refusal: the app is not told to update or attest.
  expect(refusals).toEqual([]);
  expect(client!.getConnectionState()).toBe("disconnected");
});

it("an answer to a question a forced reconnect superseded is not acted on, nor counted", async () => {
  FakeSocket.refuseUpgrades = 2;
  probeAnswer = "ATTESTATION_INVALID";
  let release!: () => void;
  const answered = new Promise<void>(r => (release = r));
  let first = true;
  client = newClient({
    upgradeRefusal: async t => {
      probes.push(t);
      if (first) {
        first = false;
        await answered;
      }
      return probeAnswer;
    },
  });
  await client.start();
  await until(() => probes.length === 1);
  client.forceReconnect(); // the app came to the foreground
  release();
  await until(() => refusals.length === 1, 3_000);
  // MUTATION: counted when asked — the second refused upgrade of the same
  // token is never read.
  expect(probes).toEqual(["jwt-1", "jwt-1"]);
  expect(refusals).toEqual(["ATTESTATION_INVALID"]);
});

it("a renewal announced before the question is not taken for one that overtook it", async () => {
  const first = await connected();
  mockManager.emitRefreshed("jwt-1"); // handed to the open socket in place
  // A tier-1 renewal installs its token before announcing it (it attests
  // first): the next socket opens on it, and is refused.
  token = "jwt-2";
  FakeSocket.refuseUpgrades = 1;
  probeAnswer = "ATTESTATION_INVALID";
  first.closedByGateway(WS_CLOSE.UNAVAILABLE);
  await until(() => refusals.length === 1, 3_000);
  // MUTATION: the last announced token kept — jwt-1 read as a renewal that
  // overtook the question, and the refusal of jwt-2 never acted on.
  expect(refusals).toEqual(["ATTESTATION_INVALID"]);
});
