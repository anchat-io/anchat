/**
 * What the app tells the owner about a device's time on the account. Every
 * case here is a sentence that was wrong on a phone, and a wrong sentence
 * about an account is a wrong fact: "removed" sends an owner looking for a compromise, "your
 * other device" names a device that does not exist.
 */
import {
  describeDeparture,
  describeLapse,
  describePrimaryMove,
  describeRemoval,
  describeRemoveAllOthers,
  inactiveCopy,
} from "@/features/settings/services/ownDeviceText";

/** A local wall-clock moment, in whatever zone the test runs. */
const at = (day: number, hour: number) => new Date(2026, 9, day, hour, 0).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe("describeLapse — counted in calendar days where the reader is", () => {
  it("says today for a device that signs out later today", () => {
    // MUTATION: the old `ceil(left / 1 day)` said "tomorrow" here.
    expect(describeLapse(iso(at(15, 22)), at(15, 10))).toBe("Signs out today unless it's opened");
  });

  it("says tomorrow for a device that signs out tomorrow, under a day away", () => {
    expect(describeLapse(iso(at(16, 3)), at(15, 22))).toBe("Signs out tomorrow unless it's opened");
  });

  it("counts whole days beyond tomorrow", () => {
    expect(describeLapse(iso(at(20, 1)), at(15, 23))).toBe(
      "Signs out in 5 days unless it's opened",
    );
  });

  it("counts a whole number of days across the end of a month", () => {
    // Day numbers, not milliseconds: a clock change can make the time between
    // two midnights 23 or 25 hours, and the count must not care.
    // MUTATION: subtracting the instants instead counts part of a day.
    expect(describeLapse(iso(new Date(2026, 10, 2, 0, 30).getTime()), at(30, 23))).toBe(
      "Signs out in 3 days unless it's opened",
    );
  });

  it("says signed out once the window has passed", () => {
    expect(describeLapse(iso(at(15, 9)), at(15, 10))).toBe("Signed out — not used for a long time");
  });
});

describe("describeDeparture — a prune and a removal are two facts", () => {
  const when = "2026-10-15T00:00:00.000Z";

  it("says signed out for a device pruned for disuse", () => {
    // MUTATION: "Removed" here was the bug.
    expect(describeDeparture("lapsed", when)).toMatch(/^Signed out .* not used for a long time$/);
  });

  it("says removed only for a removal", () => {
    expect(describeDeparture("removed", when)).toMatch(/^Removed /);
  });

  it("says neither for a departure this device never judged", () => {
    expect(describeDeparture(undefined, when)).toMatch(/^Off your account since /);
  });

  it("says a device that took itself off signed out there, never removed", () => {
    expect(describeDeparture("left", when)).toMatch(/^Signed out on that phone /);
  });
});

describe("describePrimaryMove — names the phone the role went to", () => {
  it("tells the phone that became primary that it did", () => {
    // MUTATION: the alert said "Another of your devices is now your primary"
    // on the phone that had just become it.
    expect(describePrimaryMove("ios-THIS", "ios-THIS").title).toBe(
      "This phone is now your primary device",
    );
  });

  it("tells any other phone that another device took the role", () => {
    const copy = describePrimaryMove("android-OTHER", "ios-THIS");
    expect(copy.title).toBe("Your primary device changed");
    expect(copy.body).toMatch(/^Another of your devices is now your primary device/);
  });

  it("names neither phone when the move did not say where it went", () => {
    expect(describePrimaryMove(null, "ios-THIS").body).not.toMatch(/Another of your devices/);
  });
});

describe("inactiveCopy — what comes next decides the words", () => {
  it("never mentions another device to a primary that has none", () => {
    // MUTATION: the one primary text said "Your other device is still active"
    // on an account whose only device was this one.
    expect(inactiveCopy("primary", false)).not.toMatch(/other device/);
    expect(inactiveCopy("primary", false)).toMatch(/reactivated/);
  });

  it("says the other device takes over when one is valid", () => {
    expect(inactiveCopy("primary", true)).toMatch(/Another of your devices is active/);
  });

  it("says a companion is being signed out", () => {
    expect(inactiveCopy("companion", false)).toMatch(/signed out/);
  });
});

describe("removing a device says when the primary role moves here", () => {
  it("tells the owner removing the primary that this phone becomes primary", () => {
    // The link this phone signs names it the primary (primaryAfter): the
    // confirmation is the one chance to say so before it happens.
    // MUTATION: the one text for every device said nothing about the role.
    expect(describeRemoval(true)).toMatch(
      /^This is your primary device\..*this phone becomes your primary device/,
    );
  });

  it("says nothing about the role when removing an ordinary device", () => {
    expect(describeRemoval(false)).not.toMatch(/primary/);
  });

  it("says so for remove-all when the primary is among the others", () => {
    expect(describeRemoveAllOthers(true)).toMatch(/this phone becomes your primary device/);
    expect(describeRemoveAllOthers(false)).not.toMatch(/primary/);
  });
});
