/**
 * The private directory's vectors:
 * `tests/vectors/directory.json`, written here and read unchanged by
 * serverless/introvoprf (directory_test.go: the key, the tags, the blind
 * evaluations), serverless/oramahost (directory_test.go: the
 * normalisation, the sizes) and the client's private lookup
 * (private-lookup.test.ts: the record keys, the sealed records, the refusals).
 *
 * The values come from an implementation written here over @noble/curves,
 * @noble/hashes and tweetnacl — independent of the Go server and of the Rust
 * core — held first to RFC 9497 Appendix A.1.2 (tests/vectors/voprf.json), then
 * cross-checked against the Rust core that runs on the phone: the core blinds
 * each name to the same element and FINALIZES the server's evaluation, verifying
 * its DLEQ proof under the directory key, to the same y.
 *
 * The lookup TOKENS that pay for a lookup are POPRF and have their
 * vectors in tests/vectors/poprf.json (intro-token.test.ts); this file is the
 * directory key's alone.
 *
 * Regenerate only when the construction itself changes, deliberately:
 *
 *   WRITE_DIRECTORY_VECTORS=1 cd tests && ./node_modules/.bin/jest specs/directory-vectors --maxWorkers=1
 */
import fs from "node:fs";
import path from "node:path";

import { RistrettoPoint } from "@noble/curves/ed25519";
import { expand_message_xmd } from "@noble/curves/abstract/hash-to-curve";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256, sha512 } from "@noble/hashes/sha2";
import nacl from "tweetnacl";

import * as core from "@/data/crypto/core";
import { canonicalBytes } from "@/data/crypto/v2/canonical";

const lib = require("../../scripts/directory-keys-lib.cjs") as {
  CONTEXT: Uint8Array;
  ORDER: bigint;
  concat: (...parts: Uint8Array[]) => Uint8Array;
  hashToScalar: (msg: Uint8Array, dst: Uint8Array) => bigint;
  deriveKeyPair: (seed: Uint8Array, info: Uint8Array) => { sk: bigint; pk: Uint8Array };
  directorySeed: (pepper: Uint8Array) => Uint8Array;
  directoryKeyPair: (pepper: Uint8Array) => { sk: bigint; pk: Uint8Array };
  parsePepperHex: (text: unknown) => Uint8Array;
  mergePin: (
    file: Record<string, { public_key: string }>,
    namespace: string,
    publicKey: string,
  ) => Record<string, { public_key: string }>;
};

const FILE = path.join(__dirname, "..", "vectors", "directory.json");
const VOPRF = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "vectors", "voprf.json"), "utf8"),
) as Record<string, any>;

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const h = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const { concat } = lib;

// --- RFC 9497 VOPRF, server and client halves, over noble -------------------

const N = lib.ORDER;
const mod = (a: bigint) => ((a % N) + N) % N;
const u16 = (n: number) => new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
const leBytes = (n: bigint) => {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};
const leToBig = (b: Uint8Array) => {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
};
const dst = (label: string) => concat(enc.encode(label), lib.CONTEXT);
const hashToGroup = (x: Uint8Array) =>
  RistrettoPoint.hashToCurve(expand_message_xmd(x, dst("HashToGroup-"), 64, sha512));
const finalizeHash = (x: Uint8Array, element: Uint8Array) =>
  sha512(concat(u16(x.length), x, u16(element.length), element, enc.encode("Finalize")));
/** The server's own evaluation of an unblinded input: y. */
const evaluate = (sk: bigint, x: Uint8Array) =>
  finalizeHash(x, hashToGroup(x).multiply(sk).toBytes());
const blind = (x: Uint8Array, r: bigint) => hashToGroup(x).multiply(r).toBytes();

/** BlindEvaluate of a batch with one DLEQ proof (RFC 9497 §2.2.1, ComputeCompositesFast). */
function blindEvaluateBatch(sk: bigint, pk: Uint8Array, blinded: Uint8Array[], r: bigint) {
  const cs = blinded.map(b => RistrettoPoint.fromBytes(b));
  const ds = cs.map(c => c.multiply(sk));
  const seedDst = dst("Seed-");
  const seed = sha512(concat(u16(pk.length), pk, u16(seedDst.length), seedDst));
  let m = RistrettoPoint.ZERO;
  cs.forEach((c, i) => {
    const ci = c.toBytes();
    const di = ds[i].toBytes();
    const w = lib.hashToScalar(
      concat(
        u16(seed.length),
        seed,
        u16(i),
        u16(ci.length),
        ci,
        u16(di.length),
        di,
        enc.encode("Composite"),
      ),
      dst("HashToScalar-"),
    );
    m = m.add(c.multiply(w));
  });
  const z = m.multiply(sk);
  const t2 = RistrettoPoint.BASE.multiply(r);
  const t3 = m.multiply(r);
  const framed = [RistrettoPoint.fromBytes(pk), m, z, t2, t3].map(e => {
    const b = e.toBytes();
    return concat(u16(b.length), b);
  });
  const c = lib.hashToScalar(concat(...framed, enc.encode("Challenge")), dst("HashToScalar-"));
  const s = mod(r - c * sk);
  return { evaluated: ds.map(d => d.toBytes()), proof: concat(leBytes(c), leBytes(s)) };
}

/** A fixed scalar from a label: the vectors' blinds and proof randomness. */
const scalarOf = (label: string) => mod(leToBig(sha512(enc.encode(label))));

// --- the directory --------------------------------------

const PEPPER = new Uint8Array(32).fill(0x5a); // oramahost TestPepperHex
const RECORD_BYTES = 2048;
const RECORD_NONCE_BYTES = 24;
const SUITE = 1;

const directoryInput = (form: string, normalized: string) =>
  canonicalBytes(["anchat-directory-v1", form, normalized]);
const directoryTag = (y: Uint8Array) => hex(sha256(canonicalBytes(["anchat-directory-tag-v1", y])));
const recordKey = (y: Uint8Array, form: string) =>
  hkdf(sha256, y, new Uint8Array(0), canonicalBytes(["anchat-intro-record-v2", form]), 32);

interface RecordFields {
  form: string;
  user_id: string;
  intro_door_id: string;
  intro_door_token: string;
  door_expires_min: number;
  published_min: number;
  device_id: string;
}

const signedBytes = (f: RecordFields) =>
  canonicalBytes([
    "anchat-intro-record-sig-v2",
    SUITE,
    f.form,
    f.user_id,
    f.intro_door_id,
    f.intro_door_token,
    f.door_expires_min,
    f.published_min,
    f.device_id,
  ]);

function sealRecord(f: RecordFields, signer: nacl.SignKeyPair, key: Uint8Array, nonce: Uint8Array) {
  const sig = nacl.sign.detached(signedBytes(f), signer.secretKey);
  const plain = canonicalBytes([
    "anchat-intro-record-v2",
    SUITE,
    f.form,
    f.user_id,
    f.intro_door_id,
    f.intro_door_token,
    f.door_expires_min,
    f.published_min,
    f.device_id,
    sig,
  ]);
  const padded = new Uint8Array(RECORD_BYTES - RECORD_NONCE_BYTES - nacl.secretbox.overheadLength);
  new DataView(padded.buffer).setUint32(0, plain.length);
  padded.set(plain, 4);
  const blob = concat(nonce, nacl.secretbox(padded, nonce, key));
  return { sig, plain, blob };
}

function build() {
  const seed = lib.directorySeed(PEPPER);
  const key = lib.directoryKeyPair(PEPPER);

  const names = [
    { form: "username", typed: " @Alice_01 ", normalized: "alice_01" },
    { form: "username", typed: "a", normalized: "a" },
    { form: "code", typed: " 8lrj2s ", normalized: "8LRJ2S" },
    // The same letters in both forms: two inputs, two tags.
    { form: "username", typed: "abc234", normalized: "abc234" },
    { form: "code", typed: "abc234", normalized: "ABC234" },
  ].map(n => {
    const x = directoryInput(n.form, n.normalized);
    const y = evaluate(key.sk, x);
    const r = scalarOf(`directory blind ${n.form} ${n.normalized}`);
    const blinded = blind(x, r);
    const pr = scalarOf(`directory proof ${n.form} ${n.normalized}`);
    const one = blindEvaluateBatch(key.sk, key.pk, [blinded], pr);
    return {
      form: n.form,
      normalized: n.normalized,
      input: hex(x),
      y: hex(y),
      tag: directoryTag(y),
      record_key: hex(recordKey(y, n.form)),
      blind: hex(leBytes(r)),
      blinded: hex(blinded),
      evaluated: hex(one.evaluated[0]),
      proof_random_scalar: hex(leBytes(pr)),
      proof: hex(one.proof),
    };
  });

  // One lookup of a text with both shapes: both forms in one evaluate, one proof.
  const both = names.filter(n => n.normalized.toLowerCase() === "abc234");
  const bothR = scalarOf("directory proof both forms abc234");
  const bothBatch = blindEvaluateBatch(
    key.sk,
    key.pk,
    both.map(n => h(n.blinded)),
    bothR,
  );

  // Sealed intro records, signed by a device of the account.
  const device = nacl.sign.keyPair.fromSeed(sha256(enc.encode("directory vector device ios-a")));
  const other = nacl.sign.keyPair.fromSeed(sha256(enc.encode("directory vector device other")));
  const fields = (form: string): RecordFields => ({
    form,
    user_id: "6f1c2d3e-4b5a-4c6d-8e7f-901a2b3c4d5e",
    intro_door_id: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    intro_door_token: "orama-capability-v1.intro-door-example-token",
    door_expires_min: 29_906_000,
    published_min: 29_901_680,
    device_id: "ios-a",
  });
  const records = names
    .filter(n => n.normalized === "alice_01" || n.normalized === "8LRJ2S")
    .map(n => {
      const f = fields(n.form);
      const nonce = sha256(enc.encode(`record nonce ${n.form}`)).slice(0, RECORD_NONCE_BYTES);
      const sealed = sealRecord(f, device, h(n.record_key), nonce);
      return {
        ...f,
        suite: SUITE,
        record_key: n.record_key,
        device_ed25519_pub: hex(device.publicKey),
        signed: hex(signedBytes(f)),
        sig: hex(sealed.sig),
        plain: hex(sealed.plain),
        nonce: hex(nonce),
        blob: b64(sealed.blob),
      };
    });

  const alice = names[0];
  const code = names[2];
  const aliceFields = fields("username");
  const nonce = sha256(enc.encode("record nonce refusals")).slice(0, RECORD_NONCE_BYTES);
  const flipped = sealRecord(aliceFields, device, h(alice.record_key), nonce).blob;
  flipped[100] ^= 1;
  const refusals = [
    {
      name: "the username record opened with the code's record key",
      blob: records[0].blob,
      record_key: code.record_key,
      device_ed25519_pub: hex(device.publicKey),
      expect: "INTRO_RECORD_ABSENT",
    },
    {
      name: "random bytes (a find that matched nothing)",
      blob: b64(randomish(RECORD_BYTES)),
      record_key: alice.record_key,
      device_ed25519_pub: hex(device.publicKey),
      expect: "INTRO_RECORD_ABSENT",
    },
    {
      name: "one ciphertext byte flipped",
      blob: b64(flipped),
      record_key: alice.record_key,
      device_ed25519_pub: hex(device.publicKey),
      expect: "INTRO_RECORD_ABSENT",
    },
    {
      name: "signed by a key that is not the named device's",
      blob: b64(sealRecord(aliceFields, other, h(alice.record_key), nonce).blob),
      record_key: alice.record_key,
      device_ed25519_pub: hex(device.publicKey),
      expect: "INTRO_RECORD_UNSIGNED",
    },
  ];

  return {
    description:
      "The private directory: the directory key from USERNAME_PEPPER, the tag of a name, " +
      "the blind evaluations under the directory key (RFC 9497 VOPRF, ristretto255-SHA512), the record " +
      "keys and the sealed intro records (the lookup tokens are POPRF, tests/vectors/poprf.json). Written by tests/specs/directory-vectors.test.ts from an implementation over " +
      "@noble/curves, @noble/hashes and tweetnacl, held to RFC 9497 Appendix A.1.2 and finalized by the Rust core. Bytes " +
      "are lowercase hex unless named base64; scalars are little-endian. Read by serverless/introvoprf, serverless/oramahost " +
      "and the client's private lookup.",
    constants: {
      directory_seed_info: "anchat-directory-seed-v1",
      directory_key_info: "anchat-directory-key-v1",
      directory_input_label: "anchat-directory-v1",
      directory_tag_label: "anchat-directory-tag-v1",
      record_label: "anchat-intro-record-v2",
      record_sig_label: "anchat-intro-record-sig-v2",
      forms: ["username", "code"],
      pepper_bytes: 32,
      record_bytes: RECORD_BYTES,
      record_nonce_bytes: RECORD_NONCE_BYTES,
      suite: SUITE,
    },
    key: { pepper: hex(PEPPER), seed: hex(seed), sk: hex(leBytes(key.sk)), pk: hex(key.pk) },
    normalization: {
      usernames: [
        { typed: "Alice_01", normalized: "alice_01" },
        { typed: "a", normalized: "a" },
        { typed: "ZED", normalized: "zed" },
        { typed: "x_9", normalized: "x_9" },
      ],
      invalid_usernames: ["", "1abc", "_abc", "ab cd", "a-b", "élan", "a".repeat(33), " alice"],
      codes: [
        { typed: " 8lrj2s ", normalized: "8LRJ2S" },
        { typed: "ABC234", normalized: "ABC234" },
      ],
      invalid_codes: ["ABCDE0", "ABCDEI", "ABC23", "ABC2345", "@2bcdef", ""],
    },
    names,
    both_forms: {
      normalized: "abc234",
      forms: both.map(n => n.form),
      blinded: both.map(n => n.blinded),
      proof_random_scalar: hex(leBytes(bothR)),
      evaluated: bothBatch.evaluated.map(hex),
      proof: hex(bothBatch.proof),
    },
    records,
    refusals,
  };
}

/** Deterministic bytes standing in for a find's noise (SHA-512 in counter mode). */
function randomish(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0, block = 0; i < n; block++) {
    const b = sha512(enc.encode(`find noise ${block}`));
    out.set(b.slice(0, Math.min(64, n - i)), i);
    i += 64;
  }
  return out;
}

beforeAll(() => core.rngHealthCheck());

describe("the noble implementation, before it writes anything", () => {
  it("passes RFC 9497 Appendix A.1.2 verbatim: key, blinds, evaluations, proofs, outputs", () => {
    // MUTATION: a drift in hash-to-group, the composites, the challenge or the proof's scalar order.
    const rfc = VOPRF.rfc9497;
    const k = lib.deriveKeyPair(h(rfc.seed), h(rfc.key_info));
    expect(hex(leBytes(k.sk))).toBe(rfc.sk);
    expect(hex(k.pk)).toBe(rfc.pk);
    for (const v of rfc.vectors) {
      const blinded = v.inputs.map((x: string, i: number) => blind(h(x), leToBig(h(v.blinds[i]))));
      expect(blinded.map(hex)).toEqual(v.blinded);
      const out = blindEvaluateBatch(k.sk, k.pk, blinded, leToBig(h(v.proof_random_scalar)));
      expect(out.evaluated.map(hex)).toEqual(v.evaluated);
      expect(hex(out.proof)).toBe(v.proof);
      expect(v.inputs.map((x: string) => hex(evaluate(k.sk, h(x))))).toEqual(v.outputs);
    }
  });
});

describe("tests/vectors/directory.json", () => {
  const built = build();
  const serialized = JSON.stringify(built, null, 2) + "\n";
  if (process.env.WRITE_DIRECTORY_VECTORS === "1") fs.writeFileSync(FILE, serialized);

  it("is exactly what the construction produces", () => {
    expect(fs.readFileSync(FILE, "utf8")).toBe(serialized);
  });

  it("the Rust core blinds every name to the vectors' element and finalizes the server's answer to y", () => {
    // MUTATION: an evaluation under another key, or a proof over other composites —
    // the phone refuses it (CryptoProofError) or derives another tag.
    for (const n of built.names) {
      const state = core.voprfBlindDerand(h(n.input), h(n.blind));
      expect(hex(state.blindedElement)).toBe(n.blinded);
      const [y] = core.voprfFinalizeBatch(
        h(built.key.pk),
        [h(n.input)],
        [state.blind],
        [state.blindedElement],
        [h(n.evaluated)],
        h(n.proof),
      );
      expect(hex(y)).toBe(n.y);
    }
    const both = built.names.filter(n => n.normalized.toLowerCase() === "abc234");
    const ys = core.voprfFinalizeBatch(
      h(built.key.pk),
      both.map(n => h(n.input)),
      both.map(n => h(n.blind)),
      built.both_forms.blinded.map(h),
      built.both_forms.evaluated.map(h),
      h(built.both_forms.proof),
    );
    expect(ys.map(hex)).toEqual(both.map(n => n.y));
  });

  it("the Rust core refuses the directory's proof under another key", () => {
    // MUTATION: a client that checks the proof against the key the answer brings
    // instead of the pinned one is open to a key per searcher.
    const n = built.names[0];
    const state = core.voprfBlindDerand(h(n.input), h(n.blind));
    const otherKey = lib.deriveKeyPair(h(VOPRF.rfc9497.seed), enc.encode("another key")).pk;
    expect(() =>
      core.voprfFinalizeBatch(
        otherKey,
        [h(n.input)],
        [state.blind],
        [state.blindedElement],
        [h(n.evaluated)],
        h(n.proof),
      ),
    ).toThrow(core.CryptoProofError);
  });

  it("gives every name its own tag (a username and a pair code of the same letters too), 64 lowercase hex", () => {
    const tags = built.names.map(n => n.tag);
    expect(new Set(tags).size).toBe(tags.length);
    for (const n of built.names) expect(n.tag).toMatch(/^[0-9a-f]{64}$/);
  });

  it("seals every record to exactly 2048 bytes that open under its record key and verify under the device", () => {
    for (const r of built.records) {
      const blob = new Uint8Array(Buffer.from(r.blob, "base64"));
      expect(blob.length).toBe(RECORD_BYTES);
      const padded = nacl.secretbox.open(blob.slice(24), blob.slice(0, 24), h(r.record_key));
      expect(padded).not.toBeNull();
      const len = new DataView(padded!.buffer, padded!.byteOffset).getUint32(0);
      expect(hex(padded!.slice(4, 4 + len))).toBe(r.plain);
      expect(padded!.slice(4 + len).every(b => b === 0)).toBe(true);
      expect(nacl.sign.detached.verify(h(r.signed), h(r.sig), h(r.device_ed25519_pub))).toBe(true);
    }
  });

  it("each refusal does not open, or opens to a signature the device did not make", () => {
    for (const r of built.refusals) {
      const blob = new Uint8Array(Buffer.from(r.blob, "base64"));
      expect(blob.length).toBe(RECORD_BYTES);
      const padded = nacl.secretbox.open(blob.slice(24), blob.slice(0, 24), h(r.record_key));
      if (r.expect === "INTRO_RECORD_ABSENT") {
        expect(padded).toBeNull();
        continue;
      }
      expect(padded).not.toBeNull();
      const len = new DataView(padded!.buffer, padded!.byteOffset).getUint32(0);
      const fields = parsePlain(padded!.slice(4, 4 + len));
      const signed = canonicalBytes(["anchat-intro-record-sig-v2", ...fields.slice(1, 9)]);
      expect(nacl.sign.detached.verify(signed, fields[9], h(r.device_ed25519_pub))).toBe(false);
    }
  });
});

/** The frames of a canonicalBytes string. */
function parsePlain(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let o = 0;
  while (o < b.length) {
    const len = new DataView(b.buffer, b.byteOffset + o).getUint32(0);
    out.push(b.slice(o + 4, o + 4 + len));
    o += 4 + len;
  }
  return out;
}

describe("scripts/directory-keys-lib.cjs", () => {
  it("derives the directory key the vectors pin", () => {
    const v = JSON.parse(fs.readFileSync(FILE, "utf8"));
    expect(hex(lib.directorySeed(h(v.key.pepper)))).toBe(v.key.seed);
    expect(hex(lib.directoryKeyPair(h(v.key.pepper)).pk)).toBe(v.key.pk);
  });

  it("reads the pepper as 64 hex characters and never echoes another value", () => {
    expect(lib.parsePepperHex("5a".repeat(32))).toEqual(PEPPER);
    for (const bad of [undefined, "", "5a".repeat(31), "zz".repeat(32)]) {
      // MUTATION: a message that quotes the value puts the secret in a terminal log.
      expect(() => lib.parsePepperHex(bad)).toThrow(/64 hex characters \(its value is not shown\)/);
    }
    expect(() => lib.directorySeed(new Uint8Array(31))).toThrow();
  });

  it("pins a namespace once, and refuses a different key for it", () => {
    const other = { "testnet/example-ns": { public_key: "o" } };
    const file = lib.mergePin(other, "devnet/example-ns", "k1");
    expect(file).toEqual({ ...other, "devnet/example-ns": { public_key: "k1" } });
    expect(lib.mergePin(file, "devnet/example-ns", "k1")).toEqual(file);
    // MUTATION: an overwrite — a changed pepper silently orphans every stored tag.
    expect(() => lib.mergePin(file, "devnet/example-ns", "k2")).toThrow(
      /pinned to another directory key/,
    );
    // MUTATION: a bare name accepted — devnet's and testnet's example-ns would share a pin.
    expect(() => lib.mergePin(file, "example-ns", "k1")).toThrow(/<network>\/<namespace>/);
  });

  it("the overlay's pin file has the shape the script writes (the example overlay)", () => {
    const pins = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "..", "fixtures", "config", "keys", "directoryKeys.json"),
        "utf8",
      ),
    ) as Record<string, { public_key: string }>;
    for (const [ns, pin] of Object.entries(pins)) {
      expect(ns).toMatch(/^(devnet|testnet)\/[a-z0-9][a-z0-9-]{0,62}$/);
      expect(Object.keys(pin)).toEqual(["public_key"]);
      expect(Buffer.from(pin.public_key, "base64")).toHaveLength(32);
    }
  });
});
