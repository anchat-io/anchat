/**
 * An older archive key sealed under a newer one.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of `archiveKeyLink.ts`:
 * one size; derived through the conversation, the newer key and the id of the key
 * inside; the key inside is the key its id names; signed by an account the reader
 * accepts; every refusal named, and nothing returned before the last check holds;
 * and a link opens only for a holder of the key it was sealed under.
 */
import {
  ed25519KeyPairFromSeed,
  ed25519SignDetached,
  hkdfSha256,
  secretboxSeal,
} from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { archiveKeyId, mintArchiveKey, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import {
  ARCHIVE_KEY_LINK_PADDED_BYTES,
  ARCHIVE_KEY_LINK_SEALED_BYTES,
  ArchiveKeyLinkError,
  openArchiveKeyLink,
  sealArchiveKeyLink,
} from "@/data/crypto/v2/archiveKeyLink";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

beforeAll(() => runRngHealthCheck());

const GROUP = "0f4e1c9a-2b7d-4c1e-9a55-0c2f6f3f8a11";
const SIGNER = "5b1d2a44-8a0e-4f6b-b0b3-3f2f7d1f9c02";
const DEVICE = "ios-7C1B2D3E-4F50-4A61-9B72-8C93A4B5C6D7";

const account = () => ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x11));
const otherAccount = () => ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x22));
const archiveKey = (fill: number, groupId = GROUP): ArchiveKey =>
  mintArchiveKey({ groupId, key: new Uint8Array(32).fill(fill) });
const NEWER = () => archiveKey(0x31);
const OLDER = () => archiveKey(0x32);
const nonce = (fill = 0x51) => new Uint8Array(24).fill(fill);

function seal(
  over: Partial<{
    conversationId: string;
    newer: ArchiveKey;
    older: ArchiveKey;
    signerUserId: string;
    signerDeviceId: string;
    signingSecretKey: Uint8Array;
    nonce: Uint8Array;
  }> = {},
): Uint8Array {
  return sealArchiveKeyLink({
    conversationId: GROUP,
    newer: NEWER(),
    older: OLDER(),
    signerUserId: SIGNER,
    signerDeviceId: DEVICE,
    signingSecretKey: account().secretKey,
    nonce: nonce(),
    ...over,
  });
}

const open = (
  sealed: Uint8Array,
  over: Partial<{
    conversationId: string;
    newer: ArchiveKey;
    prevKeyId: Uint8Array;
    signerKeysOf: (userId: string) => Uint8Array[];
  }> = {},
) =>
  openArchiveKeyLink({
    conversationId: GROUP,
    newer: NEWER(),
    prevKeyId: OLDER().keyId,
    sealed,
    signerKeysOf: userId => (userId === SIGNER ? [account().publicKey] : []),
    ...over,
  });

/**
 * A link built by hand from the module's own primitives: boxed under the sealing
 * key of (`boxedFor` conversation, newer key, previous key id) while its signed
 * fields say `inner`. What `sealArchiveKeyLink` never writes, and what a member
 * holding the newer key can.
 */
function handBuilt(input: {
  boxedFor: { conversationId: string; newer: ArchiveKey; prevKeyId: Uint8Array };
  inner: {
    conversationId: string;
    newerKeyId: Uint8Array;
    prevKeyId: Uint8Array;
    olderKey: Uint8Array;
    suite?: number;
    signerUserId?: string;
    signerDeviceId?: string;
    label?: string;
  };
  signingSecretKey: Uint8Array;
}): Uint8Array {
  const suite = CURRENT_SUITE.id;
  const signed = canonicalBytes([
    input.inner.label ?? "anchat-archive-key-link-v1",
    input.inner.suite ?? suite,
    input.inner.conversationId,
    input.inner.newerKeyId,
    input.inner.prevKeyId,
    input.inner.signerUserId ?? SIGNER,
    input.inner.signerDeviceId ?? DEVICE,
    input.inner.olderKey,
  ]);
  const signature = ed25519SignDetached(signed, input.signingSecretKey);
  const padded = new Uint8Array(ARCHIVE_KEY_LINK_PADDED_BYTES);
  padded.set(signed, 0);
  padded.set(signature, signed.length);
  padded[signed.length + signature.length] = 0x80;
  const wrap = hkdfSha256(
    input.boxedFor.newer.key,
    canonicalBytes([
      "anchat-archive-key-link-v1",
      suite,
      input.boxedFor.conversationId,
      input.boxedFor.newer.keyId,
      input.boxedFor.prevKeyId,
    ]),
    new TextEncoder().encode("anchat-archive-key-link-wrap-v1"),
    32,
  );
  const out = new Uint8Array(ARCHIVE_KEY_LINK_SEALED_BYTES);
  out[0] = suite;
  out.set(nonce(), 1);
  out.set(secretboxSeal(wrap, nonce(), padded), 25);
  return out;
}

const honest = () => ({
  boxedFor: { conversationId: GROUP, newer: NEWER(), prevKeyId: OLDER().keyId },
  inner: {
    conversationId: GROUP,
    newerKeyId: NEWER().keyId,
    prevKeyId: OLDER().keyId,
    olderKey: OLDER().key,
  },
  signingSecretKey: account().secretKey,
});

describe("an older key sealed under a newer one", () => {
  it("opens to the older key, filed under the conversation, and says who signed it", () => {
    const opened = open(seal());
    expect(opened).toEqual({
      ok: true,
      older: { groupId: GROUP, keyId: OLDER().keyId, key: OLDER().key },
      signerUserId: SIGNER,
    });
  });

  it("the hand-built link of this file is the object the module writes", () => {
    // The refusals below are built with `handBuilt`: it must be the same format,
    // or they would be refused for the wrong reason.
    expect(toBase64(handBuilt(honest()))).toBe(toBase64(seal()));
  });

  it("is one size whatever the ids, and the size the server stores", () => {
    const short = seal({ conversationId: "g", signerUserId: "a", signerDeviceId: "b" });
    const long = seal({
      conversationId: "g".repeat(64),
      signerUserId: "u".repeat(64),
      signerDeviceId: "d".repeat(64),
    });
    // MUTATION: another padded size — the object is not the size the server takes,
    // and every write is refused. Unpadded, a row's length would say how long its
    // writer's ids are.
    expect(ARCHIVE_KEY_LINK_SEALED_BYTES).toBe(489);
    for (const sealed of [short, long, seal()]) {
      expect(sealed.length).toBe(489);
      const b64 = toBase64(sealed);
      // The server's exact rule for the column: 652 characters, no padding.
      expect(b64.length).toBe(652);
      expect(b64.includes("=")).toBe(false);
      expect(fromBase64(b64)).toEqual(sealed);
    }
  });

  it("ids that do not fit are refused at the writer, never truncated", () => {
    expect(() => seal({ signerUserId: "u".repeat(400) })).toThrow(ArchiveKeyLinkError);
    expect(() => seal({ signerDeviceId: "d".repeat(400) })).toThrow(ArchiveKeyLinkError);
    expect(() => seal({ conversationId: "g".repeat(400) })).toThrow(ArchiveKeyLinkError);
  });

  it("a key is never sealed under itself", () => {
    // MUTATION: allowed — a row that hands its reader the key it already holds.
    expect(() => seal({ older: NEWER() })).toThrow("two different keys");
  });

  it("a key that is not the key its id names is neither sealed under nor sealed", () => {
    const lying = (key: ArchiveKey): ArchiveKey => ({ ...key, keyId: new Uint8Array(32).fill(9) });
    // MUTATION: the newer key not checked — the link is filed under an id no
    // reader holds a key for, and opens for nobody.
    expect(() => seal({ newer: lying(NEWER()) })).toThrow("newer archive key is not the key");
    // MUTATION: the older key not checked — every reader refuses the link as
    // carrying the wrong key, and the pair is taken by a row that never opens.
    expect(() => seal({ older: lying(OLDER()) })).toThrow("older archive key is not the key");
  });

  it("empty ids, a wrong-sized secret and a wrong-sized nonce are refused at the writer", () => {
    expect(() => seal({ conversationId: "" })).toThrow(ArchiveKeyLinkError);
    expect(() => seal({ signerUserId: "" })).toThrow(ArchiveKeyLinkError);
    expect(() => seal({ signerDeviceId: "" })).toThrow(ArchiveKeyLinkError);
    expect(() => seal({ signingSecretKey: new Uint8Array(32) })).toThrow(ArchiveKeyLinkError);
    expect(() => seal({ nonce: new Uint8Array(12) })).toThrow(ArchiveKeyLinkError);
  });
});

describe("a link that is refused, each by its name", () => {
  it("not the fixed size: malformed", () => {
    const sealed = seal();
    expect(open(sealed.slice(0, 488))).toEqual({ ok: false, reason: "malformed" });
    expect(open(new Uint8Array(490))).toEqual({ ok: false, reason: "malformed" });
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

  it("another conversation, another newer key or another previous id has no key to open it with", () => {
    const sealed = seal();
    // MUTATION: the sealing key derived from the newer key alone — a row filed
    // under another pair, or in another conversation, opens, and only the
    // comparison below it stands in the way.
    expect(open(sealed, { conversationId: "another-conversation" })).toEqual({
      ok: false,
      reason: "bad-body",
    });
    expect(open(sealed, { newer: archiveKey(0x33) })).toEqual({ ok: false, reason: "bad-body" });
    expect(open(sealed, { prevKeyId: archiveKey(0x34).keyId })).toEqual({
      ok: false,
      reason: "bad-body",
    });
  });

  it("one flipped byte of the box or of the nonce: bad-body", () => {
    const sealed = seal();
    sealed[200] ^= 0x01;
    expect(open(sealed)).toEqual({ ok: false, reason: "bad-body" });
    const nonceFlipped = seal();
    nonceFlipped[5] ^= 0x01;
    expect(open(nonceFlipped)).toEqual({ ok: false, reason: "bad-body" });
  });

  it("boxed under the right sealing key while its signed fields name another conversation or pair: mismatch", () => {
    const base = honest();
    // MUTATION: the inner fields not compared — a link signed for one pair is
    // accepted wherever a later change of the derivation let it open.
    for (const inner of [
      { ...base.inner, conversationId: "another-conversation" },
      { ...base.inner, newerKeyId: archiveKey(0x33).keyId },
      { ...base.inner, prevKeyId: archiveKey(0x34).keyId },
      { ...base.inner, suite: CURRENT_SUITE.id === 1 ? 2 : 1 },
    ]) {
      expect(open(handBuilt({ ...base, inner }))).toEqual({ ok: false, reason: "mismatch" });
    }
  });

  it("a carried key that is not the key the row names: wrong-key", () => {
    const base = honest();
    // Signed by a real member and boxed correctly: only the hash stands against it.
    // MUTATION: the hash not recomputed — a member files any 32 bytes as the
    // older key, and they are stored under the id the group's messages name.
    expect(
      open(handBuilt({ ...base, inner: { ...base.inner, olderKey: archiveKey(0x35).key } })),
    ).toEqual({ ok: false, reason: "wrong-key" });
  });

  it("another label, a short key or an empty signer inside: malformed", () => {
    const base = honest();
    for (const inner of [
      { ...base.inner, label: "anchat-group-card-v1" },
      { ...base.inner, olderKey: new Uint8Array(31) },
      { ...base.inner, signerUserId: "" },
      { ...base.inner, signerDeviceId: "" },
    ]) {
      expect(open(handBuilt({ ...base, inner }))).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("signed by an account the reader holds no key for: unknown-signer", () => {
    // MUTATION: a signer with no known key accepted — whoever holds the newer key
    // files links under any name, and the name means nothing.
    expect(open(seal(), { signerKeysOf: () => [] })).toEqual({
      ok: false,
      reason: "unknown-signer",
    });
    // The reader is asked about the account the link itself names.
    const asked: string[] = [];
    open(seal(), {
      signerKeysOf: userId => {
        asked.push(userId);
        return [];
      },
    });
    expect(asked).toEqual([SIGNER]);
  });

  it("signed by another account under the signer's name: bad-signature", () => {
    const forged = seal({ signingSecretKey: otherAccount().secretKey });
    // MUTATION: the signature not verified — a link is taken from an account the
    // membership chain never named.
    expect(open(forged)).toEqual({ ok: false, reason: "bad-signature" });
    // The same bytes verify for the account that did sign them: the check is the key's.
    expect(open(forged, { signerKeysOf: () => [otherAccount().publicKey] })).toMatchObject({
      ok: true,
    });
  });

  it("any one of the signer's listed keys that verifies is enough", () => {
    // An account whose key changed while it was a member: the link may predate it.
    // MUTATION: only the first key tried — a link filed before the change is refused.
    expect(
      open(seal(), { signerKeysOf: () => [otherAccount().publicKey, account().publicKey] }),
    ).toMatchObject({ ok: true, signerUserId: SIGNER });
    expect(open(seal(), { signerKeysOf: () => [otherAccount().publicKey] })).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("the checks run in order: a wrong key is named before the signer is even asked", () => {
    const base = honest();
    const asked: string[] = [];
    const verdict = open(
      handBuilt({ ...base, inner: { ...base.inner, olderKey: archiveKey(0x35).key } }),
      {
        signerKeysOf: userId => {
          asked.push(userId);
          return [];
        },
      },
    );
    expect(verdict).toEqual({ ok: false, reason: "wrong-key" });
    expect(asked).toEqual([]);
  });
});

describe("a removed member's view", () => {
  it("holding only the older key, it cannot open the link that carries it", () => {
    const sealed = seal();
    // The removed member tries the only key it has, as the key the row is under.
    // Which key a link is sealed under is the whole protection: sealed the other
    // way round this would open, and with it every key minted after it left.
    expect(open(sealed, { newer: OLDER() })).toEqual({ ok: false, reason: "bad-body" });
    // And with the row's ids swapped, as a server helping it would serve them.
    expect(open(sealed, { newer: OLDER(), prevKeyId: NEWER().keyId })).toEqual({
      ok: false,
      reason: "bad-body",
    });
  });

  it("the link gives the key inside and nothing about the key it is under", () => {
    const opened = open(seal());
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(toBase64(archiveKeyId(opened.older.key))).toBe(toBase64(OLDER().keyId));
    expect(toBase64(opened.older.key)).not.toBe(toBase64(NEWER().key));
  });
});
