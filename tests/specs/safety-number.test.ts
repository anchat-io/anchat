/**
 * Safety numbers and the roster commitment.
 *
 * WHY THIS FILE PINS EXACT VALUES. A safety number is a promise to the user:
 * "if this string is the same on both phones, nobody is between you." A change
 * to the construction silently invalidates every verification anyone has ever
 * done — the numbers stop matching, or worse, keep matching for the wrong
 * reason. There is no migration for that. The known-answer tests below exist
 * so any change to the derivation has to be a deliberate act with a new
 * version, not a refactor that happens to alter the bytes.
 */
import {
  accountFingerprint,
  commitmentsMatch,
  rosterCommitment,
  safetyNumber,
} from "@/data/crypto/v2/safetyNumber";
import type { DeviceRosterFields } from "@/data/crypto/v2/canonical";

const ALICE = {
  userId: "11111111-1111-4111-8111-111111111111",
  accountPublicKey: new Uint8Array(32).fill(0xa1),
  rootHash: new Uint8Array(32).fill(0xa9),
};
const BOB = {
  userId: "22222222-2222-4222-8222-222222222222",
  accountPublicKey: new Uint8Array(32).fill(0xb2),
  rootHash: new Uint8Array(32).fill(0xb9),
};

/**
 * A roster entry: `keys` fills the keys hash RC reads, `cred` the credential
 * hash a renewal moves.
 */
function entry(
  deviceId: string,
  keys: number,
  cred = keys,
  credExpiresAt = "2026-12-24T10:00:00.000Z",
) {
  return {
    deviceId,
    credHash: new Uint8Array(32).fill(cred),
    credExpiresAt,
    keysHash: new Uint8Array(32).fill(keys),
  };
}

function roster(over: Partial<DeviceRosterFields> = {}): DeviceRosterFields {
  return {
    userId: ALICE.userId,
    rosterVersion: 1,
    devices: [entry("device-a", 0x01)],
    revoked: [],
    expiresAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

describe("accountFingerprint", () => {
  it("is deterministic", () => {
    expect(accountFingerprint(ALICE.accountPublicKey, ALICE.rootHash, ALICE.userId)).toEqual(
      accountFingerprint(ALICE.accountPublicKey, ALICE.rootHash, ALICE.userId),
    );
  });

  it("is 30 bytes", () => {
    expect(accountFingerprint(ALICE.accountPublicKey, ALICE.rootHash, ALICE.userId)).toHaveLength(
      30,
    );
  });

  it("binds the account id, not just the key", () => {
    // The unknown-key-share case: the same key under a different account must
    // not fingerprint the same, or verifying one silently verifies the other.
    const a = accountFingerprint(ALICE.accountPublicKey, ALICE.rootHash, ALICE.userId);
    const b = accountFingerprint(ALICE.accountPublicKey, ALICE.rootHash, BOB.userId);
    expect(a).not.toEqual(b);
  });

  it("rejects a key of the wrong length", () => {
    expect(() => accountFingerprint(new Uint8Array(31), ALICE.rootHash, ALICE.userId)).toThrow(
      /32-byte account key/,
    );
  });

  it("rejects a chain root of the wrong length", () => {
    expect(() =>
      accountFingerprint(ALICE.accountPublicKey, new Uint8Array(31), ALICE.userId),
    ).toThrow(/32-byte chain root/);
  });
});

describe("safetyNumber", () => {
  it("is the same for both parties regardless of argument order", () => {
    // Neither side knows who is "first"; the pair is sorted before hashing.
    expect(safetyNumber(ALICE, BOB).value).toEqual(safetyNumber(BOB, ALICE).value);
  });

  it("changes when a peer's account key is substituted", () => {
    // This IS the attack: a gateway swapping the key must move the number.
    const impostor = { ...BOB, accountPublicKey: new Uint8Array(32).fill(0xb3) };
    expect(safetyNumber(ALICE, BOB).value).not.toEqual(safetyNumber(ALICE, impostor).value);
  });

  it("changes when a peer's chain root is substituted under the real key", () => {
    // A hostile server holding the seed can fabricate a genesis that
    // carries Bob's REAL account key and his (public) recovery key. Only H(genesis)
    // tells that history from his. Remove the root from the fingerprint and
    // this is the one comparison that stops noticing.
    const fabricated = { ...BOB, rootHash: new Uint8Array(32).fill(0xbf) };
    expect(safetyNumber(ALICE, BOB).value).not.toEqual(safetyNumber(ALICE, fabricated).value);
  });

  it("shows twelve groups of five digits", () => {
    const { digits } = safetyNumber(ALICE, BOB);
    const groups = digits.split(" ");
    expect(groups).toHaveLength(12);
    for (const g of groups) expect(g).toMatch(/^\d{5}$/);
  });

  it("matches its known answer", () => {
    expect(safetyNumber(ALICE, BOB).digits).toBe(KNOWN_SAFETY_NUMBER);
  });
});

describe("rosterCommitment", () => {
  it("changes when a device is added", () => {
    // The whole reason RC exists separately from the account number.
    const before = rosterCommitment(roster());
    const after = rosterCommitment(
      roster({
        rosterVersion: 2,
        devices: [entry("device-a", 0x01), entry("device-b", 0x02)],
      }),
    );
    expect(before.value).not.toEqual(after.value);
  });

  it("does not change on an expiry refresh or a cleared revoked entry", () => {
    // RC covers the ACTIVE set only: a link that
    // moves the version, the expiry and the revoked list but no active device
    // must not prompt "a device was added or removed".
    const refreshed = rosterCommitment(
      roster({
        rosterVersion: 7,
        expiresAt: "2027-03-01T00:00:00.000Z",
        revoked: [
          {
            deviceId: "device-old",
            revokedAt: "2026-10-01T00:00:00.000Z",
            profileAtRemoval: { state: "none" as const },
          },
        ],
      }),
    );
    expect(refreshed.value).toEqual(rosterCommitment(roster()).value);
  });

  it("does not change when a device renews its credential", () => {
    // A renewal moves the credential hash and its window, and keeps the keys:
    // the contact the user verified is exactly the one it was.
    const renewed = rosterCommitment(
      roster({ devices: [entry("device-a", 0x01, 0x55, "2027-03-24T10:00:00.000Z")] }),
    );
    expect(renewed.value).toEqual(rosterCommitment(roster()).value);
  });

  it("is independent of the order devices arrive in", () => {
    const devices = [entry("device-b", 0x02), entry("device-a", 0x01)];
    const forward = rosterCommitment(roster({ devices }));
    const reversed = rosterCommitment(roster({ devices: [...devices].reverse() }));
    expect(forward.value).toEqual(reversed.value);
  });

  it("changes when a device id keeps its name but swaps key material", () => {
    const swapped = rosterCommitment(roster({ devices: [entry("device-a", 0x09)] }));
    expect(rosterCommitment(roster()).value).not.toEqual(swapped.value);
  });

  it("cannot be forged by moving the boundary between a device id and its hash", () => {
    // Under a plain unframed concatenation, these
    // two DIFFERENT device sets serialize to identical bytes:
    //   "ab" ‖ 01×32        vs        "a" ‖ 62 01×31
    // Length framing is the only thing that separates them, so this test is
    // the direct check that the framing is actually in the path.
    const packed = new Uint8Array(32).fill(0x01);
    packed[0] = 0x62; // 'b'
    const shifted = rosterCommitment(
      roster({ devices: [{ ...entry("a", 0x01), keysHash: packed }] }),
    );
    const honest = rosterCommitment(roster({ devices: [entry("ab", 0x01)] }));
    expect(honest.value).not.toEqual(shifted.value);
  });

  it("shows six groups of five digits", () => {
    const groups = rosterCommitment(roster()).digits.split(" ");
    expect(groups).toHaveLength(6);
    for (const g of groups) expect(g).toMatch(/^\d{5}$/);
  });

  it("matches its known answer", () => {
    expect(rosterCommitment(roster()).digits).toBe(KNOWN_ROSTER_COMMITMENT);
  });
});

describe("commitmentsMatch", () => {
  it("accepts equal values and rejects a one-byte difference", () => {
    const a = safetyNumber(ALICE, BOB).value;
    const b = safetyNumber(BOB, ALICE).value;
    expect(commitmentsMatch(a, b)).toBe(true);
    const tampered = Uint8Array.from(b);
    tampered[0] ^= 0x01;
    expect(commitmentsMatch(a, tampered)).toBe(false);
  });
});

// Re-pinned for the v3 construction (the chain root joins the
// fingerprint; RC hashes the active set under roster-commit-v3). Both values
// were reproduced by an independent implementation of the safety-number formula
// (Python hashlib/hmac, not this codebase) before being written here.
//
// RC re-pinned again for v4: each device's keys hash
// instead of its credential hash, under roster-commit-v4 — reproduced the same
// way, by an independent Python implementation of the formula, before being written.
// The safety number itself does not change.
const KNOWN_SAFETY_NUMBER =
  "76767 37380 26105 44145 18283 73547 33719 47986 73572 92368 25119 95502";
const KNOWN_ROSTER_COMMITMENT = "86087 42523 20696 66646 89966 54892";
