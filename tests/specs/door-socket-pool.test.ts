/**
 * The door socket pool's bounds: an upgrade the network never answers ends by name, a freed slot
 * opens the upgrade waiting for room, one socket serves every request for a capability, upgrades
 * are drawn from a budget that refills, and the person's requests are opened first without the
 * upgrade times ever depending on what a request is for.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  doorCallerFor,
  DoorSocketError,
  DoorSocketPool,
  type DoorSocketLike,
} from "@/infrastructure/delivery/DoorSocketPool";
import type { DoorClass, HeldDoor } from "@/infrastructure/delivery/interfaces";
import { Turns } from "@/shared/turns";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const BG = { cls: "background" } as const;
const NOW = { cls: "interactive" } as const;

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

/** A stranger's door: an intro door pays an intro token, a friend code's door does not. */
const strangerDoor = (id: string, paysIntroToken: boolean): HeldDoor => ({
  ...door(id),
  handshake: {
    replyDoorToken: "reply.mac",
    replyDoorId: "reply",
    replyDoorExpiresAtMin: 99_999_999,
    paysIntroToken,
  },
});

class FakeSocket implements DoorSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly openedAt: number,
  ) {}
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  /** Answer every frame sent and not yet answered. */
  answerAll(answered: Set<string>) {
    for (const raw of this.sent) {
      const id = (JSON.parse(raw) as { id: string }).id;
      if (answered.has(id)) continue;
      answered.add(id);
      this.onmessage?.({ data: JSON.stringify({ kind: "rpc_result", id, result: { ok: 1 } }) });
    }
  }
}

let sockets: FakeSocket[];
const pool = (
  config: ConstructorParameters<typeof DoorSocketPool>[0]["config"] = {},
  groupConfig: ConstructorParameters<typeof DoorSocketPool>[0]["groupConfig"] = undefined,
) =>
  new DoorSocketPool({
    socketUrl: "wss://gw/v1/functions/rpc-router/ws",
    namespace: "ns",
    open: url => {
      const s = new FakeSocket(url, Date.now());
      sockets.push(s);
      return s;
    },
    config,
    groupConfig,
  });

/** A small seeded random source (mulberry32): the same run every time. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tick = () => jest.advanceTimersByTimeAsync(1);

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
    const failed = p.call(door("a"), "door.keys", {}, BG).catch(e => e);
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
    const call = p.call(door("a"), "door.keys", {}, BG);
    await jest.advanceTimersByTimeAsync(500);
    sockets[0].onopen?.();
    await tick();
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
    const first = p.call(door("a"), "door.keys", {}, BG).catch(e => e);
    await tick();
    sockets[0].onopen?.();
    await tick();
    // "a" has a request in flight, so nothing can be closed to make room.
    p.call(door("b"), "door.keys", {}, BG).catch(() => undefined);
    await tick();
    expect(sockets).toHaveLength(1);
    sockets[0].onclose?.({});
    await tick();
    expect(await first).toBeInstanceOf(DoorSocketError);
    expect(sockets).toHaveLength(2);
  });

  it("a freed slot goes to the person's waiter, whichever queued first", async () => {
    const p = pool({ maxOpen: 1, requestTimeoutMs: 60_000 });
    const answered = new Set<string>();
    p.call(door("a"), "door.keys", {}, BG).catch(() => undefined);
    await tick();
    sockets[0].onopen?.();
    await tick();
    p.call(door("bg"), "door.keys", {}, BG).catch(() => undefined);
    await tick();
    p.call(door("me"), "door.keys", {}, NOW).catch(() => undefined);
    await tick();
    expect(sockets).toHaveLength(1);
    sockets[0].answerAll(answered);
    await tick();
    // MUTATION: the waiters woken in the order they queued — the background door takes the slot.
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url).toContain("cap=me.mac");
  });

  it("a freed slot wakes the waiter of ITS lane, whichever lane queued first (the DM lane and the group lane bound apart)", async () => {
    // One socket per lane. Each lane has a request in flight, so neither can close its socket
    // to make room, and one request of each lane waits for room — the group's first in line.
    const p = pool({ maxOpen: 1, requestTimeoutMs: 60_000 }, { maxOpen: 1 });
    const open = async (n: number) => {
      await tick();
      sockets[n].onopen?.();
      await tick();
    };
    const dm = p.call(door("dm"), "door.keys", {}, BG);
    await open(0);
    const group = p.call(door("g"), "mailbox.deposit", {}, { cls: "background", lane: "group" });
    await open(1);
    p.call(door("g2"), "mailbox.deposit", {}, { cls: "background", lane: "group" }).catch(
      () => undefined,
    );
    await tick();
    p.call(door("dm2"), "door.keys", {}, BG).catch(() => undefined);
    await tick();
    expect(sockets).toHaveLength(2);

    // The DM lane's socket answers: it is idle, so the DM waiter may close it and take its slot.
    const id = (JSON.parse(sockets[0].sent[0]) as { id: string }).id;
    sockets[0].onmessage?.({ data: JSON.stringify({ kind: "rpc_result", id, result: { ok: 1 } }) });
    await expect(dm).resolves.toEqual({ ok: 1 });
    await tick();
    // MUTATION: the group's waiter alone looked at — it finds its lane still full and the DM
    // waiter's slot stays free until an idle timer, and a group send holds up a DM.
    expect(sockets).toHaveLength(3);
    expect(sockets[0].closed).toBe(true);
    // The group lane is still full: its waiter has no socket, and its in-flight request is unharmed.
    expect(sockets[1].closed).toBe(false);
    void group;
  });
});

describe("one socket per capability", () => {
  it("two requests for one door open one socket and spend one upgrade; the next door gets the next", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 30, maxOpen: 100 });
    p.call(door("x"), "door.keys", {}, BG).catch(() => undefined);
    p.call(door("a"), "door.keys", {}, BG).catch(() => undefined);
    p.call(door("a"), "door.profile", {}, NOW).catch(() => undefined);
    p.call(door("b"), "door.keys", {}, BG).catch(() => undefined);
    await tick();
    expect(p.waitingCount()).toBe(2);
    await jest.advanceTimersByTimeAsync(4_000);
    // MUTATION: the joiner queues its own upgrade — "a" is upgraded twice and "b" waits a refill.
    expect(sockets.map(s => s.url.match(/cap=([^&]+)/)?.[1])).toEqual(["x.mac", "a.mac", "b.mac"]);
    sockets[1].onopen?.();
    await tick();
    // Both requests went out on the one socket.
    expect(sockets[1].sent).toHaveLength(2);
  });

  it("a request that joins an upgrade gets its answer: a 4403 is DOOR_CLOSED for both", async () => {
    const p = pool();
    const one = p.call(door("a"), "door.keys", {}, BG).catch(e => e);
    const two = p.call(door("a"), "door.keys", {}, NOW).catch(e => e);
    await tick();
    expect(sockets).toHaveLength(1);
    sockets[0].onclose?.({ code: 4403, reason: "" });
    expect(await one).toMatchObject({ code: "DOOR_CLOSED" });
    expect(await two).toMatchObject({ code: "DOOR_CLOSED" });
  });

  it("a friend code's check by its token and the request through the same door share one socket", async () => {
    const p = pool();
    const qr = strangerDoor("q", false);
    p.callWithToken(qr.token, "door.keys", {}, { cls: "interactive", door: "qr" }).catch(
      () => undefined,
    );
    await tick();
    sockets[0].onopen?.();
    await tick();
    p.call(qr, "mailbox.deposit", {}, NOW).catch(() => undefined);
    await tick();
    // MUTATION: sockets keyed by the door's id — the token's socket and the door's are two.
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent).toHaveLength(2);
  });

  it("stop fails every waiting upgrade `stopped`, the requests that joined it included", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 1 });
    p.call(door("a"), "door.keys", {}, BG).catch(() => undefined);
    const waiting = [
      p.call(door("b"), "door.keys", {}, BG).catch(e => e),
      p.call(door("b"), "door.keys", {}, NOW).catch(e => e),
      p.call(door("c"), "door.keys", {}, BG).catch(e => e),
    ];
    await tick();
    expect(p.waitingCount()).toBe(2);
    await p.stop();
    for (const err of await Promise.all(waiting)) {
      expect(err).toBeInstanceOf(DoorSocketError);
      expect((err as DoorSocketError).failure).toBe("stopped");
    }
    expect(p.waitingCount()).toBe(0);
  });
});

describe("the budget", () => {
  it("past the burst, the next upgrade comes one refill later, never a minute", async () => {
    const p = pool({ upgradeBurst: 2, upgradesPerMinute: 30, maxOpen: 10 });
    for (const id of ["a", "b", "c", "d"]) p.call(door(id), "door.keys", {}, BG).catch(() => 0);
    await tick();
    expect(sockets).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: the window back (an upgrade waits for the oldest to age out) — 60 s, not 2.
    expect(sockets).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(4);
  });

  it("over any 60 s, never more than the burst and a minute's refill (seeded demand, 10 minutes)", async () => {
    const burst = 4;
    const perMinute = 15;
    const p = pool({ upgradeBurst: burst, upgradesPerMinute: perMinute, maxOpen: 1_000 });
    const random = seeded(7);
    const answered = new Set<string>();
    let n = 0;
    for (let t = 0; t < 600_000; t += 500) {
      const asks = random() < 0.3 ? Math.floor(random() * 6) : 0;
      for (let i = 0; i < asks; i++) {
        const cls: DoorClass = random() < 0.5 ? "interactive" : "background";
        p.call(door(`d${n++}`), "door.keys", {}, { cls }).catch(() => undefined);
      }
      await jest.advanceTimersByTimeAsync(500);
      for (const s of sockets) {
        s.onopen?.();
        s.answerAll(answered);
      }
    }
    const at = sockets.map(s => s.openedAt);
    expect(at.length).toBeGreaterThan(100);
    for (const start of at) {
      const inMinute = at.filter(x => x >= start && x < start + 60_000).length;
      // MUTATION: a refill twice as fast — 34 in a minute.
      expect(inMinute).toBeLessThanOrEqual(burst + perMinute);
    }
  });

  it("time asleep refills the budget to its burst and no further", async () => {
    const p = pool({ upgradeBurst: 3, upgradesPerMinute: 60, maxOpen: 100 });
    for (const id of ["a", "b", "c"]) p.call(door(id), "door.keys", {}, BG).catch(() => 0);
    await tick();
    expect(sockets).toHaveLength(3);
    // An hour suspended: the clock moves, no timer ran.
    jest.setSystemTime(Date.now() + 3_600_000);
    for (let i = 0; i < 10; i++) p.call(door(`s${i}`), "door.keys", {}, BG).catch(() => 0);
    await tick();
    // MUTATION: the refill not capped at the burst — sixty upgrades at once after an hour.
    expect(sockets).toHaveLength(6);
  });

  it("an upgrade counted on the address waits for the address's budget; one that names the namespace does not", async () => {
    const p = pool({
      upgradeBurst: 10,
      upgradesPerMinute: 60,
      addressUpgradesPerMinute: 1,
      maxOpen: 100,
    });
    const intro = { cls: "interactive", door: "intro" } as const;
    p.callWithToken("i1.mac", "door.keys", {}, intro).catch(() => 0);
    p.callWithToken("i2.mac", "door.keys", {}, intro).catch(() => 0);
    p.call(door("c"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    // MUTATION: the address budget not asked — both intro doors at once, past the address's share.
    expect(sockets.map(s => s.url.match(/cap=([^&]+)/)?.[1])).toEqual(["i1.mac", "c.mac"]);
    await jest.advanceTimersByTimeAsync(60_001);
    expect(sockets).toHaveLength(3);
  });
});

describe("who goes first", () => {
  it("the person's request gets the next upgrade ahead of background work queued before it", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 30, maxOpen: 100 });
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    for (let i = 0; i < 5; i++) p.call(door(`bg${i}`), "door.keys", {}, BG).catch(() => 0);
    await tick();
    p.call(door("me"), "door.keys", {}, NOW).catch(() => 0);
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: one line for every class — the person waits behind five.
    expect(sockets[1].url).toContain("cap=me.mac");
  });

  it("what lets messages show goes ahead of what can wait", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 30, maxOpen: 100 });
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    p.call(door("bg"), "door.keys", {}, BG).catch(() => 0);
    p.call(door("arr"), "door.keys", {}, { cls: "arrival" }).catch(() => 0);
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: arrival read as background — the presence poll goes first.
    expect(sockets[1].url).toContain("cap=arr.mac");
  });

  it("the upgrade times are the same whatever the requests are for", async () => {
    const run = async (classOf: (i: number) => DoorClass): Promise<number[]> => {
      sockets = [];
      const p = pool({ upgradeBurst: 2, upgradesPerMinute: 6, maxOpen: 100 });
      const start = Date.now();
      for (let i = 0; i < 12; i++) {
        p.call(door(`d${i}`), "door.keys", {}, { cls: classOf(i) }).catch(() => 0);
        await jest.advanceTimersByTimeAsync(1_500);
      }
      await jest.advanceTimersByTimeAsync(120_000);
      await p.stop();
      return sockets.map(s => s.openedAt - start);
    };
    const allBackground = await run(() => "background");
    const mixed = await run(i =>
      i % 2 === 0 ? "interactive" : i % 3 === 0 ? "arrival" : "background",
    );
    expect(allBackground).toHaveLength(12);
    // MUTATION: background admitted only while the budget holds two (a reserve for the person) —
    //   the times differ, and the server could count the person's upgrades.
    expect(mixed).toEqual(allBackground);
  });

  it("nothing of the class reaches the wire: the address and the frame are the same", async () => {
    const p = pool();
    p.call(door("a"), "door.keys", { pool: "msg" }, NOW).catch(() => 0);
    p.call(door("b"), "door.keys", { pool: "msg" }, BG).catch(() => 0);
    await tick();
    for (const s of sockets) s.onopen?.();
    await tick();
    const frame = (s: FakeSocket) => {
      const f = JSON.parse(s.sent[0]) as Record<string, unknown>;
      delete f.id;
      return JSON.stringify(f);
    };
    // MUTATION: the class spread into the frame — the frames differ.
    expect(frame(sockets[0])).toBe(frame(sockets[1]));
    expect(sockets[0].url.replace("a.mac", "X")).toBe(sockets[1].url.replace("b.mac", "X"));
  });

  it("under the person's endless demand, background work still gets one upgrade in every few", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 60, maxOpen: 1_000 });
    p.call(door("x"), "door.keys", {}, NOW).catch(() => 0);
    p.call(door("bg"), "door.keys", {}, BG).catch(() => 0);
    for (let i = 0; i < 12; i++) p.call(door(`me${i}`), "door.keys", {}, NOW).catch(() => 0);
    await tick();
    await jest.advanceTimersByTimeAsync(12_000);
    const place = sockets.findIndex(s => s.url.includes("cap=bg.mac"));
    // MUTATION: strict priority — the background door waits for all twelve.
    expect(place).toBeGreaterThan(0);
    expect(place).toBeLessThanOrEqual(4);
  });

  it("a waiting background upgrade moves up when the person asks for the same door", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 30, maxOpen: 100 });
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    for (let i = 0; i < 3; i++) p.call(door(`bg${i}`), "door.keys", {}, BG).catch(() => 0);
    p.call(door("target"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    p.call(door("target"), "mailbox.deposit", {}, NOW).catch(() => 0);
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: no promotion — the door is opened at its background place, fifth.
    expect(sockets[1].url).toContain("cap=target.mac");
  });

  it("a door held as the person's is opened as theirs until released", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 30, maxOpen: 100 });
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    p.call(door("bg"), "door.keys", {}, BG).catch(() => 0);
    p.call(door("held"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    // Held while its upgrade waits: it moves ahead of the background door queued before it.
    p.raise(door("held"));
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: raise ignored — the background door ahead of it goes first.
    expect(sockets[1].url).toContain("cap=held.mac");
    // Held before it is asked for: a background request for it is queued as the person's.
    p.raise(door("later"));
    p.call(door("later"), "door.keys", {}, BG).catch(() => 0);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(sockets[2].url).toContain("cap=later.mac");
    // Released: background again, behind the door that queued first.
    p.raise(door("let-go"))();
    p.call(door("let-go"), "door.keys", {}, BG).catch(() => 0);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(sockets[3].url).toContain("cap=bg.mac");
  });

  it.each([42, 7, 1234])(
    "no waiter is left while the budget holds an upgrade and the lane has room (seed %i)",
    async seed => {
      const maxOpen = 3;
      const burst = 3;
      const perMinute = 20;
      const p = pool({
        upgradeBurst: burst,
        upgradesPerMinute: perMinute,
        maxOpen,
        idleCloseMs: 4_000,
        requestTimeoutMs: 600_000,
      });
      const random = seeded(seed);
      const answered = new Set<string>();
      const settled: Array<Promise<unknown>> = [];
      /** The budget as the pool must hold it, replayed from the upgrade times alone. */
      const tokensAt = (now: number): number => {
        let tokens = burst;
        let at = sockets.length > 0 ? sockets[0].openedAt : now;
        for (const s of sockets) {
          tokens = Math.min(burst, tokens + ((s.openedAt - at) * perMinute) / 60_000);
          at = s.openedAt;
          tokens -= 1;
        }
        return Math.min(burst, tokens + ((now - at) * perMinute) / 60_000);
      };
      const idleSocket = () =>
        sockets.some(
          s =>
            !s.closed &&
            s.onopen === null &&
            s.sent.every(raw => answered.has((JSON.parse(raw) as { id: string }).id)),
        );
      const classes: DoorClass[] = ["interactive", "arrival", "background"];
      for (let step = 0; step < 600; step++) {
        const r = random();
        if (r < 0.35) {
          const cls = classes[Math.floor(random() * 3)];
          settled.push(
            p.call(door(`d${Math.floor(random() * 10)}`), "door.keys", {}, { cls }).catch(e => e),
          );
        } else if (r < 0.6) {
          const s = sockets[Math.floor(random() * sockets.length)];
          if (s && !s.closed && s.onopen) {
            const open = s.onopen;
            s.onopen = null;
            open();
          }
        } else if (r < 0.85) {
          const s = sockets[Math.floor(random() * sockets.length)];
          if (s && !s.closed && s.onopen === null) s.answerAll(answered);
        }
        await jest.advanceTimersByTimeAsync(Math.floor(random() * 400));
        await tick();
        if (p.waitingCount() > 0) {
          const room = p.openCount() < maxOpen || idleSocket();
          // MUTATION: an answered socket does not wake the waiters — a waiter stays with room.
          // MUTATION: no timer at the next refill — a waiter stays with the budget refilled.
          expect(room && tokensAt(Date.now()) >= 1.000001).toBe(false);
        }
      }
      // Then everything is answered as it comes: every request settles.
      for (
        let i = 0;
        i < 200 && p.waitingCount() + sockets.filter(s => !s.closed).length > 0;
        i++
      ) {
        for (const s of sockets) {
          if (s.closed) continue;
          if (s.onopen) {
            const open = s.onopen;
            s.onopen = null;
            open();
          }
          s.answerAll(answered);
        }
        await jest.advanceTimersByTimeAsync(1_000);
      }
      expect(p.waitingCount()).toBe(0);
      const results = await Promise.all(settled);
      expect(results.every(x => !(x instanceof Error) || x instanceof DoorSocketError)).toBe(true);
    },
  );
});

describe("every waiter settles, whatever the mix (seeded)", () => {
  it.each([3, 11, 99, 2024])("seed %i: both lanes, intro doors, raises and 4429s", async seed => {
    const p = pool(
      {
        upgradeBurst: 3,
        upgradesPerMinute: 20,
        maxOpen: 3,
        addressUpgradesPerMinute: 2,
        idleCloseMs: 4_000,
        requestTimeoutMs: 600_000,
      },
      { upgradeBurst: 4, upgradesPerMinute: 30, maxOpen: 2, idleCloseMs: 2_000 },
    );
    const random = seeded(seed);
    const answered = new Set<string>();
    const settled: Array<Promise<unknown>> = [];
    const classes: DoorClass[] = ["interactive", "arrival", "background"];
    const releases: Array<() => void> = [];
    for (let step = 0; step < 500; step++) {
      const r = random();
      const cls = classes[Math.floor(random() * 3)];
      const d = door(`d${Math.floor(random() * 12)}`);
      if (r < 0.15) settled.push(p.call(d, "door.keys", {}, { cls }).catch(e => e));
      else if (r < 0.25) {
        settled.push(p.call(d, "mailbox.deposit", {}, { cls, lane: "group" }).catch(e => e));
      } else if (r < 0.32) {
        settled.push(
          p
            .callWithToken(
              `i${Math.floor(random() * 4)}.mac`,
              "door.keys",
              {},
              {
                cls,
                door: "intro",
              },
            )
            .catch(e => e),
        );
      } else if (r < 0.36) releases.push(p.raise(d));
      else if (r < 0.4) releases.shift()?.();
      else if (r < 0.43) p.pauseLane("group", Date.now() + Math.floor(random() * 30_000));
      else {
        const s = sockets[Math.floor(random() * sockets.length)];
        if (s && !s.closed) {
          if (r < 0.46) s.onclose?.({ code: 4429, reason: "5" });
          else if (s.onopen) {
            const open = s.onopen;
            s.onopen = null;
            open();
          } else s.answerAll(answered);
        }
      }
      await jest.advanceTimersByTimeAsync(Math.floor(random() * 400));
    }
    for (const release of releases) release();
    for (let i = 0; i < 400 && p.waitingCount() + sockets.filter(s => !s.closed).length > 0; i++) {
      for (const s of sockets) {
        if (s.closed) continue;
        if (s.onopen) {
          const open = s.onopen;
          s.onopen = null;
          open();
        }
        s.answerAll(answered);
      }
      await jest.advanceTimersByTimeAsync(1_000);
    }
    // MUTATION: an upgrade moved between lanes left in its old line — it is never granted.
    expect(p.waitingCount()).toBe(0);
    const results = await Promise.all(settled);
    expect(
      results.every(x => !(x instanceof Error) || x instanceof DoorSocketError || "code" in x),
    ).toBe(true);
  });
});

describe("a door asked from both lanes", () => {
  it("a message to a door waiting in a paused group lane is opened in its own lane at once", async () => {
    const p = pool({}, { upgradeBurst: 10, upgradesPerMinute: 600 });
    p.pauseLane("group", Date.now() + 60_000);
    p.call(door("m"), "mailbox.deposit", {}, { cls: "background", lane: "group" }).catch(() => 0);
    await tick();
    expect(sockets).toHaveLength(0);
    p.call(door("m"), "mailbox.deposit", {}, NOW).catch(() => 0);
    await tick();
    // MUTATION: the upgrade left in the group lane — the message waits out the group's pause.
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toContain("cap=m.mac");
    expect(p.waitingCount()).toBe(0);
  });
});

describe("a gateway that does not count per capability", () => {
  it("after a 4429 on an upgrade that named the namespace, every upgrade is held to the address's share for a quiet minute", async () => {
    const p = pool({
      upgradeBurst: 10,
      upgradesPerMinute: 60,
      addressUpgradesPerMinute: 2,
      maxOpen: 100,
    });
    p.call(door("a"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    sockets[0].onclose?.({ code: 4429, reason: "60" });
    await tick();
    for (const id of ["b", "c", "d"]) p.call(door(id), "door.keys", {}, BG).catch(() => 0);
    await tick();
    // MUTATION: not held — the phone goes on upgrading past the address's share.
    expect(sockets).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(60_001);
    expect(sockets).toHaveLength(4);
    // The minute passed with no other 4429: back to its own budget.
    for (const id of ["e", "f", "g"]) p.call(door(id), "door.keys", {}, BG).catch(() => 0);
    await tick();
    expect(sockets).toHaveLength(7);
  });

  it("upgrades counted on the address never pass 15 in any 60 s (seeded demand)", async () => {
    const p = pool({ maxOpen: 1_000, upgradeBurst: 100, upgradesPerMinute: 600 });
    const random = seeded(5);
    let n = 0;
    for (let t = 0; t < 300_000; t += 500) {
      const asks = random() < 0.4 ? Math.floor(random() * 5) : 0;
      for (let i = 0; i < asks; i++) {
        p.callWithToken(
          `i${n++}.mac`,
          "door.keys",
          {},
          { cls: "interactive", door: "intro" },
        ).catch(() => 0);
      }
      await jest.advanceTimersByTimeAsync(500);
    }
    const at = sockets.map(s => s.openedAt);
    expect(at.length).toBeGreaterThan(50);
    for (const start of at) {
      // MUTATION: a burst of 15 refilled at 15 a minute — 30 in a minute.
      expect(at.filter(x => x >= start && x < start + 60_000).length).toBeLessThanOrEqual(15);
    }
  });
});

describe("a socket granted to a request", () => {
  it("is not idle before that request sends its frame, however long it waits for its turn", async () => {
    const p = pool({
      upgradeBurst: 1,
      upgradesPerMinute: 30,
      maxOpen: 1,
      requestTimeoutMs: 600_000,
    });
    const answered = new Set<string>();
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    sockets[0].onopen?.();
    await tick();
    sockets[0].answerAll(answered);
    let back!: () => void;
    const gate = new Promise<void>(r => (back = r));
    // A turn that is slow to come back: the request waits for it after its socket is granted.
    const turn = {
      aside: async <T>(wait: Promise<T>): Promise<T> => {
        const got = await wait;
        await gate;
        return got;
      },
    };
    const a = p.call(door("a"), "door.keys", {}, { cls: "interactive", turn }).catch(e => e);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
    sockets[1].onopen?.();
    await tick();
    p.call(door("b"), "door.keys", {}, BG).catch(() => 0);
    await jest.advanceTimersByTimeAsync(4_000);
    // MUTATION: counted idle — closed to make room for "b" before "a" sent anything.
    expect(sockets[1].closed).toBe(false);
    back();
    await tick();
    expect(sockets[1].sent).toHaveLength(1);
    sockets[1].answerAll(answered);
    expect(await a).toEqual({ ok: 1 });
  });

  it("another asker's answer does not start the idle time while a request it was opened for still waits its turn", async () => {
    const p = pool({
      upgradeBurst: 1,
      upgradesPerMinute: 30,
      idleCloseMs: 1_000,
      requestTimeoutMs: 600_000,
    });
    const answered = new Set<string>();
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    let back!: () => void;
    const gate = new Promise<void>(r => (back = r));
    const slow = {
      aside: async <T>(wait: Promise<T>): Promise<T> => {
        const got = await wait;
        await gate;
        return got;
      },
    };
    // Two requests for one door: one comes back at once, the other is slow to take its turn.
    const quick = p.call(door("a"), "door.keys", {}, BG).catch(e => e);
    const late = p
      .call(door("a"), "door.profile", {}, { cls: "background", turn: slow })
      .catch(e => e);
    await jest.advanceTimersByTimeAsync(2_000);
    sockets[1].onopen?.();
    await tick();
    sockets[1].answerAll(answered);
    await quick;
    await jest.advanceTimersByTimeAsync(5_000);
    // MUTATION: `awaited` not read — the idle timer closes it under the slow request.
    expect(sockets[1].closed).toBe(false);
    back();
    await tick();
    sockets[1].answerAll(answered);
    expect(await late).toEqual({ ok: 1 });
  });

  it("a socket that cannot be made is logged by its error's name alone, never its text", async () => {
    const { logger } = jest.requireMock("@/infrastructure/logger") as {
      logger: { warn: jest.Mock };
    };
    const p = new DoorSocketPool({
      socketUrl: "wss://gw/ws",
      namespace: "ns",
      open: url => {
        throw new TypeError(`bad address ${url}`);
      },
    });
    const failed = await p.call(door("secret"), "door.keys", {}, BG).catch((e: unknown) => e);
    expect(failed).toMatchObject({ failure: "unopened" });
    // MUTATION: the error's text in the rejection — callers log it whole.
    expect(String((failed as Error).message)).not.toContain("secret.mac");
    // MUTATION: the error's text logged — a capability token in a log line.
    expect(logger.warn).toHaveBeenCalledWith("door_socket.open_failed", { error: "TypeError" });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("secret.mac");
  });

  it("a socket that cannot even be made fails its waiters by name", async () => {
    const p = new DoorSocketPool({
      socketUrl: "wss://gw/ws",
      namespace: "ns",
      open: url => {
        if (url.includes("bad.mac")) throw new Error("refused by the platform");
        const s = new FakeSocket(url, Date.now());
        sockets.push(s);
        return s;
      },
      config: { upgradeBurst: 1, upgradesPerMinute: 30 },
    });
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    const bad = p.call(door("bad"), "door.keys", {}, BG).catch(e => e);
    const after = p.call(door("ok"), "door.keys", {}, BG).catch(e => e);
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: the open's throw out of the timer's pump — "bad" waits for ever, "ok" too.
    expect(await bad).toMatchObject({ failure: "unopened" });
    await jest.advanceTimersByTimeAsync(2_000);
    expect(sockets.map(s => s.url.match(/cap=([^&]+)/)?.[1])).toEqual(["x.mac", "ok.mac"]);
    void after;
  });
});

describe("Turns.aside", () => {
  beforeEach(() => jest.useRealTimers());

  it("gives the turn back for the wait and takes one again after it", async () => {
    const turns = new Turns(1);
    const order: string[] = [];
    let open!: () => void;
    const wait = new Promise<void>(r => (open = r));
    const a = turns.run(async turn => {
      await turn.aside(wait);
      order.push("a:after");
    });
    await Promise.resolve();
    await turns.run(async () => void order.push("b"));
    open();
    await a;
    expect(order).toEqual(["b", "a:after"]);
  });

  it("two waits at once on one turn leak nothing", async () => {
    const turns = new Turns(1);
    let one!: () => void;
    let two!: () => void;
    await turns.run(async turn => {
      const w1 = turn.aside(new Promise<void>(r => (one = r)));
      const w2 = turn.aside(new Promise<void>(r => (two = r)));
      two();
      one();
      await Promise.all([w1, w2]);
    });
    // The bound is exactly one again: of two steps at once, the second waits for the first.
    // MUTATION: each wait gives the turn back — the bound grows and both run at once.
    let inside = 0;
    let most = 0;
    const step = () =>
      turns.run(async () => {
        inside += 1;
        most = Math.max(most, inside);
        await new Promise(r => setTimeout(r, 5));
        inside -= 1;
      });
    await Promise.all([step(), step()]);
    expect(most).toBe(1);
  });

  it("a wait the step did not await gives its turn back when it ends after the step", async () => {
    const turns = new Turns(1);
    let open!: () => void;
    let late: Promise<void> | null = null;
    await turns.run(async turn => {
      late = turn.aside(new Promise<void>(r => (open = r)));
    });
    open();
    await late;
    // MUTATION: retaken after the step ended — the one turn is held for ever.
    let ran = false;
    const next = turns.run(async () => void (ran = true));
    await Promise.race([next, new Promise(r => setTimeout(r, 50))]);
    expect(ran).toBe(true);
  });

  it("a step that ends while its wait is taking a turn again gives that turn straight back", async () => {
    const turns = new Turns(1);
    let waitDone!: () => void;
    let endA!: () => void;
    let releaseB!: () => void;
    let late: Promise<void> | null = null;
    const a = turns.run(async turn => {
      late = turn.aside(new Promise<void>(r => (waitDone = r)));
      await new Promise<void>(r => (endA = r));
    });
    await Promise.resolve();
    const b = turns.run(() => new Promise<void>(r => (releaseB = r)));
    await new Promise(r => setTimeout(r, 0));
    waitDone();
    await new Promise(r => setTimeout(r, 0));
    endA();
    await a;
    releaseB();
    await b;
    await late;
    // MUTATION: the turn taken for an ended step kept — held for ever.
    let ran = false;
    const next = turns.run(async () => void (ran = true));
    await Promise.race([next, new Promise(r => setTimeout(r, 50))]);
    expect(ran).toBe(true);
  });
});

describe("the turn a step holds", () => {
  it("is given back while its request waits for an upgrade, and taken again before it is sent", async () => {
    const p = pool({ upgradeBurst: 1, upgradesPerMinute: 6, maxOpen: 100 });
    const turns = new Turns(1);
    p.call(door("x"), "door.keys", {}, BG).catch(() => 0);
    await tick();
    const order: string[] = [];
    const waiting = turns.run(async turn => {
      order.push("a:start");
      await p.call(door("a"), "door.keys", {}, { cls: "background", turn }).catch(() => 0);
      order.push("a:sent");
    });
    await tick();
    const other = turns.run(async () => {
      order.push("b:ran");
    });
    await tick();
    // MUTATION: the turn kept across the wait — "b" waits ten seconds for "a"'s upgrade.
    expect(order).toEqual(["a:start", "b:ran"]);
    await other;
    await jest.advanceTimersByTimeAsync(10_000);
    sockets[1].onopen?.();
    await tick();
    expect(sockets[1].sent).toHaveLength(1);
    sockets[1].onclose?.({});
    await waiting;
    expect(order).toEqual(["a:start", "b:ran", "a:sent"]);
  });
});

describe("the namespace in a door's upgrade", () => {
  const ns = "namespace=ns&cap=";
  it("is named for a door one holder presents, never for an intro door", async () => {
    const p = pool({ maxOpen: 100 });
    p.call(door("contact"), "door.keys", {}, BG).catch(() => 0);
    p.call(strangerDoor("qr", false), "mailbox.deposit", {}, NOW).catch(() => 0);
    p.call(strangerDoor("intro", true), "mailbox.deposit", {}, NOW).catch(() => 0);
    const byToken = doorCallerFor(p, "background", "contact");
    byToken.callWithToken("tcontact.mac", "door.keys", {}).catch(() => 0);
    for (const kind of ["qr", "intro", "cap", "carried"] as const) {
      p.callWithToken(`t${kind}.mac`, "door.keys", {}, { cls: "interactive", door: kind }).catch(
        () => 0,
      );
    }
    await tick();
    const url = (token: string) => sockets.find(s => s.url.endsWith(`cap=${token}`))!.url;
    expect(url("contact.mac")).toBe(`wss://gw/v1/functions/rpc-router/ws?${ns}contact.mac`);
    expect(url("qr.mac")).toContain(ns);
    expect(url("tcontact.mac")).toContain(ns);
    expect(url("tqr.mac")).toContain(ns);
    // MUTATION: the namespace named for every door — strangers holding one intro door would
    //   share the gateway's count of it.
    expect(url("intro.mac")).toBe("wss://gw/v1/functions/rpc-router/ws?cap=intro.mac");
    expect(url("tintro.mac")).not.toContain("namespace=");
    expect(url("tcap.mac")).not.toContain("namespace=");
    expect(url("tcarried.mac")).not.toContain("namespace=");
  });

  it("an intro door is read by its token as an intro door wherever the app reads one", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    const block = (from: string, to: string) => root.slice(root.indexOf(from), root.indexOf(to));
    const reader = block("introDoors: makeIntroDoorReader({", "usernameTags:");
    const finder = block("const introDoorFinderAs =", "const findIntroDoorByName =");
    for (const b of [reader, finder]) {
      expect(b.length).toBeGreaterThan(0);
      expect(b).toContain('door: "intro"');
      expect(b).not.toMatch(/door: "(contact|qr)"/);
    }
    // The pool names the namespace for a held door unless it pays an intro token.
    const src = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "delivery", "DoorSocketPool.ts"),
      "utf8",
    );
    expect(src).toContain("return !door.handshake?.paysIntroToken;");
  });
});

describe("the DM lane keeps its own budget", () => {
  it("opens at most its burst at once, and a group lane's pause or budget never slows it", async () => {
    const p = pool(
      { maxOpen: 10, upgradesPerMinute: 2, upgradeBurst: 2, requestTimeoutMs: 600_000 },
      { upgradesPerMinute: 10_000, upgradeBurst: 10_000 },
    );
    p.pauseLane("group", Date.now() + 120_000);
    for (const id of ["a", "b", "c"]) p.call(door(id), "door.keys", {}, BG).catch(() => 0);
    await tick();
    // MUTATION: the DM budget read from the group's config — three sockets at once.
    expect(sockets).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(30_001);
    expect(sockets).toHaveLength(3);
  });

  it("the group lane's pause binds every class of it", async () => {
    const p = pool({}, { upgradeBurst: 10, upgradesPerMinute: 600 });
    p.pauseLane("group", Date.now() + 5_000);
    p.call(door("g1"), "mailbox.deposit", {}, { cls: "interactive", lane: "group" }).catch(() => 0);
    p.call(door("g2"), "mailbox.deposit", {}, { cls: "background", lane: "group" }).catch(() => 0);
    await jest.advanceTimersByTimeAsync(4_000);
    expect(sockets).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1_001);
    expect(sockets).toHaveLength(2);
  });
});
