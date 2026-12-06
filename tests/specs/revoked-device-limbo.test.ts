/**
 * Seen on a Pixel: a device its account removed stayed in
 * limbo instead of erasing itself.
 *
 *   13:21:59.561 senderTrust.refreshed {"attempt":2}       (the own-roster review for the approval)
 *   13:22:09.024 sync.device_removed                       (the router refuses: DEVICE_REVOKED)
 *   13:22:16.121 ws.closed {"code":4410}                   (the gateway cuts the device)
 *   13:22:49.056 senderTrust.refresh_failed "roster.chain not sent — no connection"
 *
 * The refusal DID ask for the own-roster review, through the sender-trust
 * refresher, whose 30 s cooldown (made against a forgery asking in a loop) held
 * it until 13:22:29: after the cut, when the roster can no longer be fetched.
 * The review a DEVICE_REVOKED refusal owes is its own, immediate and once per
 * burst (`revokedRosterReview`); and the 4410 cut is a fact of its own that
 * ends the reconnect loop and asks the session manager for the refresh whose
 * answer erases the device.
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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { logger } from "@/infrastructure/logger";
import { WsRpcClient, type WsRpcClientOptions } from "@/infrastructure/sync/WsRpcClient";
import { makeQuiesceOnStop } from "@/infrastructure/sync/quiesceOnStop";
import {
  REVOKED_REVIEW_HOLD_MS,
  makeRevokedRosterReview,
} from "@/infrastructure/sync/revokedRosterReview";
import { WS_CLOSE } from "@/infrastructure/sync/types";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let warn: jest.SpyInstance;
beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => {});
  warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

const said = (spy: jest.SpyInstance, event: string) =>
  spy.mock.calls.filter(call => call[0] === event);

// ---------------------------------------------------------------------------
// A. The review a DEVICE_REVOKED refusal owes
// ---------------------------------------------------------------------------

describe("the own-roster review a DEVICE_REVOKED refusal owes", () => {
  function setup(opts: { reviewThrows?: Error; revokes?: boolean } = {}) {
    let stop: ThisDeviceStop | null = null;
    let clock = 1_000_000;
    let reviews = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => (release = r));
    const review = makeRevokedRosterReview({
      review: async () => {
        reviews++;
        await gate;
        if (opts.reviewThrows) throw opts.reviewThrows;
        if (opts.revokes) stop = { kind: "removed", at: "2026-10-30T13:22:09.000Z" };
      },
      stopOf: async () => stop,
      now: () => clock,
    });
    return {
      review,
      release,
      reviews: () => reviews,
      advance: (ms: number) => (clock += ms),
      stop: () => stop,
    };
  }

  it("five calls refused together make exactly one review", async () => {
    const t = setup({ revokes: true });
    const five = [1, 2, 3, 4, 5].map(() => t.review.onRefusal());
    t.release();
    await Promise.all(five);

    // MUTATION: the running review not joined -> five fetches of the roster.
    expect(t.reviews()).toBe(1);
  });

  it("a review that returns a roster revoking this device ends in the quiesce", async () => {
    const t = setup({ revokes: true });
    const ended: string[] = [];
    const quiesced: string[] = [];
    // What the roster topic does once the review recorded the removal.
    const quiesceIfRemoved = makeQuiesceOnStop({
      userId: () => "u1",
      stop: async () => t.stop(),
      endConnection: () => ended.push("connection"),
      quiesce: async (stop, userId) => {
        quiesced.push(`${stop.kind}:${userId}`);
      },
    });

    const reviewing = t.review.onRefusal();
    t.release();
    await reviewing;
    await quiesceIfRemoved();

    // MUTATION: onRefusal never runs the review -> the roster is never read and nothing stops.
    expect(t.reviews()).toBe(1);
    expect(ended).toEqual(["connection"]);
    expect(quiesced).toEqual(["removed:u1"]);
    expect(said(warn, "device.revoked_review_still_listed")).toHaveLength(0);
  });

  it("a review that throws rejects, is not read as 'member', and holds nothing off", async () => {
    const t = setup({ reviewThrows: new Error("roster.chain not sent") });
    const failing = t.review.onRefusal();
    t.release();
    await expect(failing).rejects.toThrow("roster.chain not sent");

    // A review that failed says nothing about the roster: no 'still listed' verdict ...
    expect(said(warn, "device.revoked_review_still_listed")).toHaveLength(0);
    // ... and the next refusal asks again, at once.
    const again = t.review.onRefusal();
    expect(t.reviews()).toBe(2);
    await expect(again).rejects.toThrow("roster.chain not sent");
  });

  it("a roster that still lists the device is said by name and holds the next review off", async () => {
    const t = setup({ revokes: false });
    const first = t.review.onRefusal();
    t.release();
    await first;
    expect(said(warn, "device.revoked_review_still_listed")).toHaveLength(1);

    await t.review.onRefusal();
    expect(t.reviews()).toBe(1);

    t.advance(REVOKED_REVIEW_HOLD_MS + 1);
    await t.review.onRefusal();
    expect(t.reviews()).toBe(2);
  });
});

describe("CompositionRoot wires the refusal to the immediate review", () => {
  const root = readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");
  const at = root.indexOf('const unwireDeviceRevoked = emitter.on("server_refused_device"');
  const end = root.indexOf("// WAS THIS ACCOUNT VANISHED", at);
  const handler = root.slice(at, end);

  it("DEVICE_REVOKED reviews directly as a job of the stack; any other refusal asks the sender-trust refresher", () => {
    expect(at).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(at);
    // MUTATION: DEVICE_REVOKED back through senderTrust.request (the 30 s cooldown).
    expect(handler).toContain('refusalCode(payload, "server_refused_device") !== "DEVICE_REVOKED"');
    expect(handler).toMatch(
      /!== "DEVICE_REVOKED"\) \{\s*senderTrust\.request\(userId\);\s*return;\s*\}/,
    );
    expect(handler).toContain("revokedRosterReview.onRefusal()");
    expect(handler).toContain('"device.revoked_review_failed"');
  });

  it("the review is scoped to this stack's account", () => {
    expect(root).toContain("authStore.getState().userId !== opts.currentUserId");
    expect(root).toContain("await refreshOwnRoster();");
  });
});

// ---------------------------------------------------------------------------
// B. The gateway's 4410 cut
// ---------------------------------------------------------------------------

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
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
  close() {
    this.readyState = 3;
  }
  dropped(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "", wasClean: false });
  }
  closedByGateway(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: false });
  }
}

let client: WsRpcClient | null = null;
let token: string | null = "jwt-1";
let upgradeAsked = 0;

function newClient(extra: Partial<WsRpcClientOptions> = {}) {
  client = new WsRpcClient({
    url: "wss://gateway.test/ws",
    getAuthToken: async () => token,
    WebSocketImpl: FakeSocket as never,
    deviceId: async () => "pixel-1",
    pingIntervalMs: 60_000,
    reconnectMaxMs: 40,
    upgradeRefusal: async () => {
      upgradeAsked++;
      return null;
    },
    ...extra,
  });
  return client;
}

async function connected() {
  const c = newClient();
  await c.start();
  await until(() => FakeSocket.all[0]?.readyState === 1);
  return { c, socket: FakeSocket.all[0] };
}

async function until(check: () => boolean, ms = 500) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

describe("a 4410 close is the gateway cutting a removed device", () => {
  afterEach(async () => {
    await client?.stop();
    client = null;
    FakeSocket.all = [];
    mockManager.refreshes = 0;
    mockManager.handlers.clear();
    token = "jwt-1";
    upgradeAsked = 0;
  });

  it("CONTROL — a plain 1006 drop still reconnects", async () => {
    const { socket } = await connected();
    socket.dropped(1006);

    await until(() => FakeSocket.all.length === 2, 400);
    expect(FakeSocket.all).toHaveLength(2);
    expect(mockManager.refreshes).toBe(0);
  });

  it("WS_CLOSE names 4410", () => {
    expect(WS_CLOSE.DEVICE_REVOKED).toBe(4410);
  });

  it("schedules no reconnect, asks for one forced refresh and says so once", async () => {
    const { c, socket } = await connected();
    socket.closedByGateway(
      WS_CLOSE.DEVICE_REVOKED,
      "device revoked; any request with this token answers DEVICE_REVOKED with its revocation",
    );
    await sleep(250);

    // MUTATION: 4410 left to the generic branch -> a second socket (the 403 loop).
    expect(FakeSocket.all).toHaveLength(1);
    // MUTATION: the forced refresh not asked -> nothing ever meets DEVICE_REVOKED to erase.
    expect(mockManager.refreshes).toBe(1);
    expect(said(warn, "ws.device_revoked_close")).toHaveLength(1);
    // The gateway's word is not the roster's: the connection is down, not 'revoked'.
    expect(c.getConnectionState()).toBe("disconnected");
    expect(upgradeAsked).toBe(0);
  });

  it("nothing else reopens a socket — a forced reconnect, a liveness hint, a restart of the backoff", async () => {
    const { c, socket } = await connected();
    socket.closedByGateway(WS_CLOSE.DEVICE_REVOKED);
    await sleep(50);

    c.forceReconnect();
    c.checkLiveness("network_back");
    c.checkLiveness("foreground");
    await sleep(250);

    expect(FakeSocket.all).toHaveLength(1);
    expect(said(warn, "ws.device_revoked_close")).toHaveLength(1);
    // The refused upgrade of a socket opened after the cut never happens, so it is never asked about.
    expect(upgradeAsked).toBe(0);
  });

  it("a different token (the gateway was wrong) lifts it; the same token does not", async () => {
    const { c, socket } = await connected();
    socket.closedByGateway(WS_CLOSE.DEVICE_REVOKED);
    await sleep(50);

    mockManager.emitRefreshed("jwt-1");
    await sleep(100);
    expect(FakeSocket.all).toHaveLength(1);

    token = "jwt-2";
    mockManager.emitRefreshed("jwt-2");
    await until(() => FakeSocket.all.length === 2, 400);
    expect(FakeSocket.all).toHaveLength(2);
    expect(c.getConnectionState()).not.toBe("revoked");
  });

  it("a verified removal (markDeviceRemoved) after the cut still ends it for good", async () => {
    const { c, socket } = await connected();
    socket.closedByGateway(WS_CLOSE.DEVICE_REVOKED);
    await sleep(50);

    c.markDeviceRemoved();
    token = "jwt-2";
    mockManager.emitRefreshed("jwt-2");
    await sleep(150);

    expect(FakeSocket.all).toHaveLength(1);
    expect(c.getConnectionState()).toBe("revoked");
  });
});
