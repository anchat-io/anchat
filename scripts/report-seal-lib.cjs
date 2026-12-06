/**
 * report-seal-lib — the operator's half of a report's seal:
 * the report key derived from its seed, the public halves `pnpm report-keys`
 * pins, and the opening of a report `pnpm reports show` / `pnpm reports ui` do
 * locally. Pure, over @noble (the tests package), so it is held by
 * tests/specs/report-seal.test.ts with a TEST seed, never a secret: a report
 * sealed by the app's code (the Rust core's `seal_to_key`) opens here, and a
 * part moved, cut or sealed to another key does not.
 *
 * THE KEY. One secret, REPORT_KEY_SEED: 32 random bytes as 64 hex characters,
 * which the operator keeps in the vault beside the namespace's admin key (never the functions' secrets). From it:
 *
 *   x25519 secret = HKDF-SHA256(seed, info "anchat-report-key-x25519-v1", 32)
 *   ml-kem seed   = HKDF-SHA256(seed, info "anchat-report-key-mlkem-v1", 64)   (FIPS 203 d ‖ z)
 *
 * THE SEAL (src/features/reports/reportSeal.ts): two `seal_to_key` hybrid seals
 * of 1 MiB, label `anchat-report-v1`, each with its own context; the core's
 * wire and key schedule (native/crypto-core/src/glog_seal.rs):
 *
 *   suite(1) ‖ eph_x25519_pub(32) ‖ mlkem_ct(1088) ‖ secretbox(key, 0^24, u32be(len) ‖ data ‖ zeros)
 *   ikm  = canonical(x25519_ss, mlkem_ss)
 *   info = canonical(label, context, "1", eph_pub, mlkem_ct, recipient_x25519_pub, recipient_mlkem_pub)
 *   key  = HKDF-SHA256(ikm, info, 32), no salt;  canonical = each field u32be(len) ‖ bytes
 */
const { join } = require("node:path");

const MODULES = join(__dirname, "..", "tests", "node_modules", "@noble");
const { x25519 } = require(join(MODULES, "curves", "ed25519"));
const { hkdf } = require(join(MODULES, "hashes", "hkdf"));
const { sha256 } = require(join(MODULES, "hashes", "sha2"));
const { ml_kem768 } = require(join(MODULES, "post-quantum", "ml-kem.js"));
const { xsalsa20poly1305 } = require(join(MODULES, "ciphers", "salsa.js"));
const { isNamespaceId } = require("./orama-network.cjs");

const LABEL = "anchat-report-v1";
const PARTS = 2;
const PART_BYTES = 1 << 20;
const SEALED_BYTES = PARTS * PART_BYTES;
const HEADER = 1 + 32 + 1088;
const TAG = 16;
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

const KINDS = ["spam", "impersonation", "asks_for_words", "scam", "harassment", "illegal", "other"];

/** The seed as the environment holds it: 64 lowercase hex characters. */
function parseSeedHex(text) {
  if (typeof text !== "string" || !/^[0-9a-f]{64}$/.test(text)) {
    throw new Error("REPORT_KEY_SEED is not 64 lowercase hex characters");
  }
  return Uint8Array.from(Buffer.from(text, "hex"));
}

/** The report key's secrets and public halves, from its seed. */
function reportKeyOf(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32)
    throw new Error("a report key seed is 32 bytes");
  const xSecret = hkdf(sha256, seed, undefined, enc.encode("anchat-report-key-x25519-v1"), 32);
  const mlkemSeed = hkdf(sha256, seed, undefined, enc.encode("anchat-report-key-mlkem-v1"), 64);
  const { publicKey: mlkemPublic, secretKey: mlkemSecret } = ml_kem768.keygen(mlkemSeed);
  return { xSecret, xPublic: x25519.getPublicKey(xSecret), mlkemSeed, mlkemPublic, mlkemSecret };
}

/** The pin `pnpm report-keys` writes for a namespace: both public halves, base64. */
function pinOf(key) {
  return {
    x25519: Buffer.from(key.xPublic).toString("base64"),
    mlkem: Buffer.from(key.mlkemPublic).toString("base64"),
  };
}

/**
 * The pins with `namespace` set to `pin`. A namespace pinned to another key is
 * refused: every report in flight was sealed to the pinned one, so a change is a
 * rotation decided in a release, never an overwrite.
 */
function mergePin(file, namespace, pin) {
  // Keyed by network AND namespace (`<network>/<namespace>`): the same name is on
  // more than one network, and a pin under the name alone is read by neither.
  if (typeof namespace !== "string" || !isNamespaceId(namespace)) {
    throw new Error(`a pin is keyed <network>/<namespace>, not ${JSON.stringify(namespace)}`);
  }
  if (typeof file !== "object" || file === null || Array.isArray(file)) {
    throw new Error("reportKeys.json (the config overlay) is not an object");
  }
  const held = file[namespace];
  if (held && (held.x25519 !== pin.x25519 || held.mlkem !== pin.mlkem)) {
    throw new Error(`${namespace} is pinned to another report key already`);
  }
  return { ...file, [namespace]: pin };
}

function canonical(fields) {
  const parts = [];
  for (const f of fields) {
    const body = typeof f === "string" ? enc.encode(f) : f;
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    parts.push(len, Buffer.from(body));
  }
  return Uint8Array.from(Buffer.concat(parts));
}

/** The context of part `index` (reportSeal.ts reportSealContext): the report, its target's kind, the place. */
function contextOf(reportId, targetKind, index) {
  return enc.encode(JSON.stringify([LABEL, reportId, targetKind, index, PARTS]));
}

/**
 * The reporter's commitment the server keeps (oh.ReporterCommit):
 * hex(SHA-256(RequestKey("anchat-report-reporter-v1", nonce, account))), where
 * RequestKey joins each part as its byte length, ":" and the part.
 */
function reporterCommit(nonce, userId) {
  const key = ["anchat-report-reporter-v1", nonce, userId]
    .map(p => `${Buffer.byteLength(p, "utf8")}:${p}`)
    .join("");
  return Buffer.from(sha256(enc.encode(key))).toString("hex");
}

/** Open one hybrid seal; null when it does not open under this key (another's, or altered). */
function openPart(sealed, context, key) {
  if (sealed.length !== PART_BYTES) throw new Error(`a report part of ${sealed.length} bytes`);
  if (sealed[0] !== 1) throw new Error(`a report part of suite ${sealed[0]}`);
  const eph = sealed.subarray(1, 33);
  const ct = sealed.subarray(33, HEADER);
  const xss = x25519.getSharedSecret(key.xSecret, eph);
  const mss = ml_kem768.decapsulate(ct, key.mlkemSecret);
  const info = canonical([enc.encode(LABEL), context, "1", eph, ct, key.xPublic, key.mlkemPublic]);
  const k = hkdf(sha256, canonical([xss, mss]), undefined, info, 32);
  let padded;
  try {
    padded = xsalsa20poly1305(k, new Uint8Array(24)).decrypt(sealed.subarray(HEADER));
  } catch {
    return null;
  }
  const len = Buffer.from(padded.subarray(0, 4)).readUInt32BE(0);
  if (len > padded.length - 4) throw new Error("pad-length: the length runs past the box");
  for (let i = 4 + len; i < padded.length; i++) {
    if (padded[i] !== 0) throw new Error("pad-not-zero: the pad holds a byte that is not zero");
  }
  return padded.subarray(4, 4 + len);
}

/** The report's plaintext, decoded and checked. */
function decodePlaintext(plain) {
  if (plain.length < 4) throw new Error("a report shorter than its header length");
  const headerLen = Buffer.from(plain.subarray(0, 4)).readUInt32BE(0);
  if (4 + headerLen > plain.length) throw new Error("a report's header runs past its end");
  const header = JSON.parse(dec.decode(plain.subarray(4, 4 + headerLen)));
  if (header.v !== 1) throw new Error(`a report of version ${header.v}`);
  if (!KINDS.includes(header.kind)) throw new Error(`a report of kind ${header.kind}`);
  if (!Array.isArray(header.screenshots)) throw new Error("a report with no screenshot list");
  const screenshots = [];
  let at = 4 + headerLen;
  for (const n of header.screenshots) {
    if (!Number.isSafeInteger(n) || n < 0 || at + n > plain.length)
      throw new Error("a screenshot runs past the report");
    screenshots.push(plain.subarray(at, at + n));
    at += n;
  }
  if (at !== plain.length) throw new Error("bytes after the last screenshot");
  return { header, screenshots };
}

/**
 * Open a sealed report (2 MiB) as the server's row names it (`report_id`,
 * `target_kind`, `target_conversation_id`, `reporter_commit`): the parts, the
 * report and group they name, and the reporter proven against the commitment. Throws when a part does not open
 * (another key, another report, altered), never answers part of it.
 */
function openReport(sealed, row, key) {
  if (sealed.length !== SEALED_BYTES) throw new Error(`a sealed report of ${sealed.length} bytes`);
  const parts = [];
  for (let i = 0; i < PARTS; i++) {
    const ctx = contextOf(row.report_id, row.target_kind, i);
    const opened = openPart(sealed.subarray(i * PART_BYTES, (i + 1) * PART_BYTES), ctx, key);
    if (opened === null)
      throw new Error(`part ${i + 1} of the report does not open under this key`);
    parts.push(opened);
  }
  const report = decodePlaintext(Uint8Array.from(Buffer.concat(parts.map(p => Buffer.from(p)))));
  const h = report.header;
  if (h.report_id !== row.report_id || h.target?.kind !== row.target_kind) {
    throw new Error("the sealed report names another report than its row");
  }
  if (row.target_kind === "group" && h.target.conversation_id !== row.target_conversation_id) {
    throw new Error("the sealed report names another group than its row");
  }
  // The reporter the seal names is the account that sent it: its commitment is the row's.
  if (
    typeof h.reporter_user_id !== "string" ||
    !/^[0-9a-f]{64}$/.test(h.reporter_nonce ?? "") ||
    reporterCommit(h.reporter_nonce, h.reporter_user_id) !== row.reporter_commit
  ) {
    throw new Error("the reporter the sealed report names is not the account that sent it");
  }
  return report;
}

module.exports = {
  LABEL,
  PARTS,
  PART_BYTES,
  SEALED_BYTES,
  KINDS,
  parseSeedHex,
  reportKeyOf,
  pinOf,
  mergePin,
  contextOf,
  reporterCommit,
  openPart,
  decodePlaintext,
  openReport,
};
