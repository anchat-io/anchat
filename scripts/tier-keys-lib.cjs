/**
 * tier-keys-lib — the judgement and the arithmetic behind scripts/tier-keys.mjs:
 * the tier certificate key's public half from the
 * function secret TIER_CERT_SEED (an Ed25519 seed), and how it joins the pins a
 * build carries. Pure, so tests/specs/tier-keys.test.ts holds it without the
 * secret.
 */
const { join } = require("node:path");
const { isNamespaceId } = require("./orama-network.cjs");

const { ed25519 } = require(
  join(__dirname, "..", "tests", "node_modules", "@noble", "curves", "ed25519"),
);

const SEED_BYTES = 32;
/** The public half of the committed test seed (tests/vectors/tier-cert.json): never a namespace's key. */
const TEST_ONLY_PUBLIC_KEY = "hAhXzFUmn4RNYKiv00AchJSe+DMogOJXQbnpGaQW9Mo=";

/** 64 hex characters as bytes, or an Error that never carries the value. */
function parseSeedHex(raw) {
  if (typeof raw !== "string" || raw === "") throw new Error("TIER_CERT_SEED is not set");
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    throw new Error("TIER_CERT_SEED is not 64 lowercase hex characters (32 bytes)");
  }
  return Uint8Array.from(Buffer.from(raw, "hex"));
}

/** The base64 public key of a seed, as the function signs under it (ed25519.NewKeyFromSeed). */
function tierPublicKey(seed) {
  return Buffer.from(ed25519.getPublicKey(seed)).toString("base64");
}

/**
 * The pins with `namespace` set to `publicKey`. A pin that would change is a
 * rotation: every certificate in a live group is signed under the old key, so
 * it is decided in a release, never an overwrite here.
 */
function mergePin(file, namespace, publicKey) {
  // Keyed by network AND namespace (`<network>/<namespace>`): the same name is on
  // more than one network, and a pin under the name alone is read by neither.
  if (typeof namespace !== "string" || !isNamespaceId(namespace)) {
    throw new Error(`a pin is keyed <network>/<namespace>, not ${JSON.stringify(namespace)}`);
  }
  if (publicKey === TEST_ONLY_PUBLIC_KEY) {
    throw new Error("that is the committed TEST_ONLY key: a namespace never signs under it");
  }
  const had = file[namespace]?.public_key;
  if (had !== undefined && had !== publicKey) {
    throw new Error(
      `${namespace} is pinned to another tier key. A new key is a rotation, decided in a release.`,
    );
  }
  return { ...file, [namespace]: { public_key: publicKey } };
}

module.exports = { SEED_BYTES, TEST_ONLY_PUBLIC_KEY, parseSeedHex, tierPublicKey, mergePin };
