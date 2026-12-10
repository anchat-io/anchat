/**
 * The device's pool of call caps and the seat ops on them.
 *
 * The REAL CallCapPool over the REAL LocalDb and its migrations (node:sqlite, the
 * `call_caps` table of migration 0250), and the REAL GroupCallSeats; the mint (the
 * device's own socket) and the call-cap socket are scripted.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - refill skipped while some caps are held                  → "refills to eight unused whenever fewer are held, a batch at a time"
 *   - the mint's retry_after ignored                           → "honours the server's retry_after: nothing is asked before it"
 *   - a cap with < 13 h left taken for a create or a join      → "never takes a cap with less than 13 h left for a create or a join"
 *   - a decline takes the longest-lived cap                    → "a decline rides any cap, the soonest to expire"
 *   - a cap bound to one call handed to another                → "one cap per call: every op of a call goes on it, and no other call's"
 *   - `bound` drawing a fresh cap                               → "an add, a leave, a heartbeat go on the cap bound to the seat, whatever its life"
 *   - an expiring cap sent again as it is                      → "a create refused as call_cap_expiring goes once more, on a fresh cap"
 *   - a seat op sent on the account's own socket               → "seat ops go on the call-cap socket, with the cap's token, never the account's socket"
 *   - joinOnFreshCap keeps the bound cap                       → "a re-bind on a fresh cap gives up the bound one for good"
 *   - a take starts a mint                               → "a take never mints: only the door pass refills"
 *   - a re-bind retires before the server answered       → "a re-bind the server never answered spends one cap, however many beats try it"
 *   - a cap with < 13 h left counted toward the eight    → "counts toward the eight only caps a join could still take (13 h left)"
 *   - a refill beside a call or a seat op               → "never refills while a call rings or is live, nor within two minutes of a seat op"
 *   - the TURN caps left out of the refill's condition → "keeps the mint's TURN caps, and refills when fewer than two can mint, eight call caps or not"
 *   - the call caps thrown away with a withheld TURN half      → "a mint whose TURN caps are withheld keeps its call caps, and waits the TURN half's retry_after"
 *   - the TURN half's retry_after ignored on a full pool       → "a mint whose TURN caps are withheld keeps its call caps, and waits the TURN half's retry_after"
 *   - the TURN half's wait holding back a mint for call caps   → "the TURN half's wait never holds back a mint the call caps need"
 *   - a malformed TURN half taken for "no TURN this time"      → "a mint whose TURN half is not the contract's keeps its call caps and says so by name"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  CALL_CAP_POOL_SIZE,
  CALL_CAP_REFILL_QUIET_MS,
  CallCapPool,
  NoCallCapError,
} from "@/calling/delivery/CallCapPool";
import {
  GroupCallSeats,
  drawSeat,
  originTagOf,
  seatSecretHash,
} from "@/calling/mesh/groupCallSeats";
import { RpcError } from "@/infrastructure/sync/types";
import { TURN_CAP_LOW, TurnCapStore } from "@/infrastructure/turn/TurnCapStore";

const H = 3600 * 1000;
const NOW = 1_763_380_000_000;

let f: LocalDbFixture;
let clock: number;
let minted: number;
let mintAnswers: unknown[];
let rpc: { invoke: jest.Mock };

const capOf = (i: number, lifeMs: number) => ({
  cap_id: `cap-${i}`,
  resource: `c1.pool.${String(i).padStart(32, "0")}`,
  token: `token-${i}`,
  expires_at: Math.floor((clock + lifeMs) / 1000),
});
const batch = (lifeMs = 48 * H) => Array.from({ length: 8 }, () => capOf(minted++, lifeMs));
const turnBatch = (lifeMs = 48 * H) =>
  Array.from({ length: 4 }, () => {
    const i = minted++;
    return {
      cap_id: `turn-cap-${i}`,
      resource: `t1.pool.${String(i).padStart(32, "0")}`,
      token: `turn-token-${i}`,
      expires_at: Math.floor((clock + lifeMs) / 1000),
    };
  });

beforeEach(async () => {
  f = await makeLocalDb();
  clock = NOW;
  underway = false;
  minted = 0;
  mintAnswers = [];
  rpc = {
    invoke: jest.fn(async (op: string) => {
      expect(op).toBe("call-cap.mint");
      const next = mintAnswers.shift();
      if (next instanceof Error) throw next;
      return next ?? { caps: batch(), turn_caps: turnBatch() };
    }),
  };
});
/** Every pool a case made: the refill a take started in the background settles before the close. */
const pools: CallCapPool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map(p => p.refill()));
  await f.close();
});

const turnStore = () => new TurnCapStore({ db: f.db, now: () => clock });

/** Whether a call is ringing or live on the device, as the pool asks it. */
let underway: boolean;
const pool = () => {
  const p = new CallCapPool({
    db: f.db,
    rpc: rpc as never,
    callUnderway: async () => underway,
    turnCaps: turnStore(),
    now: () => clock,
  });
  pools.push(p);
  return p;
};
const seed = (lifeMs: number, n = 1) => {
  for (let i = 0; i < n; i++) {
    const c = capOf(minted++, lifeMs);
    f.raw
      .prepare(
        `INSERT INTO call_caps (cap_id, resource, token, expires_at, minted_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(c.cap_id, c.resource, c.token, c.expires_at, Math.floor(clock / 1000));
  }
};

describe("the pool", () => {
  it("refills to eight unused whenever fewer are held, a batch at a time", async () => {
    const p = pool();
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    expect(await p.unusedCount()).toBe(CALL_CAP_POOL_SIZE);
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    await p.take("1".repeat(32), "join");
    // Not within two minutes of the seat op that took it.
    clock += CALL_CAP_REFILL_QUIET_MS;
    await p.refill();
    // Seven left: below eight, so a whole batch again (15 held): how many a device asks for
    // says nothing of its calls.
    expect(rpc.invoke).toHaveBeenCalledTimes(2);
    expect(await p.unusedCount()).toBe(15);
  });

  it("counts toward the eight only caps a join could still take (13 h left)", async () => {
    const p = pool();
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    // An idle device, 36 h later: the batch has 12 h left — declines only.
    clock += 36 * H;
    expect(await p.unusedCount()).toBe(0);
    await p.refill();
    // MUTATION: every unexpired cap counted — eight held, none a join can take, no mint.
    expect(rpc.invoke).toHaveBeenCalledTimes(2);
    expect(await p.unusedCount()).toBe(CALL_CAP_POOL_SIZE);
    // A join takes one of the fresh ones; a decline still rides the soonest-expiring one.
    const join = await p.take("2".repeat(32), "join");
    expect(join.expiresAtMs - clock).toBeGreaterThanOrEqual(13 * H);
    const decline = await p.take("3".repeat(32), "decline");
    expect(decline.expiresAtMs - clock).toBeLessThan(13 * H);
  });

  it("honours the server's retry_after: nothing is asked before it", async () => {
    const p = pool();
    mintAnswers.push(
      new RpcError({
        code: "RATE_LIMITED",
        message: "call_cap_budget",
        retryable: true,
        details: { reason: "call_cap_budget", retry_after: 3600 },
      }),
    );
    await p.refill();
    clock += 3599 * 1000;
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    clock += 1000;
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(2);
    expect(await p.unusedCount()).toBe(8);
  });

  it("never takes a cap with less than 13 h left for a create or a join", async () => {
    mintAnswers.push(new RpcError({ code: "RATE_LIMITED", message: "x", retryable: true }));
    const p = pool();
    seed(12 * H);
    await expect(p.take("2".repeat(32), "join")).rejects.toBeInstanceOf(NoCallCapError);
    await expect(p.take("3".repeat(32), "create")).rejects.toBeInstanceOf(NoCallCapError);
    seed(14 * H);
    expect((await p.take("2".repeat(32), "join")).capId).toBe("cap-1");
  });

  it("a decline rides any cap, the soonest to expire", async () => {
    const p = pool();
    seed(20 * H);
    seed(2 * H);
    expect((await p.take("4".repeat(32), "decline")).capId).toBe("cap-1");
  });

  it("one cap per call: every op of a call goes on it, and no other call's", async () => {
    const p = pool();
    seed(40 * H, 2);
    const a = await p.take("a".repeat(32), "create");
    expect((await p.take("a".repeat(32), "join")).capId).toBe(a.capId);
    expect((await p.take("a".repeat(32), "bound")).capId).toBe(a.capId);
    const b = await p.take("b".repeat(32), "join");
    expect(b.capId).not.toBe(a.capId);
  });

  it("never refills while a call rings or is live, nor within two minutes of a seat op", async () => {
    const p = pool();
    seed(40 * H);
    // A group ring answered: its join takes a cap.
    underway = true;
    await p.take("9".repeat(32), "join");
    // The foreground door pass a second later: a call is on.
    clock += 1000;
    await p.refill();
    // MUTATION: no check — the account's socket mints a second after the join.
    expect(rpc.invoke).not.toHaveBeenCalled();
    // The call has ended, but the seat op was a moment ago.
    underway = false;
    clock += 60_000;
    await p.refill();
    expect(rpc.invoke).not.toHaveBeenCalled();
    // The next door pass past the quiet refills.
    clock += CALL_CAP_REFILL_QUIET_MS;
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
  });

  it("a pool that cannot tell whether a call is on does not mint", async () => {
    const p = new CallCapPool({
      db: f.db,
      rpc: rpc as never,
      callUnderway: async () => {
        throw new Error("no manager module");
      },
      turnCaps: turnStore(),
      now: () => clock,
    });
    pools.push(p);
    await p.refill();
    expect(rpc.invoke).not.toHaveBeenCalled();
  });

  it("a take never mints: only the door pass refills", async () => {
    const p = pool();
    seed(40 * H);
    await p.take("9".repeat(32), "join");
    await new Promise(r => setImmediate(r));
    // MUTATION: `void this.refill()` in take — the account's socket mints the moment a cap is
    // bound, and the gateway times the account to its seat.
    expect(rpc.invoke).not.toHaveBeenCalled();
  });

  it("keeps the mint's TURN caps, and refills when fewer than two can mint, eight call caps or not", async () => {
    const p = pool();
    const turn = turnStore();
    await p.refill();
    expect(await turn.usableCount()).toBe(4);
    // Every TURN cap but one spent its day: eight call caps are held, and the batch is minted
    // all the same — 1:1 calls spend TURN caps and no call cap.
    for (let i = 0; i < 4 - (TURN_CAP_LOW - 1); i++) {
      const cap = await turn.next();
      await turn.markSpent(cap!.capId, clock + 24 * H);
    }
    expect(await turn.usableCount()).toBe(TURN_CAP_LOW - 1);
    expect(await p.unusedCount()).toBe(CALL_CAP_POOL_SIZE);
    await p.refill();
    // MUTATION: the TURN caps left out of the condition — no mint, and every later
    // call fails `no_turn_cap` until a group call spends a call cap.
    expect(rpc.invoke).toHaveBeenCalledTimes(2);
    expect(await turn.usableCount()).toBe(TURN_CAP_LOW - 1 + 4);
  });

  it("a mint whose TURN caps are withheld keeps its call caps, and waits the TURN half's retry_after", async () => {
    const p = pool();
    // The device's TURN-cap budget (2 a day) spent, the call caps' (3 a day) not.
    mintAnswers.push({
      caps: batch(),
      turn_caps: [],
      turn_caps_withheld: { reason: "turn_cap_mint_budget", retry_after: 3600 },
    });
    await p.refill();
    // MUTATION (review fix 1): the whole answer refused — eight minted and charged call caps lost.
    expect(await p.unusedCount()).toBe(CALL_CAP_POOL_SIZE);
    expect(await turnStore().usableCount()).toBe(0);
    const { logger } = jest.requireMock("@/infrastructure/logger");
    expect(logger.info).toHaveBeenCalledWith("call.caps.turn_withheld", {
      reason: "turn_cap_mint_budget",
      wait_ms: 3600_000,
    });
    // A full pool mints no batch just for TURN caps before the server's retry_after.
    clock += 30 * 60_000;
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    // After it, the batch goes for the TURN caps alone.
    clock += 31 * 60_000;
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(2);
    expect(await turnStore().usableCount()).toBe(4);
  });

  it("the TURN half's wait never holds back a mint the call caps need", async () => {
    const p = pool();
    mintAnswers.push({
      caps: batch(2 * H),
      turn_caps: [],
      turn_caps_withheld: { reason: "turn_cap_mint_budget", retry_after: 6 * 3600 },
    });
    await p.refill();
    // The call caps now have too little life for a join: the pool is short of them.
    expect(await p.unusedCount()).toBe(0);
    clock += 60_000;
    await p.refill();
    expect(rpc.invoke).toHaveBeenCalledTimes(2);
    expect(await p.unusedCount()).toBe(CALL_CAP_POOL_SIZE);
  });

  it("a mint whose TURN half is not the contract's keeps its call caps and says so by name", async () => {
    const p = pool();
    for (const half of [
      {},
      { turn_caps: [] },
      { turn_caps: turnBatch(), turn_caps_withheld: { reason: "x" } },
    ]) {
      mintAnswers.push({ caps: batch(), ...half });
    }
    await p.refill();
    expect(await p.unusedCount()).toBe(CALL_CAP_POOL_SIZE);
    expect(await turnStore().usableCount()).toBe(0);
    const { logger } = jest.requireMock("@/infrastructure/logger");
    expect(logger.error).toHaveBeenCalledWith("call.caps.turn_half_unreadable", expect.any(Error));
    // Never read as "no TURN this time" for good: after the backoff the pool asks again.
    for (let i = 0; i < 2; i++) {
      clock += 6 * 60_000;
      await p.refill();
    }
    expect(rpc.invoke).toHaveBeenCalledTimes(3);
    expect(await turnStore().usableCount()).toBe(0);
    clock += 6 * 60_000;
    await p.refill();
    expect(await turnStore().usableCount()).toBe(4);
  });

  it("an add, a leave, a heartbeat go on the cap bound to the seat, whatever its life", async () => {
    const p = pool();
    seed(14 * H);
    const bound = await p.take("c".repeat(32), "join");
    clock += 2 * H; // 12 h left now: no join would take it, the seat's ops still do
    expect((await p.take("c".repeat(32), "bound")).capId).toBe(bound.capId);
    await expect(p.take("d".repeat(32), "bound")).rejects.toBeInstanceOf(NoCallCapError);
  });
});

describe("the seat ops", () => {
  const CALL = "e".repeat(32);
  function seats(answers: Array<unknown | Error>) {
    const sent: Array<{ token: string; op: string; payload: Record<string, unknown> }> = [];
    const p = pool();
    const socket = {
      callWithToken: jest.fn(
        async (token: string, op: string, payload: Record<string, unknown>) => {
          sent.push({ token, op, payload });
          const next = answers.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      ),
    };
    return { s: new GroupCallSeats({ pool: p, socket: socket as never }), sent, p };
  }
  const state = (seatsList: unknown[] = []) => ({
    call_id: CALL,
    version: 1,
    ended: false,
    seats: seatsList,
  });

  it("seat ops go on the call-cap socket, with the cap's token, never the account's socket", async () => {
    seed(40 * H);
    const { s, sent } = seats([state([{ seat_id: "1".repeat(32), state: "joined", join_seq: 1 }])]);
    const mine = drawSeat();
    const peer = drawSeat();
    await s.create({
      callId: CALL,
      originCallId: "c-1to1",
      media: "AUDIO",
      mine,
      seats: [peer],
      hostSeatId: mine.seatId,
    });
    expect(sent).toEqual([
      {
        token: "token-0",
        op: "group-call.create",
        payload: {
          call_id: CALL,
          origin_tag: originTagOf("c-1to1"),
          media: "AUDIO",
          mine: { seat_id: mine.seatId, secret: mine.secret },
          seats: [{ seat_id: peer.seatId, secret_hash: peer.secretHash }],
          host_seat_id: mine.seatId,
        },
      },
    ]);
    // The mint is the only thing the account's own socket is asked.
    expect(rpc.invoke.mock.calls.every(([op]) => op === "call-cap.mint")).toBe(true);
    expect(seatSecretHash(peer.secret)).toBe(peer.secretHash);
    expect(peer.seatId).toMatch(/^[0-9a-f]{32}$/);
    expect(peer.secret).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a create refused as call_cap_expiring goes once more, on a fresh cap", async () => {
    seed(40 * H, 2);
    const expiring = new RpcError({
      code: "VALIDATION_FAILED",
      message: "call_cap_expiring",
      retryable: false,
      details: { reason: "call_cap_expiring" },
    });
    const { s, sent } = seats([expiring, state()]);
    await s.create({
      callId: CALL,
      originCallId: "c",
      media: "AUDIO",
      mine: drawSeat(),
      seats: [drawSeat()],
      hostSeatId: "",
    });
    expect(sent.map(x => x.token)).toEqual(["token-1", "token-0"]);
  });

  it("a re-bind on a fresh cap gives up the bound one for good", async () => {
    seed(40 * H, 2);
    const { s, sent, p } = seats([state(), state()]);
    const seat = drawSeat();
    await s.join(CALL, seat);
    await s.joinOnFreshCap(CALL, seat);
    expect(sent.map(x => x.op)).toEqual(["group-call.join", "group-call.join"]);
    const [first, second] = sent.map(x => x.token);
    expect(first).toBe("token-1");
    // MUTATION: the bound cap kept — the same dead socket again.
    expect(second).not.toBe(first);
    expect((await p.take(CALL, "bound")).token).toBe(second);
  });

  it("a re-bind the server never answered spends one cap, however many beats try it", async () => {
    seed(40 * H, 3);
    const unreached = new Error("socket closed");
    const { s, sent, p } = seats([state(), unreached, unreached, unreached, state()]);
    const seat = drawSeat();
    await s.join(CALL, seat);
    const boundToken = sent[0]!.token;
    for (let i = 0; i < 3; i++) {
      await expect(s.joinOnFreshCap(CALL, seat)).rejects.toThrow(/socket closed/);
    }
    const tried = new Set(sent.slice(1, 4).map(x => x.token));
    // MUTATION: the bound cap retired before the join — each offline beat burns another.
    expect(tried.size).toBe(1);
    expect(tried.has(boundToken)).toBe(false);
    // Unanswered: the seat's cap is still the one it was bound to.
    expect((await p.take(CALL, "bound")).token).toBe(boundToken);
    await s.joinOnFreshCap(CALL, seat);
    expect(sent[4]!.token).toBe([...tried][0]);
    expect((await p.take(CALL, "bound")).token).toBe(sent[4]!.token);
    // Three seeded: the bound one given up, the re-bind's in use, one left unused.
    expect(await p.unusedCount()).toBe(1);
  });

  it("a heartbeat takes the bound cap from memory: no transaction, its two times logged apart", async () => {
    seed(40 * H, 2);
    const beat = state([{ seat_id: "1".repeat(32), state: "joined", join_seq: 1 }]);
    const { s, sent, p } = seats([state(), beat, beat]);
    const seat = drawSeat();
    await s.join(CALL, seat);
    const tx = jest.spyOn(f.db, "runInTransaction");
    await s.heartbeat(CALL, seat.seatId);
    await s.heartbeat(CALL, seat.seatId);
    // MUTATION: the table read every time — each beat queues behind the app's writes.
    expect(tx).not.toHaveBeenCalled();
    expect(sent.map(x => x.token)).toEqual(["token-1", "token-1", "token-1"]);
    const { logger } = await import("@/infrastructure/logger");
    expect(logger.debug).toHaveBeenCalledWith(
      "call.mesh.seat_op_timing",
      expect.objectContaining({
        op: "group-call.heartbeat",
        cap_ms: expect.any(Number),
        net_ms: expect.any(Number),
      }),
    );
    // A cap retired is forgotten: the next op reads the table again, and gets none.
    tx.mockRestore();
    await p.retire((await p.take(CALL, "bound")).capId);
    await expect(p.take(CALL, "bound")).rejects.toBeInstanceOf(NoCallCapError);
  });

  it("a state the server answers that is not the contract's is refused by name", async () => {
    seed(40 * H);
    const { s } = seats([{ call_id: CALL, version: 1, ended: false, seats: [{ seat_id: "x" }] }]);
    await expect(s.join(CALL, drawSeat())).rejects.toThrow(/group call wire/);
  });
});
