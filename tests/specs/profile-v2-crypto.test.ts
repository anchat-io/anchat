/**
 * The profile blob's reader rule, one test per step,
 * and the grant / want / own-device bundle.
 *
 * The attacker model: a contact who holds the owner's `full` key,
 * a gateway that serves one blob as another, a contact who grants
 * on behalf of someone else. Each test names the row it answers.
 */
import nacl from "tweetnacl";

import { controlPayloadCapacity, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  ProfileRefusal,
  blobDigestHex,
  cardOf,
  openProfileBlob,
  profileSignedBytes,
  sealProfileBlob,
  type HeldProfileKey,
  type OpenInput,
} from "@/data/crypto/v2/profileBlob";
import {
  LABEL_PROFILE_KEYS,
  MAX_PAIR_CODE_CHARS,
  ProfileGrantError,
  acceptProfileGrant,
  decodeOwnRoot,
  decodeProfileGrant,
  decodeProfileWant,
  encodeOwnRoot,
  encodeProfileGrant,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import {
  AVATAR_EXTERNAL_URL,
  AVATAR_NONE,
  AVATAR_OWN_UPLOAD,
  PROFILE_PADDED_BYTES,
  ProfileWireError,
  decodeProfilePlaintext,
  encodeProfileBlob,
  encodeProfilePlaintext,
  type ProfileContent,
} from "@/data/crypto/v2/profileWire";

const USER = "user-alice";
const ROOT = new Uint8Array(32).fill(7);
const DEVICE = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1));
const OTHER = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(2));

const CONTENT: ProfileContent = {
  username: "Alice",
  displayName: "Alice A.",
  bio: "bio text",
  avatar: { kind: AVATAR_OWN_UPLOAD, ref: "cid-1", key: new Uint8Array(32).fill(3) },
  ghostTrail: true,
  screenshotBlock: true,
};

const keyOf = (tier: ProfileTier, epoch: number) => deriveProfileKey(ROOT, tier, USER, epoch);

function seal(over: Partial<Parameters<typeof sealProfileBlob>[0]> = {}): Uint8Array {
  const tier = (over.tier ?? PROFILE_TIER_FULL) as ProfileTier;
  const epoch = over.epoch ?? 2;
  return sealProfileBlob({
    userId: USER,
    tier,
    epoch,
    version: 5,
    rosterVersion: 1,
    key: keyOf(tier, epoch),
    content: tier === PROFILE_TIER_FULL ? CONTENT : cardOf(CONTENT),
    signerDeviceId: "dev-1",
    signerSecretKey: DEVICE.secretKey,
    ...over,
  });
}

function input(blob: Uint8Array, over: Partial<OpenInput> = {}): OpenInput {
  const held: HeldProfileKey = { epoch: 2, key: keyOf(PROFILE_TIER_FULL, 2) };
  return {
    userId: USER,
    blob,
    signerKeyOf: id => (id === "dev-1" ? DEVICE.publicKey : null),
    applied: null,
    held: tier =>
      tier === PROFILE_TIER_FULL ? held : { epoch: 2, key: keyOf(PROFILE_TIER_CARD, 2) },
    ...over,
  };
}

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProfileRefusal) return e.reason;
    throw e;
  }
  return "no refusal";
};

describe("the reader rule", () => {
  test("an honest blob opens, and the card carries no bio and no screenshot flag", () => {
    const full = openProfileBlob(input(seal()));
    expect(full.status).toBe("opened");
    if (full.status === "opened") {
      expect(full.plaintext.bio).toBe("bio text");
      expect(full.plaintext.screenshotBlock).toBe(true);
    }
    const card = openProfileBlob(input(seal({ tier: PROFILE_TIER_CARD })));
    expect(card.status).toBe("opened");
    if (card.status === "opened") {
      expect(card.plaintext.bio).toBe("");
      expect(card.plaintext.screenshotBlock).toBe(false);
      expect(card.plaintext.ghostTrail).toBe(true);
    }
  });

  test("a card writer that tries to put a bio in is refused at the writer", () => {
    expect(() =>
      sealProfileBlob({
        userId: USER,
        tier: PROFILE_TIER_CARD,
        epoch: 2,
        version: 5,
        rosterVersion: 1,
        key: keyOf(PROFILE_TIER_CARD, 2),
        content: CONTENT,
        signerDeviceId: "dev-1",
        signerSecretKey: DEVICE.secretKey,
      }),
    ).toThrow(ProfileWireError);
  });

  test("step 1: an unknown format is malformed, an unknown suite is UnsupportedSuiteError by name", () => {
    const bad = seal();
    bad[0] = 9;
    expect(refusal(() => openProfileBlob(input(bad)))).toBe("profile-malformed");
    const suite = seal();
    suite[1] = 9;
    expect(() => openProfileBlob(input(suite))).toThrow(UnsupportedSuiteError);
    const truncated = seal().slice(0, 100);
    expect(refusal(() => openProfileBlob(input(truncated)))).toBe("profile-malformed");
  });

  test("step 2: a signer not in the verified roster is profile-signer-unknown, before the signature is looked at", () => {
    const blob = seal({ signerDeviceId: "dev-ghost" });
    expect(refusal(() => openProfileBlob(input(blob)))).toBe("profile-signer-unknown");
  });

  test("step 3: a key holder re-encrypts the owner's plaintext and signs with its own key: refused", () => {
    const forged = seal({ signerSecretKey: OTHER.secretKey });
    expect(refusal(() => openProfileBlob(input(forged)))).toBe("profile-signature-invalid");
  });

  test("step 3: a blob served under another user, or with its tier byte flipped, fails the signature", () => {
    expect(refusal(() => openProfileBlob(input(seal(), { userId: "user-bob" })))).toBe(
      "profile-signature-invalid",
    );
    const flipped = seal({ tier: PROFILE_TIER_CARD });
    flipped[2] = PROFILE_TIER_FULL;
    expect(refusal(() => openProfileBlob(input(flipped)))).toBe("profile-signature-invalid");
  });

  test("step 4: a lower version than applied is profile-rolled-back; the same version is the same bytes or malformed", () => {
    const blob = seal({ version: 5 });
    expect(
      refusal(() =>
        openProfileBlob(
          input(blob, { applied: { version: 6, tier: PROFILE_TIER_FULL, digestHex: "x" } }),
        ),
      ),
    ).toBe("profile-rolled-back");
    expect(
      openProfileBlob(
        input(blob, {
          applied: { version: 5, tier: PROFILE_TIER_FULL, digestHex: blobDigestHex(blob) },
        }),
      ).status,
    ).toBe("unchanged");
    const sameVersionOtherBytes = seal({ version: 5, nonce: new Uint8Array(24).fill(9) });
    expect(
      refusal(() =>
        openProfileBlob(
          input(sameVersionOtherBytes, {
            applied: { version: 5, tier: PROFILE_TIER_FULL, digestHex: blobDigestHex(blob) },
          }),
        ),
      ),
    ).toBe("profile-malformed");
    // The card applied at a version, then the full key, opens the
    // full blob of that same version — two tiers are two blobs, not a contradiction.
    const card = seal({ version: 5, tier: PROFILE_TIER_CARD });
    expect(
      openProfileBlob(
        input(blob, {
          applied: { version: 5, tier: PROFILE_TIER_CARD, digestHex: blobDigestHex(card) },
        }),
      ).status,
    ).toBe("opened");
    // ...but never a lower version, whatever the tier (MUTATION: the tier check widened).
    expect(
      refusal(() =>
        openProfileBlob(
          input(blob, { applied: { version: 6, tier: PROFILE_TIER_CARD, digestHex: "x" } }),
        ),
      ),
    ).toBe("profile-rolled-back");
  });

  test("step 5: no key is grant-missing; a higher epoch than held is key-stale; a lower one is ignored", () => {
    expect(openProfileBlob(input(seal(), { held: () => null })).status).toBe("grant-missing");
    const higher = seal({ epoch: 3, version: 6 });
    expect(openProfileBlob(input(higher)).status).toBe("key-stale");
    const lower = seal({ epoch: 1, version: 6 });
    expect(openProfileBlob(input(lower)).status).toBe("epoch-below-held");
  });

  test("step 5: a card-key holder cannot open the full blob and sees no key for it", () => {
    const full = seal();
    const out = openProfileBlob(
      input(full, {
        held: tier =>
          tier === PROFILE_TIER_CARD ? { epoch: 2, key: keyOf(PROFILE_TIER_CARD, 2) } : null,
      }),
    );
    expect(out.status).toBe("grant-missing");
    // And the card key does not open the full box even when it is forced onto it.
    const forced = () =>
      openProfileBlob(
        input(full, { held: () => ({ epoch: 2, key: keyOf(PROFILE_TIER_CARD, 2) }) }),
      );
    expect(refusal(forced)).toBe("profile-decrypt-failed");
  });

  test("step 6: the right epoch with the wrong key is profile-decrypt-failed, not stale", () => {
    const blob = seal();
    const out = () =>
      openProfileBlob(input(blob, { held: () => ({ epoch: 2, key: new Uint8Array(32).fill(1) }) }));
    expect(refusal(out)).toBe("profile-decrypt-failed");
  });

  /** A blob signed by the right device whose plaintext was written for other header values. */
  function misbound(plain: { userId: string; epoch: number; version: number }): Uint8Array {
    const header = { epoch: 2, version: 5, rosterVersion: 1 };
    const padded = encodeProfilePlaintext({ ...CONTENT, suite: 1, ...plain });
    const nonce = new Uint8Array(24).fill(4);
    const ct = nacl.secretbox(padded, nonce, keyOf(PROFILE_TIER_FULL, 2));
    const sig = nacl.sign.detached(
      profileSignedBytes({
        userId: USER,
        suite: 1,
        tier: PROFILE_TIER_FULL,
        ...header,
        signerDeviceId: "dev-1",
        nonce,
        ct,
      }),
      DEVICE.secretKey,
    );
    return encodeProfileBlob({
      format: 2,
      suite: 1,
      tier: PROFILE_TIER_FULL,
      ...header,
      signerDeviceId: "dev-1",
      nonce,
      ct,
      sig,
    });
  }

  test("step 7: a correctly signed blob whose plaintext names another version, epoch or user is malformed", () => {
    expect(openProfileBlob(input(misbound({ userId: USER, epoch: 2, version: 5 }))).status).toBe(
      "opened",
    );
    expect(
      refusal(() => openProfileBlob(input(misbound({ userId: USER, epoch: 2, version: 4 })))),
    ).toBe("profile-malformed");
    expect(
      refusal(() => openProfileBlob(input(misbound({ userId: USER, epoch: 1, version: 5 })))),
    ).toBe("profile-malformed");
    expect(
      refusal(() => openProfileBlob(input(misbound({ userId: "user-bob", epoch: 2, version: 5 })))),
    ).toBe("profile-malformed");
  });

  test("step 7: a correctly signed CARD whose plaintext carries the bio or the screenshot flag is malformed", () => {
    const forgedCard = (content: ProfileContent): Uint8Array => {
      const padded = encodeProfilePlaintext({
        ...content,
        suite: 1,
        userId: USER,
        epoch: 2,
        version: 5,
      });
      const nonce = new Uint8Array(24).fill(6);
      const ct = nacl.secretbox(padded, nonce, keyOf(PROFILE_TIER_CARD, 2));
      const sig = nacl.sign.detached(
        profileSignedBytes({
          userId: USER,
          suite: 1,
          tier: PROFILE_TIER_CARD,
          epoch: 2,
          version: 5,
          rosterVersion: 1,
          signerDeviceId: "dev-1",
          nonce,
          ct,
        }),
        DEVICE.secretKey,
      );
      return encodeProfileBlob({
        format: 2,
        suite: 1,
        tier: PROFILE_TIER_CARD,
        epoch: 2,
        version: 5,
        rosterVersion: 1,
        signerDeviceId: "dev-1",
        nonce,
        ct,
        sig,
      });
    };
    expect(refusal(() => openProfileBlob(input(forgedCard(CONTENT))))).toBe("profile-malformed");
    expect(refusal(() => openProfileBlob(input(forgedCard({ ...CONTENT, bio: "" }))))).toBe(
      "profile-malformed",
    );
    expect(
      openProfileBlob(input(forgedCard({ ...CONTENT, bio: "", screenshotBlock: false }))).status,
    ).toBe("opened");
  });

  test("plaintext framing: padding, flags and avatar kinds are strict", () => {
    const base = {
      ...CONTENT,
      suite: 1,
      userId: USER,
      epoch: 1,
      version: 1,
    };
    const ok = encodeProfilePlaintext(base);
    expect(decodeProfilePlaintext(ok).username).toBe("Alice");
    const noAvatar = encodeProfilePlaintext({ ...base, avatar: { kind: AVATAR_NONE } });
    expect(decodeProfilePlaintext(noAvatar).avatar.kind).toBe(AVATAR_NONE);
    const ext = encodeProfilePlaintext({
      ...base,
      avatar: { kind: AVATAR_EXTERNAL_URL, ref: "https://x/nft.png" },
    });
    expect(decodeProfilePlaintext(ext).avatar.kind).toBe(AVATAR_EXTERNAL_URL);
    const dirtyPadding = ok.slice();
    dirtyPadding[PROFILE_PADDED_BYTES - 1] = 1;
    expect(() => decodeProfilePlaintext(dirtyPadding)).toThrow(ProfileWireError);
    // The marker itself: zeros after the content with no 0x80 are not a padding.
    const noMarker = ok.slice();
    noMarker[noMarker.lastIndexOf(0x80)] = 0;
    expect(() => decodeProfilePlaintext(noMarker)).toThrow(ProfileWireError);
    expect(() => encodeProfilePlaintext({ ...base, username: "1bad" })).toThrow(ProfileWireError);
    expect(() => encodeProfilePlaintext({ ...base, bio: "x".repeat(101) })).toThrow(
      ProfileWireError,
    );
    expect(() =>
      encodeProfilePlaintext({
        ...base,
        avatar: { kind: AVATAR_OWN_UPLOAD, ref: "c", key: new Uint8Array(31) },
      }),
    ).toThrow(ProfileWireError);
  });

  test("the largest legal profile fits 1024 bytes (multi-byte name and bio included)", () => {
    const wide = {
      ...CONTENT,
      displayName: "\u{1f600}".repeat(32),
      bio: "\u{1f600}".repeat(100),
      avatar: { kind: AVATAR_OWN_UPLOAD, ref: "r".repeat(256), key: new Uint8Array(32) } as const,
      suite: 1,
      userId: "u".repeat(36),
      epoch: 0xffffffff,
      version: Number.MAX_SAFE_INTEGER,
    };
    expect(encodeProfilePlaintext(wide).length).toBe(PROFILE_PADDED_BYTES);
  });
});

describe("grant, want and the own-device bundle", () => {
  const grant = {
    ownerUserId: USER,
    ownerDeviceId: "dev-1",
    recipientUserId: "user-bob",
    recipientDeviceId: "dev-b",
    tier: PROFILE_TIER_CARD as ProfileTier,
    epoch: 3,
    key: new Uint8Array(32).fill(8),
    versionHint: 11,
  };

  test("a grant round-trips and carries the derived key's length exactly", () => {
    const back = decodeProfileGrant(encodeProfileGrant(grant));
    expect(back).toEqual(grant);
    expect(() => encodeProfileGrant({ ...grant, key: new Uint8Array(31) })).toThrow(
      ProfileGrantError,
    );
  });

  test("a want is not a grant, and a grant is not a want (labels)", () => {
    const want = encodeProfileWant({
      requesterUserId: "user-bob",
      requesterDeviceId: "dev-b",
      ownerUserId: USER,
      tierWanted: PROFILE_TIER_FULL,
      epochHeld: 0,
    });
    expect(decodeProfileWant(want).epochHeld).toBe(0);
    expect(() => decodeProfileGrant(want)).toThrow(ProfileGrantError);
    expect(() => decodeProfileWant(encodeProfileGrant(grant))).toThrow(ProfileGrantError);
  });

  test("a grant whose owner is not the session's authenticated peer is refused", () => {
    const self = { userId: "user-bob", deviceId: "dev-b" };
    expect(() =>
      acceptProfileGrant({
        grant,
        session: { userId: "user-mallory", deviceId: "dev-m" },
        self,
        heldEpoch: 0,
      }),
    ).toThrow(ProfileGrantError);
    expect(() =>
      acceptProfileGrant({
        grant,
        session: { userId: USER, deviceId: "dev-other" },
        self,
        heldEpoch: 0,
      }),
    ).toThrow(ProfileGrantError);
    expect(() =>
      acceptProfileGrant({
        grant,
        session: { userId: USER, deviceId: "dev-1" },
        self: { userId: "user-eve", deviceId: "dev-b" },
        heldEpoch: 0,
      }),
    ).toThrow(ProfileGrantError);
  });

  test("a grant for an epoch not above the one held is ignored, one above it is stored", () => {
    const session = { userId: USER, deviceId: "dev-1" };
    const self = { userId: "user-bob", deviceId: "dev-b" };
    expect(acceptProfileGrant({ grant, session, self, heldEpoch: 3 }).verdict).toBe(
      "ignored-not-newer",
    );
    expect(acceptProfileGrant({ grant, session, self, heldEpoch: 2 }).verdict).toBe("store");
  });

  test("a grant under an unknown suite is UnsupportedSuiteError by name", () => {
    const bytes = encodeProfileGrant(grant);
    // frame 1 (the suite) starts at 4 + len("anchat-profile-grant-v2") + 4.
    const at = 4 + "anchat-profile-grant-v2".length + 4;
    expect(String.fromCharCode(bytes[at])).toBe("1");
    const swapped = bytes.slice();
    swapped[at] = "9".charCodeAt(0);
    expect(() => decodeProfileGrant(swapped)).toThrow(UnsupportedSuiteError);
  });

  test("the own-device root mail round-trips: root, epoch, version and the pair code at its seq, and nothing else", () => {
    const bytes = encodeOwnRoot({
      root: { key: ROOT, epoch: 4, version: 9 },
      pairCode: "ABC234",
      pairCodeSeq: 17,
    });
    expect(decodeOwnRoot(bytes)).toEqual({
      root: { key: ROOT, epoch: 4, version: 9 },
      pairCode: "ABC234",
      pairCodeSeq: 17,
    });
    // A truncated mail is refused, not read short; a grant is not a root mail.
    expect(() => decodeOwnRoot(bytes.slice(0, 40))).toThrow(ProfileGrantError);
    expect(() => decodeOwnRoot(encodeProfileGrant(grant))).toThrow(ProfileGrantError);
    expect(() =>
      encodeOwnRoot({ root: { key: ROOT, epoch: 0, version: 0 }, pairCode: "", pairCodeSeq: 0 }),
    ).toThrow(/epoch 0/);
    expect(() =>
      encodeOwnRoot({
        root: { key: ROOT, epoch: 1, version: 0 },
        pairCode: "X".repeat(MAX_PAIR_CODE_CHARS + 1),
        pairCodeSeq: 3,
      }),
    ).toThrow(ProfileGrantError);
    // A code with no server seq is no one's to hand on.
    // MUTATION: drop the check — a draw never accepted reaches the siblings as the code.
    expect(() =>
      encodeOwnRoot({
        root: { key: ROOT, epoch: 1, version: 0 },
        pairCode: "ABC234",
        pairCodeSeq: 0,
      }),
    ).toThrow(/no server seq/);
  });

  test("a pair-code mail without a root round-trips, and one that says nothing is refused", () => {
    const bytes = encodeOwnRoot({ root: null, pairCode: "ABC234", pairCodeSeq: 21 });
    expect(decodeOwnRoot(bytes)).toEqual({ root: null, pairCode: "ABC234", pairCodeSeq: 21 });
    // A clear (no code) at a seq is something said.
    expect(decodeOwnRoot(encodeOwnRoot({ root: null, pairCode: "", pairCodeSeq: 22 }))).toEqual({
      root: null,
      pairCode: "",
      pairCodeSeq: 22,
    });
    expect(() => encodeOwnRoot({ root: null, pairCode: "", pairCodeSeq: 0 })).toThrow(
      ProfileGrantError,
    );
    // An empty key with an epoch, or with no code at a seq, is not a pair-code mail.
    const withEpoch = canonicalBytes([
      LABEL_PROFILE_KEYS,
      1,
      new Uint8Array(0),
      3,
      0,
      "ABC234",
      21,
    ]);
    expect(() => decodeOwnRoot(withEpoch)).toThrow(ProfileGrantError);
    const saysNothing = canonicalBytes([LABEL_PROFILE_KEYS, 1, new Uint8Array(0), 0, 0, "", 0]);
    expect(() => decodeOwnRoot(saysNothing)).toThrow(ProfileGrantError);
  });

  test("an old chunked bundle (a count of entries after the root) is refused by name, not read", () => {
    const oldShape = canonicalBytes([LABEL_PROFILE_KEYS, 1, 0, 1, 1, ROOT, 1, 0, "", 0]);
    expect(() => decodeOwnRoot(oldShape)).toThrow(ProfileGrantError);
  });

  test("an unknown suite on a root mail is UnsupportedSuiteError by name", () => {
    const bytes = encodeOwnRoot({
      root: { key: ROOT, epoch: 1, version: 0 },
      pairCode: "",
      pairCodeSeq: 0,
    });
    const at = 4 + LABEL_PROFILE_KEYS.length + 4;
    expect(String.fromCharCode(bytes[at])).toBe("1");
    const swapped = bytes.slice();
    swapped[at] = "9".charCodeAt(0);
    expect(() => decodeOwnRoot(swapped)).toThrow(UnsupportedSuiteError);
  });

  /**
   * THE MAIL IS BOUNDED. The root mail is the root of the current epoch and the pair
   * code and nothing that grows with the contacts (their keys are the keyring's). What it NEEDS is
   * the length of the encoded payload; what a control envelope can carry is
   * `controlPayloadCapacity(label, 1)` (`boundPlaintext.ts`), the very function `sealLabelled` refuses
   * with — measured here at the worst case of every field, never against a number written here.
   * (`sealLabelled(...).length` is the PADDED total, the control size, and says nothing of the need.)
   */
  test("the root mail at the worst case of every field stays far inside a control envelope", () => {
    const worst = encodeOwnRoot({
      root: { key: ROOT, epoch: 0xffffffff, version: Number.MAX_SAFE_INTEGER },
      pairCode: "Z".repeat(MAX_PAIR_CODE_CHARS),
      pairCodeSeq: Number.MAX_SAFE_INTEGER,
    });
    const capacity = controlPayloadCapacity(LABEL_PROFILE_KEYS, 1);
    // The arithmetic, printed with the failure: need against capacity.
    expect({
      needBytes: worst.length,
      capacityBytes: capacity,
      fits: worst.length <= capacity,
    }).toEqual({
      needBytes: worst.length,
      capacityBytes: capacity,
      fits: true,
    });
    // Far inside: under a quarter of the capacity (the draft's bundle of contact keys took all of it).
    expect(worst.length).toBeLessThan(capacity / 4);
    // It seals (the capacity is the bound the sealer enforces), at the padded control size.
    expect(sealLabelled(LABEL_PROFILE_KEYS, worst, 1).length).toBe(CURRENT_SUITE.controlBytes);
  });
});
