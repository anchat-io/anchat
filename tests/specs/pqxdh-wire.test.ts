/**
 * The PQXDH handshake header on the wire.
 *
 * The round trip is the easy half. The half that matters is what a reader does
 * with bytes that are not quite a header: a truncation, a length that is not
 * what the algorithm defines, a flag it does not know, a trailing byte. Each
 * of those must stop the handshake, because the alternative is two sides
 * reading the same envelope differently and deriving roots that will never
 * match — with nothing in the failure pointing at why.
 */
import nacl from "tweetnacl";

import { initiateHandshake, respondToHandshake, type InitiatorKeys } from "@/data/crypto/v2/pqxdh";
import {
  encodeHandshakeOffer,
  handshakeSuiteOf,
  parseHandshakeOffer,
} from "@/data/crypto/v2/pqxdhWire";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import {
  CURRENT_SUITE,
  MissingSessionSuitesError,
  MissingSuiteError,
  SuiteMismatchError,
  UnsupportedSessionSuitesError,
  UnsupportedSuiteError,
} from "@/data/crypto/v2/cipherSuite";

function x25519(seed: number) {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

const initiatorIdentity = x25519(0x11);
const initiatorEphemeral = x25519(0x22);
const responderIdentity = x25519(0x33);
const responderSpk = x25519(0x44);
const responderOpk = x25519(0x55);
const spkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x66));
const opkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x77));

const initiatorKeys: InitiatorKeys = {
  identitySecret: initiatorIdentity.secretKey,
  identityPub: initiatorIdentity.publicKey,
  ephemeralSecret: initiatorEphemeral.secretKey,
  ephemeralPub: initiatorEphemeral.publicKey,
};

/** Suite 1 (version 2) by default; `suite2` runs it under suite 2 (version 3). */
function handshake(withOpk: boolean, suite2 = false) {
  const sets = suite2 ? 0b11 : 0b01;
  return initiateHandshake(
    {
      sessionSuites: sets,
      identityPub: responderIdentity.publicKey,
      spkId: "spk-1",
      signedPrekeyPub: responderSpk.publicKey,
      signedPrekeyMlkemPub: spkMlkem.publicKey,
      oneTimePrekey: withOpk
        ? { opkId: "opk-7", x25519Pub: responderOpk.publicKey, mlkemPub: opkMlkem.publicKey }
        : undefined,
    },
    initiatorKeys,
    "msg",
    { suite: suite2 ? 2 : CURRENT_SUITE.id, initiatorSuites: sets },
  );
}

const ADMIT_1 = { accepted: 0b01, floor: 1, responderSuites: 0b01 };
const ADMIT_2 = { accepted: 0b11, floor: 1, responderSuites: 0b11 };

const responderKeys = (withOpk: boolean) => ({
  identitySecret: responderIdentity.secretKey,
  identityPub: responderIdentity.publicKey,
  signedPrekeySecret: responderSpk.secretKey,
  signedPrekeyPub: responderSpk.publicKey,
  signedPrekeyMlkemSecret: spkMlkem.secretKey,
  signedPrekeyMlkemPub: spkMlkem.publicKey,
  oneTimePrekey: withOpk
    ? {
        x25519Secret: responderOpk.secretKey,
        x25519Pub: responderOpk.publicKey,
        mlkemSecret: opkMlkem.secretKey,
        mlkemPub: opkMlkem.publicKey,
      }
    : undefined,
});

describe("handshake header round trip", () => {
  it("survives encode and parse with a one-time prekey", () => {
    const { offer } = handshake(true);
    const parsed = parseHandshakeOffer(encodeHandshakeOffer(offer));

    expect(toHex(parsed.initiatorIdentityPub)).toBe(toHex(offer.initiatorIdentityPub));
    expect(toHex(parsed.ephemeralPub)).toBe(toHex(offer.ephemeralPub));
    expect(parsed.spkId).toBe("spk-1");
    expect(toHex(parsed.signedPrekeyCiphertext)).toBe(toHex(offer.signedPrekeyCiphertext));
    expect(parsed.opkId).toBe("opk-7");
    expect(toHex(parsed.oneTimePrekeyCiphertext as Uint8Array)).toBe(
      toHex(offer.oneTimePrekeyCiphertext as Uint8Array),
    );
  });

  it("survives encode and parse without one", () => {
    const { offer } = handshake(false);
    const parsed = parseHandshakeOffer(encodeHandshakeOffer(offer));

    expect(parsed.opkId).toBeUndefined();
    expect(parsed.oneTimePrekeyCiphertext).toBeUndefined();
  });

  it("still reaches the initiator's root after the round trip", () => {
    // The point of the format: what comes out the other side derives the same
    // session, not merely the same-looking fields.
    const initiated = handshake(true);
    const responded = respondToHandshake(
      parseHandshakeOffer(encodeHandshakeOffer(initiated.offer)),
      responderKeys(true),
      "msg",
      ADMIT_1,
    );
    expect(toHex(responded.rootKey)).toBe(toHex(initiated.rootKey));
  });

  it("is compact — no base64 inflation of the ciphertexts", () => {
    const { offer } = handshake(true);
    const encoded = encodeHandshakeOffer(offer);
    // 3 header bytes (version, suite, flags) + 6 length prefixes + 2x32 keys +
    // 2x1088 ciphertexts + two ids.
    expect(encoded.length).toBe(3 + 6 * 4 + 32 + 32 + 5 + 1088 + 5 + 1088);
  });
});

describe("handshake header refusals", () => {
  const encoded = () => encodeHandshakeOffer(handshake(true).offer);

  it("refuses an unknown wire version", () => {
    const bytes = encoded();
    bytes[0] = 4;
    expect(() => parseHandshakeOffer(bytes)).toThrow(/unsupported wire version 4/);
    // The older shape, with no suite byte: refused by its version.
    bytes[0] = 1;
    expect(() => parseHandshakeOffer(bytes)).toThrow(/unsupported wire version 1/);
  });

  it("refuses a flag it does not understand", () => {
    const bytes = encoded();
    bytes[2] |= 0b1000;
    expect(() => parseHandshakeOffer(bytes)).toThrow(/unknown flag bits/);
  });

  it("names its suite, and refuses an unknown or absent one by name", () => {
    const bytes = encoded();
    expect(bytes[1]).toBe(CURRENT_SUITE.id);
    expect(parseHandshakeOffer(bytes).suite).toBe(CURRENT_SUITE.id);
    const unknown = encoded();
    unknown[1] = 9;
    // MUTATION: the suite not required — a header of a suite this build cannot
    // read is derived under the current one and fails as a wrong root.
    expect(() => parseHandshakeOffer(unknown)).toThrow(UnsupportedSuiteError);
    const none = encoded();
    none[1] = 0;
    expect(() => parseHandshakeOffer(none)).toThrow(MissingSuiteError);
    expect(handshakeSuiteOf(encoded())).toBe(CURRENT_SUITE.id);
  });

  it("refuses a truncated header", () => {
    const bytes = encoded();
    expect(() => parseHandshakeOffer(bytes.slice(0, bytes.length - 10))).toThrow(
      /past the end|truncated/,
    );
  });

  it("refuses trailing bytes rather than ignoring them", () => {
    const bytes = encoded();
    const padded = new Uint8Array(bytes.length + 1);
    padded.set(bytes);
    expect(() => parseHandshakeOffer(padded)).toThrow(/trailing byte/);
  });

  it("refuses a ciphertext that is not ML-KEM sized", () => {
    // Shrink CT_spk's declared length: a reader that trusted it would hand a
    // short ciphertext to decapsulation.
    const { offer } = handshake(true);
    const short = encodeHandshakeOffer({
      ...offer,
      signedPrekeyCiphertext: offer.signedPrekeyCiphertext.slice(0, 1000),
    });
    expect(() => parseHandshakeOffer(short)).toThrow(/CT_spk must be 1088 bytes/);
  });

  it("refuses a key that is not X25519 sized", () => {
    const { offer } = handshake(true);
    const short = encodeHandshakeOffer({ ...offer, ephemeralPub: offer.ephemeralPub.slice(0, 16) });
    expect(() => parseHandshakeOffer(short)).toThrow(/EK must be 32 bytes/);
  });

  it("refuses an id that is not valid UTF-8", () => {
    const { offer } = handshake(true);
    const bytes = encodeHandshakeOffer(offer);
    // The spk_id sits right after the two keys and their prefixes.
    const idStart = 2 + 4 + 32 + 4 + 32 + 4;
    bytes[idStart] = 0xff;
    expect(() => parseHandshakeOffer(bytes)).toThrow(/not valid UTF-8/);
  });

  it("refuses to encode half a one-time prekey", () => {
    const { offer } = handshake(true);
    expect(() => encodeHandshakeOffer({ ...offer, opkId: undefined })).toThrow(
      /must travel together/,
    );
  });
});

describe("version 3: the initiator's accepted set, after the flags", () => {
  it("is suite 2's header, two bytes longer, and round-trips to the same root", () => {
    const initiated = handshake(true, true);
    const bytes = encodeHandshakeOffer(initiated.offer);
    expect(bytes[0]).toBe(3);
    expect(bytes[1]).toBe(2);
    // version, suite, flags, then the set as a big-endian u16.
    expect([bytes[3], bytes[4]]).toEqual([0, 0b11]);
    expect(bytes.length).toBe(encodeHandshakeOffer(handshake(true).offer).length + 2);
    const parsed = parseHandshakeOffer(bytes);
    expect(parsed.suite).toBe(2);
    expect(parsed.initiatorSuites).toBe(0b11);
    expect(handshakeSuiteOf(bytes)).toBe(2);
    const responded = respondToHandshake(parsed, responderKeys(true), "msg", ADMIT_2);
    expect(toHex(responded.rootKey)).toBe(toHex(initiated.rootKey));
  });

  it("keeps version 2 for suite 1: no set on the wire", () => {
    const bytes = encodeHandshakeOffer(handshake(true).offer);
    expect(bytes[0]).toBe(2);
    expect(parseHandshakeOffer(bytes).initiatorSuites).toBeUndefined();
  });

  it("refuses a crossed version and suite, by name, on both readers", () => {
    // MUTATION: the version not tied to the suite — a suite-2 header read without
    // its set (or a suite-1 header with two bytes of key read as a set).
    const v2s2 = encodeHandshakeOffer(handshake(true).offer);
    v2s2[1] = 2;
    expect(() => parseHandshakeOffer(v2s2)).toThrow(SuiteMismatchError);
    expect(() => handshakeSuiteOf(v2s2)).toThrow(SuiteMismatchError);
    const v3s1 = encodeHandshakeOffer(handshake(true, true).offer);
    v3s1[1] = 1;
    expect(() => parseHandshakeOffer(v3s1)).toThrow(SuiteMismatchError);
    expect(() => handshakeSuiteOf(v3s1)).toThrow(SuiteMismatchError);
  });

  it("refuses a set that names no suite, or none this build knows, by name; keeps an unknown bit raw", () => {
    // MUTATION: the set read without requireSessionSuites — an empty set bound into a
    // transcript this build then cannot judge.
    const none = encodeHandshakeOffer(handshake(true, true).offer);
    none[4] = 0;
    expect(() => parseHandshakeOffer(none)).toThrow(MissingSessionSuitesError);
    const unknownOnly = encodeHandshakeOffer(handshake(true, true).offer);
    unknownOnly[3] = 0x80;
    unknownOnly[4] = 0x00;
    expect(() => parseHandshakeOffer(unknownOnly)).toThrow(UnsupportedSessionSuitesError);
    // A later build's set, suite 16 beside 2: read, and kept as written — the transcript
    // binds the raw value. MUTATION: masked to 0x0002 — an edit of the bit goes unseen.
    const later = encodeHandshakeOffer(handshake(true, true).offer);
    later[3] = 0x80;
    expect(parseHandshakeOffer(later).initiatorSuites).toBe(0x8000 | later[4]);
  });

  it("refuses to write a set under suite 1, or none under suite 2", () => {
    expect(() => encodeHandshakeOffer({ ...handshake(true).offer, initiatorSuites: 0b01 })).toThrow(
      /carries no session suites/,
    );
    const { initiatorSuites: _dropped, ...noSet } = handshake(true, true).offer;
    expect(() => encodeHandshakeOffer(noSet)).toThrow(MissingSessionSuitesError);
  });
});
