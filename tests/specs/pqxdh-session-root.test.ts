/**
 * PQXDH session-root derivation.
 *
 * Two parties, two different routes to the same six secrets. These tests run
 * both routes for real — X25519 against actual keypairs, ML-KEM-768 encapsulate
 * on one side and decapsulate on the other — and assert the roots agree.
 *
 * Then they assert the ways it must FAIL: an absent one-time prekey changes the
 * root instead of shortening the layout, and a gateway that touches any bound
 * byte (a ciphertext, a prekey, the domain) produces a different root on the
 * two sides rather than a silently downgraded session.
 */
import nacl from "tweetnacl";

import {
  deriveSessionRoot,
  keyConfirmation,
  keyConfirmationMatches,
  transcriptHash,
  type PqxdhSecrets,
  type PqxdhTranscriptInput,
} from "@/data/crypto/v2/pqxdh";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

/** Deterministic X25519 keypair, so a failure is reproducible. */
function x25519(seed: number) {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

const initiatorIdentity = x25519(0x11);
const initiatorEphemeral = x25519(0x22);
const responderIdentity = x25519(0x33);
const responderSignedPrekey = x25519(0x44);
const responderOneTimePrekey = x25519(0x55);

const responderSpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x66));
const responderOpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x77));

/** What the initiator does: encapsulate, then DH against the published keys. */
function runHandshake(withOneTimePrekey: boolean) {
  const spkEncaps = MlKem.encapsulate(responderSpkMlkem.publicKey);
  const opkEncaps = withOneTimePrekey ? MlKem.encapsulate(responderOpkMlkem.publicKey) : null;

  const wire: PqxdhTranscriptInput = {
    domain: "msg",
    suite: CURRENT_SUITE.id,
    initiatorIdentityPub: initiatorIdentity.publicKey,
    responderIdentityPub: responderIdentity.publicKey,
    ephemeralPub: initiatorEphemeral.publicKey,
    signedPrekeyPub: responderSignedPrekey.publicKey,
    signedPrekeyMlkemPub: responderSpkMlkem.publicKey,
    oneTimePrekeyPub: withOneTimePrekey ? responderOneTimePrekey.publicKey : undefined,
    oneTimePrekeyMlkemPub: withOneTimePrekey ? responderOpkMlkem.publicKey : undefined,
    signedPrekeyCiphertext: spkEncaps.cipherText,
    oneTimePrekeyCiphertext: opkEncaps?.cipherText,
  };

  const initiatorSecrets: PqxdhSecrets = {
    dh1: nacl.scalarMult(initiatorEphemeral.secretKey, responderSignedPrekey.publicKey),
    dh2: nacl.scalarMult(initiatorIdentity.secretKey, responderSignedPrekey.publicKey),
    dh3: nacl.scalarMult(initiatorEphemeral.secretKey, responderIdentity.publicKey),
    dh4: withOneTimePrekey
      ? nacl.scalarMult(initiatorEphemeral.secretKey, responderOneTimePrekey.publicKey)
      : undefined,
    ssSpk: spkEncaps.sharedSecret,
    ssOpk: opkEncaps?.sharedSecret,
  };

  // What the responder does: the mirrored DH, and decapsulation with its own
  // secret keys. It never sees the initiator's ephemeral private key.
  const responderSecrets: PqxdhSecrets = {
    dh1: nacl.scalarMult(responderSignedPrekey.secretKey, initiatorEphemeral.publicKey),
    dh2: nacl.scalarMult(responderSignedPrekey.secretKey, initiatorIdentity.publicKey),
    dh3: nacl.scalarMult(responderIdentity.secretKey, initiatorEphemeral.publicKey),
    dh4: withOneTimePrekey
      ? nacl.scalarMult(responderOneTimePrekey.secretKey, initiatorEphemeral.publicKey)
      : undefined,
    ssSpk: MlKem.decapsulate(spkEncaps.cipherText, responderSpkMlkem.secretKey),
    ssOpk: opkEncaps
      ? MlKem.decapsulate(opkEncaps.cipherText, responderOpkMlkem.secretKey)
      : undefined,
  };

  return { wire, initiatorSecrets, responderSecrets };
}

describe("PQXDH session root", () => {
  it("brings both sides to the same root, with a one-time prekey", () => {
    const { wire, initiatorSecrets, responderSecrets } = runHandshake(true);
    const transcript = transcriptHash(wire);

    const initiatorRoot = deriveSessionRoot(initiatorSecrets, transcript, "msg");
    const responderRoot = deriveSessionRoot(responderSecrets, transcript, "msg");

    expect(toHex(initiatorRoot)).toBe(toHex(responderRoot));
    expect(initiatorRoot).toHaveLength(32);
  });

  it("brings both sides to the same root when the one-time prekey pool is empty", () => {
    const { wire, initiatorSecrets, responderSecrets } = runHandshake(false);
    const transcript = transcriptHash(wire);

    expect(toHex(deriveSessionRoot(initiatorSecrets, transcript, "msg"))).toBe(
      toHex(deriveSessionRoot(responderSecrets, transcript, "msg")),
    );
  });

  it("records an absent one-time prekey instead of dropping it from the layout", () => {
    // The same secrets, framed once as "no OPK" and once as "OPK of zeros".
    // If absence shortened the input, these would collide.
    const base = runHandshake(false);
    const transcript = transcriptHash(base.wire);

    const asAbsent = deriveSessionRoot(base.initiatorSecrets, transcript, "msg");
    const asZeroPresent = deriveSessionRoot(
      { ...base.initiatorSecrets, dh4: new Uint8Array(32), ssOpk: new Uint8Array(32) },
      transcript,
      "msg",
    );

    // Byte-identical by construction — absence IS the zero placeholder.
    expect(toHex(asAbsent)).toBe(toHex(asZeroPresent));

    // And a handshake that really used a one-time prekey lands elsewhere.
    const withOpk = runHandshake(true);
    expect(
      toHex(deriveSessionRoot(withOpk.initiatorSecrets, transcriptHash(withOpk.wire), "msg")),
    ).not.toBe(toHex(asAbsent));
  });

  it("separates message handshakes from call handshakes", () => {
    const { wire, initiatorSecrets } = runHandshake(true);
    const asMessage = deriveSessionRoot(initiatorSecrets, transcriptHash(wire), "msg");
    const asCall = deriveSessionRoot(
      initiatorSecrets,
      transcriptHash({ ...wire, domain: "call" }),
      "call",
    );
    expect(toHex(asMessage)).not.toBe(toHex(asCall));
  });

  it("refuses an input of the wrong length rather than padding it", () => {
    const { wire, initiatorSecrets } = runHandshake(true);
    const transcript = transcriptHash(wire);

    expect(() =>
      deriveSessionRoot({ ...initiatorSecrets, dh1: new Uint8Array(31) }, transcript, "msg"),
    ).toThrow(/DH1 must be 32 bytes/);
    expect(() => deriveSessionRoot(initiatorSecrets, new Uint8Array(31), "msg")).toThrow(
      /transcript_hash must be 32 bytes/,
    );
    expect(() => transcriptHash({ ...wire, signedPrekeyMlkemPub: new Uint8Array(32) })).toThrow(
      /PQSPK must be 1184 bytes/,
    );
  });

  it("pins the byte layout", () => {
    // Fixed secrets and a fixed transcript: this vector changes only if the
    // framing, the order, the salt or the label changes — which is exactly
    // what must never happen silently once two versions are in the wild.
    const fixed = (b: number) => new Uint8Array(32).fill(b);
    const root = deriveSessionRoot(
      {
        dh1: fixed(1),
        dh2: fixed(2),
        dh3: fixed(3),
        dh4: fixed(4),
        ssSpk: fixed(5),
        ssOpk: fixed(6),
      },
      fixed(7),
      "msg",
    );
    expect(toHex(root)).toBe("fc7a90b13024912c5752d92b8df7342db9b5b4827febb9674730618fdbfe113a");
  });
});

describe("transcript binding", () => {
  it("moves the root when a ciphertext is tampered with", () => {
    const { wire, initiatorSecrets } = runHandshake(true);
    const honest = deriveSessionRoot(initiatorSecrets, transcriptHash(wire), "msg");

    const tamperedCiphertext = Uint8Array.from(wire.signedPrekeyCiphertext);
    tamperedCiphertext[0] ^= 0x01;

    const tampered = deriveSessionRoot(
      initiatorSecrets,
      transcriptHash({ ...wire, signedPrekeyCiphertext: tamperedCiphertext }),
      "msg",
    );
    expect(toHex(tampered)).not.toBe(toHex(honest));
  });

  it("moves the root when a one-time prekey is swapped for another", () => {
    const { wire, initiatorSecrets } = runHandshake(true);
    const honest = deriveSessionRoot(initiatorSecrets, transcriptHash(wire), "msg");

    const otherOpk = x25519(0x99);
    const swapped = deriveSessionRoot(
      initiatorSecrets,
      transcriptHash({ ...wire, oneTimePrekeyPub: otherOpk.publicKey }),
      "msg",
    );
    expect(toHex(swapped)).not.toBe(toHex(honest));
  });

  it("moves the root when the PQ leg is stripped", () => {
    // The gateway serves a bundle with no PQ one-time prekey while the
    // initiator used one: the omission byte alone changes the transcript.
    const { wire, initiatorSecrets } = runHandshake(true);
    const honest = deriveSessionRoot(initiatorSecrets, transcriptHash(wire), "msg");

    const stripped = deriveSessionRoot(
      initiatorSecrets,
      transcriptHash({
        ...wire,
        oneTimePrekeyMlkemPub: undefined,
        oneTimePrekeyCiphertext: undefined,
      }),
      "msg",
    );
    expect(toHex(stripped)).not.toBe(toHex(honest));
  });
});

describe("key confirmation", () => {
  it("agrees when both sides derived the same root", () => {
    const { wire, initiatorSecrets, responderSecrets } = runHandshake(true);
    const transcript = transcriptHash(wire);

    const fromResponder = keyConfirmation(
      deriveSessionRoot(responderSecrets, transcript, "msg"),
      transcript,
    );
    const expectedByInitiator = keyConfirmation(
      deriveSessionRoot(initiatorSecrets, transcript, "msg"),
      transcript,
    );

    expect(keyConfirmationMatches(fromResponder, expectedByInitiator)).toBe(true);
  });

  it("fails when the roots differ, which is what makes tampering attributable", () => {
    const { wire, initiatorSecrets } = runHandshake(true);
    const transcript = transcriptHash(wire);
    const root = deriveSessionRoot(initiatorSecrets, transcript, "msg");

    const wrongRoot = deriveSessionRoot(
      { ...initiatorSecrets, ssSpk: new Uint8Array(32).fill(0xab) },
      transcript,
      "msg",
    );

    expect(
      keyConfirmationMatches(
        keyConfirmation(root, transcript),
        keyConfirmation(wrongRoot, transcript),
      ),
    ).toBe(false);
  });

  it("is bound to the transcript, not just to the root", () => {
    const { wire, initiatorSecrets } = runHandshake(true);
    const transcript = transcriptHash(wire);
    const root = deriveSessionRoot(initiatorSecrets, transcript, "msg");

    const otherTranscript = transcriptHash({ ...wire, domain: "call" });
    expect(
      keyConfirmationMatches(
        keyConfirmation(root, transcript),
        keyConfirmation(root, otherTranscript),
      ),
    ).toBe(false);
  });
});
