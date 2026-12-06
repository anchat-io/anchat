/**
 * release-scan-lib — what scripts/release-check.mjs reads out of a built app
 * for the leak scan (the operators' release notes): the archive's entries, read
 * in memory, and the text of every native binary and resource table, which
 * gitleaks would otherwise never see.
 *
 * gitleaks reads text files. It skips a native binary whole (an ELF `.so`, a
 * Mach-O executable, framework or extension: "scanned 0 bytes"), and a string
 * stored as UTF-16 (Android's `resources.arsc`) does not match its rules. A
 * token planted in either would pass a scan that reported "no leaks". So, as
 * `strings -a` and `strings -el` do, the printable ASCII runs and the
 * UTF-16LE runs of every such entry are written out as text and scanned with
 * the rest. Every entry of those kinds is covered or the check refuses.
 *
 * The archive is read here, never unpacked to disk: an APK's shrunk resource
 * names differ only in case (`res/-k.xml`, `res/-K.xml`) and would overwrite
 * each other on a case-insensitive file system. Pure: bytes in, bytes out
 * (tests/specs/release-scan.test.ts).
 */

const zlib = require("node:zlib");

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/**
 * The entries of a zip archive (an APK, AAB or IPA): `[{ name, size, read() }]`,
 * `read()` giving the entry's bytes. Throws by name on what it cannot read
 * (ZIP64, an unknown compression, a truncated archive), never skipping an entry.
 */
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip archive (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error("a ZIP64 archive: not read by this check");
  }
  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== CENTRAL) throw new Error(`entry ${n}: no central directory record`);
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) {
      throw new Error(`${name}: a ZIP64 entry, not read by this check`);
    }
    if (name.endsWith("/")) continue;
    const read = () => {
      if (buf.readUInt32LE(local) !== LOCAL) throw new Error(`${name}: no local header`);
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + compressed);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`${name}: compression method ${method}, not read by this check`);
    };
    entries.push({ name, size, read });
  }
  return entries;
}

const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const FAT_MAGICS = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf]);

/**
 * Which native kind an entry is: "elf", "macho", "arsc", or null, from its
 * first 8 bytes (an ELF or Mach-O, fat or thin, whatever its name), and the
 * resource table by name. 0xCAFEBABE starts a fat Mach-O AND a Java class (an
 * APK's `DebugProbesKt.bin` is one): a fat header's next word counts its
 * architectures (a handful), a class's is its version (major 45 and up).
 */
function nativeKind(name, head) {
  if (/(^|\/)resources\.arsc$/.test(name)) return "arsc";
  if (head.length < 4) return null;
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return "elf";
  const magic = head.readUInt32BE(0);
  if (MACHO_MAGICS.has(magic)) return "macho";
  if (FAT_MAGICS.has(magic)) {
    if (head.length < 8) return null;
    const second = magic === 0xbebafeca ? head.readUInt32LE(4) : head.readUInt32BE(4);
    return second > 0 && second < 45 ? "macho" : null;
  }
  return null;
}

const printable = b => (b >= 0x20 && b <= 0x7e) || b === 0x09;

/**
 * What separates two runs in a text file: a line of its own that no gitleaks
 * rule reads as part of a key or a value. Runs are separate strings in the
 * binary; joined by a bare newline, OpenSSL's "Private-Key:" label and the
 * next string read as an assignment (generic-api-key).
 * A secret inside one string stays whole on its own line.
 */
const RUN_SEPARATOR = "\n~\n";

/** `strings -a -n <min>`: the printable ASCII runs of `buf`, one a line. */
function asciiRuns(buf, min = 4) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= buf.length; i++) {
    if (i < buf.length && printable(buf[i])) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start >= min) out.push(buf.toString("latin1", start, i));
      start = -1;
    }
  }
  return out.join(RUN_SEPARATOR);
}

/** `strings -el -n <min>`: the UTF-16LE runs of printable characters, at either byte alignment. */
function utf16Runs(buf, min = 4) {
  const out = [];
  for (const align of [0, 1]) {
    let start = -1;
    let i = align;
    for (; i + 1 < buf.length; i += 2) {
      if (printable(buf[i]) && buf[i + 1] === 0) {
        if (start < 0) start = i;
      } else if (start >= 0) {
        if ((i - start) / 2 >= min) out.push(buf.toString("utf16le", start, i));
        start = -1;
      }
    }
    if (start >= 0 && (i - start) / 2 >= min) out.push(buf.toString("utf16le", start, i));
  }
  return out.join(RUN_SEPARATOR);
}

/**
 * The text of every native entry of an archive: `{ texts: [{ name, kind, ascii,
 * utf16 }], kinds: { elf, macho, arsc } }`. Every entry is looked at; one that
 * cannot be read throws (zipEntries), so none is passed over.
 */
function nativeTexts(archive) {
  const texts = [];
  const kinds = { elf: 0, macho: 0, arsc: 0 };
  for (const e of zipEntries(archive)) {
    const bytes = e.read();
    const kind = nativeKind(e.name, bytes.subarray(0, 8));
    if (!kind) continue;
    kinds[kind] += 1;
    texts.push({ name: e.name, kind, ascii: asciiRuns(bytes), utf16: utf16Runs(bytes) });
  }
  return { texts, kinds };
}

/** A file name for an entry's text, unique by its index and safe on any file system. */
function textFileName(index, name, form) {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120);
  return `${String(index).padStart(5, "0")}-${safe}.${form}.txt`;
}

module.exports = {
  RUN_SEPARATOR,
  zipEntries,
  nativeKind,
  asciiRuns,
  utf16Runs,
  nativeTexts,
  textFileName,
};
