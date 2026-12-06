/**
 * What a device does about its own signed prekey, from facts:
 * the table of the state machine.
 */
import {
  planSignedPrekey,
  type PlannedMark,
  type ServedOwnBundle,
  type SignedPrekeyPlanInput,
} from "@/data/crypto/v2/signedPrekeyPlan";
import { PRODUCTION_SPK_POLICY, signedPrekeyPolicy } from "@/data/crypto/v2/signedPrekeyPolicy";

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-10-30T12:00:00.000Z");
const at = (agoMs: number) => new Date(T0 - agoMs).toISOString();

const accepted = (spkId: string, spkSeq: number, agoMs: number): PlannedMark => ({
  spkId,
  spkSeq,
  acceptedAt: at(agoMs),
});
const pendingMark = (spkId: string, spkSeq: number): PlannedMark => ({
  spkId,
  spkSeq,
  acceptedAt: null,
});
/** The set this build accepts in these cases: suite 1 alone, the served pair's by default. */
const ACCEPTED = 0b01;
const served = (
  spkId: string,
  spkSeq: number,
  agoMs = HOUR,
  sessionSuites = ACCEPTED,
): ServedOwnBundle => ({
  kind: "served",
  spkId,
  spkSeq,
  acceptedAt: at(agoMs),
  sessionSuites,
});

function plan(over: Partial<SignedPrekeyPlanInput>) {
  return planSignedPrekey({
    marks: [],
    pendingPublishLive: true,
    served: { kind: "none" },
    nowMs: T0,
    policy: PRODUCTION_SPK_POLICY,
    forced: false,
    lastOffClockDrawMs: null,
    acceptedSessionSuites: ACCEPTED,
    ...over,
  });
}

describe("a device with no numbered pair", () => {
  it("draws the first one, numbered above whatever the server holds", () => {
    expect(plan({})).toEqual({ kind: "draw", why: "first", seq: 1, discard: null });
    expect(plan({ served: served("spk-s", 7) })).toMatchObject({
      kind: "draw",
      why: "first",
      seq: 8,
    });
  });

  it("draws even when the server cannot be asked: a first pair is true locally", () => {
    expect(plan({ served: { kind: "unknown", detail: "offline" } })).toMatchObject({
      kind: "draw",
      why: "first",
      seq: 1,
    });
  });
});

describe("rotation by the clock (server time, the period from the server's acceptance)", () => {
  const current = accepted("spk-1", 1, 25 * HOUR);

  it("draws a new pair once the period has passed", () => {
    expect(plan({ marks: [current], served: served("spk-1", 1, 25 * HOUR) })).toEqual({
      kind: "draw",
      why: "due",
      seq: 2,
      discard: null,
    });
  });

  it("keeps a pair younger than the period", () => {
    const young = accepted("spk-1", 1, 23 * HOUR);
    // MUTATION: comparing with the device's own clock, or `>` for `>=`, moves this edge.
    expect(plan({ marks: [young], served: served("spk-1", 1, 23 * HOUR) })).toEqual({
      kind: "keep",
    });
    const exactly = accepted("spk-1", 1, 24 * HOUR);
    expect(plan({ marks: [exactly], served: served("spk-1", 1, 24 * HOUR) })).toMatchObject({
      kind: "draw",
      why: "due",
    });
  });

  it("never draws a second pair while one is pending, however old the current is", () => {
    const marks = [accepted("spk-1", 1, 40 * HOUR), pendingMark("spk-2", 2)];
    // MUTATION: drawing while pending piles up pairs and burns numbers.
    expect(plan({ marks, served: served("spk-1", 1, 40 * HOUR) })).toEqual({ kind: "keep" });
  });

  it("is due on the development policy's shorter period", () => {
    const dev = signedPrekeyPolicy({ rotationPeriodMs: 10 * 60 * 1000, graceMs: null });
    const marks = [accepted("spk-1", 1, 11 * 60 * 1000)];
    expect(plan({ marks, policy: dev, served: served("spk-1", 1) })).toMatchObject({ why: "due" });
    expect(plan({ marks, policy: PRODUCTION_SPK_POLICY, served: served("spk-1", 1) })).toEqual({
      kind: "keep",
    });
  });

  it("rotates on the clock when the server cannot be asked", () => {
    expect(plan({ marks: [current], served: { kind: "unknown", detail: "x" } })).toMatchObject({
      why: "due",
    });
  });
});

describe("the server accepted the pair this device had pending", () => {
  it("is promoted at the server's own moment (a lost ack heals from the served bundle)", () => {
    const marks = [accepted("spk-1", 1, 30 * HOUR), pendingMark("spk-2", 2)];
    const s = served("spk-2", 2, 2 * HOUR);
    expect(plan({ marks, served: s })).toEqual({
      kind: "promote",
      spkId: "spk-2",
      acceptedAt: at(2 * HOUR),
    });
  });
});

describe("the bundle the server serves is not ours", () => {
  const current = accepted("spk-4", 4, 2 * HOUR);

  it("draws above the server's number (a restored backup, a second install)", () => {
    expect(plan({ marks: [current], served: served("spk-x", 9) })).toEqual({
      kind: "draw",
      why: "behind-server",
      seq: 10,
      discard: null,
    });
  });

  it("is named `forced` when a refused bootstrap asked for the comparison", () => {
    expect(plan({ marks: [current], forced: true, served: served("spk-x", 9) })).toMatchObject({
      why: "forced",
      seq: 10,
    });
  });

  it("does nothing when the served bundle IS ours: the sender merely fetched long ago", () => {
    // MUTATION: rotating on every forced request spends a rotation on a stale
    // sender, which a retry request already repairs.
    expect(plan({ marks: [current], forced: true, served: served("spk-4", 4, 2 * HOUR) })).toEqual({
      kind: "keep",
    });
  });

  it("waits for a pending pair numbered above the server's, publish still live", () => {
    const marks = [current, pendingMark("spk-5", 5)];
    expect(plan({ marks, served: served("spk-x", 3) })).toEqual({
      kind: "wait",
      why: "publish-pending",
    });
    expect(plan({ marks: [pendingMark("spk-1", 1)], served: { kind: "none" } })).toEqual({
      kind: "wait",
      why: "publish-pending",
    });
  });

  it("draws again, above the server's number, when the server serves nothing and nothing is pending", () => {
    expect(plan({ marks: [current], served: { kind: "none" } })).toMatchObject({
      kind: "draw",
      why: "behind-server",
      seq: 5,
    });
  });
});

describe("a pending pair whose publish is dead", () => {
  it("is discarded and redrawn above every number, its own included", () => {
    const marks = [accepted("spk-4", 4, 2 * HOUR), pendingMark("spk-5", 5)];
    expect(plan({ marks, pendingPublishLive: false, served: served("spk-4", 4) })).toEqual({
      kind: "draw",
      why: "dead-publish",
      seq: 5,
      discard: "spk-5",
    });
  });

  it("is redrawn above a server number the refusal named", () => {
    const marks = [pendingMark("spk-2", 2)];
    expect(plan({ marks, pendingPublishLive: false, served: served("spk-9", 9) })).toMatchObject({
      why: "dead-publish",
      seq: 10,
      discard: "spk-2",
    });
  });
});

describe("a draw that is not due on the clock happens at most once an hour", () => {
  const current = accepted("spk-4", 4, 2 * HOUR);

  it("waits inside the hour, and draws after it", () => {
    const first = plan({
      marks: [current],
      served: served("spk-x", 9),
      lastOffClockDrawMs: T0 - 59 * 60 * 1000,
    });
    // MUTATION: no floor — a peer naming prekeys we hold none of loops a draw per ask.
    expect(first).toEqual({ kind: "wait", why: "too-soon" });
    const later = plan({
      marks: [current],
      served: served("spk-x", 9),
      lastOffClockDrawMs: T0 - 61 * 60 * 1000,
    });
    expect(later).toMatchObject({ kind: "draw", why: "behind-server" });
  });

  it("does not hold a rotation that is due on the clock", () => {
    const old = accepted("spk-4", 4, 30 * HOUR);
    expect(
      plan({ marks: [old], served: served("spk-4", 4, 30 * HOUR), lastOffClockDrawMs: T0 - 1000 }),
    ).toMatchObject({ kind: "draw", why: "due" });
  });
});

describe("a build whose accepted session suites differ from its served pair's", () => {
  const current = accepted("spk-4", 4, 2 * HOUR);

  it("rotates at once, numbered above everything, though the pair is young", () => {
    // MUTATION: the comparison removed — peers select against the old set for up to
    // a day, and an update that adds suite 2 is not advertised until the next period.
    expect(
      plan({ marks: [current], served: served("spk-4", 4, 2 * HOUR), acceptedSessionSuites: 0b11 }),
    ).toEqual({ kind: "draw", why: "suites-changed", seq: 5, discard: null });
    // Suite 1 taken away (the cut to {2}): the same.
    expect(
      plan({
        marks: [current],
        served: served("spk-4", 4, 2 * HOUR, 0b11),
        acceptedSessionSuites: 0b10,
      }),
    ).toMatchObject({ kind: "draw", why: "suites-changed" });
  });

  it("rotates a v4 pair the server serves with no set (0)", () => {
    expect(plan({ marks: [current], served: served("spk-4", 4, 2 * HOUR, 0) })).toMatchObject({
      kind: "draw",
      why: "suites-changed",
      seq: 5,
    });
  });

  it("goes through the forced path's hourly bound", () => {
    expect(
      plan({
        marks: [current],
        served: served("spk-4", 4, 2 * HOUR),
        acceptedSessionSuites: 0b11,
        lastOffClockDrawMs: T0 - 59 * 60 * 1000,
      }),
    ).toEqual({ kind: "wait", why: "too-soon" });
  });

  it("waits for a pending pair this build drew: it carries the set already", () => {
    const marks = [current, pendingMark("spk-5", 5)];
    expect(
      plan({ marks, served: served("spk-4", 4, 2 * HOUR), acceptedSessionSuites: 0b11 }),
    ).toEqual({ kind: "keep" });
  });

  it("keeps a pair whose set is this build's", () => {
    expect(plan({ marks: [current], served: served("spk-4", 4, 2 * HOUR) })).toEqual({
      kind: "keep",
    });
  });
});
