/**
 * The ring seal `r`, held to vectors computed with Node's own ChaCha20-Poly1305 and a
 * framing written from the spec (`tests/vectors/ring-seal.json`, `tests/scripts/ring-vectors.mjs`).
 * The AEAD is the phone's (`anchat-notify`, stubbed here by Node's); @noble/ciphers opens every vector
 * too, a third implementation.
 *
 * MUTATIONS (each fails the named case):
 *   - a field dropped or reordered in the plaintext           → "seals every vector byte for byte"
 *   - the mailbox left out of the AAD                         → "refuses every refusal by its name"
 *   - the padding not checked                                 → "refuses every refusal by its name"
 *   - any key's ring accepted as any caller                   → "refuses every refusal by its name"
 *   - the locked UUID's label, bits or input changed          → "names a ring before the first unlock, and hashes it"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

import type { RingKeyEntry } from "@/data/crypto/v2/ringKey";
import {
  RING_SEALED_BYTES,
  RING_WIRE_CHARS,
  RingSealError,
  lockedRingCallUuid,
  nativeRingAead,
  openRing,
  ringAad,
  ringFromWire,
  ringHash,
  ringPlaintext,
  ringToWire,
  sealRing,
  type RingFields,
} from "@/data/crypto/v2/ringSeal";

interface VectorFields {
  phase: "start" | "end";
  caller_user_id: string;
  caller_device_id: string;
  call_id: string;
  media: "AUDIO" | "VIDEO";
  started_at_ms: number;
  ring_deposit_id: string;
  call_kind: "p2p" | "mesh";
  ring_id: string;
  party_user_ids: string[];
}
interface Case {
  name: string;
  key_peer: string;
  key_b64: string;
  mailbox_id: string;
  nonce_hex: string;
  fields: VectorFields;
  plain_hex: string;
  r_b64: string;
  r_hash: string;
  locked_uuid: string;
}
const vectors = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "ring-seal.json"), "utf8"),
) as {
  cases: Case[];
  refusals: { name: string; why: string; mailbox_id: string; keys: string[]; r_b64: string }[];
};
const keyVectors = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "ring-key.json"), "utf8"),
) as { cases: { peer_user_id: string; generation: number; key_b64: string }[] };
const entryOf = (peer: string): RingKeyEntry => {
  const k = keyVectors.cases.find(c => c.peer_user_id === peer)!;
  return { peer_user_id: k.peer_user_id, key: k.key_b64, generation: k.generation };
};
const fieldsOf = (f: VectorFields): RingFields => ({
  phase: f.phase,
  callerUserId: f.caller_user_id,
  callerDeviceId: f.caller_device_id,
  callId: f.call_id,
  media: f.media,
  startedAtMs: f.started_at_ms,
  ringDepositId: f.ring_deposit_id,
  callKind: f.call_kind,
  ringId: f.ring_id,
  partyUserIds: f.party_user_ids,
});
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

describe("the ring seal (vectors)", () => {
  it.each(vectors.cases.map(c => [c.name, c] as const))(
    "seals every vector byte for byte: %s",
    async (_n, c) => {
      const fields = fieldsOf(c.fields);
      expect(Buffer.from(ringPlaintext(fields)).toString("hex")).toBe(c.plain_hex);
      const r = await sealRing({
        aead: nativeRingAead,
        key: c.key_b64,
        mailboxId: c.mailbox_id,
        fields,
        nonce: hex(c.nonce_hex),
      });
      expect(r.length).toBe(RING_SEALED_BYTES);
      expect(ringToWire(r)).toBe(c.r_b64);
      expect(c.r_b64).toHaveLength(RING_WIRE_CHARS);

      const opened = await openRing({
        aead: nativeRingAead,
        keys: [entryOf("dave-00c1"), entryOf(c.key_peer)],
        mailboxId: c.mailbox_id,
        r: ringFromWire(c.r_b64),
      });
      expect(opened).toEqual({
        ...fields,
        keyPeerUserId: c.key_peer,
        keyGeneration: entryOf(c.key_peer).generation,
      });

      // A third implementation opens it to the same plaintext.
      const rb = b64(c.r_b64);
      const plain = chacha20poly1305(
        b64(c.key_b64),
        rb.slice(1, 13),
        ringAad(c.mailbox_id),
      ).decrypt(rb.slice(13));
      expect(Buffer.from(plain).toString("hex")).toBe(c.plain_hex);
    },
  );

  it("refuses every refusal by its name", async () => {
    for (const f of vectors.refusals) {
      const attempt = openRing({
        aead: nativeRingAead,
        keys: f.keys.map(entryOf),
        mailboxId: f.mailbox_id,
        r: b64(f.r_b64),
      });
      if (f.why === "unopened") {
        await expect(attempt).resolves.toBeNull();
      } else {
        await expect(attempt).rejects.toMatchObject({ name: "RingSealError", reason: f.why });
      }
    }
  });

  it("names a ring before the first unlock, and hashes it", () => {
    for (const c of vectors.cases) {
      expect(lockedRingCallUuid(b64(c.r_b64))).toBe(c.locked_uuid);
      expect(c.locked_uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(ringHash(b64(c.r_b64))).toBe(c.r_hash);
    }
  });
});

describe("what is refused at seal", () => {
  const base = fieldsOf(vectors.cases[0]!.fields);
  const seal = (fields: RingFields, mailboxId = vectors.cases[0]!.mailbox_id) =>
    sealRing({ aead: nativeRingAead, key: vectors.cases[0]!.key_b64, mailboxId, fields });

  it("RING_TOO_LARGE past 768 bytes", async () => {
    await expect(seal({ ...base, callerUserId: "x".repeat(700) })).rejects.toMatchObject({
      reason: "RING_TOO_LARGE",
    });
  });

  it("a field the format does not allow", async () => {
    const malformed = { reason: "ring-field-malformed" };
    await expect(seal({ ...base, phase: "ring" as never })).rejects.toMatchObject(malformed);
    await expect(seal({ ...base, media: "audio" as never })).rejects.toMatchObject(malformed);
    await expect(seal({ ...base, ringId: "x" })).rejects.toMatchObject(malformed);
    await expect(seal({ ...base, callKind: "mesh" })).rejects.toMatchObject(malformed);
    await expect(seal({ ...base, ringDepositId: "ABC" })).rejects.toMatchObject(malformed);
    await expect(seal({ ...base, startedAtMs: -1 })).rejects.toMatchObject(malformed);
    await expect(seal(base, "not-a-mailbox")).rejects.toMatchObject(malformed);
    // A 1:1 call's id is the CallKit UUID: lower-case, canonical, never nil.
    for (const callId of [
      "53179d3891f747148242b02ceb97b3e6",
      "53179D38-91F7-4714-8242-B02CEB97B3E6",
      "00000000-0000-0000-0000-000000000000",
    ]) {
      await expect(seal({ ...base, callId })).rejects.toMatchObject(malformed);
    }
  });

  it("anything on the wire but base64 of 797 bytes", () => {
    const r = vectors.cases[0]!.r_b64;
    expect(() => ringFromWire(r.slice(4))).toThrow(RingSealError);
    expect(() => ringFromWire(r.replace(/.$/, "A"))).toThrow(RingSealError);
    expect(() => ringFromWire(`${r.slice(0, 10)}-${r.slice(11)}`)).toThrow(RingSealError);
  });

  it("seals a fresh nonce each time", async () => {
    const [a, b] = await Promise.all([seal(base), seal(base)]);
    expect(Buffer.from(a.slice(1, 13)).equals(Buffer.from(b.slice(1, 13)))).toBe(false);
  });
});
