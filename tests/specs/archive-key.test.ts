/**
 * Archive keys — the crypto behind a public group's permanent history.
 *
 * What must hold is narrow and absolute: a key is named by its own bytes so a
 * substitute cannot pass, a shared key never confers authorship, and a
 * ciphertext is bound to the group, the key and the sender it was written
 * under.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in
 * `archiveKey.ts` or to a failure this app has already had.
 */
import nacl from "tweetnacl";
import {
  ArchiveKeyError,
  archiveKeyId,
  mintArchiveKey,
  openArchiveMessage,
  openHandedArchiveKey,
  sealArchiveMessage,
} from "@/data/crypto/v2/archiveKey";

const GROUP = "group-1";
const ALICE = { user: "alice", device: "alice-phone" };
const BOB = { user: "bob", device: "bob-phone" };

const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const text = (s: string) => new TextEncoder().encode(s);
const read = (b: Uint8Array) => new TextDecoder().decode(b);

const aliceSigner = nacl.sign.keyPair.fromSeed(bytes(7));
const bobSigner = nacl.sign.keyPair.fromSeed(bytes(9));

function seal(keyMaterial = bytes(1), plaintext = "hello", signer = aliceSigner, who = ALICE) {
  const key = mintArchiveKey({ groupId: GROUP, key: keyMaterial });
  const message = sealArchiveMessage({
    key,
    senderUserId: who.user,
    senderDeviceId: who.device,
    plaintext: text(plaintext),
    signingSecretKey: signer.secretKey,
    nonce: bytes(3, 24),
  });
  return { key, message };
}

describe("a key is named by its own bytes", () => {
  it("gives the same key the same id, and different keys different ids", () => {
    expect([...archiveKeyId(bytes(1))]).toEqual([...archiveKeyId(bytes(1))]);
    expect([...archiveKeyId(bytes(1))]).not.toEqual([...archiveKeyId(bytes(2))]);
  });

  it("accepts a handed key whose bytes match the id", () => {
    const minted = mintArchiveKey({ groupId: GROUP, key: bytes(1) });
    const accepted = openHandedArchiveKey({
      groupId: GROUP,
      keyId: minted.keyId,
      key: bytes(1),
    });
    expect([...accepted.keyId]).toEqual([...minted.keyId]);
  });

  it("refuses a key that is not the key it was handed under", () => {
    // THE v1 FAILURE, MADE UNSTATEABLE. The server used to discard the client's
    // key id and re-bind shares to whatever it considered active, so a member
    // held a key filed under a version it was not. With the
    // id a hash of the bytes, a substitute cannot be produced without the
    // preimage.
    const minted = mintArchiveKey({ groupId: GROUP, key: bytes(1) });
    expect(() =>
      openHandedArchiveKey({ groupId: GROUP, keyId: minted.keyId, key: bytes(2) }),
    ).toThrow(ArchiveKeyError);
  });
});

describe("sealing and opening", () => {
  it("round-trips for a member holding the key", () => {
    const { key, message } = seal();
    const opened = openArchiveMessage({
      key,
      message,
      signerPublicKey: aliceSigner.publicKey,
    });
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(read(opened.plaintext)).toBe("hello");
  });

  it("opens the same message again, and again — nothing is spent", () => {
    // The whole point of the archive, and the opposite of a sender key: the key
    // that opened a message is still there tomorrow, which is what lets a member
    // who joins later read what was said before they arrived.
    const { key, message } = seal();
    for (let i = 0; i < 3; i++) {
      const opened = openArchiveMessage({
        key,
        message,
        signerPublicKey: aliceSigner.publicKey,
      });
      expect(opened.ok).toBe(true);
    }
  });

  it("refuses when the key is not the one the message names", () => {
    const { message } = seal(bytes(1));
    const other = mintArchiveKey({ groupId: GROUP, key: bytes(2) });
    expect(
      openArchiveMessage({ key: other, message, signerPublicKey: aliceSigner.publicKey }),
    ).toEqual({ ok: false, reason: "wrong-key" });
  });

  it("refuses a message lifted into another group", () => {
    const { key, message } = seal();
    const elsewhere = { ...key, groupId: "group-2" };
    expect(
      openArchiveMessage({
        key: elsewhere,
        message,
        signerPublicKey: aliceSigner.publicKey,
      }),
    ).toEqual({ ok: false, reason: "wrong-key" });
  });
});

describe("a shared key confers no authorship", () => {
  it("refuses a message re-labelled as another member", () => {
    // THE ONE THAT MATTERS. Every member holds the key, so every member can
    // produce a ciphertext that opens. Without the signature over the context,
    // any of them could put words in anyone's mouth. Here Bob relabels Alice's
    // message as his own: the context changes, so it is no longer what Alice
    // signed.
    const { key, message } = seal();
    const relabelled = {
      ...message,
      context: { ...message.context, senderUserId: BOB.user, senderDeviceId: BOB.device },
    };
    const opened = openArchiveMessage({
      key,
      message: relabelled,
      signerPublicKey: bobSigner.publicKey,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.reason).toBe("bad-signature");
  });

  it("refuses a message signed by a device other than the one it names", () => {
    const { key, message } = seal();
    expect(openArchiveMessage({ key, message, signerPublicKey: bobSigner.publicKey })).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("refuses a body swapped under a good signature", () => {
    const { key, message } = seal();
    const tampered = { ...message, ciphertext: new Uint8Array(message.ciphertext).fill(0) };
    const opened = openArchiveMessage({
      key,
      message: tampered,
      signerPublicKey: aliceSigner.publicKey,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.reason).toBe("bad-signature");
  });

  it("refuses a replayed ciphertext under a nonce of the attacker's choosing", () => {
    // The nonce is inside the signature for this reason: without it, a member
    // could re-send someone else's ciphertext under a different nonce and the
    // original signature would still verify.
    const { key, message } = seal();
    const renonced = { ...message, nonce: new Uint8Array(24).fill(4) };
    const opened = openArchiveMessage({
      key,
      message: renonced,
      signerPublicKey: aliceSigner.publicKey,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.reason).toBe("bad-signature");
  });
});

describe("what it refuses to build", () => {
  it("rejects a key of the wrong length rather than padding it", () => {
    expect(() => mintArchiveKey({ groupId: GROUP, key: bytes(1, 16) })).toThrow(ArchiveKeyError);
  });

  it("rejects an empty group id", () => {
    expect(() => mintArchiveKey({ groupId: "", key: bytes(1) })).toThrow(ArchiveKeyError);
  });

  it("rejects a nonce of the wrong length", () => {
    const key = mintArchiveKey({ groupId: GROUP, key: bytes(1) });
    expect(() =>
      sealArchiveMessage({
        key,
        senderUserId: ALICE.user,
        senderDeviceId: ALICE.device,
        plaintext: text("x"),
        signingSecretKey: aliceSigner.secretKey,
        nonce: bytes(3, 12),
      }),
    ).toThrow(ArchiveKeyError);
  });
});
