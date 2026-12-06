/**
 * Server time, as a device can know it.
 *
 * Two answers with two jobs: `nowMs` for judging (falls back to the device
 * clock before anything was measured — a lapse is a matter of days), and
 * `issuedAtIso` for signing, which refuses rather than fall back: a link
 * signed on a wrong clock is one the server refuses, or one that lies about
 * when it was made.
 */
import { assertPolicyOnGrid, PRODUCTION_POLICY } from "@/data/crypto/v2/rosterPolicy";
import {
  ClockSkewError,
  ServerClock,
  ServerTimeUnknownError,
} from "@/infrastructure/time/ServerClock";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("ServerClock", () => {
  it("refuses to date a link before it has measured the server", () => {
    // MUTATION: falling back to the device clock here returns a time.
    const clock = new ServerClock(() => 1_000_000);
    expect(() => clock.issuedAtIso(1)).toThrow(ServerTimeUnknownError);
    // Judging falls back, deliberately: a lapse is days, not seconds.
    expect(clock.nowMs()).toBe(1_000_000);
  });

  it("measures the offset at the midpoint of the round trip", () => {
    let device = Date.parse("2026-10-13T12:00:00.000Z");
    const clock = new ServerClock(() => device);
    // Sent at T, answered at T+200: the server said its time at T+100.
    const server = device + 100 + 3 * 60 * 1000; // server is 3 minutes ahead
    clock.observe(server, device, device + 200);
    device += 200;
    expect(clock.offset()).toBe(3 * 60 * 1000);
    expect(clock.issuedAtIso(1)).toBe(new Date(device + 3 * 60 * 1000).toISOString());
    expect(clock.nowMs()).toBe(device + 3 * 60 * 1000);
  });

  it("answers in whole milliseconds after an odd round trip", () => {
    // A midpoint of 0..201 is 100.5. A fractional nowMs() was stored in a
    // session's state, which then refused to load: the session was lost after
    // its first message.
    let device = 1_000_000;
    const clock = new ServerClock(() => device);
    clock.observe(2_000_000, device, device + 201);
    device += 201;
    // MUTATION: no rounding — 1000099.5.
    expect(Number.isInteger(clock.nowMs())).toBe(true);
    expect(Number.isInteger(clock.offset())).toBe(true);
  });

  it("refuses to date a link on a clock more than a day out", () => {
    // MUTATION: dropping the bound signs links the server refuses forever.
    const device = Date.parse("2026-10-13T12:00:00.000Z");
    const clock = new ServerClock(() => device);
    clock.observe(device + 25 * HOUR, device, device);
    expect(() => clock.issuedAtIso(1)).toThrow(ClockSkewError);
    // MUTATION: judging on it anyway makes every lapsed device live again to a
    // server answering "it is a day ago".
    expect(() => clock.nowMs()).toThrow(ClockSkewError);
  });

  it("judges on the device clock before anything was measured, and says so", () => {
    const clock = new ServerClock(() => 5_000);
    expect(clock.measured()).toBe(false);
    expect(clock.nowMs()).toBe(5_000);
    clock.observe(65_000, 5_000, 5_000);
    expect(clock.measured()).toBe(true);
    expect(clock.nowMs()).toBe(65_000);
  });

  it("dates a link no earlier than the head it extends", () => {
    // Two devices' offsets each carry half a round trip of error; a link dated
    // before its head is refused for good.
    // MUTATION: returning the plain server time here dates it before the head.
    const device = Date.parse("2026-10-13T12:00:00.000Z");
    const clock = new ServerClock(() => device);
    clock.observe(device, device, device);
    expect(clock.issuedAtNotBefore("2026-10-13T12:00:00.400Z", 1)).toBe("2026-10-13T12:00:00.400Z");
    expect(clock.issuedAtNotBefore("2026-10-13T11:59:00.000Z", 1)).toBe("2026-10-13T12:00:00.000Z");
  });

  it("rounds a signed time DOWN to the policy's step — the day, in production", () => {
    // Any signed-in caller may fetch any account's chain: to the millisecond, a
    // renewal's time told anyone when its owner had that phone open.
    // MUTATION: dropping the rounding returns the exact time.
    const device = Date.parse("2026-10-13T15:42:07.123Z");
    const clock = new ServerClock(() => device);
    clock.observe(device, device, device);
    expect(clock.issuedAtIso(DAY)).toBe("2026-10-13T00:00:00.000Z");
    // Never before the head it extends.
    expect(clock.issuedAtNotBefore("2026-10-13T09:00:00.000Z", DAY)).toBe(
      "2026-10-13T09:00:00.000Z",
    );
    expect(() => clock.issuedAtIso(0)).toThrow(/signing step/);
  });

  it("refuses a measurement that is not one", () => {
    const clock = new ServerClock(() => 0);
    expect(() => clock.observe(Number.NaN, 0, 1)).toThrow(/not a measurement/);
    expect(() => clock.observe(5, 10, 9)).toThrow(/not a measurement/);
  });
});

describe("the rounding grid", () => {
  it("holds a credential lifetime to a whole number of rounding steps", () => {
    // The invariant the day rounding rests on: off it, a lapsed device would
    // keep up to one step of authority at the rounded-down issued_at.
    // MUTATION: dropping the check accepts a 90.5-day lifetime.
    expect(assertPolicyOnGrid(PRODUCTION_POLICY)).toBe(PRODUCTION_POLICY);
    expect(() =>
      assertPolicyOnGrid({ ...PRODUCTION_POLICY, credentialLifetimeMs: 90.5 * DAY }),
    ).toThrow(/whole number/);
    // MUTATION: dropping the step's own check accepts these — each divides
    // the lifetime evenly, and none is a step.
    for (const signedTimeQuantumMs of [1.5, -DAY]) {
      expect(() => assertPolicyOnGrid({ ...PRODUCTION_POLICY, signedTimeQuantumMs })).toThrow(
        /whole number/,
      );
    }
  });
});

// The purge of a retired signed prekey is judged on a
// server time measured within the day, never on the phone's own clock.
describe("measuredWithin", () => {
  const HOUR = 60 * 60 * 1000;

  it("is false before any measurement: an unmeasured clock is not a fresh one", () => {
    // MUTATION: true here lets the device clock decide an irreversible deletion.
    expect(new ServerClock(() => 1_000_000).measuredWithin(24 * HOUR)).toBe(false);
  });

  it("is true within the age, false beyond it, measured on the device's own clock", () => {
    let now = 10_000_000;
    const clock = new ServerClock(() => now);
    clock.observe(now + 5_000, now, now);
    expect(clock.measuredWithin(24 * HOUR)).toBe(true);
    now += 24 * HOUR;
    expect(clock.measuredWithin(24 * HOUR)).toBe(true);
    now += 1;
    expect(clock.measuredWithin(24 * HOUR)).toBe(false);
  });

  it("is false when the device clock moved back past the measurement", () => {
    let now = 10_000_000;
    const clock = new ServerClock(() => now);
    clock.observe(now, now, now);
    now -= 1_000;
    expect(clock.measuredWithin(24 * HOUR)).toBe(false);
  });
});
