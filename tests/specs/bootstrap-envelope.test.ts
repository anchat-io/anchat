/**
 * The sealed handshake.
 *
 * A sender seals the handshake header and its credential to the recipient
 * device's published keys; the recipient — holding only its own private
 * halves — opens it, names it by `SHA-256(header)`, runs the handshake and
 * reaches the sender's root. What the root reads (the ratchet message) is the
 * session's business and is held to its own AEAD in the direct-message spec.
 *
 * The rest of the file is what must NOT happen: another device opening the
 * seal, a seal readable across messages, or one that lost a byte being read as
 * a shorter valid one.
 */
import nacl from "tweetnacl";

import {
  initiateHandshake,
  respondToHandshake,
  keyConfirmationMatches,
} from "@/data/crypto/v2/pqxdh";
import { encodeHandshakeOffer, parseHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import { handshakeIdOf, openHandshake, sealHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const enc = new TextEncoder();
const dec = new TextDecoder();

function x25519(seed: number) {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

// The recipient device: credential keys (the outer seal) and prekeys (PQXDH).
const recipientIdentity = x25519(0x31);
const recipientCredMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x32));
const recipientSpk = x25519(0x33);
const recipientSpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x34));
const recipientOpk = x25519(0x35);
const recipientOpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x36));

const senderIdentity = x25519(0x41);
const senderEphemeral = x25519(0x42);
const senderOuterSeal = x25519(0x43);

const SENDER_USER = "sender-account-7";
const senderAccount = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x44));
// What the sender's account signed for the sending device — it travels inside
// the seal so the recipient can tell which device this is.
const senderCredential = signDeviceCredential(
  {
    suite: CURRENT_SUITE.id,
    userId: SENDER_USER,
    deviceId: "sender-device-9",
    ed25519Pub: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x45)).publicKey,
    x25519Pub: senderIdentity.publicKey,
    mlkemPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(0x46)).publicKey,
    deliveryKeysHash: new Uint8Array(32).fill(0x4d),
    createdAt: "2026-09-01T00:00:00.000Z",
    expiresAt: "2026-12-01T00:00:00.000Z",
  },
  { publicKey: senderAccount.publicKey, secretKey: senderAccount.secretKey },
);

function send() {
  const initiated = initiateHandshake(
    {
      sessionSuites: 1,
      identityPub: recipientIdentity.publicKey,
      spkId: "spk-1",
      signedPrekeyPub: recipientSpk.publicKey,
      signedPrekeyMlkemPub: recipientSpkMlkem.publicKey,
      oneTimePrekey: {
        opkId: "opk-1",
        x25519Pub: recipientOpk.publicKey,
        mlkemPub: recipientOpkMlkem.publicKey,
      },
    },
    {
      identitySecret: senderIdentity.secretKey,
      identityPub: senderIdentity.publicKey,
      ephemeralSecret: senderEphemeral.secretKey,
      ephemeralPub: senderEphemeral.publicKey,
    },
    "msg",
    { suite: CURRENT_SUITE.id, initiatorSuites: 1 },
  );

  const headerBytes = encodeHandshakeOffer(initiated.offer);
  const envelope = sealHandshake(
    {
      suite: CURRENT_SUITE.id,
      headerBytes,
      senderCredential: encodeCredential(senderCredential),
    },
    {
      x25519PublicKey: recipientIdentity.publicKey,
      mlkemPublicKey: recipientCredMlkem.publicKey,
    },
    { x25519SecretKey: senderOuterSeal.secretKey, x25519PublicKey: senderOuterSeal.publicKey },
  );

  return { initiated, envelope, headerBytes };
}

const recipientSecrets = {
  x25519SecretKey: recipientIdentity.secretKey,
  mlkemSecretKey: recipientCredMlkem.secretKey,
};

const recipientPrekeys = {
  identitySecret: recipientIdentity.secretKey,
  identityPub: recipientIdentity.publicKey,
  signedPrekeySecret: recipientSpk.secretKey,
  signedPrekeyPub: recipientSpk.publicKey,
  signedPrekeyMlkemSecret: recipientSpkMlkem.secretKey,
  signedPrekeyMlkemPub: recipientSpkMlkem.publicKey,
  oneTimePrekey: {
    x25519Secret: recipientOpk.secretKey,
    x25519Pub: recipientOpk.publicKey,
    mlkemSecret: recipientOpkMlkem.secretKey,
    mlkemPub: recipientOpkMlkem.publicKey,
  },
};

describe("the sealed handshake", () => {
  it("carries the handshake and its sender to the device it is for", () => {
    const { initiated, envelope, headerBytes } = send();

    const opened = openHandshake(envelope, recipientSecrets);
    // Named by the header alone, before anything is derived.
    expect(opened.handshakeId).toBe(handshakeIdOf(headerBytes));
    expect(opened.senderCredential.deviceId).toBe("sender-device-9");
    expect(opened.senderCredential.userId).toBe(SENDER_USER);
    expect(toHex(opened.senderCredential.x25519Pub)).toBe(toHex(senderIdentity.publicKey));
    expect(toHex(opened.senderCredential.accountSig)).toBe(toHex(senderCredential.accountSig));

    const responded = respondToHandshake(
      parseHandshakeOffer(opened.headerBytes),
      recipientPrekeys,
      "msg",
      { accepted: 1, floor: 1, responderSuites: 1 },
    );
    expect(toHex(responded.rootKey)).toBe(toHex(initiated.rootKey));
    expect(keyConfirmationMatches(responded.confirmation, initiated.expectedConfirmation)).toBe(
      true,
    );
  });

  it("names the same handshake the same way on every message that carries it", () => {
    // Two seals of one header, under fresh outer keys: different bytes on the
    // wire, one handshake to route by.
    const first = send();
    const again = sealHandshake(
      {
        suite: CURRENT_SUITE.id,
        headerBytes: first.headerBytes,
        senderCredential: encodeCredential(senderCredential),
      },
      {
        x25519PublicKey: recipientIdentity.publicKey,
        mlkemPublicKey: recipientCredMlkem.publicKey,
      },
      (() => {
        const k = x25519(0x47);
        return { x25519SecretKey: k.secretKey, x25519PublicKey: k.publicKey };
      })(),
    );
    expect(toHex(again)).not.toBe(toHex(first.envelope));
    expect(openHandshake(again, recipientSecrets).handshakeId).toBe(
      openHandshake(first.envelope, recipientSecrets).handshakeId,
    );
  });

  it("puts nothing about the sender on the wire", () => {
    const { envelope } = send();
    const hex = toHex(envelope);

    // Neither the sender's identity key nor its device id appears anywhere in
    // the envelope: the first is inside the outer seal, the second with it.
    expect(hex).not.toContain(toHex(senderIdentity.publicKey));
    expect(hex).not.toContain(toHex(enc.encode("sender-device-9")));
    // Nor the credential that proves it: it names the ACCOUNT, and a first
    // contact that named its sender in the clear is forbidden.
    expect(hex).not.toContain(toHex(enc.encode(SENDER_USER)));
    expect(hex).not.toContain(toHex(senderCredential.accountSig));
    // The ephemeral of the OUTER seal is public by construction — it is what
    // the recipient needs to open it — and it is fresh per envelope.
    expect(hex).toContain(toHex(senderOuterSeal.publicKey));
  });

  it("gives a different envelope every time", () => {
    // Same keys, same header: the nonce and the KEM ciphertext still differ,
    // so two seals are not linkable by their bytes.
    expect(toHex(send().envelope)).not.toBe(toHex(send().envelope));
  });
});

describe("sealed handshake refusals", () => {
  it("does not open for another device", () => {
    const { envelope } = send();
    const other = x25519(0x51);
    const otherMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x52));

    expect(() =>
      openHandshake(envelope, {
        x25519SecretKey: other.secretKey,
        mlkemSecretKey: otherMlkem.secretKey,
      }),
    ).toThrow(/did not open/);
  });

  it("does not open when the outer seal is altered", () => {
    const { envelope } = send();
    // Flip a byte inside the outer ciphertext.
    const tampered = Uint8Array.from(envelope);
    tampered[tampered.length - 200] ^= 0x01;
    expect(() => openHandshake(tampered, recipientSecrets)).toThrow();
  });

  it("refuses an unknown envelope version", () => {
    const { envelope } = send();
    const bumped = Uint8Array.from(envelope);
    bumped[0] = 9;
    expect(() => openHandshake(bumped, recipientSecrets)).toThrow(/unsupported seal version 9/);
  });

  it("refuses the versions before it", () => {
    // 1 named its sender with nothing to check the name against; 2 sealed a
    // first-message body under `RK₀`, which no later message can carry.
    const { envelope } = send();
    for (const version of [1, 2]) {
      const old = Uint8Array.from(envelope);
      old[0] = version;
      expect(() => openHandshake(old, recipientSecrets)).toThrow(
        new RegExp(`unsupported seal version ${version}`),
      );
    }
  });

  it("refuses a truncated envelope rather than reading a shorter one", () => {
    const { envelope } = send();
    expect(() => openHandshake(envelope.slice(0, envelope.length - 32), recipientSecrets)).toThrow(
      /past the end|truncated|did not open/,
    );
  });

  it("refuses trailing bytes", () => {
    const { envelope } = send();
    const padded = new Uint8Array(envelope.length + 1);
    padded.set(envelope);
    expect(() => openHandshake(padded, recipientSecrets)).toThrow(/trailing byte/);
  });

  it("reaches another root when the header was tampered with", () => {
    // The transcript binds the header's bytes, so a changed header derives a
    // different root — and nothing the sender sealed opens under it.
    const { initiated, envelope } = send();
    const opened = openHandshake(envelope, recipientSecrets);

    const offer = parseHandshakeOffer(opened.headerBytes);
    const tamperedCt = Uint8Array.from(offer.signedPrekeyCiphertext);
    tamperedCt[0] ^= 0x01;

    const responded = respondToHandshake(
      { ...offer, signedPrekeyCiphertext: tamperedCt },
      recipientPrekeys,
      "msg",
      { accepted: 1, floor: 1, responderSuites: 1 },
    );
    expect(toHex(responded.rootKey)).not.toBe(toHex(initiated.rootKey));
  });
});
