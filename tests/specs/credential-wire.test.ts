/**
 * The credential a first message carries — read exactly or not at all.
 *
 * It is the proof of which device sent a handshake, so a reader that accepted a
 * shortened or padded one would be a reader that could be handed a different
 * credential than the one that was signed.
 */
import nacl from "tweetnacl";

import { decodeCredential, encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import {
  CURRENT_SUITE,
  MissingSuiteError,
  UnsupportedSuiteError,
} from "@/data/crypto/v2/cipherSuite";

const account = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1));
const credential = signDeviceCredential(
  {
    suite: CURRENT_SUITE.id,
    userId: "11111111-1111-4111-8111-111111111111",
    deviceId: "ios-one",
    ed25519Pub: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(2)).publicKey,
    x25519Pub: nacl.scalarMult.base(new Uint8Array(32).fill(3)),
    mlkemPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(4)).publicKey,
    deliveryKeysHash: new Uint8Array(32).fill(5),
    createdAt: "2026-09-01T00:00:00.000Z",
    expiresAt: "2026-11-30T00:00:00.000Z",
  },
  { publicKey: account.publicKey, secretKey: account.secretKey },
);

describe("credential wire", () => {
  it("comes back exactly as it went", () => {
    const back = decodeCredential(encodeCredential(credential));
    expect(back.userId).toBe(credential.userId);
    expect(back.deviceId).toBe(credential.deviceId);
    expect(back.createdAt).toBe(credential.createdAt);
    expect(back.expiresAt).toBe(credential.expiresAt);
    for (const k of [
      "ed25519Pub",
      "x25519Pub",
      "mlkemPub",
      "deliveryKeysHash",
      "accountSig",
    ] as const) {
      expect(toHex(back[k])).toBe(toHex(credential[k]));
    }
  });

  it("is version 3, and refuses version 2 by name", () => {
    const bytes = encodeCredential(credential);
    expect(bytes[0]).toBe(3);
    // The 4.4 form carries no delivery-key commitment: refused by its
    // version, whatever follows, with the reason said.
    // MUTATION: WIRE_VERSION back to 2, or the retired version read as unknown.
    bytes[0] = 2;
    expect(() => decodeCredential(bytes)).toThrow(/version 2 is retired/);
  });

  it("frames the delivery-key commitment after the three keys, exactly 32 bytes", () => {
    // MUTATION: the commitment left out of the frame, or read at any length.
    const short = { ...credential, deliveryKeysHash: new Uint8Array(31) };
    expect(() => encodeCredential(short)).not.toThrow();
    expect(() => decodeCredential(encodeCredential(short))).toThrow(
      /delivery_keys_hash must be 32/,
    );
  });

  it("refuses an unknown version", () => {
    const bytes = encodeCredential(credential);
    bytes[0] = 4;
    expect(() => decodeCredential(bytes)).toThrow(/unknown version 4/);
    // The older shape (no suite byte) is refused by its version.
    bytes[0] = 1;
    expect(() => decodeCredential(bytes)).toThrow(/unknown version 1/);
  });

  it("names its suite as the byte after the version, and refuses an unknown or absent one by name", () => {
    const bytes = encodeCredential(credential);
    expect(bytes[1]).toBe(CURRENT_SUITE.id);
    expect(decodeCredential(bytes).suite).toBe(CURRENT_SUITE.id);
    const unknown = encodeCredential(credential);
    unknown[1] = 7;
    // MUTATION: the byte not read — a credential of a suite this build cannot
    // read is taken for a malformed one, or for the current suite.
    expect(() => decodeCredential(unknown)).toThrow(UnsupportedSuiteError);
    const none = encodeCredential(credential);
    none[1] = 0;
    expect(() => decodeCredential(none)).toThrow(MissingSuiteError);
  });

  it("refuses a truncated credential rather than reading a shorter one", () => {
    const bytes = encodeCredential(credential);
    expect(() => decodeCredential(bytes.slice(0, bytes.length - 1))).toThrow(
      /past the end|truncated/,
    );
  });

  it("refuses trailing bytes", () => {
    const bytes = encodeCredential(credential);
    const padded = new Uint8Array(bytes.length + 1);
    padded.set(bytes);
    expect(() => decodeCredential(padded)).toThrow(/trailing byte/);
  });

  it("refuses a key of the wrong length", () => {
    const short = { ...credential, x25519Pub: new Uint8Array(31) };
    expect(() => decodeCredential(encodeCredential(short))).toThrow(/x25519_pub must be 32/);
  });

  it("refuses an empty device id", () => {
    expect(() => decodeCredential(encodeCredential({ ...credential, deviceId: "" }))).toThrow(
      /device_id is empty/,
    );
  });
});
