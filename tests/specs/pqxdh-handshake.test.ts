/**
 * Running a PQXDH handshake end to end.
 *
 * The session-root spec covers the byte layout; this covers the two ROUTES to
 * it. The initiator encapsulates and exchanges against published keys, the
 * responder decapsulates and mirrors with its own private halves, and the
 * module — not a call site — owns both. A drift between them is a silent
 * "messages don't decrypt", so it is pinned here.
 */
import nacl from "tweetnacl";

import {
  HandshakeSuiteRefusedError,
  initiateHandshake as initiateUnder,
  respondToHandshake as respondUnder,
  keyConfirmationMatches,
  type HandshakeOffer,
  type PqxdhDomain,
  type InitiatorKeys,
  type ResponderBundleKeys,
  type ResponderKeys,
} from "@/data/crypto/v2/pqxdh";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

function x25519(seed: number) {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

const initiatorIdentity = x25519(0x11);
const initiatorEphemeral = x25519(0x22);
const responderIdentity = x25519(0x33);
const responderSpk = x25519(0x44);
const responderOpk = x25519(0x55);
const responderSpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x66));
const responderOpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x77));

const initiatorKeys: InitiatorKeys = {
  identitySecret: initiatorIdentity.secretKey,
  identityPub: initiatorIdentity.publicKey,
  ephemeralSecret: initiatorEphemeral.secretKey,
  ephemeralPub: initiatorEphemeral.publicKey,
};

function bundle(withOpk: boolean): ResponderBundleKeys {
  return {
    sessionSuites: 0b01,
    identityPub: responderIdentity.publicKey,
    spkId: "spk-1",
    signedPrekeyPub: responderSpk.publicKey,
    signedPrekeyMlkemPub: responderSpkMlkem.publicKey,
    oneTimePrekey: withOpk
      ? {
          opkId: "opk-1",
          x25519Pub: responderOpk.publicKey,
          mlkemPub: responderOpkMlkem.publicKey,
        }
      : undefined,
  };
}

/** A suite-1 handshake (version 2, no sets): both sides accept suite 1 alone. */
const SUITE_1 = { suite: CURRENT_SUITE.id, initiatorSuites: 0b01 };
const ADMIT_1 = { accepted: 0b01, floor: 1, responderSuites: 0b01 };

function initiateHandshake(b: ResponderBundleKeys, self: InitiatorKeys, domain: PqxdhDomain) {
  return initiateUnder(b, self, domain, SUITE_1);
}
function respondToHandshake(offer: HandshakeOffer, self: ResponderKeys, domain: PqxdhDomain) {
  return respondUnder(offer, self, domain, ADMIT_1);
}

function responderKeys(withOpk: boolean): ResponderKeys {
  return {
    identitySecret: responderIdentity.secretKey,
    identityPub: responderIdentity.publicKey,
    signedPrekeySecret: responderSpk.secretKey,
    signedPrekeyPub: responderSpk.publicKey,
    signedPrekeyMlkemSecret: responderSpkMlkem.secretKey,
    signedPrekeyMlkemPub: responderSpkMlkem.publicKey,
    oneTimePrekey: withOpk
      ? {
          x25519Secret: responderOpk.secretKey,
          x25519Pub: responderOpk.publicKey,
          mlkemSecret: responderOpkMlkem.secretKey,
          mlkemPub: responderOpkMlkem.publicKey,
        }
      : undefined,
  };
}

describe("PQXDH handshake, both sides", () => {
  it("reaches the same root through a one-time prekey", () => {
    const initiated = initiateHandshake(bundle(true), initiatorKeys, "msg");
    const responded = respondToHandshake(initiated.offer, responderKeys(true), "msg");

    expect(toHex(responded.rootKey)).toBe(toHex(initiated.rootKey));
    expect(toHex(responded.transcript)).toBe(toHex(initiated.transcript));
  });

  it("reaches the same root when the pool was exhausted", () => {
    const initiated = initiateHandshake(bundle(false), initiatorKeys, "msg");
    const responded = respondToHandshake(initiated.offer, responderKeys(false), "msg");

    expect(toHex(responded.rootKey)).toBe(toHex(initiated.rootKey));
    expect(initiated.offer.opkId).toBeUndefined();
    expect(initiated.offer.oneTimePrekeyCiphertext).toBeUndefined();
  });

  it("confirms the root to the initiator", () => {
    const initiated = initiateHandshake(bundle(true), initiatorKeys, "msg");
    const responded = respondToHandshake(initiated.offer, responderKeys(true), "msg");

    expect(keyConfirmationMatches(responded.confirmation, initiated.expectedConfirmation)).toBe(
      true,
    );
  });

  it("carries exactly the offer's header fields", () => {
    const { offer } = initiateHandshake(bundle(true), initiatorKeys, "msg");
    expect(Object.keys(offer).sort()).toEqual(
      [
        "ephemeralPub",
        "initiatorIdentityPub",
        "oneTimePrekeyCiphertext",
        "opkId",
        "signedPrekeyCiphertext",
        "spkId",
        "suite",
      ].sort(),
    );
    expect(offer.signedPrekeyCiphertext).toHaveLength(1088);
    expect(offer.initiatorIdentityPub).toHaveLength(32);
  });

  it("gives a different root per handshake, because EK is fresh", () => {
    const first = initiateHandshake(bundle(true), initiatorKeys, "msg");
    const second = initiateHandshake(
      bundle(true),
      { ...initiatorKeys, ...renamed(x25519(0x88)) },
      "msg",
    );
    expect(toHex(second.rootKey)).not.toBe(toHex(first.rootKey));
  });

  it("separates a call handshake from a message one", () => {
    const asMessage = initiateHandshake(bundle(true), initiatorKeys, "msg");
    const asCall = initiateHandshake(bundle(true), initiatorKeys, "call");
    expect(toHex(asCall.rootKey)).not.toBe(toHex(asMessage.rootKey));

    // And a responder answering in the wrong domain does not reach the root.
    const responded = respondToHandshake(asMessage.offer, responderKeys(true), "call");
    expect(toHex(responded.rootKey)).not.toBe(toHex(asMessage.rootKey));
  });
});

describe("PQXDH handshake refusals", () => {
  it("refuses a small-order public key instead of nulling a DH leg", () => {
    // The all-zero point is low-order: X25519 against it yields zeros, which
    // would quietly remove one leg from the derivation.
    const degenerate = bundle(true);
    expect(() =>
      initiateHandshake(
        { ...degenerate, signedPrekeyPub: new Uint8Array(32) },
        initiatorKeys,
        "msg",
      ),
    ).toThrow(/all-zero shared secret/);
  });

  it("refuses an offer whose one-time prekey this device cannot supply", () => {
    const initiated = initiateHandshake(bundle(true), initiatorKeys, "msg");
    expect(() => respondToHandshake(initiated.offer, responderKeys(false), "msg")).toThrow(
      /did not supply/,
    );
  });

  it("refuses to answer an OPK-less offer with a one-time prekey", () => {
    const initiated = initiateHandshake(bundle(false), initiatorKeys, "msg");
    expect(() => respondToHandshake(initiated.offer, responderKeys(true), "msg")).toThrow(
      /used none/,
    );
  });

  it("lands on a different root when the gateway swaps the ciphertext", () => {
    const initiated = initiateHandshake(bundle(true), initiatorKeys, "msg");
    const tampered = Uint8Array.from(initiated.offer.signedPrekeyCiphertext);
    tampered[0] ^= 0x01;

    const responded = respondToHandshake(
      { ...initiated.offer, signedPrekeyCiphertext: tampered },
      responderKeys(true),
      "msg",
    );

    expect(toHex(responded.rootKey)).not.toBe(toHex(initiated.rootKey));
    // The mismatch is what the confirmation MAC exists to name.
    expect(keyConfirmationMatches(responded.confirmation, initiated.expectedConfirmation)).toBe(
      false,
    );
  });

  it("lands on a different root when the initiator's identity is substituted", () => {
    const initiated = initiateHandshake(bundle(true), initiatorKeys, "msg");
    const impostor = x25519(0x99);

    const responded = respondToHandshake(
      { ...initiated.offer, initiatorIdentityPub: impostor.publicKey },
      responderKeys(true),
      "msg",
    );
    expect(toHex(responded.rootKey)).not.toBe(toHex(initiated.rootKey));
  });
});

/** A second ephemeral for the freshness test, in the shape `InitiatorKeys` wants. */
function renamed(pair: { secretKey: Uint8Array; publicKey: Uint8Array }) {
  return { ephemeralSecret: pair.secretKey, ephemeralPub: pair.publicKey };
}

describe("the session suite of a handshake", () => {
  const both = { ...bundle(true), sessionSuites: 0b11 };
  const S2 = { suite: 2, initiatorSuites: 0b11 };
  const ADMIT_2 = { accepted: 0b11, floor: 1, responderSuites: 0b11 };

  it("runs suite 2 under the selected suite, the initiator's set in the offer", () => {
    const initiated = initiateUnder(both, initiatorKeys, "msg", S2);
    expect(initiated.offer.suite).toBe(2);
    expect(initiated.offer.initiatorSuites).toBe(0b11);
    const responded = respondUnder(initiated.offer, responderKeys(true), "msg", ADMIT_2);
    expect(toHex(responded.rootKey)).toBe(toHex(initiated.rootKey));
  });

  it("never runs under the prekey's own suite: a suite below the highest shared is refused", () => {
    // MUTATION: initiateHandshake taking the suite as given — a caller steered to
    // suite 1 while both sides accept 2 runs the downgrade.
    expect(() =>
      initiateUnder(both, initiatorKeys, "msg", { suite: 1, initiatorSuites: 0b11 }),
    ).toThrow(/highest/);
    expect(() =>
      initiateUnder(bundle(true), initiatorKeys, "msg", { suite: 2, initiatorSuites: 0b11 }),
    ).toThrow(/highest/);
  });

  it("refuses each suite the responder may not take, by name, before deriving anything", () => {
    const initiated = initiateUnder(both, initiatorKeys, "msg", S2);
    const refusal = (admission: typeof ADMIT_2, offer: HandshakeOffer = initiated.offer) => {
      try {
        respondUnder(offer, responderKeys(true), "msg", admission);
      } catch (err) {
        expect(err).toBeInstanceOf(HandshakeSuiteRefusedError);
        return (err as HandshakeSuiteRefusedError).reason;
      }
      return "answered";
    };
    expect(refusal({ ...ADMIT_2, accepted: 0b01 })).toBe("suite-not-accepted");
    expect(refusal(ADMIT_2, { ...initiated.offer, initiatorSuites: 0b01 })).toBe(
      "suite-not-highest",
    );
    expect(refusal({ ...ADMIT_2, responderSuites: 0b01 })).toBe("suite-not-highest");
    const one = initiateUnder(bundle(true), initiatorKeys, "msg", SUITE_1);
    expect(refusal({ accepted: 0b11, floor: 2, responderSuites: 0b11 }, one.offer)).toBe(
      "suite-below-floor",
    );
    expect(refusal({ accepted: 0b10, floor: 1, responderSuites: 0b11 }, one.offer)).toBe(
      "suite-not-accepted",
    );
  });
});
