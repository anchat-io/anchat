/**
 * directory-keys-lib — the judgement and the arithmetic behind
 * scripts/directory-keys.mjs: the directory key's
 * public half from USERNAME_PEPPER, and how it joins the pins a build carries.
 * Pure, so tests/specs/directory-vectors.test.ts holds it without the secret.
 *
 *   dir_seed = HKDF-SHA-256(USERNAME_PEPPER, salt = empty, "anchat-directory-seed-v1", 32)
 *   skD, pkD = DeriveKeyPair(dir_seed, "anchat-directory-key-v1")   (RFC 9497 §3.2.1)
 *
 * A second implementation of the server's derivation (serverless/introvoprf
 * directory.go), over @noble/curves: the vectors (tests/vectors/directory.json)
 * hold the two equal, and RFC 9497's own DeriveKeyPair vector holds this one.
 *
 * The directory key has no epoch: one key per namespace for the namespace's
 * life, because every stored tag is computed under it. A pin that would change
 * is the pepper having changed, which orphans every tag: a new directory,
 * decided in a release, never an overwrite here.
 */
const { join } = require("node:path");

const NOBLE = join(__dirname, "..", "tests", "node_modules", "@noble");
const { RistrettoPoint } = require(join(NOBLE, "curves", "ed25519"));
const { expand_message_xmd } = require(join(NOBLE, "curves", "abstract", "hash-to-curve"));
const { hkdf } = require(join(NOBLE, "hashes", "hkdf"));
const { sha256, sha512 } = require(join(NOBLE, "hashes", "sha2"));
const { isNamespaceId } = require("./orama-network.cjs");

const DIRECTORY_SEED_INFO = "anchat-directory-seed-v1";
const DIRECTORY_KEY_INFO = "anchat-directory-key-v1";
const PEPPER_BYTES = 32;

const enc = new TextEncoder();
/** contextString = "OPRFV1-" ‖ I2OSP(0x01, 1) ‖ "-ristretto255-SHA512" (RFC 9497 §3.1). */
const CONTEXT = new Uint8Array([
  ...enc.encode("OPRFV1-"),
  1,
  ...enc.encode("-ristretto255-SHA512"),
]);
const ORDER = RistrettoPoint.Fn.ORDER;

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function i2osp2(n) {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

function leToBigInt(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

/** RFC 9497 §4.1 HashToScalar: expand_message_xmd(SHA-512) to 64 bytes, mod the group order. */
function hashToScalar(msg, dst) {
  return leToBigInt(expand_message_xmd(msg, dst, 64, sha512)) % ORDER;
}

/** RFC 9497 §3.2.1 DeriveKeyPair(seed, info): the private scalar and the public key's 32 bytes. */
function deriveKeyPair(seed, info) {
  const dst = concat(enc.encode("DeriveKeyPair"), CONTEXT);
  for (let counter = 0; counter <= 255; counter++) {
    const sk = hashToScalar(
      concat(seed, i2osp2(info.length), info, new Uint8Array([counter])),
      dst,
    );
    if (sk !== 0n) return { sk, pk: RistrettoPoint.BASE.multiply(sk).toBytes() };
  }
  throw new Error("DeriveKeyPair found no non-zero scalar");
}

/** dir_seed from the pepper's 32 bytes. */
function directorySeed(pepper) {
  if (!(pepper instanceof Uint8Array) || pepper.length !== PEPPER_BYTES) {
    throw new Error("the directory pepper must be 32 bytes");
  }
  return hkdf(sha256, pepper, new Uint8Array(0), enc.encode(DIRECTORY_SEED_INFO), 32);
}

/** The directory key pair of a pepper. */
function directoryKeyPair(pepper) {
  return deriveKeyPair(directorySeed(pepper), enc.encode(DIRECTORY_KEY_INFO));
}

/** USERNAME_PEPPER's 32 bytes; refused (never echoed) unless it is 64 hex characters. */
function parsePepperHex(text) {
  const t = typeof text === "string" ? text.trim() : text;
  if (typeof t !== "string" || !/^[0-9a-fA-F]{64}$/.test(t)) {
    throw new Error("USERNAME_PEPPER must be 64 hex characters (its value is not shown)");
  }
  return Uint8Array.from(Buffer.from(t, "hex"));
}

/**
 * The pin file with `namespace` pinned to `publicKey` (base64). A namespace
 * pinned before to another key throws: the pepper is not the one its tags were
 * written under.
 */
function mergePin(file, namespace, publicKey) {
  // Keyed by network AND namespace (`<network>/<namespace>`): the same name is on
  // more than one network, and a pin under the name alone is read by neither.
  if (typeof namespace !== "string" || !isNamespaceId(namespace)) {
    throw new Error(`a pin is keyed <network>/<namespace>, not ${JSON.stringify(namespace)}`);
  }
  const had = file[namespace]?.public_key;
  if (had !== undefined && had !== publicKey) {
    throw new Error(
      `${namespace} is pinned to another directory key: the pepper is not the one its tags ` +
        `were written under. A new pepper is a new directory, decided in a release.`,
    );
  }
  return { ...file, [namespace]: { public_key: publicKey } };
}

module.exports = {
  DIRECTORY_SEED_INFO,
  DIRECTORY_KEY_INFO,
  CONTEXT,
  ORDER,
  concat,
  hashToScalar,
  deriveKeyPair,
  directorySeed,
  directoryKeyPair,
  parsePepperHex,
  mergePin,
};
