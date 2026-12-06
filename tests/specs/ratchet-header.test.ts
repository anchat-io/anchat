/**
 * Header Encryption.
 *
 * The header is where the metadata leak would live: ratchet keys, exact
 * counters and the sending device id, on every single message. These tests
 * assert the two things that matter — that none of it is visible on the wire,
 * and that the receiver can still tell an ordinary message from a turn, which
 * is the job the cleartext header used to do.
 */
import nacl from "tweetnacl";

import {
  HEADER_PLAINTEXT_BYTES,
  openHeader,
  SEALED_HEADER_BYTES,
  sealHeader,
  type RatchetHeader,
} from "@/data/crypto/v2/ratchetHeader";
import { turnOnSend, type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const enc = new TextEncoder();

function ratchetKeys(seed: number): RatchetKeyPair {
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

const sender = ratchetKeys(0x11);
const receiver = ratchetKeys(0x22);
// `nextHeaderKey` is just a 32-byte key here: this file tests sealing and
// opening, and which chain a key belongs to is the session's business.
const turn = turnOnSend(new Uint8Array(32).fill(0x5a), sender, {
  x25519Public: receiver.x25519Public,
  mlkemPublic: receiver.mlkemPublic,
});

const DEVICE_ID = "sender-device-42";

const header: RatchetHeader = {
  suite: CURRENT_SUITE.id,
  ratchetPublic: turn.ratchetPublic,
  mlkemRatchetPublic: turn.mlkemRatchetPublic,
  kemCiphertext: turn.kemCiphertext,
  previousChainLength: 7,
  messageNumber: 3,
  senderDeviceId: DEVICE_ID,
};

describe("header encryption", () => {
  it("round trips under the chain's header key", () => {
    const opened = openHeader(sealHeader(header, turn.nextHeaderKey), [turn.nextHeaderKey]);
    expect(opened).not.toBeNull();
    expect(opened?.header.previousChainLength).toBe(7);
    expect(opened?.header.messageNumber).toBe(3);
    expect(opened?.header.senderDeviceId).toBe(DEVICE_ID);
    expect(toHex(opened?.header.ratchetPublic as Uint8Array)).toBe(toHex(turn.ratchetPublic));
  });

  it("shows the network nothing it could link a device by", () => {
    const sealed = sealHeader(header, turn.nextHeaderKey);
    const hex = toHex(sealed);

    expect(hex).not.toContain(toHex(enc.encode(DEVICE_ID)));
    expect(hex).not.toContain(toHex(turn.ratchetPublic));
    expect(hex).not.toContain(toHex(turn.kemCiphertext));
    // The counters are not readable either: 7 and 3 as u32 would appear as
    // these byte runs in a cleartext header.
    expect(hex).not.toContain("00000007");
    expect(hex).not.toContain("00000003");
  });

  it("looks different every time, so two headers are not linkable", () => {
    const first = sealHeader(header, turn.nextHeaderKey);
    const second = sealHeader(header, turn.nextHeaderKey);
    expect(toHex(first)).not.toBe(toHex(second));
  });

  it("tells a turn from an ordinary message by which key opened it", () => {
    // The receiver holds the current chain's key and the one it expects next.
    const nextTurn = turnOnSend(turn.rootKey, ratchetKeys(0x33), {
      x25519Public: receiver.x25519Public,
      mlkemPublic: receiver.mlkemPublic,
    });

    const ordinary = openHeader(sealHeader(header, turn.nextHeaderKey), [
      turn.nextHeaderKey,
      nextTurn.nextHeaderKey,
    ]);
    const announcingTurn = openHeader(sealHeader(header, nextTurn.nextHeaderKey), [
      turn.nextHeaderKey,
      nextTurn.nextHeaderKey,
    ]);

    expect(ordinary?.keyIndex).toBe(0);
    expect(announcingTurn?.keyIndex).toBe(1);
  });
});

describe("header refusals", () => {
  it("returns null for a key that does not open it", () => {
    const other = new Uint8Array(32).fill(0x99);
    expect(openHeader(sealHeader(header, turn.nextHeaderKey), [other])).toBeNull();
  });

  it("returns null when the sealed header was altered", () => {
    const sealed = sealHeader(header, turn.nextHeaderKey);
    sealed[sealed.length - 1] ^= 0x01;
    expect(openHeader(sealed, [turn.nextHeaderKey])).toBeNull();
  });

  it("returns null for something too short to be a header", () => {
    expect(openHeader(new Uint8Array(10), [turn.nextHeaderKey])).toBeNull();
  });

  it("refuses a counter that is not a u32", () => {
    expect(() => sealHeader({ ...header, messageNumber: 2 ** 32 }, turn.nextHeaderKey)).toThrow(
      /must be a u32/,
    );
    expect(() => sealHeader({ ...header, previousChainLength: -1 }, turn.nextHeaderKey)).toThrow(
      /must be a u32/,
    );
  });

  it("refuses a key or ciphertext of the wrong size", () => {
    expect(() =>
      sealHeader({ ...header, ratchetPublic: new Uint8Array(16) }, turn.nextHeaderKey),
    ).toThrow(/ratchet key must be 32 bytes/);
    expect(() =>
      sealHeader({ ...header, kemCiphertext: new Uint8Array(1000) }, turn.nextHeaderKey),
    ).toThrow(/kem ciphertext must be 1088 bytes/);
  });

  it("refuses an empty device id in either direction", () => {
    expect(() => sealHeader({ ...header, senderDeviceId: "" }, turn.nextHeaderKey)).toThrow(
      /must not be empty/,
    );
  });
});

describe("one size, whatever the header says", () => {
  // A turn adds no bytes to a header: the ratchet key, the ML-KEM key and the
  // KEM ciphertext ride in EVERY header of a chain (a receiver may have missed
  // the first), so a header that announces a turn is not larger than one that
  // does not. What would vary is the sender's device id, and its slot is filled.
  it("seals every header to the same length: a turn, a continuation, a short or a long device id", () => {
    const lengths = new Set<number>();
    for (const variant of [
      header,
      { ...header, previousChainLength: 0, messageNumber: 0 },
      { ...header, previousChainLength: 0xffffffff, messageNumber: 0xffffffff },
      { ...header, senderDeviceId: "a" },
      { ...header, senderDeviceId: "ios-" + "0123456789abcdef".repeat(2) },
      { ...header, senderDeviceId: "d".repeat(64) },
    ]) {
      lengths.add(sealHeader(variant, turn.nextHeaderKey).length);
    }
    // MUTATION: the id slot not filled — the header length tells a long device
    // id from a short one; a field added to a turn's header only — a turn is
    // told by size.
    expect([...lengths]).toEqual([SEALED_HEADER_BYTES]);
    expect(SEALED_HEADER_BYTES).toBe(24 + HEADER_PLAINTEXT_BYTES + 16);
    // The cost, stated: 2437 bytes of header on every message of every session.
    expect(SEALED_HEADER_BYTES).toBe(2438);
  });

  it("refuses a device id the slot cannot hold", () => {
    expect(() =>
      sealHeader({ ...header, senderDeviceId: "d".repeat(65) }, turn.nextHeaderKey),
    ).toThrow(/slot is 64/);
  });

  it("reads the id back out of the slot it fills", () => {
    for (const id of ["a", "d".repeat(64), DEVICE_ID]) {
      const opened = openHeader(sealHeader({ ...header, senderDeviceId: id }, turn.nextHeaderKey), [
        turn.nextHeaderKey,
      ]);
      expect(opened?.header.senderDeviceId).toBe(id);
    }
  });
});
