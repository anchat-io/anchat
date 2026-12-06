/**
 * The own-device keyring OBJECT — what is sealed, what is bound
 * into it, how it is padded and how much of it the server will take.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of `profileKeyring.ts`'s header. The bytes
 * the server stores are a box it cannot read; what a reader must be able to say is WHICH of the
 * several reasons it will not open this one (a wrong root, another account's, another epoch's,
 * another version's, a suite it does not know, a pad that is not the one form).
 */
import nacl from "tweetnacl";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  KeyringError,
  LABEL_PROFILE_KEYRING,
  MAX_KEYRING_BASE64,
  MAX_KEYRING_ENTRIES,
  deriveKeyringKey,
  mergeKeyrings,
  openKeyring,
  sealKeyring,
} from "@/data/crypto/v2/profileKeyring";
import { padmeLength, padPlaintext } from "@/data/crypto/v2/padding";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import type { InboundProfileKey } from "@/data/crypto/v2/profileGrant";

const USER = "user-marta";
const ROOT = new Uint8Array(32).fill(7);
const entry = (i: number, tier: ProfileTier = PROFILE_TIER_FULL, epoch = 1): InboundProfileKey => ({
  ownerUserId: `${String(i).padStart(8, "0")}-aaaa-bbbb-cccc-dddddddddddd`,
  tier,
  epoch,
  key: new Uint8Array(32).fill(i % 251),
});
const openAll = (
  s: { suite: number; ciphertext: Uint8Array },
  over: Partial<Parameters<typeof openKeyring>[0]> = {},
) =>
  openKeyring({
    root: ROOT,
    userId: USER,
    epoch: 2,
    version: 3,
    suite: s.suite,
    ciphertext: s.ciphertext,
    ...over,
  });
const open = (
  s: { suite: number; ciphertext: Uint8Array },
  over: Partial<Parameters<typeof openKeyring>[0]> = {},
) => openAll(s, over).entries;
const seal = (
  entries: readonly InboundProfileKey[],
  over: Partial<Parameters<typeof sealKeyring>[0]> = {},
) =>
  sealKeyring({
    root: ROOT,
    userId: USER,
    epoch: 2,
    version: 3,
    entries,
    ...over,
    snapshots: over.snapshots ?? [],
  });
const reason = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof KeyringError) return e.reason;
    throw e;
  }
  return "no error";
};

describe("the keyring seals and opens", () => {
  it("round-trips every (owner, tier, epoch, key), in a fixed order", () => {
    const entries = [entry(3), entry(1, PROFILE_TIER_CARD, 4), entry(2)];
    const out = open(seal(entries));
    expect(out.map(e => [e.ownerUserId, e.tier, e.epoch])).toEqual(
      [entries[1], entries[2], entries[0]].map(e => [e.ownerUserId, e.tier, e.epoch]),
    );
    expect(out[0].key).toEqual(entries[1].key);
  });

  it("an empty keyring is a keyring (a device that holds no key yet writes one)", () => {
    expect(open(seal([]))).toEqual([]);
  });

  it("the key derives from the root of THIS epoch and this account: another root, epoch or account opens nothing", () => {
    const sealed = seal([entry(1)]);
    expect(reason(() => open(sealed, { root: new Uint8Array(32).fill(8) }))).toBe(
      "keyring-decrypt-failed",
    );
    expect(reason(() => open(sealed, { epoch: 3 }))).toBe("keyring-decrypt-failed");
    expect(reason(() => open(sealed, { userId: "user-eve" }))).toBe("keyring-decrypt-failed");
    expect(deriveKeyringKey(ROOT, USER, 2)).not.toEqual(deriveKeyringKey(ROOT, USER, 3));
    expect(deriveKeyringKey(ROOT, USER, 2)).not.toEqual(deriveKeyringKey(ROOT, "user-eve", 2));
  });

  it("the sealed bytes bind the version, the suite, the account and the epoch to the row's clear columns", () => {
    // Sealed for version 3, presented as version 2 (a gateway serving an old row as the current one).
    const sealed = seal([entry(1)]);
    expect(reason(() => open(sealed, { version: 2 }))).toBe("keyring-bound-mismatch");

    // A box sealed under the right key whose plaintext names ANOTHER account / epoch / suite: built by hand.
    const forge = (
      fields: Array<string | number | Uint8Array>,
    ): { suite: number; ciphertext: Uint8Array } => {
      const nonce = new Uint8Array(24).fill(5);
      const box = nacl.secretbox(
        padPlaintext(canonicalBytes(fields), "content"),
        nonce,
        deriveKeyringKey(ROOT, USER, 2),
      );
      const ciphertext = new Uint8Array(24 + box.length);
      ciphertext.set(nonce, 0);
      ciphertext.set(box, 24);
      return { suite: 1, ciphertext };
    };
    expect(reason(() => open(forge([LABEL_PROFILE_KEYRING, 1, "user-eve", 2, 3, 0, 0])))).toBe(
      "keyring-bound-mismatch",
    );
    expect(reason(() => open(forge([LABEL_PROFILE_KEYRING, 1, USER, 5, 3, 0, 0])))).toBe(
      "keyring-bound-mismatch",
    );
    expect(reason(() => open(forge([LABEL_PROFILE_KEYRING, 2, USER, 2, 3, 0, 0])))).toBe(
      "keyring-bound-mismatch",
    );
    expect(open(forge([LABEL_PROFILE_KEYRING, 1, USER, 2, 3, 0, 0]))).toEqual([]);
  });

  it("an unknown suite is UnsupportedSuiteError by name, before the bytes are looked at", () => {
    const sealed = seal([entry(1)]);
    expect(() => open({ suite: 9, ciphertext: sealed.ciphertext })).toThrow(UnsupportedSuiteError);
    expect(() => open({ suite: 0, ciphertext: sealed.ciphertext })).toThrow(/cipher suite/);
  });

  it("a flipped byte is a decrypt failure; a pad that is not the one form is malformed (the box opened)", () => {
    const sealed = seal([entry(1)]);
    const flipped = sealed.ciphertext.slice();
    flipped[40] ^= 1;
    expect(reason(() => open({ suite: 1, ciphertext: flipped }))).toBe("keyring-decrypt-failed");
    expect(reason(() => open({ suite: 1, ciphertext: sealed.ciphertext.slice(0, 20) }))).toBe(
      "keyring-malformed",
    );

    const padded = padPlaintext(
      canonicalBytes([LABEL_PROFILE_KEYRING, 1, USER, 2, 3, 0, 0]),
      "content",
    );
    const dirty = padded.slice();
    dirty[dirty.length - 1] = 1; // a pad byte that is not zero
    const nonce = new Uint8Array(24).fill(1);
    const box = nacl.secretbox(dirty, nonce, deriveKeyringKey(ROOT, USER, 2));
    const ciphertext = new Uint8Array(24 + box.length);
    ciphertext.set(nonce, 0);
    ciphertext.set(box, 24);
    expect(reason(() => open({ suite: 1, ciphertext }))).toBe("keyring-malformed");
  });

  it("refuses an entry that is not (owner, tier, epoch, 32-byte key) and one (owner, tier) listed twice", () => {
    expect(reason(() => seal([{ ...entry(1), key: new Uint8Array(31) }]))).toBe(
      "keyring-malformed",
    );
    expect(reason(() => seal([{ ...entry(1), ownerUserId: "" }]))).toBe("keyring-malformed");
    expect(reason(() => seal([entry(1), entry(1)]))).toBe("keyring-malformed");
    expect(() => seal([{ ...entry(1), epoch: 0 }])).toThrow(/epoch/);
  });
});

describe("the keyring is padded, and fits what the server takes", () => {
  it("is padded to a Padmé class: two keyrings of nearby sizes are the same length, and the length is a function of the count alone", () => {
    const sizes = new Set<number>();
    for (const n of [60, 61, 62, 63, 64])
      sizes.add(seal(Array.from({ length: n }, (_, i) => entry(i))).ciphertext.length);
    expect(sizes.size).toBeLessThanOrEqual(2);
    // The same count with different keys is the same length.
    const a = seal(Array.from({ length: 10 }, (_, i) => entry(i)));
    const b = seal(Array.from({ length: 10 }, (_, i) => entry(i + 100)));
    expect(a.ciphertext.length).toBe(b.ciphertext.length);
    // And a small keyring is not a small ciphertext: everything below the content minimum is one size.
    expect(seal([entry(1)]).ciphertext.length).toBe(seal([entry(1), entry(2)]).ciphertext.length);
  });

  it("5000 contacts' keys stay under the server's base64 bound, with room to spare", () => {
    const sealed = seal(Array.from({ length: 5000 }, (_, i) => entry(i)));
    const base64Chars = Math.ceil(sealed.ciphertext.length / 3) * 4;
    expect(base64Chars).toBeLessThan(MAX_KEYRING_BASE64);
    // Less than half of it: the rest of the commit (the profile's blobs, the events) has the room.
    expect(base64Chars).toBeLessThan(MAX_KEYRING_BASE64 / 2);
  });

  it("the most entries one keyring seals still fits the bound, and one more is refused BY NAME", () => {
    // Computed, not sampled: an entry's framed size at its worst (UUID owner, u32 epoch), padded to its Padmé class.
    const worst = { ...entry(1), epoch: 0xffffffff };
    const one = canonicalBytes([worst.ownerUserId, worst.tier, worst.epoch, worst.key]).length;
    const plain = 6 * 40 + MAX_KEYRING_ENTRIES * one + 200;
    const boxed = padmeLength(plain + 4) + 24 + 16;
    expect(Math.ceil(boxed / 3) * 4).toBeLessThan(MAX_KEYRING_BASE64);
    expect(
      reason(() => seal(Array.from({ length: MAX_KEYRING_ENTRIES + 1 }, (_, i) => entry(i)))),
    ).toBe("keyring-too-large");
  });
});

describe("merging two keyrings is a union where a key is only replaced by a HIGHER epoch", () => {
  it("takes what the other side has and this one lacks, and says which, and who is behind", () => {
    const local = [entry(1, PROFILE_TIER_FULL, 2), entry(2, PROFILE_TIER_FULL, 1)];
    const remote = [
      entry(1, PROFILE_TIER_FULL, 1),
      entry(3, PROFILE_TIER_CARD, 1),
      entry(2, PROFILE_TIER_FULL, 5),
    ];
    const m = mergeKeyrings(local, remote);
    expect(m.merged.map(e => [e.ownerUserId.slice(0, 8), e.tier, e.epoch])).toEqual([
      ["00000001", PROFILE_TIER_FULL, 2],
      ["00000002", PROFILE_TIER_FULL, 5],
      ["00000003", PROFILE_TIER_CARD, 1],
    ]);
    expect(m.fromRemote.map(e => e.ownerUserId.slice(0, 8))).toEqual(["00000002", "00000003"]);
    // Owner 1 is at epoch 2 here and 1 there: the server's keyring is behind this device.
    expect(m.remoteBehind).toBe(true);
  });

  it("equal sets have nothing to take and nobody behind; the full and the card of one owner are two keys", () => {
    const set = [entry(1, PROFILE_TIER_FULL), entry(1, PROFILE_TIER_CARD)];
    const m = mergeKeyrings(set, set);
    expect([m.fromRemote.length, m.remoteBehind, m.merged.length]).toEqual([0, false, 2]);
  });

  it("an empty server keyring is behind a device that holds a key, and not behind one that holds none", () => {
    expect(mergeKeyrings([entry(1)], []).remoteBehind).toBe(true);
    expect(mergeKeyrings([], []).remoteBehind).toBe(false);
  });
});
