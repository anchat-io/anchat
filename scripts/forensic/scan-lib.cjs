/**
 * The pure parts of the forensic scan: what a pulled
 * app-data tree gives up. `scan.mjs` walks the tree and does the I/O; everything
 * that decides what a run of bytes IS lives here, so it is tested without a device
 * (`tests/specs/forensic-scan.test.ts`).
 *
 * RULE: nothing here returns the bytes it found, only WHERE (a file offset, a
 * database page, a WAL frame) and WHAT KIND. A canary is the test's own string; a
 * neighbouring byte may be key material, so no context is ever cut out around a
 * hit, and a JSON field whose name says "key" is reported by name only.
 */

"use strict";

// ---------------------------------------------------------------------------
// Canaries: every encoding a string can sit in on a phone's disk
// ---------------------------------------------------------------------------

/**
 * The byte patterns a canary is searched as. UTF-8 (SQLite TEXT, JSON, logs),
 * UTF-16LE (Android binary XML, some Java stores), UTF-16BE (iOS binary plists,
 * NSString archives) and base64 (a plaintext body carried inside a JSON field as
 * base64). Base64 depends on where the string starts in the encoded run, so it is
 * searched in its three alignments, each cut to the characters that do not depend
 * on the neighbours.
 */
function canaryPatterns(canary) {
  if (typeof canary !== "string" || canary.length < 6) {
    throw new Error(
      "a canary must be a string of at least 6 characters (a shorter one matches noise)",
    );
  }
  const utf8 = Buffer.from(canary, "utf8");
  const utf16le = Buffer.from(canary, "utf16le");
  const utf16be = Buffer.from(utf16le);
  utf16be.swap16();
  const patterns = [
    { encoding: "utf8", bytes: utf8 },
    { encoding: "utf16le", bytes: utf16le },
    { encoding: "utf16be", bytes: utf16be },
  ];
  for (let shift = 0; shift < 3; shift++) {
    const b64 = base64Core(utf8, shift);
    if (b64 && b64.length >= 8)
      patterns.push({ encoding: `base64+${shift}`, bytes: Buffer.from(b64, "ascii") });
  }
  return patterns;
}

/**
 * The base64 characters of `bytes` preceded by `shift` unknown bytes that do not
 * depend on those unknown bytes nor on what follows. Each base64 character covers
 * 6 bits; a character is stable when all of its 6 bits come from `bytes`.
 */
function base64Core(bytes, shift) {
  const padded = Buffer.concat([Buffer.alloc(shift), bytes]);
  const encoded = padded.toString("base64").replace(/=+$/, "");
  const startBit = shift * 8;
  const endBit = (shift + bytes.length) * 8;
  let out = "";
  for (let i = 0; i < encoded.length; i++) {
    const lo = i * 6;
    const hi = lo + 6;
    if (lo >= startBit && hi <= endBit) out += encoded[i];
  }
  return out;
}

/** Every offset at which `needle` occurs in `haystack` (overlapping occurrences included). */
function findAll(haystack, needle) {
  const offsets = [];
  if (needle.length === 0) return offsets;
  let at = haystack.indexOf(needle, 0);
  while (at !== -1) {
    offsets.push(at);
    at = haystack.indexOf(needle, at + 1);
  }
  return offsets;
}

// ---------------------------------------------------------------------------
// Media: a file that is a picture, a sound or a document in the clear
// ---------------------------------------------------------------------------

/**
 * The kind of media `head` (the first bytes of a file) starts as, or null. A
 * sealed file (the core's STREAM format) starts with its own header and is null
 * here: that is the point.
 */
function sniffMedia(head) {
  const b = head;
  const at = (i, ...bytes) => bytes.every((v, k) => b[i + k] === v);
  const ascii = (i, s) => b.length >= i + s.length && b.toString("latin1", i, i + s.length) === s;
  if (b.length < 4) return null;
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (ascii(0, "GIF8")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return "audio/wav";
  if (ascii(0, "%PDF")) return "application/pdf";
  if (ascii(0, "OggS")) return "audio/ogg";
  if (ascii(0, "#!AMR")) return "audio/amr";
  if (ascii(0, "caff")) return "audio/x-caf";
  if (ascii(0, "ID3")) return "audio/mpeg";
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "audio/aac";
  if (ascii(4, "ftyp")) {
    const brand = b.toString("latin1", 8, 12);
    if (/^(heic|heix|hevc|mif1|msf1|avif)/.test(brand)) return "image/heif";
    if (/^(M4A |M4B )/.test(brand)) return "audio/mp4";
    if (/^qt/.test(brand)) return "video/quicktime";
    return "video/mp4";
  }
  return null;
}

/**
 * Shannon entropy of `buf` in bits per byte (0..8). Ciphertext and compressed data
 * read near 8; text and SQLite pages far below. A hint, never a verdict.
 */
function entropy(buf) {
  if (buf.length === 0) return 0;
  const counts = new Array(256).fill(0);
  for (const byte of buf) counts[byte]++;
  let h = 0;
  for (const c of counts) {
    if (c === 0) continue;
    const p = c / buf.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// ---------------------------------------------------------------------------
// SQLite: plaintext or not, and where in the file a hit lies
// ---------------------------------------------------------------------------

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/**
 * The header of a PLAINTEXT SQLite database, or null when `buf` does not start
 * as one (an SQLCipher file's first page is ciphertext from byte 0).
 */
function sqliteHeader(buf) {
  if (buf.length < 100 || !buf.subarray(0, 16).equals(SQLITE_MAGIC)) return null;
  const raw = buf.readUInt16BE(16);
  const pageSize = raw === 1 ? 65536 : raw;
  return {
    pageSize,
    pageCount: buf.readUInt32BE(28),
    firstFreelistTrunk: buf.readUInt32BE(32),
    freelistCount: buf.readUInt32BE(36),
    // 1 = rollback journal, 2 = WAL (bytes 18/19, write/read version)
    walMode: buf[18] === 2 || buf[19] === 2,
  };
}

/**
 * The set of page numbers (1-based) on the freelist of a plaintext database:
 * trunk pages and the leaf pages they list. A deleted row's bytes sit here when
 * `secure_delete` is off. A malformed chain stops the walk (it never loops).
 */
function freelistPages(buf, header) {
  const pages = new Set();
  let trunk = header.firstFreelistTrunk;
  const maxPages = Math.floor(buf.length / header.pageSize);
  while (trunk > 0 && trunk <= maxPages && !pages.has(trunk)) {
    pages.add(trunk);
    const base = (trunk - 1) * header.pageSize;
    const next = buf.readUInt32BE(base);
    const leafCount = buf.readUInt32BE(base + 4);
    const maxLeaves = Math.min(leafCount, (header.pageSize - 8) / 4);
    for (let i = 0; i < maxLeaves; i++) {
      const leaf = buf.readUInt32BE(base + 8 + i * 4);
      if (leaf > 0 && leaf <= maxPages) pages.add(leaf);
    }
    trunk = next;
  }
  return pages;
}

/** Where a hit at `offset` lies in a plaintext database: its page and whether that page is free. */
function locateInDatabase(offset, header, freePages) {
  const page = Math.floor(offset / header.pageSize) + 1;
  return { page, region: freePages.has(page) ? "freelist" : "in-use page" };
}

const WAL_MAGICS = new Set([0x377f0682, 0x377f0683]);
const WAL_HEADER = 32;
const WAL_FRAME_HEADER = 24;

/**
 * The header of a WAL file, or null. SQLCipher leaves the WAL header and the frame
 * headers in the clear and encrypts the page images, so this reads either kind.
 */
function walHeader(buf) {
  if (buf.length < WAL_HEADER || !WAL_MAGICS.has(buf.readUInt32BE(0))) return null;
  const pageSize = buf.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536) return null;
  const frameSize = WAL_FRAME_HEADER + pageSize;
  return {
    pageSize,
    checkpointSeq: buf.readUInt32BE(12),
    salt1: buf.readUInt32BE(16),
    salt2: buf.readUInt32BE(20),
    frames: Math.floor((buf.length - WAL_HEADER) / frameSize),
  };
}

/**
 * Where a hit at `offset` lies in a WAL file: the frame, the database page it is an
 * image of, and whether the frame belongs to the current WAL generation. A frame
 * whose salts differ from the header's is left from before a checkpoint restarted
 * the log: SQLite ignores it, the bytes are still there.
 */
function locateInWal(offset, buf, header) {
  if (offset < WAL_HEADER) return { region: "wal header" };
  const frameSize = WAL_FRAME_HEADER + header.pageSize;
  const frame = Math.floor((offset - WAL_HEADER) / frameSize);
  const base = WAL_HEADER + frame * frameSize;
  if (base + WAL_FRAME_HEADER > buf.length) return { region: "wal tail", frame };
  const page = buf.readUInt32BE(base);
  const current =
    buf.readUInt32BE(base + 8) === header.salt1 && buf.readUInt32BE(base + 12) === header.salt2;
  return {
    frame,
    page,
    region: current ? "wal frame (current)" : "wal frame (stale, from an earlier generation)",
  };
}

// ---------------------------------------------------------------------------
// What a TEXT value is, said without saying the value
// ---------------------------------------------------------------------------

/**
 * The shape of a text value. `prose` (words and spaces) in a column is what a
 * plaintext message or name looks like; ciphertext reads as base64 or hex.
 */
function textShape(value) {
  if (value === null || value === undefined) return "null";
  const s = String(value);
  if (s.length === 0) return "empty";
  const t = s.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      JSON.parse(t);
      return "json";
    } catch {
      /* not JSON: judged below */
    }
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return "uuid";
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) return "timestamp";
  if (/^-?\d+(\.\d+)?$/.test(t)) return "number";
  if (t.length >= 16 && /^[0-9a-f]+$/i.test(t)) return "hex";
  // A storage key or slug (`anchat-device-accounts-v5`) before base64, which shares its alphabet.
  if (/^[a-z@][a-z0-9]*([-_:.][a-z0-9]+)+$/i.test(t)) return "token";
  if (t.length >= 16 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return "base64";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return "url";
  if (/\s/.test(t) && /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ]{2,}/.test(t)) return "prose";
  if (t.length <= 40) return "token";
  return "other";
}

/** Shape counts for a column's values: `{prose: 3, base64: 120}`. */
function shapeCounts(values) {
  const counts = {};
  for (const v of values) {
    const shape = textShape(v);
    counts[shape] = (counts[shape] || 0) + 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// JSON stores (AsyncStorage, prefs): fields whose NAME says they hold a secret
// ---------------------------------------------------------------------------

const SECRET_NAME = /(key|secret|token|seed|mnemonic|password|passphrase|private)/i;
/** Names that match the pattern and are not secrets. */
const NOT_SECRET =
  /^(keyId|key_id|keyVersion|key_version|cacheKey|storageKey|keys?Count|hasKey|tokenType|publicKey|public_key)$/i;

/**
 * The paths of every non-empty field whose name says it holds a secret, in a JSON
 * text and in JSON texts nested as string values (AsyncStorage keeps values as
 * JSON strings inside its own JSON). Names and paths only: never a value.
 */
function secretFieldPaths(jsonText, maxDepth = 8) {
  const found = [];
  let root;
  try {
    root = JSON.parse(jsonText);
  } catch {
    return found;
  }
  const visit = (node, path, depth) => {
    if (depth > maxDepth || node === null) return;
    if (typeof node === "string") {
      const t = node.trim();
      if ((t.startsWith("{") || t.startsWith("[")) && t.length > 1) {
        try {
          visit(JSON.parse(t), path + "<json>", depth + 1);
        } catch {
          /* a string, not nested JSON */
        }
      }
      return;
    }
    if (typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((child, i) => visit(child, `${path}[${i}]`, depth + 1));
      return;
    }
    for (const [name, child] of Object.entries(node)) {
      const childPath = path ? `${path}.${name}` : name;
      const filled = child !== null && child !== undefined && child !== "" && child !== false;
      if (filled && SECRET_NAME.test(name) && !NOT_SECRET.test(name) && typeof child !== "object") {
        found.push(childPath);
      }
      visit(child, childPath, depth + 1);
    }
  };
  visit(root, "", 0);
  return found;
}

/**
 * A storage key or path with the per-account ids taken out, so a report groups
 * `anchat-group-key-v4-<id>_<id>_3` lines and names no account.
 */
function genericName(name) {
  return String(name)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/[0-9a-f]{16,}/gi, "<hex>")
    .replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "<b58>");
}

module.exports = {
  canaryPatterns,
  base64Core,
  findAll,
  sniffMedia,
  entropy,
  sqliteHeader,
  freelistPages,
  locateInDatabase,
  walHeader,
  locateInWal,
  textShape,
  shapeCounts,
  secretFieldPaths,
  genericName,
};
