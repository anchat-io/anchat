/**
 * A member's card key sealed for a public group, the card an admitting member
 * hands a newcomer, and the archive-key share that carries it.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of `groupCard.ts`
 * (one size; derived through the group, the archive key and the owner; signed by
 * the account; every refusal named and nothing returned before the signature
 * holds), to the card hand-over of `profileGrant.ts` (its owner is the session's
 * authenticated peer, an epoch not above the one held is ignored), or to the
 * share codec of `answerArchiveWants.ts` (a card never costs the key it rode with).
 */
import {
  ed25519KeyPairFromSeed,
  ed25519SignDetached,
  hkdfSha256,
  secretboxSeal,
} from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { mintArchiveKey, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  GROUP_CARD_PADDED_BYTES,
  GROUP_CARD_SEALED_BYTES,
  GroupCardError,
  openGroupCard,
  sealGroupCard,
} from "@/data/crypto/v2/groupCard";
import {
  LABEL_PROFILE_CARD_HANDOVER,
  ProfileGrantError,
  acceptProfileCardHandover,
  decodeProfileCardHandover,
  encodeProfileCardHandover,
  type ProfileCardHandover,
} from "@/data/crypto/v2/profileGrant";
import {
  decodeArchiveKeyShare,
  encodeArchiveKeyShare,
} from "@/core/use-cases/archive/answerArchiveWants";

beforeAll(() => runRngHealthCheck());

const GROUP = "0f4e1c9a-2b7d-4c1e-9a55-0c2f6f3f8a11";
const OWNER = "5b1d2a44-8a0e-4f6b-b0b3-3f2f7d1f9c02";
const DEVICE = "ios-7C1B2D3E-4F50-4A61-9B72-8C93A4B5C6D7";

const account = () => ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x11));
const otherAccount = () => ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x22));
const archiveKey = (fill = 0x31, groupId = GROUP): ArchiveKey =>
  mintArchiveKey({ groupId, key: new Uint8Array(32).fill(fill) });
const cardKey = () => new Uint8Array(32).fill(0x41);
const nonce = (fill = 0x51) => new Uint8Array(24).fill(fill);

function seal(
  over: Partial<{
    archiveKey: ArchiveKey;
    ownerUserId: string;
    ownerDeviceId: string;
    epoch: number;
    signingSecretKey: Uint8Array;
  }> = {},
): Uint8Array {
  return sealGroupCard({
    archiveKey: archiveKey(),
    ownerUserId: OWNER,
    ownerDeviceId: DEVICE,
    epoch: 3,
    cardKey: cardKey(),
    signingSecretKey: account().secretKey,
    nonce: nonce(),
    ...over,
  });
}

const open = (
  sealed: Uint8Array,
  over: Partial<{ archiveKey: ArchiveKey; ownerUserId: string; signerPublicKey: Uint8Array }> = {},
) =>
  openGroupCard({
    archiveKey: archiveKey(),
    ownerUserId: OWNER,
    sealed,
    signerPublicKey: account().publicKey,
    ...over,
  });

/**
 * A card built by hand from the module's own primitives: boxed under the sealing
 * key of (`boxedFor` group, key, owner) while its signed fields say `inner`. What
 * `sealGroupCard` never writes, and what a member holding the archive key can.
 */
function handBuilt(input: {
  boxedFor: { key: ArchiveKey; ownerUserId: string };
  inner: { groupId: string; keyId: Uint8Array; ownerUserId: string; suite?: number };
  signingSecretKey: Uint8Array;
}): Uint8Array {
  const suite = CURRENT_SUITE.id;
  const signed = canonicalBytes([
    "anchat-group-card-v1",
    input.inner.suite ?? suite,
    input.inner.groupId,
    input.inner.keyId,
    input.inner.ownerUserId,
    DEVICE,
    3,
    cardKey(),
  ]);
  const signature = ed25519SignDetached(signed, input.signingSecretKey);
  const padded = new Uint8Array(GROUP_CARD_PADDED_BYTES);
  padded.set(signed, 0);
  padded.set(signature, signed.length);
  padded[signed.length + signature.length] = 0x80;
  const wrap = hkdfSha256(
    input.boxedFor.key.key,
    canonicalBytes([
      "anchat-group-card-v1",
      suite,
      input.boxedFor.key.groupId,
      input.boxedFor.key.keyId,
      input.boxedFor.ownerUserId,
    ]),
    new TextEncoder().encode("anchat-group-card-wrap-v1"),
    32,
  );
  const out = new Uint8Array(GROUP_CARD_SEALED_BYTES);
  out[0] = suite;
  out.set(nonce(), 1);
  out.set(secretboxSeal(wrap, nonce(), padded), 25);
  return out;
}

describe("a card key sealed for a group", () => {
  it("opens to the epoch, the key and the device it was sealed with", () => {
    const opened = open(seal());
    expect(opened).toEqual({ ok: true, epoch: 3, cardKey: cardKey(), ownerDeviceId: DEVICE });
  });

  it("the hand-built card of this file is the object the module writes", () => {
    // The refusals below are built with `handBuilt`: it must be the same format,
    // or they would be refused for the wrong reason.
    const key = archiveKey();
    const sealed = handBuilt({
      boxedFor: { key, ownerUserId: OWNER },
      inner: { groupId: GROUP, keyId: key.keyId, ownerUserId: OWNER },
      signingSecretKey: account().secretKey,
    });
    expect(toBase64(sealed)).toBe(toBase64(seal()));
  });

  it("is one size whatever the ids, and the size the server stores", () => {
    const short = seal({ ownerUserId: "a", ownerDeviceId: "b", archiveKey: archiveKey(0x31, "g") });
    const long = seal({
      ownerUserId: "u".repeat(64),
      ownerDeviceId: "d".repeat(64),
      archiveKey: archiveKey(0x31, "g".repeat(64)),
    });
    // MUTATION: another padded size — the object is not the size the server
    // takes, and every write is refused. Unpadded, a row's length would say how
    // long its owner's ids are.
    expect(GROUP_CARD_SEALED_BYTES).toBe(425);
    for (const sealed of [short, long, seal()]) {
      expect(sealed.length).toBe(425);
      const b64 = toBase64(sealed);
      // The server's exact rule for the column: 568 characters, one pad.
      expect(b64.length).toBe(568);
      expect(b64.endsWith("=")).toBe(true);
      expect(b64.endsWith("==")).toBe(false);
      expect(fromBase64(b64)).toEqual(sealed);
    }
  });

  it("ids that do not fit are refused at the writer, never truncated", () => {
    expect(() => seal({ ownerUserId: "u".repeat(400) })).toThrow(GroupCardError);
    expect(() => seal({ ownerDeviceId: "d".repeat(400) })).toThrow(GroupCardError);
  });

  it("an archive key that is not the key its id names is not sealed under", () => {
    const real = archiveKey();
    const lying: ArchiveKey = { ...real, keyId: new Uint8Array(32).fill(9) };
    expect(() => seal({ archiveKey: lying })).toThrow(GroupCardError);
  });

  it("empty ids, a wrong-sized key and an epoch of zero are refused at the writer", () => {
    expect(() => seal({ ownerUserId: "" })).toThrow(GroupCardError);
    expect(() => seal({ ownerDeviceId: "" })).toThrow(GroupCardError);
    expect(() => seal({ signingSecretKey: new Uint8Array(32) })).toThrow(GroupCardError);
    expect(() => seal({ epoch: 0 })).toThrow();
  });
});

describe("a card that is refused, each by its name", () => {
  it("not the fixed size: malformed", () => {
    const sealed = seal();
    expect(open(sealed.slice(0, 424))).toEqual({ ok: false, reason: "malformed" });
    expect(open(new Uint8Array(426))).toEqual({ ok: false, reason: "malformed" });
    expect(open(new Uint8Array(0))).toEqual({ ok: false, reason: "malformed" });
  });

  it("a suite this build does not read: unsupported-suite, and no suite at all: malformed", () => {
    const unknown = seal();
    unknown[0] = 99;
    expect(open(unknown)).toEqual({ ok: false, reason: "unsupported-suite" });
    const unset = seal();
    unset[0] = 0;
    expect(open(unset)).toEqual({ ok: false, reason: "malformed" });
  });

  it("another archive key, another group or another owner has no key to open it with", () => {
    const sealed = seal();
    // MUTATION: the sealing key derived from the archive key alone — a row moved
    // to another owner opens, and only the comparison below it stands in the way.
    expect(open(sealed, { archiveKey: archiveKey(0x32) })).toEqual({
      ok: false,
      reason: "bad-body",
    });
    expect(open(sealed, { archiveKey: archiveKey(0x31, "another-group") })).toEqual({
      ok: false,
      reason: "bad-body",
    });
    expect(open(sealed, { ownerUserId: "another-owner" })).toEqual({
      ok: false,
      reason: "bad-body",
    });
  });

  it("one flipped byte of the box: bad-body", () => {
    const sealed = seal();
    sealed[200] ^= 0x01;
    expect(open(sealed)).toEqual({ ok: false, reason: "bad-body" });
    const nonceFlipped = seal();
    nonceFlipped[5] ^= 0x01;
    expect(open(nonceFlipped)).toEqual({ ok: false, reason: "bad-body" });
  });

  it("sealed by a member who holds the archive key, for someone else's account: bad-signature", () => {
    // Any member holds the archive key and can box a "card" for another member.
    // What it cannot do is sign as that member's account.
    const forged = seal({ signingSecretKey: otherAccount().secretKey, epoch: 0xffffffff });
    // MUTATION: the signature not verified — the forged key at the last epoch is
    // returned, stored, and every real key of that member is ignored for good.
    expect(open(forged)).toEqual({ ok: false, reason: "bad-signature" });
    // The same bytes verify for the account that did sign them: the check is the key's.
    expect(open(forged, { signerPublicKey: otherAccount().publicKey })).toMatchObject({
      ok: true,
    });
  });

  it("boxed under the right sealing key while its signed fields name another owner, group or key: mismatch", () => {
    const key = archiveKey();
    const boxedFor = { key, ownerUserId: OWNER };
    const signingSecretKey = account().secretKey;
    // MUTATION: the inner fields not compared — a card signed by the account for
    // one group is accepted where a later change of the derivation let it open.
    expect(
      open(
        handBuilt({
          boxedFor,
          inner: { groupId: GROUP, keyId: key.keyId, ownerUserId: "another-owner" },
          signingSecretKey,
        }),
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      open(
        handBuilt({
          boxedFor,
          inner: { groupId: "another-group", keyId: key.keyId, ownerUserId: OWNER },
          signingSecretKey,
        }),
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      open(
        handBuilt({
          boxedFor,
          inner: { groupId: GROUP, keyId: archiveKey(0x32).keyId, ownerUserId: OWNER },
          signingSecretKey,
        }),
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("a box that opens to something that is not a card: malformed", () => {
    const key = archiveKey();
    const wrap = hkdfSha256(
      key.key,
      canonicalBytes(["anchat-group-card-v1", CURRENT_SUITE.id, GROUP, key.keyId, OWNER]),
      new TextEncoder().encode("anchat-group-card-wrap-v1"),
      32,
    );
    // No padding marker at all.
    const zeros = new Uint8Array(GROUP_CARD_SEALED_BYTES);
    zeros[0] = CURRENT_SUITE.id;
    zeros.set(nonce(), 1);
    zeros.set(secretboxSeal(wrap, nonce(), new Uint8Array(GROUP_CARD_PADDED_BYTES)), 25);
    expect(open(zeros)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("the card an admitting member hands over", () => {
  const handover = (over: Partial<ProfileCardHandover> = {}): ProfileCardHandover => ({
    ownerUserId: OWNER,
    ownerDeviceId: DEVICE,
    epoch: 4,
    key: cardKey(),
    versionHint: 12,
    ...over,
  });

  it("is read back as it was written", () => {
    expect(decodeProfileCardHandover(encodeProfileCardHandover(handover()))).toEqual(handover());
    expect(
      decodeProfileCardHandover(encodeProfileCardHandover(handover({ versionHint: 0 }))),
    ).toEqual(handover({ versionHint: 0 }));
  });

  it("another object's bytes are not a card hand-over", () => {
    const suite = CURRENT_SUITE.id;
    const wrongLabel = canonicalBytes([
      "anchat-profile-grant-v1",
      suite,
      OWNER,
      DEVICE,
      4,
      cardKey(),
      12,
    ]);
    expect(() => decodeProfileCardHandover(wrongLabel)).toThrow(ProfileGrantError);
    expect(() => decodeProfileCardHandover(new Uint8Array([1, 2, 3]))).toThrow(ProfileGrantError);
  });

  it("a field too many or too few is refused", () => {
    const suite = CURRENT_SUITE.id;
    const base = [LABEL_PROFILE_CARD_HANDOVER, suite, OWNER, DEVICE, 4, cardKey()] as const;
    expect(() => decodeProfileCardHandover(canonicalBytes([...base]))).toThrow(ProfileGrantError);
    expect(() => decodeProfileCardHandover(canonicalBytes([...base, 12, "extra"]))).toThrow(
      ProfileGrantError,
    );
  });

  it("a key that is not 32 bytes is refused by the writer and by the reader", () => {
    expect(() => encodeProfileCardHandover(handover({ key: new Uint8Array(31) }))).toThrow(
      ProfileGrantError,
    );
    const short = canonicalBytes([
      LABEL_PROFILE_CARD_HANDOVER,
      CURRENT_SUITE.id,
      OWNER,
      DEVICE,
      4,
      new Uint8Array(16),
      12,
    ]);
    expect(() => decodeProfileCardHandover(short)).toThrow(ProfileGrantError);
  });

  it("an empty owner or device, and an epoch of zero, are refused", () => {
    expect(() => encodeProfileCardHandover(handover({ ownerUserId: "" }))).toThrow(
      ProfileGrantError,
    );
    expect(() => encodeProfileCardHandover(handover({ ownerDeviceId: "" }))).toThrow(
      ProfileGrantError,
    );
    expect(() => encodeProfileCardHandover(handover({ epoch: 0 }))).toThrow();
    const noDevice = canonicalBytes([
      LABEL_PROFILE_CARD_HANDOVER,
      CURRENT_SUITE.id,
      OWNER,
      "",
      4,
      cardKey(),
      12,
    ]);
    expect(() => decodeProfileCardHandover(noDevice)).toThrow(ProfileGrantError);
  });

  it("its owner must be the session's authenticated peer: the account and the device", () => {
    const session = { userId: OWNER, deviceId: DEVICE };
    expect(acceptProfileCardHandover({ handover: handover(), session, heldEpoch: 0 })).toBe(
      "store",
    );
    // MUTATION: the session not compared — a member hands over a "card key" of
    // any other account, and the receiver stores it as that account's.
    expect(() =>
      acceptProfileCardHandover({
        handover: handover({ ownerUserId: "someone-else" }),
        session,
        heldEpoch: 0,
      }),
    ).toThrow(ProfileGrantError);
    expect(() =>
      acceptProfileCardHandover({
        handover: handover({ ownerDeviceId: "another-device" }),
        session,
        heldEpoch: 0,
      }),
    ).toThrow(ProfileGrantError);
  });

  it("an epoch not above the one held is ignored, never stored", () => {
    const session = { userId: OWNER, deviceId: DEVICE };
    expect(acceptProfileCardHandover({ handover: handover(), session, heldEpoch: 4 })).toBe(
      "ignored-not-newer",
    );
    expect(acceptProfileCardHandover({ handover: handover(), session, heldEpoch: 9 })).toBe(
      "ignored-not-newer",
    );
    expect(acceptProfileCardHandover({ handover: handover(), session, heldEpoch: 3 })).toBe(
      "store",
    );
  });
});

describe("the archive-key share that may carry a card", () => {
  const KEY = new Uint8Array(32).fill(7);
  const KEY_ID = toBase64(mintArchiveKey({ groupId: GROUP, key: KEY }).keyId);
  const ERA = toBase64(new Uint8Array(32).fill(8));

  it("without a card it reads back with none, and its bytes name no card", () => {
    const json = encodeArchiveKeyShare(KEY_ID, KEY, ERA);
    expect(JSON.parse(json)).toEqual({
      v: 1,
      key_id: KEY_ID,
      key: toBase64(KEY),
      group_state_hash: ERA,
    });
    expect(decodeArchiveKeyShare(json)).toEqual({
      keyId: KEY_ID,
      key: KEY,
      groupStateHash: ERA,
      card: null,
    });
  });

  it("with a card it carries the card's bytes, in the same version", () => {
    const card = new Uint8Array([1, 2, 3, 250, 251]);
    const json = encodeArchiveKeyShare(KEY_ID, KEY, ERA, card);
    // The same version: a reader that does not know the field reads the key.
    expect((JSON.parse(json) as { v: number }).v).toBe(1);
    const decoded = decodeArchiveKeyShare(json);
    expect(decoded.card).toEqual(card);
    expect(decoded.key).toEqual(KEY);
    expect(decoded.keyId).toBe(KEY_ID);
  });

  it("a card that is not text costs the card and never the key", () => {
    for (const card of [7, "", null, { a: 1 }, ["x"]]) {
      const json = JSON.stringify({
        v: 1,
        key_id: KEY_ID,
        key: toBase64(KEY),
        group_state_hash: ERA,
        card,
      });
      // MUTATION: the card decoded whatever it is — a share with a damaged card
      // is refused whole, and the newcomer is left without the group's key.
      const decoded = decodeArchiveKeyShare(json);
      expect(decoded.card).toBeNull();
      expect(decoded.key).toEqual(KEY);
      expect(decoded.keyId).toBe(KEY_ID);
    }
  });

  it("a card of text that is not base64 still yields the key, and whatever bytes come of it are no hand-over", () => {
    const json = JSON.stringify({
      v: 1,
      key_id: KEY_ID,
      key: toBase64(KEY),
      group_state_hash: ERA,
      card: "not base64 !!",
    });
    const decoded = decodeArchiveKeyShare(json);
    expect(decoded.key).toEqual(KEY);
    // The decoder is lenient, so the text may come back as some bytes: they are
    // judged by the hand-over's own reader, which refuses them by name.
    const bytes = decoded.card ?? new Uint8Array(0);
    expect(() => decodeProfileCardHandover(bytes)).toThrow(ProfileGrantError);
  });
});
