/**
 * The native crypto core against its vectors.
 *
 * `anchat-crypto-core` is mapped, under Jest, to the SAME Rust crate the phone
 * runs, built as a Node addon (tests/jest.config.cjs). `cargo test` runs the
 * same files against the crate directly (native/crypto-core/tests/vectors.rs), so
 * a vector is checked twice, through both doors.
 *
 * `tests/vectors/crypto-core.json` holds answers made by something OTHER than the
 * crate: the RFCs, NIST ACVP, tweetnacl, @noble, OpenSSL (tests/scripts/crypto-core-vectors.mjs).
 * The Ed25519 strict set is the roster chain's own (`roster-chain.json`), the
 * file the Go side is pinned to, so the accept/refuse set is one set.
 *
 * Then DIFFERENTIAL cases against what the app ran before the core: for fresh
 * inputs, the core and tweetnacl/@noble must agree byte for byte. Those libraries
 * stay in the tree until the remaining call sites move to the core; the
 * day they leave, so do those cases and the vectors carry the contract alone.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hkdf as nobleHkdf } from "@noble/hashes/hkdf";
import { hmac as nobleHmac } from "@noble/hashes/hmac";
import { sha256 as nobleSha256 } from "@noble/hashes/sha256";
import { sha512 as nobleSha512 } from "@noble/hashes/sha512";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import nacl from "tweetnacl";

import * as core from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { CURRENT_SUITE, MissingSuiteError, SuiteMismatchError } from "@/data/crypto/v2/cipherSuite";
import { openArchiveKeyBytes, sealArchiveKeyBytes } from "@/data/crypto/v2/secretStore";
import { WIRE_AEAD_OVERHEAD_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

const vectors = JSON.parse(
  readFileSync(resolve(__dirname, "../vectors/crypto-core.json"), "utf8"),
) as Record<string, any>;
const roster = JSON.parse(
  readFileSync(resolve(__dirname, "../vectors/roster-chain.json"), "utf8"),
) as {
  ed25519: Array<{
    name: string;
    public_key: string;
    message: string;
    signature: string;
    valid: boolean;
  }>;
};

/** One row of a vector file: the keys are the file's, read by name. */
type Case = Record<string, any>;
const rows = (x: unknown): Case[] => x as Case[];

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

/** Deterministic bytes for a label: a failing case names its input and replays. */
function det(label: string, n: number): Uint8Array {
  const out: Buffer[] = [];
  let block = createHash("sha256").update(label).digest();
  while (out.length * 32 < n) {
    out.push(block);
    block = createHash("sha256").update(block).digest();
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, n));
}

// secretStore (used below as the reference) asks the app-level gate as well.
beforeAll(() => runRngHealthCheck());

describe("X25519", () => {
  it.each(rows(vectors.x25519))("$name", (v: Case) => {
    expect(hex(core.x25519SharedSecret(unhex(v.secret), unhex(v.public)))).toBe(v.shared);
    expect(hex(core.x25519PublicKey(unhex(v.secret)))).toBe(v.derived_public);
  });

  it("agrees with tweetnacl for fresh keys", () => {
    for (let i = 0; i < 25; i++) {
      const a = det(`x-a-${i}`, 32);
      const b = nacl.scalarMult.base(det(`x-b-${i}`, 32));
      expect(hex(core.x25519SharedSecret(a, b))).toBe(hex(nacl.scalarMult(a, b)));
      expect(hex(core.x25519PublicKey(a))).toBe(hex(nacl.scalarMult.base(a)));
    }
  });

  it("generates distinct pairs that agree", () => {
    const a = core.x25519Generate();
    const b = core.x25519Generate();
    expect(hex(a.secret)).not.toBe(hex(b.secret));
    expect(hex(core.x25519SharedSecret(a.secret, b.public))).toBe(
      hex(core.x25519SharedSecret(b.secret, a.public)),
    );
  });

  it("refuses a key of the wrong length by name", () => {
    expect(() => core.x25519PublicKey(new Uint8Array(31))).toThrow(core.CryptoCoreError);
    expect(() => core.x25519PublicKey(new Uint8Array(31))).toThrow(
      /x25519 secret must be 32 bytes, got 31/,
    );
  });
});

describe("Ed25519", () => {
  it.each(rows(vectors.ed25519))("$name", (v: Case) => {
    expect(hex(core.ed25519PublicKey(unhex(v.seed)))).toBe(v.public);
    const sig = core.ed25519Sign(unhex(v.seed), unhex(v.message));
    expect(hex(sig)).toBe(v.signature);
    expect(core.ed25519VerifyStrict(sig, unhex(v.message), unhex(v.public))).toBe(true);
  });

  it("signs the same bytes as tweetnacl", () => {
    for (let i = 0; i < 25; i++) {
      const seed = det(`ed-${i}`, 32);
      const message = det(`ed-m-${i}`, i * 13);
      const kp = nacl.sign.keyPair.fromSeed(seed);
      expect(hex(core.ed25519PublicKey(seed))).toBe(hex(kp.publicKey));
      expect(hex(core.ed25519Sign(seed, message))).toBe(
        hex(nacl.sign.detached(message, kp.secretKey)),
      );
    }
  });

  // The roster chain's accept/refuse set: a second valid encoding of a
  // signature would be a fork that is not one, so these answers are load-bearing.
  it.each(roster.ed25519)("strict, as the roster chain pins it: $name", c => {
    expect(
      core.ed25519VerifyStrict(
        fromBase64(c.signature),
        fromBase64(c.message),
        fromBase64(c.public_key),
      ),
    ).toBe(c.valid);
  });

  it("answers false, not a throw, for malformed input", () => {
    expect(
      core.ed25519VerifyStrict(new Uint8Array(63), new Uint8Array(0), new Uint8Array(32)),
    ).toBe(false);
    expect(
      core.ed25519VerifyStrict(new Uint8Array(64), new Uint8Array(0), new Uint8Array(31)),
    ).toBe(false);
    expect(
      core.ed25519VerifyStrict(
        new Uint8Array(64).fill(0xff),
        new Uint8Array(0),
        new Uint8Array(32).fill(0xff),
      ),
    ).toBe(false);
  });
});

describe("ML-KEM-768", () => {
  const m = vectors.mlkem768;

  it.each(rows(m.acvp_keygen))("FIPS 203 keyGen: $name", (t: Case) => {
    const kp = core.mlkem768Keygen(unhex(t.seed));
    expect(hex(kp.publicKey)).toBe(t.ek);
    expect(hex(kp.secretKey)).toBe(t.dk);
    expect(hex(core.mlkem768PublicKeyFromSeed(unhex(t.seed)))).toBe(t.ek);
  });

  it.each(rows(m.acvp_encapsulation))("FIPS 203 encapsulation: $name", (t: Case) => {
    const e = core.mlkem768EncapsulateDerand(unhex(t.ek), unhex(t.m));
    expect(hex(e.cipherText)).toBe(t.c);
    expect(hex(e.sharedSecret)).toBe(t.k);
  });

  it.each(rows(m.acvp_decapsulation))("FIPS 203 decapsulation: $name", (t: Case) => {
    expect(hex(core.mlkem768Decapsulate(unhex(t.c), unhex(t.dk)))).toBe(t.k);
  });

  it.each(rows(m.noble_keygen))("today's @noble keygen, byte for byte: $name", (t: Case) => {
    const kp = core.mlkem768Keygen(unhex(t.seed));
    expect(hex(createHash("sha256").update(kp.publicKey).digest())).toBe(t.public_key_sha256);
    expect(hex(createHash("sha256").update(kp.secretKey).digest())).toBe(t.secret_key_sha256);
    const e = core.mlkem768EncapsulateDerand(kp.publicKey, unhex(t.m));
    expect(hex(createHash("sha256").update(e.cipherText).digest())).toBe(t.ciphertext_sha256);
    expect(hex(e.sharedSecret)).toBe(t.shared_secret);
    expect(hex(core.mlkem768DecapsulateWithSeed(e.cipherText, unhex(t.seed)))).toBe(
      t.shared_secret,
    );
  });

  it("equals @noble/post-quantum for fresh seeds, and each opens the other's ciphertext", () => {
    for (let i = 0; i < 12; i++) {
      const seed = det(`kem-${i}`, 64);
      const ours = core.mlkem768Keygen(seed);
      const theirs = ml_kem768.keygen(seed);
      expect(hex(ours.publicKey)).toBe(hex(theirs.publicKey));
      expect(hex(ours.secretKey)).toBe(hex(theirs.secretKey));
      // Fresh randomness on our side, noble decapsulates.
      const e = core.mlkem768Encapsulate(theirs.publicKey);
      expect(hex(ml_kem768.decapsulate(e.cipherText, theirs.secretKey))).toBe(hex(e.sharedSecret));
      // Noble encapsulates, we decapsulate (with the seed, expanded key stays native).
      const n = ml_kem768.encapsulate(theirs.publicKey);
      expect(hex(core.mlkem768DecapsulateWithSeed(n.cipherText, seed))).toBe(hex(n.sharedSecret));
    }
  });

  it("refuses a public key that fails the FIPS 203 modulus check", () => {
    const pk = core.mlkem768Keygen(det("kem-bad", 64)).publicKey.slice();
    pk[0] = 0xff;
    pk[1] = 0xff;
    expect(() => core.mlkem768Encapsulate(pk)).toThrow(/modulus check/);
  });

  it("implicit rejection: a forged ciphertext yields a secret, not an error", () => {
    const kp = core.mlkem768Keygen(det("kem-forge", 64));
    const e = core.mlkem768Encapsulate(kp.publicKey);
    const forged = e.cipherText.slice();
    forged[0] ^= 1;
    const k = core.mlkem768Decapsulate(forged, kp.secretKey);
    expect(k).toHaveLength(32);
    expect(hex(k)).not.toBe(hex(e.sharedSecret));
  });
});

describe("secretbox", () => {
  it.each(rows(vectors.secretbox))("tweetnacl's box: $name", (v: Case) => {
    const box = core.secretboxSeal(unhex(v.key), unhex(v.nonce), unhex(v.message));
    expect(hex(box)).toBe(v.box);
    expect(hex(core.secretboxOpen(unhex(v.key), unhex(v.nonce), box))).toBe(v.message);
  });

  it("opens what tweetnacl sealed and the reverse, for fresh inputs", () => {
    for (let i = 0; i < 25; i++) {
      const key = det(`sb-k-${i}`, 32);
      const nonce = det(`sb-n-${i}`, 24);
      const msg = det(`sb-m-${i}`, i * 7);
      expect(hex(core.secretboxSeal(key, nonce, msg))).toBe(hex(nacl.secretbox(msg, nonce, key)));
      expect(hex(core.secretboxOpen(key, nonce, nacl.secretbox(msg, nonce, key)))).toBe(hex(msg));
    }
  });

  it("a flipped bit is an authentication failure, a short box is a length error", () => {
    const v = vectors.secretbox[1];
    const box = unhex(v.box);
    box[box.length - 1] ^= 1;
    expect(() => core.secretboxOpen(unhex(v.key), unhex(v.nonce), box)).toThrow(
      core.CryptoAuthenticationError,
    );
    expect(() => core.secretboxOpen(unhex(v.key), unhex(v.nonce), new Uint8Array(15))).toThrow(
      core.CryptoCoreError,
    );
  });
});

// The one format of a local sealed blob (secretStore.ts):
//   suite(1) || nonce(24) || secretbox( suite(1) || data )
describe("the local sealed blob", () => {
  it.each(rows(vectors.local_blob))("secretStore's bytes, made by tweetnacl: $name", (v: Case) => {
    const blob = core.localBlobSealDerand(
      unhex(v.wrap_key),
      v.suite,
      unhex(v.nonce),
      unhex(v.data),
    );
    expect(hex(blob)).toBe(v.blob);
    const opened = core.localBlobOpen(unhex(v.wrap_key), blob);
    expect(opened.suite).toBe(v.suite);
    expect(hex(opened.data)).toBe(v.data);
  });

  it("opens, and is opened by, main's secretStore", () => {
    const wrapKey = det("blob-wrap", 32);
    // Sealed by the core, opened by secretStore's reader.
    const sealed = core.localBlobSeal(wrapKey, CURRENT_SUITE.id, det("blob-secret", 32));
    expect(Array.from(openArchiveKeyBytes(toBase64(sealed), wrapKey))).toEqual(
      Array.from(det("blob-secret", 32)),
    );
    // Sealed by secretStore, opened by the core.
    const theirs = fromBase64(sealArchiveKeyBytes(det("blob-secret-2", 32), wrapKey));
    expect(hex(core.localBlobOpen(wrapKey, theirs).data)).toBe(hex(det("blob-secret-2", 32)));
    expect(core.localBlobOpen(wrapKey, theirs).suite).toBe(CURRENT_SUITE.id);
  });

  it("names a missing, a mismatched and a forged suite apart", () => {
    const key = det("blob-names", 32);
    const blob = core.localBlobSeal(key, 1, new Uint8Array([1, 2, 3]));
    const zero = blob.slice();
    zero[0] = 0;
    expect(() => core.localBlobOpen(key, zero)).toThrow(MissingSuiteError);
    const swapped = blob.slice();
    swapped[0] = 2;
    expect(() => core.localBlobOpen(key, swapped)).toThrow(SuiteMismatchError);
    expect(() => core.localBlobOpen(key, swapped)).toThrow(
      /declares cipher suite 2 but is bound to 1/,
    );
    expect(() => core.localBlobSeal(key, 0, new Uint8Array(1))).toThrow(MissingSuiteError);
    const altered = blob.slice();
    altered[altered.length - 1] ^= 1;
    expect(() => core.localBlobOpen(key, altered)).toThrow(core.CryptoAuthenticationError);
    expect(() => core.localBlobOpen(key, blob.slice(0, 20))).toThrow(core.CryptoCoreError);
  });

  it("seals under a fresh nonce each time", () => {
    const key = det("blob-fresh", 32);
    const a = core.localBlobSeal(key, 1, new Uint8Array([1]));
    const b = core.localBlobSeal(key, 1, new Uint8Array([1]));
    expect(hex(a)).not.toBe(hex(b));
  });

  it("adds exactly the facts file's AEAD overhead, a suite twice and a nonce", () => {
    const blob = core.localBlobSealDerand(det("k", 32), 1, new Uint8Array(24), new Uint8Array(10));
    expect(blob).toHaveLength(10 + 1 + 24 + WIRE_AEAD_OVERHEAD_BYTES + 1);
  });
});

describe("hashes, MACs, KDFs", () => {
  it.each(rows(vectors.sha))("SHA-2: $name", (t: Case) => {
    expect(hex(core.sha256(unhex(t.message)))).toBe(t.sha256);
    expect(hex(core.sha512(unhex(t.message)))).toBe(t.sha512);
  });

  it.each(rows(vectors.hmac))("HMAC: $name", (t: Case) => {
    expect(hex(core.hmacSha256(unhex(t.key), unhex(t.data)))).toBe(t.sha256);
    expect(hex(core.hmacSha512(unhex(t.key), unhex(t.data)))).toBe(t.sha512);
  });

  it.each(rows(vectors.hkdf))("HKDF-SHA256: $name", (t: Case) => {
    expect(hex(core.hkdfSha256(unhex(t.ikm), unhex(t.salt), unhex(t.info), t.length))).toBe(t.okm);
  });

  it("refuses an HKDF output longer than 255 blocks", () => {
    expect(() =>
      core.hkdfSha256(new Uint8Array(1), new Uint8Array(0), new Uint8Array(0), 255 * 32 + 1),
    ).toThrow(core.CryptoCoreError);
  });

  it("equals @noble/hashes for fresh inputs (what the protocol code calls today)", () => {
    for (let i = 0; i < 25; i++) {
      const data = det(`h-d-${i}`, i * 11);
      const key = det(`h-k-${i}`, 32);
      const salt = i % 2 ? det(`h-s-${i}`, 16) : new Uint8Array(0);
      const info = det(`h-i-${i}`, i);
      expect(hex(core.sha256(data))).toBe(hex(nobleSha256(data)));
      expect(hex(core.sha512(data))).toBe(hex(nobleSha512(data)));
      expect(hex(core.hmacSha256(key, data))).toBe(hex(nobleHmac(nobleSha256, key, data)));
      expect(hex(core.hkdfSha256(key, salt, info, 32))).toBe(
        hex(nobleHkdf(nobleSha256, key, salt.length ? salt : undefined, info, 32)),
      );
    }
  });
});

describe("Argon2id", () => {
  it.each(rows(vectors.argon2id))("OpenSSL's answer: $name", async (t: Case) => {
    const tag = await core.argon2id(unhex(t.password), unhex(t.salt), {
      memoryKib: t.memory_kib,
      passes: t.passes,
      lanes: t.lanes,
      version: t.version,
      tagLength: t.length,
    });
    expect(hex(tag)).toBe(t.tag);
  });

  it.each([
    ["memory past the ceiling", { memoryKib: 1_048_577, passes: 3, lanes: 1 }],
    ["passes past the ceiling", { memoryKib: 65_536, passes: 11, lanes: 1 }],
    ["lanes past the ceiling", { memoryKib: 65_536, passes: 3, lanes: 5 }],
    ["memory below 8 KiB per lane", { memoryKib: 4, passes: 3, lanes: 1 }],
  ])("refuses %s by name", async (_n, p) => {
    await expect(
      core.argon2id(new Uint8Array([1]), new Uint8Array(16), {
        ...p,
        version: 0x13,
        tagLength: 32,
      }),
    ).rejects.toMatchObject({ kind: "KdfParams" });
  });
});

describe("scrypt (the wallet vault's KDF)", () => {
  // The 1 GiB RFC vector is run by cargo (it is `#[ignore]` there too): Jest holds
  // the cases that fit the sandbox; the SDK's own N=2^18 is in the list.
  it.each(rows(vectors.scrypt).filter((t: Case) => !t.slow))(
    "RFC 7914 / OpenSSL / @noble: $name",
    async (t: Case) => {
      const dk = await core.scrypt(unhex(t.password), unhex(t.salt), {
        n: t.n,
        r: t.r,
        p: t.p,
        length: t.length,
      });
      expect(hex(dk)).toBe(t.dk);
    },
  );

  it.each([
    ["N past 2^20", { n: 2 ** 21, r: 8, p: 1, length: 32 }],
    ["N not a power of two", { n: 1000, r: 8, p: 1, length: 32 }],
    ["N of 1", { n: 1, r: 8, p: 1, length: 32 }],
    ["r past 32", { n: 16384, r: 33, p: 1, length: 32 }],
    ["p past 16", { n: 16384, r: 8, p: 17, length: 32 }],
    ["r of 0", { n: 16384, r: 0, p: 1, length: 32 }],
    ["memory past 1 GiB (N=2^20, r=9)", { n: 2 ** 20, r: 9, p: 1, length: 32 }],
    ["output of 0", { n: 16384, r: 8, p: 1, length: 0 }],
    ["output past 1024", { n: 16384, r: 8, p: 1, length: 1025 }],
  ])("refuses %s by name and says the bound", async (_n, p) => {
    await expect(core.scrypt(new Uint8Array([1]), new Uint8Array(16), p)).rejects.toMatchObject({
      kind: "KdfParams",
      message: expect.stringContaining("2^20"),
    });
  });
});

describe("PBKDF2-HMAC-SHA512 (the BIP-39 seed)", () => {
  // MUTATION (Rust, on a crate copy under tests/.mut-tmp): the iteration loop
  // starting at 2, the block index little-endian, the last block untruncated —
  // each fails a case here and in cargo's own run of the same file.
  it.each(rows(vectors.pbkdf2_sha512))("OpenSSL / BIP-39: $name", async (t: Case) => {
    const dk = await core.pbkdf2HmacSha512(
      unhex(t.password),
      unhex(t.salt),
      t.iterations,
      t.length,
    );
    expect(hex(dk)).toBe(t.dk);
  });

  it.each([
    ["no iterations", 0, 64],
    ["iterations past 1000000", 1_000_001, 64],
    ["an output of 0", 1, 0],
    ["an output past 1024", 1, 1025],
  ])("refuses %s by name and says the bound", async (_n, c, len) => {
    await expect(
      core.pbkdf2HmacSha512(new Uint8Array([1]), new Uint8Array([2]), c, len),
    ).rejects.toMatchObject({ kind: "KdfParams", message: expect.stringContaining("1000000") });
  });
});
