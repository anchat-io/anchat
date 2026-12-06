/**
 * A stored sender chain comes back exactly as it went — including the keys it
 * walked past.
 *
 * A field the reader drops is a chain that looks fine and then cannot open the
 * message whose key it silently lost; that is why the reader is strict. And a
 * row written before the field existed must still load — as what it was, a
 * chain that kept nothing — or every group key on an updated phone would be
 * discarded and never re-sent.
 */
import { parseSenderKey, serializeSenderKey } from "@/data/crypto/v2/senderKeyWire";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import type { OwnSenderKey, PeerSenderKey } from "@/data/crypto/v2/senderKey";

const peer: PeerSenderKey = {
  groupId: "g-1",
  senderUserId: "u-1",
  senderDeviceId: "ios-1",
  epoch: 3,
  chainKey: new Uint8Array(32).fill(1),
  signingPublicKey: new Uint8Array(32).fill(2),
  messageNumber: 9,
  skipped: [
    { messageNumber: 4, messageKey: new Uint8Array(32).fill(4), storedAtMs: 1000 },
    { messageNumber: 7, messageKey: new Uint8Array(32).fill(7), storedAtMs: 2000 },
  ],
};

describe("sender key wire", () => {
  it("round-trips a peer chain with the keys it kept", () => {
    const back = parseSenderKey(serializeSenderKey({ role: "peer", key: peer }));
    if (back.role !== "peer") throw new Error("role lost");
    expect(back.key.messageNumber).toBe(9);
    expect(back.key.skipped.map(k => [k.messageNumber, toHex(k.messageKey), k.storedAtMs])).toEqual(
      peer.skipped.map(k => [k.messageNumber, toHex(k.messageKey), k.storedAtMs]),
    );
  });

  it("reads a version-1 row as a chain that kept nothing", () => {
    const v1 = JSON.stringify({
      version: 1,
      role: "peer",
      group_id: "g-1",
      sender_user_id: "u-1",
      sender_device_id: "ios-1",
      epoch: 3,
      chain_key: toBase64(new Uint8Array(32).fill(1)),
      message_number: 9,
      signing_public_key: toBase64(new Uint8Array(32).fill(2)),
    });
    const back = parseSenderKey(v1);
    if (back.role !== "peer") throw new Error("role lost");
    expect(back.key.skipped).toEqual([]);
  });

  it("refuses a peer row whose kept keys are missing", () => {
    const blob = JSON.parse(serializeSenderKey({ role: "peer", key: peer }));
    delete blob.skipped;
    expect(() => parseSenderKey(JSON.stringify(blob))).toThrow(/skipped must be an array/);
  });

  it("refuses an unknown version", () => {
    const blob = JSON.parse(serializeSenderKey({ role: "peer", key: peer }));
    blob.version = 4;
    expect(() => parseSenderKey(JSON.stringify(blob))).toThrow(/unsupported/);
  });

  // Our own chain carries the server time it was minted at.
  describe("an own chain's mint time", () => {
    const own: OwnSenderKey = {
      groupId: "g-1",
      senderUserId: "u-1",
      senderDeviceId: "ios-1",
      epoch: 3,
      chainKey: new Uint8Array(32).fill(1),
      signingSeed: new Uint8Array(32).fill(2),
      messageNumber: 998,
      groupStateHash: new Uint8Array(32).fill(3),
      mintedAtMs: 1_790_000_000_123,
    };

    it("round-trips the mint time and the count of messages sealed (a restart loses neither)", () => {
      const back = parseSenderKey(serializeSenderKey({ role: "own", key: own }));
      if (back.role !== "own") throw new Error("role lost");
      expect(back.key.mintedAtMs).toBe(1_790_000_000_123);
      expect(back.key.messageNumber).toBe(998);
    });

    it("reads a row written before 4.2 as a key whose age is NOT known, never time zero", () => {
      const blob = JSON.parse(serializeSenderKey({ role: "own", key: own }));
      blob.version = 2;
      delete blob.minted_at_ms;
      const back = parseSenderKey(JSON.stringify(blob));
      if (back.role !== "own") throw new Error("role lost");
      // MUTATION: `?? 0` here reads every old key as 56 years old (or, with a
      // clock-relative default, as brand new): both are guesses.
      expect(back.key.mintedAtMs).toBeNull();
    });

    it("refuses a current-version own row whose mint time is missing", () => {
      const blob = JSON.parse(serializeSenderKey({ role: "own", key: own }));
      delete blob.minted_at_ms;
      expect(() => parseSenderKey(JSON.stringify(blob))).toThrow(/minted_at_ms/);
    });

    it("refuses to write an own chain whose age is unknown", () => {
      expect(() => serializeSenderKey({ role: "own", key: { ...own, mintedAtMs: null } })).toThrow(
        /without a mint time/,
      );
    });
  });
});
