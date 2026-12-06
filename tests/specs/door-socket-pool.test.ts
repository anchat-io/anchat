/**
 * The door socket pool's bounds: an upgrade the network
 * never answers ends by name, and a freed slot wakes a request waiting for room.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DoorSocketError,
  DoorSocketPool,
  type DoorSocketLike,
} from "@/infrastructure/delivery/DoorSocketPool";
import type { HeldDoor } from "@/infrastructure/delivery/interfaces";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

class FakeSocket implements DoorSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
}

let sockets: FakeSocket[];
const pool = (
  config: ConstructorParameters<typeof DoorSocketPool>[0]["config"] = {},
  groupConfig: ConstructorParameters<typeof DoorSocketPool>[0]["groupConfig"] = undefined,
) =>
  new DoorSocketPool({
    socketUrl: "wss://gw/v1/functions/rpc-router/ws",
    open: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    config,
    groupConfig,
  });

beforeEach(() => {
  sockets = [];
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe("a socket that never opens", () => {
  it("fails the call by name after the request timeout and frees its slot", async () => {
    const p = pool({ requestTimeoutMs: 1_000 });
    const failed = p.call(door("a"), "door.keys", {}).catch(e => e);
    // MUTATION: no open timer — the call waits on `opened` for ever and holds its slot.
    await jest.advanceTimersByTimeAsync(1_001);
    const err = await failed;
    expect(err).toBeInstanceOf(DoorSocketError);
    expect((err as DoorSocketError).failure).toBe("open_timeout");
    expect(p.openCount()).toBe(0);
    expect(sockets[0].closed).toBe(true);
  });

  it("a socket that opens in time is not ended by the open timer", async () => {
    const p = pool({ requestTimeoutMs: 1_000 });
    const call = p.call(door("a"), "door.keys", {});
    await jest.advanceTimersByTimeAsync(500);
    sockets[0].onopen?.();
    await jest.advanceTimersByTimeAsync(1);
    const id = (JSON.parse(sockets[0].sent[0]) as { id: string }).id;
    await jest.advanceTimersByTimeAsync(200);
    // Past the open timer's time since the start: the socket is still the pool's.
    expect(p.openCount()).toBe(1);
    sockets[0].onmessage?.({ data: JSON.stringify({ kind: "rpc_result", id, result: { ok: 1 } }) });
    await expect(call).resolves.toEqual({ ok: 1 });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(p.openCount()).toBe(1);
  });
});

describe("waiting for room", () => {
  it("a freed slot opens the socket of the request that waited for room", async () => {
    const p = pool({ maxOpen: 1, requestTimeoutMs: 60_000 });
    const first = p.call(door("a"), "door.keys", {}).catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    sockets[0].onopen?.();
    await jest.advanceTimersByTimeAsync(1);
    // "a" has a request in flight, so nothing can be closed to make room.
    p.call(door("b"), "door.keys", {}).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);
    sockets[0].onclose?.({});
    await jest.advanceTimersByTimeAsync(1);
    expect(await first).toBeInstanceOf(DoorSocketError);
    expect(sockets).toHaveLength(2);
  });

  it("the pace wait and the room wait are two queues", () => {
    // MUTATION: the pace wakers pushed into `roomWaiters` — a freed slot wakes
    // a request that only waits out the pace, and the one waiting for room
    // sleeps on with the slot free. Their order cannot be made to differ through
    // the pool's own calls without the clock, so the queue each uses is held.
    const src = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "delivery", "DoorSocketPool.ts"),
      "utf8",
    );
    const pace = src.slice(
      src.indexOf("private async paceUpgrade"),
      src.indexOf("private openSocket"),
    );
    expect(pace).toContain("this.paceWakers");
    expect(pace).not.toContain("roomWaiters");
  });

  it("a freed slot wakes the waiter of ITS lane, whichever lane queued first (the DM lane and the group lane bound apart)", async () => {
    // One socket per lane. Each lane has a request in flight, so neither can close its socket
    // to make room, and one request of each lane waits for room — the group's first in line.
    const p = pool({ maxOpen: 1, requestTimeoutMs: 60_000 }, { maxOpen: 1 });
    const open = async (n: number) => {
      await jest.advanceTimersByTimeAsync(1);
      sockets[n].onopen?.();
      await jest.advanceTimersByTimeAsync(1);
    };
    const dm = p.call(door("dm"), "door.keys", {});
    await open(0);
    const group = p.call(door("g"), "mailbox.deposit", {}, { lane: "group" });
    await open(1);
    p.call(door("g2"), "mailbox.deposit", {}, { lane: "group" }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    p.call(door("dm2"), "door.keys", {}).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    // The DM lane's socket answers: it is idle, so the DM waiter may close it and take its slot.
    const id = (JSON.parse(sockets[0].sent[0]) as { id: string }).id;
    sockets[0].onmessage?.({ data: JSON.stringify({ kind: "rpc_result", id, result: { ok: 1 } }) });
    await expect(dm).resolves.toEqual({ ok: 1 });
    await jest.advanceTimersByTimeAsync(1);
    // MUTATION: only the first waiter woken (`roomWaiters.shift()`) — it is the group's, which
    // looks, finds its lane still full and sleeps on; the DM waiter is never woken and its slot
    // stays free until an idle timer, and a group send holds up a DM.
    expect(sockets).toHaveLength(3);
    expect(sockets[0].closed).toBe(true);
    // The group lane is still full: its waiter has no socket, and its in-flight request is unharmed.
    expect(sockets[1].closed).toBe(false);
    void group;
  });
});

describe("the DM lane keeps its own pace", () => {
  it("opens at most `upgradesPerMinute` sockets a minute, and a group lane's pause or rate never slows it", async () => {
    const p = pool(
      { maxOpen: 10, upgradesPerMinute: 2, requestTimeoutMs: 600_000 },
      { upgradesPerMinute: 10_000 },
    );
    p.pauseLane("group", Date.now() + 120_000);
    for (const id of ["a", "b", "c"]) p.call(door(id), "door.keys", {}).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    // MUTATION: the DM pace read from the group's config — three sockets at once, past the lane's own bound.
    expect(sockets).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(60_001);
    expect(sockets).toHaveLength(3);
  });
});
