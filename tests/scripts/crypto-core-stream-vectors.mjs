#!/usr/bin/env node
/**
 * Writes tests/vectors/crypto-core-stream.json: the known answers of the file
 * format of the native crypto core (native/crypto-core/src/stream.rs), version 2: no length in the
 * header, the stream padded to a Padmé length, the true length in its last chunk.
 *
 * The answers are made HERE, by something other than the crate: the format is
 * rebuilt from its parts with @noble/ciphers' XChaCha20-Poly1305 and node's
 * HKDF-SHA-256, following the stated layout, so a crate that drifts from
 * the stated format fails against them. `cargo test` (native/crypto-core/tests/
 * stream_vectors.rs) and Jest (tests/specs/crypto-core-stream.test.ts, through
 * the Node addon) read the same file.
 *
 * The refusals are the contract's: each names an edit of a sealed case and the
 * error the reader must answer with, by name. Edits: `replace` {at, hex},
 * `cut` {keep}, `append` {hex}, `append_chunk` {index} (a copy of that sealed
 * chunk after the last), `drop_chunk` {index, count = 1}, `swap_chunks` {a, b},
 * `copy_chunk` {from, to} (over the chunk at `to`), `flip` {at} (the low bit),
 * `header_of` {case} (that case's header in place of this one's), `object` {hex}
 * (a whole object of its own: a stream sealed with a padding Padmé never
 * writes). A refusal with `key` opens under that key instead of the case's.
 *
 * Deterministic: inputs come from fixed labels, so a rerun writes the same bytes.
 *
 *   node tests/scripts/crypto-core-stream-vectors.mjs
 */

import { createHash, hkdfSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hex = b => Buffer.from(b).toString("hex");
const sha256 = b => createHash("sha256").update(b).digest();

/** A deterministic byte string for a label: SHA-256 chained, never random. */
function det(label, n) {
  const out = [];
  let block = sha256(Buffer.from(label));
  while (out.length * 32 < n) {
    out.push(block);
    block = sha256(block);
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, n));
}

const MAGIC = Buffer.from("ANCHFILE");
const VERSION = 2;
const CHUNK = 64 * 1024;
const TAG = 16;
const PREFIX = 19;
const LENGTH = 8;
const FIELDS = 8 + 1 + 1 + 4 + PREFIX;
const HEADER = FIELDS + 32;
const INFO = Buffer.from("anchat-file-stream-v2");

/** The least padded length: every stream under 1 KiB is 1 KiB. */
const PADME_FLOOR = 1024;

/** Padmé with its 1 KiB floor, written here from its definition, not from the crate. */
function padme(x) {
  if (x <= PADME_FLOOR) return PADME_FLOOR;
  const e = Math.floor(Math.log2(x));
  const s = Math.floor(Math.log2(e)) + 1;
  const z = e - s;
  if (z <= 0) return x;
  const unit = 2 ** z;
  return Math.ceil(x / unit) * unit;
}

/** The padded stream of a plaintext: the plaintext, zeros, its length (u64 BE). */
function streamOf(plain) {
  const padded = padme(plain.length + LENGTH);
  const stream = Buffer.alloc(padded);
  Buffer.from(plain).copy(stream, 0);
  stream.writeBigUInt64BE(BigInt(plain.length), padded - LENGTH);
  return stream;
}

/** Seal a padded stream as it is: the cases that break the padding on purpose use it. */
function sealStream(key, suite, prefix, stream) {
  const fields = Buffer.alloc(FIELDS);
  MAGIC.copy(fields, 0);
  fields[8] = VERSION;
  fields[9] = suite;
  fields.writeUInt32BE(CHUNK, 10);
  Buffer.from(prefix).copy(fields, 14);
  const okm = Buffer.from(
    hkdfSync("sha256", key, Buffer.alloc(0), Buffer.concat([INFO, fields]), 64),
  );
  const header = Buffer.concat([fields, okm.subarray(32)]);
  const streamKey = okm.subarray(0, 32);
  const n = Math.ceil(stream.length / CHUNK);
  const parts = [header];
  for (let i = 0; i < n; i++) {
    const nonce = Buffer.alloc(24);
    Buffer.from(prefix).copy(nonce, 0);
    nonce.writeUInt32BE(i, 19);
    nonce[23] = i === n - 1 ? 1 : 0;
    const chunk = stream.subarray(i * CHUNK, Math.min(stream.length, (i + 1) * CHUNK));
    parts.push(Buffer.from(xchacha20poly1305(streamKey, nonce, header).encrypt(chunk)));
  }
  return { header, sealed: Buffer.concat(parts) };
}

const seal = (key, suite, prefix, plain) => sealStream(key, suite, prefix, streamOf(plain));

const KEY = det("anchat-file file key", 32);
const OTHER_KEY = det("anchat-file another key", 32);
const SUITE = 1;

const sizes = [
  ["empty", 0],
  ["one-byte", 1],
  ["small", 1000],
  ["chunk-minus-length", CHUNK - LENGTH],
  ["chunk-minus-length-plus-one", CHUNK - LENGTH + 1],
  ["one-chunk", CHUNK],
  // P = 65536 + 2048: a last chunk of 2048 bytes, the least a chunk past the first holds.
  ["last-chunk-2048", 67000],
  // P = 151552: three chunks.
  ["three-chunks", 150000],
  // P = 131072: a full last chunk (a chunk appended after it keeps a canonical size).
  ["full-last-chunk", 2 * CHUNK - LENGTH],
  ["multi", 3 * CHUNK + 1234],
  // Same key and length as "multi", another nonce prefix: whose header is swapped in.
  ["multi-b", 3 * CHUNK + 1234],
  // P = 4325376: the padding runs over a whole chunk boundary.
  ["padding-spans-chunks", 4 * 1024 * 1024 + 1],
];

const sealedByName = {};
const sealCases = sizes.map(([name, length]) => {
  const plainLabel = `anchat-file plaintext ${name === "multi-b" ? "multi" : name}`;
  const plain = det(plainLabel, length);
  const prefix = det(`anchat-file nonce prefix ${name}`, PREFIX);
  const { header, sealed } = seal(KEY, SUITE, prefix, Buffer.from(plain));
  const padded = padme(length + LENGTH);
  const expectedSize = HEADER + padded + TAG * Math.ceil(padded / CHUNK);
  if (sealed.length !== expectedSize) throw new Error(`size formula broken for ${name}`);
  const lastChunk = padded - (Math.ceil(padded / CHUNK) - 1) * CHUNK;
  if (padded >= CHUNK && lastChunk < 2048) throw new Error(`last chunk too short for ${name}`);
  sealedByName[name] = sealed;
  return {
    name,
    key: hex(KEY),
    suite: SUITE,
    nonce_prefix: hex(prefix),
    plain_label: plainLabel,
    plain_bytes: length,
    padded_bytes: padded,
    plain_sha256: hex(sha256(plain)),
    header: hex(header),
    sealed_bytes: sealed.length,
    sealed_sha256: hex(sha256(sealed)),
    ...(sealed.length <= 2048 ? { sealed_hex: hex(sealed) } : {}),
  };
});

/**
 * Objects that authenticate and break the padding: each a whole sealed object
 * (edit `object`), under the "small" case's key and suite.
 */
function brokenPadding(label, edit, length = 1000) {
  const stream = streamOf(det(`anchat-file plaintext ${label}`, length));
  edit(stream);
  const prefix = det(`anchat-file nonce prefix ${label}`, PREFIX);
  return hex(sealStream(KEY, SUITE, prefix, stream).sealed);
}

/** An empty file sealed with a 16-byte stream (Padmé without its floor), under the "small" key. */
function underFloorObject() {
  const stream = Buffer.alloc(16);
  const prefix = det("anchat-file nonce prefix under-floor", PREFIX);
  return hex(sealStream(KEY, SUITE, prefix, stream).sealed);
}

const C = CHUNK + TAG;
const multi = sealedByName.multi;
const refuse = [
  {
    name: "the retired AES-GCM envelope is refused by name",
    case: "small",
    edit: { op: "replace", at: 0, hex: hex(Buffer.from("ANCHGCM1")) },
    error: "LegacyEnvelope",
  },
  {
    name: "a file that is not this format",
    case: "small",
    edit: { op: "replace", at: 0, hex: hex(Buffer.from("NOTAFILE")) },
    error: "NotASealedFile",
  },
  {
    name: "an empty file is not a sealed file",
    case: "small",
    edit: { op: "cut", keep: 0 },
    error: "NotASealedFile",
  },
  {
    name: "a file that ends inside its header",
    case: "small",
    edit: { op: "cut", keep: 40 },
    error: "HeaderTruncated",
  },
  {
    name: "format version 1 is retired by name",
    case: "small",
    edit: { op: "replace", at: 8, hex: "01" },
    error: "FileVersionRetired",
  },
  {
    name: "another format version",
    case: "small",
    edit: { op: "replace", at: 8, hex: "03" },
    error: "UnsupportedVersion",
    fields: { version: 3 },
  },
  {
    name: "a stripped suite",
    case: "small",
    edit: { op: "replace", at: 9, hex: "00" },
    error: "MissingSuite",
  },
  {
    name: "another suite than the reader's",
    case: "small",
    edit: { op: "replace", at: 9, hex: "02" },
    error: "UnexpectedSuite",
    fields: { declared: 2, expected: 1 },
  },
  {
    name: "another chunk size",
    case: "small",
    edit: { op: "replace", at: 10, hex: "00020000" },
    error: "UnsupportedChunkSize",
    fields: { chunk_bytes: 131072 },
  },
  {
    name: "the wrong key",
    case: "multi",
    key: hex(OTHER_KEY),
    error: "HeaderAuthenticationFailed",
  },
  {
    name: "an edited nonce prefix",
    case: "multi",
    edit: { op: "flip", at: 14 },
    error: "HeaderAuthenticationFailed",
  },
  {
    name: "an edited key check",
    case: "multi",
    edit: { op: "flip", at: 40 },
    error: "HeaderAuthenticationFailed",
  },
  {
    name: "the genuine header of another stream",
    case: "multi",
    edit: { op: "header_of", case: "multi-b" },
    error: "HeaderSwapped",
  },
  {
    name: "a header with no chunk has no padded size",
    case: "multi",
    edit: { op: "cut", keep: HEADER },
    error: "Malformed",
    fields: { sealed_bytes: HEADER },
  },
  {
    name: "a cut inside a chunk leaves no padded size",
    case: "multi",
    edit: { op: "cut", keep: HEADER + C + 100 },
    error: "Malformed",
    fields: { sealed_bytes: HEADER + C + 100 },
  },
  {
    name: "a cut inside the last chunk leaves no padded size",
    case: "multi",
    edit: { op: "cut", keep: multi.length - 1 },
    error: "Malformed",
    fields: { sealed_bytes: multi.length - 1 },
  },
  {
    name: "bytes appended after the last chunk leave no padded size",
    case: "multi",
    edit: { op: "append", hex: "00112233" },
    error: "Malformed",
    fields: { sealed_bytes: multi.length + 4 },
  },
  {
    name: "the last chunk removed, at a padded size",
    case: "multi",
    edit: { op: "cut", keep: HEADER + 3 * C },
    error: "Truncated",
    fields: { chunks: 3 },
  },
  {
    name: "all but the first chunk removed, at a padded size",
    case: "multi",
    edit: { op: "cut", keep: HEADER + C },
    error: "Truncated",
    fields: { chunks: 1 },
  },
  {
    name: "a whole chunk appended after a full last chunk",
    case: "full-last-chunk",
    edit: { op: "append_chunk", index: 0 },
    error: "TrailingData",
    fields: { extra_bytes: C },
  },
  {
    name: "a chunk removed from the middle",
    case: "multi",
    edit: { op: "drop_chunk", index: 1 },
    error: "ChunkDropped",
    fields: { index: 1, count: 1 },
  },
  {
    name: "two chunks removed, the one before the last among them",
    case: "multi",
    edit: { op: "drop_chunk", index: 1, count: 2 },
    error: "ChunkDropped",
    fields: { index: 1, count: 2 },
  },
  {
    name: "two chunks swapped",
    case: "multi",
    edit: { op: "swap_chunks", a: 1, b: 2 },
    error: "ChunkReordered",
    fields: { index: 1, found: 2 },
  },
  {
    name: "a chunk repeated in place of a later one",
    case: "multi",
    edit: { op: "copy_chunk", from: 0, to: 2 },
    error: "ChunkReordered",
    fields: { index: 2, found: 0 },
  },
  {
    name: "a flipped bit in a middle chunk",
    case: "multi",
    edit: { op: "flip", at: HEADER + 2 * C + 7 },
    error: "ChunkTampered",
    fields: { index: 2 },
  },
  {
    name: "a flipped bit in the first chunk",
    case: "multi",
    edit: { op: "flip", at: HEADER + 3 },
    error: "ChunkTampered",
    fields: { index: 0 },
  },
  {
    name: "a flipped bit in the last chunk's tag",
    case: "multi",
    edit: { op: "flip", at: multi.length - 1 },
    error: "ChunkTampered",
    fields: { index: 3 },
  },
  {
    name: "a flipped bit in a one-chunk stream",
    case: "small",
    edit: { op: "flip", at: HEADER + 10 },
    error: "ChunkTampered",
    fields: { index: 0 },
  },
  {
    name: "a length past the padding",
    case: "small",
    edit: {
      op: "object",
      hex: brokenPadding("length-past-padding", s =>
        s.writeBigUInt64BE(BigInt(s.length - LENGTH + 1), s.length - LENGTH),
      ),
    },
    error: "PaddingNotCanonical",
  },
  {
    name: "a nonzero byte in the padding",
    case: "small",
    edit: {
      op: "object",
      hex: brokenPadding("nonzero-padding", s => {
        s[1010] = 1;
      }),
    },
    error: "PaddingNotCanonical",
  },
  {
    name: "a length that Padmé pads to another size",
    case: "small",
    edit: {
      op: "object",
      // P = 2048 (a 2000-byte file); 100 bytes pad to the 1 KiB floor, not to 2048.
      hex: brokenPadding(
        "length-of-another-size",
        s => {
          s.fill(0, 100, s.length - LENGTH);
          s.writeBigUInt64BE(100n, s.length - LENGTH);
        },
        2000,
      ),
    },
    error: "PaddingNotCanonical",
  },
  {
    // A stream padded with Padmé alone, under the floor (P = 16 for an empty file): no size the
    // format writes, so the object has no padded size.
    name: "a stream padded under the 1 KiB floor has no padded size",
    case: "small",
    edit: { op: "object", hex: underFloorObject() },
    error: "Malformed",
    fields: { sealed_bytes: HEADER + 16 + TAG },
  },
];

const out = {
  _comment:
    "The encrypted-file format, version 2 (no length in the header, Padmé-padded stream, the true length in the last chunk). Written by tests/scripts/crypto-core-stream-vectors.mjs from @noble/ciphers + node:crypto; read by native/crypto-core/tests/stream_vectors.rs and tests/specs/crypto-core-stream.test.ts. Plaintexts are det(plain_label, plain_bytes): SHA-256(label), then SHA-256 of the previous block, concatenated and cut.",
  format: {
    magic: MAGIC.toString(),
    version: VERSION,
    retired_versions: [1],
    header_bytes: HEADER,
    length_bytes: LENGTH,
    chunk_bytes: CHUNK,
    tag_bytes: TAG,
    nonce_prefix_bytes: PREFIX,
    kdf_info: INFO.toString(),
  },
  seal: sealCases,
  refuse,
};
writeFileSync(
  join(ROOT, "tests/vectors/crypto-core-stream.json"),
  JSON.stringify(out, null, 1) + "\n",
);
console.log(`wrote ${sealCases.length} sealed cases and ${refuse.length} refusals`);
