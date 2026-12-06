/**
 * Which refusals of a roster write are a lost race.
 *
 * Only "another link got there first" is answered by rebuilding the change on
 * the new head. Every other refusal is a real one: rebuilt, it would be refused
 * the same way, forever — each time as a new link under a new idempotency key,
 * burning a version per attempt. A refused REQUEST (expired, answered
 * elsewhere, a code not yet complete) is exactly that kind.
 *
 * MUTATION: adding any of the request reasons to `CHAIN_RACE_REASONS`, or
 * dropping the `code === "CONFLICT"` / `reason !== null` conditions, fails a
 * case below.
 */
import {
  isLostRosterRace,
  lostRosterChangeFrom,
  rebuildNotBefore,
} from "@/core/use-cases/deviceIdentity/rebuildLostRosterChange";
import { CREDENTIAL_TTL_MS } from "@/data/crypto/v2/rosterPolicy";

describe("isLostRosterRace", () => {
  it.each([
    "roster_version_taken",
    "version-gap",
    "prev-hash-mismatch",
    "rolled-back",
    "equivocation",
  ])("is a race: CONFLICT %s", reason => {
    expect(isLostRosterRace("CONFLICT", reason)).toBe(true);
  });

  it.each(["join_expired", "join_not_pending", "code_incomplete"])(
    "is not a race: CONFLICT %s — a refused request, rebuilt it is refused again",
    reason => {
      expect(isLostRosterRace("CONFLICT", reason)).toBe(false);
    },
  );

  it("is not a race: a CONFLICT that names no reason", () => {
    // Nothing says another link won; guessing it did would rebuild forever.
    expect(isLostRosterRace("CONFLICT", null)).toBe(false);
  });

  it("is not a race: a race reason under any other code", () => {
    expect(isLostRosterRace("VALIDATION_FAILED", "prev-hash-mismatch")).toBe(false);
    expect(isLostRosterRace("AUTH_FORBIDDEN", "roster_version_taken")).toBe(false);
  });
});

describe("lostRosterChangeFrom", () => {
  it("reads the version the lost link was built as, and its intent", () => {
    expect(
      lostRosterChangeFrom(
        JSON.stringify({ roster_version: 4, intent: { kind: "revoke", deviceId: "ios-X" } }),
      ),
    ).toEqual({ rosterVersion: 4, intent: { kind: "revoke", deviceId: "ios-X" } });
  });

  it("throws on a row that is not one of ours rather than guessing an intent", () => {
    expect(() => lostRosterChangeFrom(JSON.stringify({ roster_version: 4 }))).toThrow(
      /no roster version or intent/,
    );
    expect(() => lostRosterChangeFrom(JSON.stringify({ intent: { kind: "refresh" } }))).toThrow(
      /no roster version or intent/,
    );
  });
});

describe("rebuildNotBefore", () => {
  const HEAD = "2026-10-14T00:00:00.000Z";
  const mintedOn15th = new Date(
    Date.parse("2026-10-15T00:00:00.000Z") + CREDENTIAL_TTL_MS,
  ).toISOString();

  it("keeps an approval's floor: a link that lost the race across midnight is not rebuilt a day early", () => {
    // MUTATION: rebuilding every intent on the head alone dates it the 14th,
    // and every verifier refuses it (`credential-window-too-long`).
    expect(
      rebuildNotBefore(
        {
          kind: "approve",
          deviceId: "android-NEW",
          credHash: "",
          keysHash: "",
          credExpiresAt: mintedOn15th,
        },
        HEAD,
      ),
    ).toBe("2026-10-15T00:00:00.000Z");
  });

  it("dates every other change by its head", () => {
    expect(rebuildNotBefore({ kind: "revoke", deviceId: "android-OLD" } as never, HEAD)).toBe(HEAD);
  });
});
