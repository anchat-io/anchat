/**
 * glog-receipt-key-lib — the judgement and the arithmetic behind
 * scripts/glog-receipt-key.mjs:
 * the group log's receipt key's public half from the function secret
 * GLOG_RECEIPT_KEY (an Ed25519 seed), and how it joins the pins a build carries
 * in the config overlay's keys/glogReceiptKeys.json, which src/data/crypto/v2/glogReceiptPin.ts
 * reads: `{ "<namespace>": { "public_keys": ["<base64>", …] } }`, one key, or
 * two during a rotation's overlap. Pure, so tests/specs/glog-receipt-key.test.ts
 * holds it without the secret.
 */
const { join } = require("node:path");
const { isNamespaceId } = require("./orama-network.cjs");

const { ed25519 } = require(
  join(__dirname, "..", "tests", "node_modules", "@noble", "curves", "ed25519"),
);

/**
 * The public half of the receipt seed the server tests sign with
 * (oramahost GlogTestSecrets: 32 bytes of 0xcd) and of the TS double's
 * (TEST_ONLY_GLOG_RECEIPT_SEED: 32 bytes of 0x5e): never a namespace's key.
 */
const TEST_ONLY_PUBLIC_KEYS = [
  Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(0xcd))).toString("base64"),
  Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(0x5e))).toString("base64"),
];

/** 64 lowercase hex characters as bytes, or an Error that never carries the value. */
function parseSeedHex(raw) {
  if (typeof raw !== "string" || raw === "") throw new Error("GLOG_RECEIPT_KEY is not set");
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    throw new Error("GLOG_RECEIPT_KEY is not 64 lowercase hex characters (32 bytes)");
  }
  return Uint8Array.from(Buffer.from(raw, "hex"));
}

/** The base64 public key of a seed, as the functions sign under it (ed25519.NewKeyFromSeed). */
function receiptPublicKey(seed) {
  return Buffer.from(ed25519.getPublicKey(seed)).toString("base64");
}

/**
 * The pins with `publicKey` pinned for `namespace`. A namespace with no pin gets
 * it alone. With `rotate`, it is added beside the one pinned (the overlap: a
 * client then accepts receipts under either); never a third. Without `rotate`, a
 * different key is refused: every receipt a member holds is signed under the
 * pinned key, so a new key is a rotation, decided in a release.
 */
function mergePin(file, namespace, publicKey, rotate = false) {
  // Keyed by network AND namespace (`<network>/<namespace>`): the same name is on
  // more than one network, and a pin under the name alone is read by neither.
  if (typeof namespace !== "string" || !isNamespaceId(namespace)) {
    throw new Error(`a pin is keyed <network>/<namespace>, not ${JSON.stringify(namespace)}`);
  }
  if (TEST_ONLY_PUBLIC_KEYS.includes(publicKey)) {
    throw new Error("that is a committed TEST_ONLY key: a namespace never signs under it");
  }
  const had = file[namespace]?.public_keys ?? [];
  if (had.includes(publicKey)) return file;
  if (had.length > 0 && !rotate) {
    throw new Error(
      `${namespace} is pinned to another receipt key. A new key is a rotation: --rotate, in a release.`,
    );
  }
  if (had.length >= 2) {
    throw new Error(`${namespace} already pins two keys: drop the retired one before a rotation`);
  }
  return { ...file, [namespace]: { public_keys: [...had, publicKey] } };
}

module.exports = { TEST_ONLY_PUBLIC_KEYS, parseSeedHex, receiptPublicKey, mergePin };
