/**
 * token-keys-lib — the arithmetic and the judgement behind scripts/token-keys.mjs:
 * the blind tokens' ROOT public keys, RFC 9497
 * POPRF (mode 0x02) over ristretto255-SHA512, and how they join the pins a build
 * carries. Pure, so tests/specs/intro-token.test.ts and glog-token.test.ts hold
 * it with TEST seeds, never a secret.
 *
 *   family intro (INTRO_OPRF_SEED → keys/introKeys.json of the config overlay)
 *     intro   DeriveKeyPair(seed, "anchat-intro-root-v1")
 *     lookup  DeriveKeyPair(seed, "anchat-lookup-root-v1")
 *   family glog (GLOG_OPRF_SEED → keys/glogKeys.json of the config overlay)
 *     write   DeriveKeyPair(seed, "anchat-glog-write-root-v1")
 *     read    DeriveKeyPair(seed, "anchat-glog-read-root-v1")
 *
 * DeriveKeyPair runs under POPRF's contextString, so these are not the VOPRF
 * keys of the same seed. The epoch (the month, the day) is the POPRF info the
 * device chooses (introToken.ts, glogToken.ts), so ONE key per label is pinned,
 * with nothing to renew per month or per day. A third implementation of the
 * server's derivation (serverless/introvoprf poprf.go), over @noble/curves:
 * tests/vectors/poprf.json and glog-voprf.json hold the three equal, and RFC 9497
 * Appendix A.1.3's DeriveKeyPair vector holds this one.
 *
 * A pin is `{ "key_id", "public_key" }`: the key id is the first 8 bytes of
 * SHA-256(public key) in lowercase hex, the name an issuance answer carries. A
 * pinned root never changes here: every token in flight was finalized against
 * it, and a different key for a label already pinned is the seed having
 * changed, which is a rotation decided in a release (the pin file holds one root
 * per label today), never a silent overwrite.
 */
const { join } = require("node:path");

const NOBLE = join(__dirname, "..", "tests", "node_modules", "@noble");
const { RistrettoPoint } = require(join(NOBLE, "curves", "ed25519"));
const { expand_message_xmd } = require(join(NOBLE, "curves", "abstract", "hash-to-curve"));
const { sha256, sha512 } = require(join(NOBLE, "hashes", "sha2"));
const { isNamespaceId } = require("./orama-network.cjs");

const enc = new TextEncoder();
/** contextString = "OPRFV1-" ‖ I2OSP(0x02, 1) ‖ "-ristretto255-SHA512" (RFC 9497 §3.1, POPRF). */
const POPRF_CONTEXT = new Uint8Array([
  ...enc.encode("OPRFV1-"),
  2,
  ...enc.encode("-ristretto255-SHA512"),
]);
const ORDER = RistrettoPoint.Fn.ORDER;
const SEED_BYTES = 32;
const KEY_ID_BYTES = 8;

/** The families: their seed's name, their pin file in the config overlay and each label's root label. */
const FAMILIES = {
  intro: {
    seedEnv: "INTRO_OPRF_SEED",
    pins: "introKeys",
    roots: {
      intro: "anchat-intro-root-v1",
      lookup: "anchat-lookup-root-v1",
      link: "anchat-link-root-v1",
    },
  },
  glog: {
    seedEnv: "GLOG_OPRF_SEED",
    pins: "glogKeys",
    roots: { write: "anchat-glog-write-root-v1", read: "anchat-glog-read-root-v1" },
  },
};

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function leToBigInt(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

/** RFC 9497 §3.2.1 DeriveKeyPair(seed, keyInfo) under POPRF: the private scalar and the public key. */
function deriveKeyPairPoprf(seed, keyInfo) {
  if (!(seed instanceof Uint8Array) || seed.length !== SEED_BYTES) {
    throw new Error("a token seed must be 32 bytes");
  }
  if (keyInfo.length > 0xffff) throw new Error("a key info must be at most 65535 bytes");
  const dst = concat(enc.encode("DeriveKeyPair"), POPRF_CONTEXT);
  const len = new Uint8Array([(keyInfo.length >>> 8) & 0xff, keyInfo.length & 0xff]);
  for (let counter = 0; counter <= 255; counter++) {
    const msg = concat(seed, len, keyInfo, new Uint8Array([counter]));
    const sk = leToBigInt(expand_message_xmd(msg, dst, 64, sha512)) % ORDER;
    if (sk !== 0n) return { sk, pk: RistrettoPoint.BASE.multiply(sk).toBytes() };
  }
  throw new Error("DeriveKeyPair found no non-zero scalar");
}

/** hex(SHA-256(publicKey)[:8]): the name of a root. */
function keyId(publicKey) {
  return Buffer.from(sha256(publicKey).slice(0, KEY_ID_BYTES)).toString("hex");
}

/** A seed's 32 bytes; refused (never echoed) unless it is 64 hex characters. */
function parseSeedHex(text, name) {
  if (typeof text !== "string" || !/^[0-9a-fA-F]{64}$/.test(text)) {
    throw new Error(`${name} must be 64 hex characters (its value is not shown)`);
  }
  return Uint8Array.from(Buffer.from(text, "hex"));
}

/** The pins of a family's labels under `seed`: `{ <label>: { key_id, public_key } }`. */
function deriveRoots(family, seed) {
  const f = FAMILIES[family];
  if (!f) throw new Error(`${family} is not a token family (intro, glog)`);
  const out = {};
  for (const [label, rootLabel] of Object.entries(f.roots)) {
    const { pk } = deriveKeyPairPoprf(seed, enc.encode(rootLabel));
    out[label] = { key_id: keyId(pk), public_key: Buffer.from(pk).toString("base64") };
  }
  return out;
}

/**
 * The pin file with `namespace` holding `roots` for the family's labels; other
 * namespaces, and other keys of the namespace, are kept. A label pinned before
 * to another root throws: the seed is not the one the pins were derived from.
 */
function mergeRoots(file, namespace, family, roots) {
  // Keyed by network AND namespace (`<network>/<namespace>`): the same name is on
  // more than one network, and a pin under the name alone is read by neither.
  if (typeof namespace !== "string" || !isNamespaceId(namespace)) {
    throw new Error(`a pin is keyed <network>/<namespace>, not ${JSON.stringify(namespace)}`);
  }
  const f = FAMILIES[family];
  if (!f) throw new Error(`${family} is not a token family (intro, glog)`);
  const had = file[namespace] ?? {};
  for (const label of Object.keys(roots)) {
    if (!(label in f.roots)) throw new Error(`${label} is not a label of the ${family} family`);
    const old = had[label];
    if (
      old !== undefined &&
      (old.key_id !== roots[label].key_id || old.public_key !== roots[label].public_key)
    ) {
      throw new Error(
        `${namespace} ${label} is pinned to another root (${old.key_id}): the seed is not the one the ` +
          `pins were derived from. A new seed is a rotation, decided in a release.`,
      );
    }
  }
  return { ...file, [namespace]: { ...had, ...roots } };
}

module.exports = {
  POPRF_CONTEXT,
  FAMILIES,
  KEY_ID_BYTES,
  deriveKeyPairPoprf,
  keyId,
  parseSeedHex,
  deriveRoots,
  mergeRoots,
};
