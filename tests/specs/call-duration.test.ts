/**
 * Call duration formatting.
 *
 * The defect this covers is not an off-by-one, it is a missing carry: four
 * separate implementations existed and two of them never rolled minutes into
 * hours, so an hour and one minute rendered as `61:00` on the live call screen.
 * That is not a mistimed clock — it is a string that is not a time at all, and
 * it appeared only after an hour on a call, which is why nobody hit it.
 *
 * So the cases that matter are the CARRY boundaries — the second before and the
 * second at each rollover — plus the inputs that are not really durations.
 */
import { formatCallDuration } from "@/shared/formatters";

describe("formatCallDuration", () => {
  it("counts seconds and minutes below an hour, two digits each", () => {
    expect(formatCallDuration(0)).toBe("00:00");
    expect(formatCallDuration(9)).toBe("00:09");
    expect(formatCallDuration(59)).toBe("00:59");
    expect(formatCallDuration(330)).toBe("05:30");
  });

  it("carries seconds into minutes at 60", () => {
    // The rollover the old code DID get right, kept here so a rewrite of the
    // arithmetic cannot break it while fixing the hour.
    expect(formatCallDuration(59)).toBe("00:59");
    expect(formatCallDuration(60)).toBe("01:00");
  });

  it("carries minutes into hours at 3600 — the bug", () => {
    expect(formatCallDuration(3599)).toBe("59:59");
    expect(formatCallDuration(3600)).toBe("01:00:00");
    // The exact value that was reported as 61:00.
    expect(formatCallDuration(3660)).toBe("01:01:00");
    expect(formatCallDuration(3661)).toBe("01:01:01");
  });

  it("never prints a minute field of 60 or more once past the hour", () => {
    // The failure mode stated as a property rather than as examples: whatever
    // the input, the minutes and seconds fields are always a legal clock
    // reading. `61:00` violated this and no single expected-value assertion
    // would have caught it at an unexamined input.
    for (let s = 0; s <= 4 * 3600; s += 7) {
      const parts = formatCallDuration(s).split(":").map(Number);
      const [minutes, seconds] = parts.length === 3 ? [parts[1], parts[2]] : [parts[0], parts[1]];
      expect(seconds).toBeLessThan(60);
      expect(minutes).toBeLessThan(60);
    }
  });

  it("pads the hour so a running clock keeps its width", () => {
    // The reason hours are padded at all: the digits beside a live timer would
    // shift on the tick from 09:59:59 to 10:00:00 otherwise.
    expect(formatCallDuration(3600)).toBe("01:00:00");
    expect(formatCallDuration(9 * 3600 + 59 * 60 + 59)).toBe("09:59:59");
    expect(formatCallDuration(10 * 3600)).toBe("10:00:00");
    expect(formatCallDuration(3600).length).toBe(formatCallDuration(10 * 3600).length);
  });

  it("omits the hour field entirely below one hour", () => {
    // `00:05:30` reads as a stopwatch. A five-minute call is `05:30`.
    expect(formatCallDuration(330)).not.toContain("00:05:30");
    expect(formatCallDuration(330).split(":")).toHaveLength(2);
    expect(formatCallDuration(3600).split(":")).toHaveLength(3);
  });

  it("keeps counting past a day rather than wrapping", () => {
    // A long-running space is a real case, and 24h must not become 00.
    expect(formatCallDuration(24 * 3600)).toBe("24:00:00");
    expect(formatCallDuration(100 * 3600 + 61)).toBe("100:01:01");
  });

  it("clamps a negative duration instead of rendering it", () => {
    // Reachable, not hypothetical: callDuration is recomputed as
    // `Date.now() - callStartTime`, which goes negative when the device clock
    // steps backwards mid-call. There is nothing truthful to print and nothing
    // the reader could do — `-1:-1` would be worse than zero.
    expect(formatCallDuration(-1)).toBe("00:00");
    expect(formatCallDuration(-3600)).toBe("00:00");
  });

  it("does not print NaN or Infinity into the UI", () => {
    expect(formatCallDuration(NaN)).toBe("00:00");
    expect(formatCallDuration(Infinity)).toBe("00:00");
    expect(formatCallDuration(-Infinity)).toBe("00:00");
  });

  it("floors a fractional second rather than printing a decimal", () => {
    expect(formatCallDuration(59.9)).toBe("00:59");
    expect(formatCallDuration(3600.7)).toBe("01:00:00");
  });
});
