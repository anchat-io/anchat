/**
 * When a sender key is due for periodic replacement: 7 days by the server's clock OR 1000 messages sealed,
 * whichever comes first. The thresholds are pinned at their edges, and an age
 * that cannot be known is a named reason of its own — never zero.
 */
import {
  assertValidThresholds,
  MINT_TIME_FUTURE_TOLERANCE_MS,
  PRODUCTION_ROTATION,
  SENDER_KEY_MAX_AGE_MS,
  SENDER_KEY_MAX_MESSAGES,
  senderKeyAgeMs,
  senderKeyRotationDue,
} from "@/data/crypto/v2/senderKeyRotation";

const NOW = 1_790_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

describe("periodic sender-key rotation thresholds", () => {
  it("are 7 days and 1000 messages", () => {
    expect(SENDER_KEY_MAX_AGE_MS).toBe(7 * DAY);
    expect(SENDER_KEY_MAX_MESSAGES).toBe(1000);
    expect(PRODUCTION_ROTATION).toEqual({ maxAgeMs: 7 * DAY, maxMessages: 1000 });
  });

  it("holds the 1000-message edge: 999 sealed is not due, 1000 is", () => {
    const at = (sealed: number) =>
      senderKeyRotationDue({ messageNumber: sealed, mintedAtMs: NOW }, NOW, PRODUCTION_ROTATION);
    expect(at(0)).toBeNull();
    expect(at(999)).toBeNull();
    // MUTATION: `>` instead of `>=` lets a key seal 1001.
    expect(at(1000)).toBe("rotation-messages");
    expect(at(5000)).toBe("rotation-messages");
  });

  it("holds the 7-day edge: a millisecond short is not due, exactly 7 days is", () => {
    const at = (ageMs: number) =>
      senderKeyRotationDue({ messageNumber: 1, mintedAtMs: NOW - ageMs }, NOW, PRODUCTION_ROTATION);
    expect(at(0)).toBeNull();
    expect(at(7 * DAY - 1)).toBeNull();
    // MUTATION: `>` instead of `>=` keeps a key a millisecond past its week.
    expect(at(7 * DAY)).toBe("rotation-age");
    expect(at(30 * DAY)).toBe("rotation-age");
  });

  it("fires on whichever comes first", () => {
    expect(
      senderKeyRotationDue(
        { messageNumber: 1000, mintedAtMs: NOW - 8 * DAY },
        NOW,
        PRODUCTION_ROTATION,
      ),
    ).toBe("rotation-messages");
    expect(
      senderKeyRotationDue(
        { messageNumber: 10, mintedAtMs: NOW - 8 * DAY },
        NOW,
        PRODUCTION_ROTATION,
      ),
    ).toBe("rotation-age");
    expect(
      senderKeyRotationDue({ messageNumber: 1000, mintedAtMs: NOW }, NOW, PRODUCTION_ROTATION),
    ).toBe("rotation-messages");
  });

  it("does not guess the age of a key that has none: its own reason, not zero and not young", () => {
    // MUTATION: treating null as 0 reads the key as 1.9e12 ms old (rotation-age,
    // the wrong reason); treating it as `now` keeps an unknown key for ever.
    expect(
      senderKeyRotationDue({ messageNumber: 1, mintedAtMs: null }, NOW, PRODUCTION_ROTATION),
    ).toBe("rotation-age-unknown");
    // A full key is full whether or not its age is known.
    expect(
      senderKeyRotationDue({ messageNumber: 1000, mintedAtMs: null }, NOW, PRODUCTION_ROTATION),
    ).toBe("rotation-messages");
    expect(senderKeyAgeMs({ mintedAtMs: null }, NOW)).toBeNull();
  });

  it("does not believe a mint time beyond what clock error explains", () => {
    const within = NOW + MINT_TIME_FUTURE_TOLERANCE_MS;
    const beyond = NOW + MINT_TIME_FUTURE_TOLERANCE_MS + 1;
    expect(
      senderKeyRotationDue({ messageNumber: 1, mintedAtMs: within }, NOW, PRODUCTION_ROTATION),
    ).toBeNull();
    // A key stamped a year ahead would otherwise never come due for a year.
    expect(
      senderKeyRotationDue({ messageNumber: 1, mintedAtMs: beyond }, NOW, PRODUCTION_ROTATION),
    ).toBe("rotation-age-unknown");
    expect(senderKeyAgeMs({ mintedAtMs: beyond }, NOW)).toBeNull();
    // A small negative age (two measurements of the server's clock) reads as 0, not as an error.
    expect(senderKeyAgeMs({ mintedAtMs: NOW + 1000 }, NOW)).toBe(0);
  });

  it("takes lowered thresholds as given, and refuses ones that make no sense", () => {
    expect(
      senderKeyRotationDue({ messageNumber: 2, mintedAtMs: NOW }, NOW, {
        maxAgeMs: 1000,
        maxMessages: 2,
      }),
    ).toBe("rotation-messages");
    expect(() => assertValidThresholds({ maxAgeMs: 1000, maxMessages: 0 })).toThrow(/maxMessages/);
    expect(() => assertValidThresholds({ maxAgeMs: 0, maxMessages: 5 })).toThrow(/maxAgeMs/);
    expect(() => assertValidThresholds({ maxAgeMs: 1.5, maxMessages: 5 })).toThrow(/maxAgeMs/);
    expect(() =>
      senderKeyRotationDue({ messageNumber: 0, mintedAtMs: NOW }, Number.NaN, PRODUCTION_ROTATION),
    ).toThrow(/server time/);
  });
});
