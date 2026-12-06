/**
 * When a suite-2 session is replaced for its braid (D5 rule R):
 * from the STORED state on every send, at most once a day per peer device, one cap for the
 * stall and the named failures, the cap outside the session, and only refusals the peer
 * wrote counted.
 *
 * The cap row is `peer_device_suite_floor.pq_replaced_at` (`SuiteFloorRepository`);
 * here it is a fake of its port (`PqReplacementCapPort`), keyed by peer device
 * like the real row.
 */
import {
  capAllows,
  notePqTransition,
  pqReplacementFor,
  pqReplacementOf,
  pqTriggerOf,
  PQ_REPLACEMENT_SPACING_MS,
  recordPqReplacementOn,
  type PeerDevice,
  type PqReplacementCapPort,
} from "@/core/use-cases/session/pqReplacement";
import {
  acceptTurn,
  isStalled,
  mixForTurn,
  PQ_STALL_ROUND_TRIPS,
  type BraidFailure,
} from "@/data/crypto/v2/pqBraid";
import type { RatchetSessionStateS2 } from "@/data/crypto/v2/ratchetSessionS2";
import type { RatchetSessionState } from "@/data/crypto/v2/ratchetSession";
import { parseSessionS2, serializeSessionS2 } from "@/data/crypto/v2/ratchetSessionWire";
import { decryptSession } from "@/data/crypto/v2/sessionOps";
import { logger } from "@/infrastructure/logger";
import { readS2, sayS2, suite2Pair } from "../helpers/suite2Session";

const TX = {} as never;
const DAY = PQ_REPLACEMENT_SPACING_MS;
const T0 = Date.UTC(2026, 10, 20, 9, 0, 0);
const BOB: PeerDevice = { userId: "bob", deviceId: "bob-device" };
const BOB_TABLET: PeerDevice = { userId: "bob", deviceId: "bob-tablet" };

const FAILURES: BraidFailure[] = [
  "pq-ek-mismatch",
  "pq-ek-invalid",
  "pq-c1-mismatch",
  "pq-epoch-confirmation-failed",
  "pq-chunk-malformed",
];

/** The cap row, per peer device, as `SuiteFloorRepository` keeps it. */
class FakeCap implements PqReplacementCapPort {
  readonly rows = new Map<string, number>();
  reads = 0;
  async pqReplacedAt(peer: PeerDevice): Promise<number | null> {
    this.reads += 1;
    return this.rows.get(`${peer.userId}/${peer.deviceId}`) ?? null;
  }
  async recordPqReplacement(peer: PeerDevice, atMs: number): Promise<void> {
    this.rows.set(`${peer.userId}/${peer.deviceId}`, atMs);
  }
}

/** A session that has talked: alice → bob, bob → alice, alice → bob (two turns). */
function talked(): RatchetSessionStateS2 {
  let { alice, bob } = suite2Pair();
  for (const [i, from] of ["a", "b", "a"].entries()) {
    const now = T0 + i;
    if (from === "a") {
      const sent = sayS2(alice, `m${i}`, now);
      alice = sent.state;
      bob = readS2(bob, sent.message, now).state;
    } else {
      const sent = sayS2(bob, `m${i}`, now);
      bob = sent.state;
      alice = readS2(alice, sent.message, now).state;
    }
  }
  return alice;
}

/** The braid ended by a named failure, as `pqBraid`'s `fail` leaves it (nothing of the exchange kept). */
function failedWith(s: RatchetSessionStateS2, failure: BraidFailure): RatchetSessionStateS2 {
  return {
    ...s,
    braid: { ...s.braid, failed: failure, owner: null, encapsulator: null, unmixed: null },
  };
}

/**
 * Round trips through the braid's own functions until this epoch has counted `n`: a chain
 * of ours that turns (`mixForTurn`), answered by a peer chain (`acceptTurn`) whose blocks
 * never complete the epoch — a peer that answers only `none`.
 */
function roundTrips(s: RatchetSessionStateS2, n: number): RatchetSessionStateS2 {
  let braid = s.braid;
  if (braid.roundTripsInEpoch > n) throw new Error("already past the count asked");
  while (braid.roundTripsInEpoch < n) {
    braid = mixForTurn(braid).state;
    const turned = acceptTurn(braid, 0);
    if (!turned.ok) throw new Error(turned.reason);
    braid = turned.state;
  }
  return { ...s, braid };
}

afterEach(() => jest.restoreAllMocks());

describe("each named failure and the stall replace once a day per peer device", () => {
  it.each(FAILURES)("%s: replaced, then capped the same day, then replaced the next", async f => {
    const cap = new FakeCap();
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const state = failedWith(talked(), f);

    const first = await pqReplacementFor(state, BOB, cap, T0, TX);
    expect(first).toEqual({ replace: true, trigger: { kind: "failed", failure: f } });
    await recordPqReplacementOn(first, state, BOB, cap, T0, TX);

    // A second failure the same day, a session later (the cap is not the session's).
    const again = failedWith(talked(), f);
    // MUTATION (the cap not asked): replaced again — a broken peer drains its prekeys.
    expect(await pqReplacementFor(again, BOB, cap, T0 + DAY - 1, TX)).toEqual({
      replace: false,
      why: "capped",
      trigger: { kind: "failed", failure: f },
      lastReplacedAt: T0,
    });
    expect(await pqReplacementFor(again, BOB, cap, T0 + DAY, TX)).toMatchObject({ replace: true });
  });

  it("the stall: not at 31 round trips, at exactly 32, then capped the same day", async () => {
    const cap = new FakeCap();
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const base = talked();
    const at31 = roundTrips(base, PQ_STALL_ROUND_TRIPS - 1);
    expect(isStalled(at31.braid)).toBe(false);
    expect(await pqReplacementFor(at31, BOB, cap, T0, TX)).toEqual({
      replace: false,
      why: "healthy",
    });
    // Nothing asks: the cap row is not even read.
    expect(cap.reads).toBe(0);

    const at32 = roundTrips(at31, PQ_STALL_ROUND_TRIPS);
    const verdict = await pqReplacementFor(at32, BOB, cap, T0, TX);
    // MUTATION (the stall not read in `pqTriggerOf`): `healthy`, never replaced.
    expect(verdict).toEqual({
      replace: true,
      trigger: { kind: "stalled", roundTrips: PQ_STALL_ROUND_TRIPS },
    });
    await recordPqReplacementOn(verdict, at32, BOB, cap, T0, TX);
    expect(await pqReplacementFor(at32, BOB, cap, T0 + 60_000, TX)).toMatchObject({
      replace: false,
      why: "capped",
    });
  });

  it("one cap for the stall and the named failures: a failure after a stall replacement waits", async () => {
    const cap = new FakeCap();
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const stalled = roundTrips(talked(), PQ_STALL_ROUND_TRIPS);
    await recordPqReplacementOn(
      await pqReplacementFor(stalled, BOB, cap, T0, TX),
      stalled,
      BOB,
      cap,
      T0,
      TX,
    );
    expect(
      await pqReplacementFor(failedWith(talked(), "pq-ek-invalid"), BOB, cap, T0 + 1, TX),
    ).toMatchObject({ replace: false, why: "capped" });
  });

  it("a failed braid is the failure's, not a stall, whatever its count", () => {
    const both = failedWith(roundTrips(talked(), PQ_STALL_ROUND_TRIPS), "pq-c1-mismatch");
    expect(pqTriggerOf(both)).toEqual({ kind: "failed", failure: "pq-c1-mismatch" });
  });

  it("a healthy suite-2 session and a suite-1 session ask nothing", () => {
    expect(pqReplacementOf(talked(), null, T0)).toEqual({ replace: false, why: "healthy" });
    const suite1 = { suite: 1 } as unknown as RatchetSessionState;
    expect(pqReplacementOf(suite1, null, T0)).toEqual({ replace: false, why: "suite-1" });
  });
});

describe("the cap survives the replaced session", () => {
  it("is the peer device's, read for the next session with it and not for another device", async () => {
    const cap = new FakeCap();
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const old = failedWith(talked(), "pq-ek-mismatch");
    await recordPqReplacementOn(
      await pqReplacementFor(old, BOB, cap, T0, TX),
      old,
      BOB,
      cap,
      T0,
      TX,
    );
    // The replacement's session: new state, new braid, nothing of the old one — and the
    // cap still holds. MUTATION (the cap kept in the session): the new session stalls and
    // is replaced at once, again and again.
    const replacement = roundTrips(talked(), PQ_STALL_ROUND_TRIPS);
    expect(replacement.sessionId).not.toBe(old.sessionId);
    expect(await pqReplacementFor(replacement, BOB, cap, T0 + 1, TX)).toMatchObject({
      replace: false,
      why: "capped",
    });
    // Another device of the same account has its own row.
    expect(await pqReplacementFor(replacement, BOB_TABLET, cap, T0 + 1, TX)).toMatchObject({
      replace: true,
    });
  });

  it("a clock set back reads as within the day", () => {
    expect(capAllows(null, T0)).toBe(true);
    expect(capAllows(T0, T0 + DAY)).toBe(true);
    expect(capAllows(T0, T0 + DAY - 1)).toBe(false);
    // MUTATION (`since >= 0` dropped): a clock moved back a day buys a replacement.
    expect(capAllows(T0, T0 - DAY)).toBe(false);
  });

  it("is written only for a verdict that replaces", async () => {
    const cap = new FakeCap();
    const healthy = talked();
    await expect(
      recordPqReplacementOn(pqReplacementOf(healthy, null, T0), healthy, BOB, cap, T0, TX),
    ).rejects.toThrow(/nothing to record for a verdict of healthy/);
    expect(cap.rows.size).toBe(0);
  });
});

describe("an unauthenticated refusal counts for nothing", () => {
  it("a replayed message is refused on the header key's word, moves nothing, replaces nothing", async () => {
    let { alice, bob } = suite2Pair();
    const sent = sayS2(alice, "once", T0);
    alice = sent.state;
    bob = readS2(bob, sent.message, T0).state;
    const stored = serializeSessionS2(bob);

    const replay = decryptSession(bob, sent.message, T0 + 1);
    expect(replay).toEqual({ ok: false, reason: "replayed", authenticated: false });
    if (replay.ok) throw new Error("unreachable");
    // Nothing moved, so the stored state — what the next send reads — asks nothing.
    expect(serializeSessionS2(bob)).toBe(stored);
    const cap = new FakeCap();
    expect(await pqReplacementFor(parseSessionS2(stored), BOB, cap, T0, TX)).toEqual({
      replace: false,
      why: "healthy",
    });
  });

  it("no refusal is counted: the stored state alone decides", () => {
    // A refusal never returns a state: the stored one is what decides, and it is healthy.
    expect(pqReplacementOf(talked(), null, T0)).toEqual({ replace: false, why: "healthy" });
  });
});

describe("a kill between the commit and the send still replaces", () => {
  it.each([
    [
      "a named failure",
      (s: RatchetSessionStateS2) => failedWith(s, "pq-epoch-confirmation-failed"),
    ],
    ["the stall", (s: RatchetSessionStateS2) => roundTrips(s, PQ_STALL_ROUND_TRIPS)],
  ])("%s, read back from the stored row after a restart", async (_name, end) => {
    // The open that met it committed the session row and nothing else; then the app died.
    const row = serializeSessionS2(end(talked()));
    // A new process: no event, no memory — only the row.
    const cap = new FakeCap();
    // MUTATION (the replacement driven by the open's event, not the state): nothing replaces.
    expect(await pqReplacementFor(parseSessionS2(row), BOB, cap, T0 + DAY * 3, TX)).toMatchObject({
      replace: true,
    });
  });
});

describe("one log line per named failure and per stall, never a key", () => {
  it("is said on the transition only, with the epoch, the role, round_trips and the peer device", () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const base = talked();
    const failed = failedWith(base, "pq-ek-mismatch");
    notePqTransition(base, failed, BOB);
    notePqTransition(failed, failed, BOB);
    // MUTATION (said on every message): two lines for one failure.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("session.pq_failed", {
      peer_device_id: "bob-device",
      session_id: base.sessionId,
      role: "initiator",
      epoch: base.braid.epoch,
      last_mixed: base.braid.lastMixed,
      round_trips: base.braid.roundTripsInEpoch,
      failure: "pq-ek-mismatch",
    });

    warn.mockClear();
    const at31 = roundTrips(base, PQ_STALL_ROUND_TRIPS - 1);
    const at32 = roundTrips(at31, PQ_STALL_ROUND_TRIPS);
    notePqTransition(base, at31, BOB);
    notePqTransition(at31, at32, BOB);
    notePqTransition(at32, roundTrips(at32, PQ_STALL_ROUND_TRIPS + 1), BOB);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe("session.pq_stalled");
    expect(warn.mock.calls[0][1]).toMatchObject({ round_trips: 32, role: "initiator" });
  });

  it("carries no bytes: every field is a string or a number", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const s = failedWith(talked(), "pq-chunk-malformed");
    notePqTransition(null, s, BOB);
    const cap = new FakeCap();
    await recordPqReplacementOn(await pqReplacementFor(s, BOB, cap, T0, TX), s, BOB, cap, T0, TX);
    expect(info).toHaveBeenCalledWith(
      "session.pq_replaced",
      expect.objectContaining({ trigger: "failed", failure: "pq-chunk-malformed" }),
    );
    for (const [, fields] of [...warn.mock.calls, ...info.mock.calls]) {
      for (const v of Object.values(fields as Record<string, unknown>)) {
        expect(["string", "number"]).toContain(typeof v);
      }
    }
  });

  it("a suite-1 session says nothing", () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const suite1 = { suite: 1 } as unknown as RatchetSessionState;
    notePqTransition(null, suite1, BOB);
    expect(warn).not.toHaveBeenCalled();
  });
});
