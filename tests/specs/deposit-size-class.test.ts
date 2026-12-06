/**
 * The deposit size class: ONE number for the build,
 * sized so the worst SHORT deposit of the suite new sessions use — a short
 * message still carrying its handshake — is one class. A first contact that took
 * two classes would name itself by its size, the residual the sealed deposit closes.
 *
 * The envelope sizes come from the facts file, each of which
 * `direct-message-v2.test.ts` pins against a real envelope (the sealed handshake
 * at production's id lengths included); the deposit around them is sealed here
 * by the production sealer, with the longest hint there is.
 *
 * SUITE 2 has no facts of its own yet: its sealed header and handshake below are
 * the design's figures, and this file is where they are replaced by the facts the
 * day they are written. If 8192 is then too small the test fails, and moving the
 * class is a deliberate decision, not a builder's.
 */
import fs from "node:fs";
import path from "node:path";

import { CONTENT_MIN_BYTES, padmeLength } from "@/data/crypto/v2/padding";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  depositClassesFor,
  sealDepositWith,
} from "@/data/crypto/v2/deposit";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_HEADER_BYTES,
  DEPOSIT_SUITE,
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_CONTROL_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_MESSAGE_BODY_MAX_FRAMED_BYTES,
  WIRE_SEALED_CONFIRMATION_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";

const facts = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "..", "src", "data", "crypto", "v2", "wireSizes.json"),
    "utf8",
  ),
) as { depositClassBytes: Record<string, number>; depositSuite: number };

const USER = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const DEVICE = "d".repeat(64);
/** kind(1) + framed user id + framed device id + the body's frame + the framed tell (wire 2). */
const HINT = 1 + (4 + USER.length) + (4 + DEVICE.length) + 4 + (4 + 1);
/** Around D: the header, the tag, the plaintext's length field. */
const AROUND = DEPOSIT_HEADER_BYTES + WIRE_AEAD_OVERHEAD_BYTES + 4;

interface Suite {
  sealedHeaderBytes: number;
  sealedHandshakeBytes: number;
}
const SUITE1: Suite = {
  sealedHeaderBytes: WIRE_SEALED_HEADER_BYTES[1],
  sealedHandshakeBytes: WIRE_SEALED_HANDSHAKE_BYTES[1],
};
/** Suite 2's facts: a 366-byte header, the handshake 2 bytes over suite 1's. */
const SUITE2: Suite = {
  sealedHeaderBytes: WIRE_SEALED_HEADER_BYTES[2],
  sealedHandshakeBytes: WIRE_SEALED_HANDSHAKE_BYTES[2],
};

const ratchet = (s: Suite, content: number) =>
  WIRE_ENVELOPE_FRAMING_BYTES + s.sealedHeaderBytes + content + WIRE_AEAD_OVERHEAD_BYTES;
const withHandshake = (s: Suite, content: number) =>
  WIRE_ENVELOPE_FRAMING_BYTES + s.sealedHandshakeBytes + ratchet(s, content);
const withConfirm = (s: Suite, content: number) =>
  WIRE_ENVELOPE_FRAMING_BYTES + WIRE_SEALED_CONFIRMATION_BYTES + ratchet(s, content);

/**
 * The sealed layer's worst extension list with the certificate in it, framed
 * (`padding.test.ts` pins it: 344).
 */
const CERT_IN_LAYER = 344;
/**
 * A short message (the content floor), and the worst one that was short before
 * the certificate: a body filling the floor, the certificate on top, Padmé'd.
 */
const SHORT = CONTENT_MIN_BYTES;
const SHORT_WITH_CERT = padmeLength(CONTENT_MIN_BYTES + CERT_IN_LAYER);

/** Seal a body of `length` bytes as `kind` with the production sealer: the real deposit. */
function realDeposit(kind: number, length: number): Uint8Array {
  const r = deliveryKeyFromSecrets(1, new Uint8Array(32).fill(0x41), new Uint8Array(64).fill(0x42));
  const body = new Uint8Array(length);
  body[0] = kind & 0x0f;
  return sealDepositWith(
    {
      suite: 1,
      mailboxId: "0123456789abcdef0123456789abcdef",
      recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
      kind,
      senderUserId: USER,
      senderDeviceId: DEVICE,
      body,
      // The short deposits measured here are messages; the tell is one byte whatever it says.
      tell: DEPOSIT_TELL.MESSAGE,
    },
    {
      ephX25519Secret: new Uint8Array(32).fill(1),
      mlkemEncapsM: new Uint8Array(32).fill(2),
      nonce: new Uint8Array(24).fill(3),
    },
  );
}

describe("the deposit size class", () => {
  it("is the class of the suite new sessions use, from the facts file", () => {
    // MUTATION: the codegen reads another suite's class, or a constant.
    expect(DEPOSIT_SUITE).toBe(facts.depositSuite);
    expect(DEPOSIT_CLASS_BYTES).toBe(facts.depositClassBytes[String(facts.depositSuite)]);
    // The cut: new sessions are suite 2, so the class is its 8192.
    expect(DEPOSIT_SUITE).toBe(2);
    expect(DEPOSIT_CLASS_BYTES).toBe(8192);
  });

  it("keeps the owner's 8192 for suite 2", () => {
    // MUTATION: the owner's value changed without the owner.
    expect(facts.depositClassBytes["2"]).toBe(8192);
  });

  it("holds the worst short deposit of the current suite, a real one, in one class", () => {
    const needs = {
      shortRatchet: HINT + ratchet(SUITE2, SHORT),
      shortWithHandshake: HINT + withHandshake(SUITE2, SHORT),
      shortWithHandshakeAndCert: HINT + withHandshake(SUITE2, SHORT_WITH_CERT),
      shortWithConfirm: HINT + withConfirm(SUITE2, SHORT),
    };
    // Printed with a failure: the whole deposit each takes, against the class.
    expect(Object.fromEntries(Object.entries(needs).map(([k, d]) => [k, AROUND + d]))).toEqual({
      shortRatchet: 2699,
      shortWithHandshake: 7761,
      shortWithHandshakeAndCert: 8145,
      shortWithConfirm: 2776,
    });
    // MUTATION: a class below the worst short handshake — first contacts take k = 2.
    for (const [name, d] of Object.entries(needs)) {
      const kind = name.includes("Handshake")
        ? DEPOSIT_KIND.HANDSHAKE
        : name.includes("Confirm")
          ? DEPOSIT_KIND.CONFIRM
          : DEPOSIT_KIND.RATCHET;
      const deposit = realDeposit(kind, d - HINT);
      expect({ name, bytes: deposit.length }).toEqual({ name, bytes: DEPOSIT_CLASS_BYTES });
    }
    expect({ spare: DEPOSIT_CLASS_BYTES - (AROUND + needs.shortWithHandshakeAndCert) }).toEqual({
      spare: 47,
    });
  });

  /**
   * A CONTROL deposit. A control plaintext is always its suite's control
   * size, so suite 2's is set (1408, a Padmé fixed point) for a control sealed on an
   * unanswered session — a hand-over to a new device, a grant, a receipt before the peer
   * answered — to be ONE class like a short message carrying its handshake: the size tells
   * nothing of the control/content split.
   */
  it("holds a control deposit with its handshake and certificate in one class", () => {
    const control = WIRE_CONTROL_BYTES[2];
    const needs = {
      controlWithHandshake: AROUND + HINT + withHandshake(SUITE2, control),
      controlWithConfirm: AROUND + HINT + withConfirm(SUITE2, control),
      controlRatchet: AROUND + HINT + ratchet(SUITE2, control),
    };
    // Printed with a failure; the handshake-carrying control is the short message's size.
    expect(needs).toEqual({
      controlWithHandshake: 8145,
      controlWithConfirm: 3160,
      controlRatchet: 3083,
    });
    expect({ spare: DEPOSIT_CLASS_BYTES - needs.controlWithHandshake }).toEqual({ spare: 47 });
    // MUTATION (suite 2's control size 2048): 8785 bytes, k = 2 — the server reads "a
    // handshake-carrying control" from the size alone.
    for (const [name, d] of Object.entries(needs)) {
      const kind = name.includes("Handshake")
        ? DEPOSIT_KIND.HANDSHAKE
        : name.includes("Confirm")
          ? DEPOSIT_KIND.CONFIRM
          : DEPOSIT_KIND.RATCHET;
      expect({ name, bytes: realDeposit(kind, d - AROUND - HINT).length }).toEqual({
        name,
        bytes: DEPOSIT_CLASS_BYTES,
      });
    }
    expect(depositClassesFor(HINT - 1 + withHandshake(SUITE2, 2048))).toBe(2);
  });

  it("the largest message with its handshake fits within K_MAX classes", () => {
    const largest = padmeLength(
      Math.max(WIRE_MESSAGE_BODY_MAX_FRAMED_BYTES + CERT_IN_LAYER, SHORT),
    );
    const k = depositClassesFor(HINT - 1 + withHandshake(SUITE2, largest));
    // The fetch caps of five attachments (4 for
    // the file and 2 for the thumbnail, up to 512 characters each) in the body.
    // Suite 2's 8192 class: the largest message takes K_MAX exactly.
    expect({ largest, k }).toEqual({ largest: 57344, k: 8 });
  });

  it("keeps suite 1's own class for the move's specs, its worst short handshake in one", () => {
    const class1 = facts.depositClassBytes["1"];
    const handshakeCert = AROUND + HINT + withHandshake(SUITE1, SHORT_WITH_CERT);
    // MUTATION: suite 1's class shrunk with suite 2's — a suite-1 first contact takes k = 2.
    expect(class1).toBe(12288);
    expect(depositClassesFor(handshakeCert - AROUND, class1)).toBe(1);
  });

  it("would hold the worst short deposit of suite 2 in its 8192, printing the margin", () => {
    const class2 = facts.depositClassBytes["2"];
    const handshake = AROUND + HINT + withHandshake(SUITE2, SHORT);
    const handshakeCert = AROUND + HINT + withHandshake(SUITE2, SHORT_WITH_CERT);
    // MUTATION: a suite-2 handshake that outgrew 8192 — the class must move, deliberately.
    // (Suite 2's handshake front carries the initiator's accepted set, 2 bytes
    // over suite 1's: the facts say so.)
    expect({ handshake, handshakeCert, spare: class2 - handshakeCert }).toEqual({
      handshake: 7761,
      handshakeCert: 8145,
      spare: 47,
    });
    expect(depositClassesFor(handshakeCert - AROUND, class2)).toBe(1);
    const largest = padmeLength(WIRE_MESSAGE_BODY_MAX_FRAMED_BYTES + CERT_IN_LAYER);
    // With the caps, suite 2's largest message takes K_MAX exactly.
    // MUTATION: 8 + 8 caps per attachment — suite 2 needs 11 classes, past K_MAX.
    expect(depositClassesFor(HINT - 1 + withHandshake(SUITE2, largest), class2)).toBe(8);
  });
});
