#!/usr/bin/env node
/**
 * Writes tests/vectors/ring-key.json and tests/vectors/ring-seal.json.
 *
 * Every answer comes from somewhere OTHER than the code under test: node:crypto's HKDF-SHA-256,
 * SHA-256 and ChaCha20-Poly1305 (RFC 8439), and a framing written here from the spec's text.
 * Jest (ring-key.test.ts, ring-seal.test.ts) holds ringKey.ts and ringSeal.ts to them;
 * scripts/ring-vectors-native.mjs embeds case 0 into the Swift and Kotlin self-tests.
 * Deterministic: fixed inputs and nonces.
 *
 *   node tests/scripts/ring-vectors.mjs tests/vectors
 */
import { hkdfSync, createCipheriv, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const out = process.argv[2] ?? new URL("../vectors", import.meta.url).pathname;
const frame = fields =>
  Buffer.concat(
    fields.flatMap(f => {
      const b = Buffer.from(String(f), "utf8");
      const h = Buffer.alloc(4);
      h.writeUInt32BE(b.length);
      return [h, b];
    }),
  );
const hkdf = (ikm, info) => Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), info, 32));
const recordsRoot = Buffer.from([...Array(32).keys()].map(i => i + 0x40));
const ringRoot = hkdf(recordsRoot, Buffer.from("anchat-ring-root-v1"));
const self = "u-bob-0001";
const keyCases = [
  ["alice-7f3a", 1],
  ["carol-19be", 3],
  ["dave-00c1", 0],
  [self, 0],
].map(([peer, generation]) => {
  const info = frame(["anchat-ring-key-v1", peer, generation]);
  return {
    name: peer === self ? "the own key" : `${peer} generation ${generation}`,
    peer_user_id: peer,
    generation,
    info_hex: info.toString("hex"),
    key_b64: hkdf(ringRoot, info).toString("base64"),
  };
});
writeFileSync(
  `${out}/ring-key.json`,
  JSON.stringify(
    {
      _comment:
        'The ring key: R_ring = HKDF-SHA-256(R_rec, salt "", info "anchat-ring-root-v1", 32); K_ring(self→peer) = HKDF-SHA-256(R_ring, salt "", canonicalBytes(["anchat-ring-key-v1", peer_user_id, generation]), 32). Computed with Node\'s crypto (hkdfSync), independently of the app. Never regenerate to make a test pass.',
      records_root_hex: recordsRoot.toString("hex"),
      ring_root_hex: ringRoot.toString("hex"),
      self_user_id: self,
      cases: keyCases,
    },
    null,
    2,
  ) + "\n",
);

const keyOf = peer => keyCases.find(c => c.peer_user_id === peer).key_b64;
const aad = mb => Buffer.concat([Buffer.from("anchat-ring-v1"), Buffer.from(mb, "hex")]);
const seal = (keyB64, nonce, mb, plain) => {
  const c = createCipheriv("chacha20-poly1305", Buffer.from(keyB64, "base64"), nonce, {
    authTagLength: 16,
  });
  c.setAAD(aad(mb), { plaintextLength: plain.length });
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([Buffer.from([1]), nonce, body, c.getAuthTag()]);
};
const plainOf = f => {
  const framed = frame([
    "anchat-ring-v1",
    f.phase,
    f.caller_user_id,
    f.caller_device_id,
    f.call_id,
    f.media,
    f.started_at_ms,
    f.ring_deposit_id,
    f.call_kind,
    f.ring_id,
    f.party_user_ids.join(","),
  ]);
  const p = Buffer.alloc(768);
  framed.copy(p);
  return p;
};
const lockedUuid = r => {
  const b = createHash("sha256")
    .update(Buffer.concat([Buffer.from("anchat-callkit-ring-locked-v1"), r]))
    .digest()
    .subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const MB = "9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90";
const base = {
  phase: "start",
  caller_user_id: "alice-7f3a",
  caller_device_id: "dev-alice-phone",
  call_id: "53179d38-91f7-4714-8242-b02ceb97b3e6",
  media: "VIDEO",
  started_at_ms: 1763390000123,
  ring_deposit_id: "0123456789abcdef0123456789abcdef",
  call_kind: "p2p",
  ring_id: "",
  party_user_ids: [],
};
const cases = [
  {
    name: "a 1:1 video ring",
    key_peer: "alice-7f3a",
    mailbox_id: MB,
    nonce_hex: "000102030405060708090a0b",
    fields: base,
  },
  {
    name: "its end",
    key_peer: "alice-7f3a",
    mailbox_id: MB,
    nonce_hex: "0c0d0e0f1011121314151617",
    fields: { ...base, phase: "end", media: "AUDIO" },
  },
  {
    name: "a group ring naming two parties",
    key_peer: "carol-19be",
    mailbox_id: "0b9e8d7c6b5a4f3e8d2c1b0a9f8e7d6c",
    nonce_hex: "a0a1a2a3a4a5a6a7a8a9aaab",
    fields: {
      ...base,
      caller_user_id: "carol-19be",
      caller_device_id: "dev-carol-1",
      call_kind: "mesh",
      ring_id: "2026-11-17T14:03:21.517Z",
      party_user_ids: ["alice-7f3a", "dave-00c1"],
      ring_deposit_id: "fedcba9876543210fedcba9876543210",
    },
  },
  {
    name: "the own key: an end between the account's devices",
    key_peer: self,
    mailbox_id: MB,
    nonce_hex: "ffeeddccbbaa998877665544",
    fields: { ...base, phase: "end", caller_user_id: self, caller_device_id: "dev-bob-ipad" },
  },
].map(c => {
  const plain = plainOf(c.fields);
  const r = seal(keyOf(c.key_peer), Buffer.from(c.nonce_hex, "hex"), c.mailbox_id, plain);
  return {
    ...c,
    key_b64: keyOf(c.key_peer),
    plain_hex: plain.toString("hex"),
    r_b64: r.toString("base64"),
    r_hash: createHash("sha256").update(r).digest("hex"),
    locked_uuid: lockedUuid(r),
  };
});
const r0 = Buffer.from(cases[0].r_b64, "base64");
const badPad = plainOf(base);
badPad[767] = 1;
const mismatch = plainOf({ ...base, caller_user_id: "carol-19be" });
const refusals = [
  {
    name: "another device's mailbox",
    why: "unopened",
    mailbox_id: "0b9e8d7c6b5a4f3e8d2c1b0a9f8e7d6c",
    keys: ["alice-7f3a"],
    r_b64: cases[0].r_b64,
  },
  {
    name: "no key of the account opens it",
    why: "unopened",
    mailbox_id: MB,
    keys: ["carol-19be", "dave-00c1"],
    r_b64: cases[0].r_b64,
  },
  {
    name: "a non-zero padding byte",
    why: "ring-plain-malformed",
    mailbox_id: MB,
    keys: ["alice-7f3a"],
    r_b64: seal(
      keyOf("alice-7f3a"),
      Buffer.from("000102030405060708090a0b", "hex"),
      MB,
      badPad,
    ).toString("base64"),
  },
  {
    name: "version 2",
    why: "ring-bad-envelope",
    mailbox_id: MB,
    keys: ["alice-7f3a"],
    r_b64: Buffer.concat([Buffer.from([2]), r0.subarray(1)]).toString("base64"),
  },
  {
    name: "a caller the opening key was not made for",
    why: "ring-caller-mismatch",
    mailbox_id: MB,
    keys: ["alice-7f3a"],
    r_b64: seal(
      keyOf("alice-7f3a"),
      Buffer.from("000102030405060708090a0b", "hex"),
      MB,
      mismatch,
    ).toString("base64"),
  },
  {
    name: "a flipped ciphertext byte",
    why: "unopened",
    mailbox_id: MB,
    keys: ["alice-7f3a"],
    r_b64: (() => {
      const x = Buffer.from(r0);
      x[100] ^= 1;
      return x.toString("base64");
    })(),
  },
  // A 1:1 call's id is the CallKit UUID the phone reports the call under: anything but a
  // canonical lower-case UUID (and never the nil UUID) is refused — PushKit
  // hands it to CallKit as it is, and a UUID iOS cannot read can stop VoIP pushes for good.
  ...[
    ["a 1:1 call id that is no UUID", "53179d3891f747148242b02ceb97b3e6"],
    ["a 1:1 call id in upper case", "53179D38-91F7-4714-8242-B02CEB97B3E6"],
    ["the nil UUID as a 1:1 call id", "00000000-0000-0000-0000-000000000000"],
  ].map(([name, callId]) => ({
    name,
    why: "ring-plain-malformed",
    mailbox_id: MB,
    keys: ["alice-7f3a"],
    r_b64: seal(
      keyOf("alice-7f3a"),
      Buffer.from("000102030405060708090a0b", "hex"),
      MB,
      plainOf({ ...base, call_id: callId }),
    ).toString("base64"),
  })),
];
writeFileSync(
  `${out}/ring-seal.json`,
  JSON.stringify(
    {
      _comment:
        'The ring seal: r = 0x01 ‖ nonce(12) ‖ ChaCha20-Poly1305(K_ring, nonce, aad = "anchat-ring-v1" ‖ hex-decoded mailbox_id, plain(768) = canonicalBytes(["anchat-ring-v1", phase, caller_user_id, caller_device_id, call_id, media, started_at_ms, ring_deposit_id, call_kind, ring_id, party_user_ids joined by \',\'] ‖ zeros)). r_hash = hex SHA-256(r); locked_uuid = v8 UUID of SHA-256("anchat-callkit-ring-locked-v1" ‖ r)[0..16]. Keys are tests/vectors/ring-key.json\'s. Computed with Node\'s crypto and its own framing, independently of the app; case 0 is embedded in RingSealSelfTest.swift / .kt by scripts/ring-vectors-native.mjs. Never regenerate to make a test pass.',
      cases,
      refusals,
    },
    null,
    2,
  ) + "\n",
);
console.log("ok");
