/**
 * What release:check hands gitleaks besides the archive (scripts/release-scan-lib.cjs):
 * the text of every native binary and resource table, which gitleaks skips
 * whole or cannot match (an ELF `.so`, a Mach-O, UTF-16 strings in
 * `resources.arsc`), read from the archive in memory, every entry covered.
 */
import { deflateRawSync } from "node:zlib";

/* eslint-disable @typescript-eslint/no-require-imports -- the scan is CommonJS, as the script loads it */
const scan = require("../../scripts/release-scan-lib.cjs") as {
  RUN_SEPARATOR: string;
  zipEntries(buf: Buffer): { name: string; size: number; read(): Buffer }[];
  nativeKind(name: string, head: Buffer): string | null;
  asciiRuns(buf: Buffer, min?: number): string;
  utf16Runs(buf: Buffer, min?: number): string;
  nativeTexts(buf: Buffer): {
    texts: { name: string; kind: string; ascii: string; utf16: string }[];
    kinds: Record<string, number>;
  };
  textFileName(index: number, name: string, form: string): string;
};
/* eslint-enable @typescript-eslint/no-require-imports */

// Shaped like an AWS access key id (gitleaks' aws-access-token), and no key at all.
// Joined at run time so the source never holds a key-shaped literal (the
// repository's own push scan reads it).
const TOKEN = ["AKIA", "Z2Q3R4S5T6U7V2WX"].join("");

/** A zip archive of `files`, each stored or deflated as asked: what an APK or IPA is. */
function zip(files: { name: string; data: Buffer; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const body = f.deflate ? deflateRawSync(f.data) : f.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(f.deflate ? 8 : 0, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(f.deflate ? 8 : 0, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const noise = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37) % 7));
const elf = Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
  noise(64),
  Buffer.from(TOKEN),
  noise(16),
]);
const machO = Buffer.concat([
  Buffer.from("cffaedfe0c000001", "hex"),
  noise(64),
  Buffer.from(`${TOKEN}\0`),
  noise(16),
]);
const fatMachO = Buffer.concat([
  Buffer.from("cafebabe00000002", "hex"),
  noise(64),
  Buffer.from(TOKEN),
  noise(8),
]);
const javaClass = Buffer.concat([Buffer.from("cafebabe00000034", "hex"), noise(32)]);
const arsc = Buffer.concat([
  noise(40),
  Buffer.from(`x${TOKEN}`, "utf16le"),
  noise(9),
  Buffer.from(TOKEN, "utf16le"),
]);

describe("the native text release:check scans", () => {
  const archive = zip([
    { name: "AndroidManifest.xml", data: Buffer.from("<manifest/>") },
    { name: "lib/arm64-v8a/libplanted.so", data: elf, deflate: true },
    { name: "Payload/AnChat.app/AnChat", data: machO },
    { name: "Payload/AnChat.app/Frameworks/X.framework/X", data: fatMachO, deflate: true },
    { name: "DebugProbesKt.bin", data: javaClass },
    { name: "resources.arsc", data: arsc, deflate: true },
  ]);

  it("reads every entry of the archive in memory, stored or deflated", () => {
    const entries = scan.zipEntries(archive);
    expect(entries.map(e => e.name)).toHaveLength(6);
    expect(entries.find(e => e.name === "lib/arm64-v8a/libplanted.so")!.read()).toEqual(elf);
    expect(() => scan.zipEntries(Buffer.from("not a zip"))).toThrow("not a zip archive");
  });

  it("finds a token planted in an ELF, a Mach-O (thin and fat) and UTF-16 strings", () => {
    const { texts, kinds } = scan.nativeTexts(archive);
    // MUTATION: native entries left to gitleaks, which skips them — the planted tokens pass.
    expect(kinds).toEqual({ elf: 1, macho: 2, arsc: 1 });
    for (const t of texts) {
      expect([t.name, `${t.ascii}\n${t.utf16}`.includes(TOKEN)]).toEqual([t.name, true]);
    }
    // MUTATION: no UTF-16 pass (`strings -el`) — the resource table's strings unread.
    const table = texts.find(t => t.kind === "arsc")!;
    expect(table.ascii.includes(TOKEN)).toBe(false);
    expect(table.utf16.split(scan.RUN_SEPARATOR)).toEqual(
      expect.arrayContaining([`x${TOKEN}`, TOKEN]),
    );
    // A Java class shares a fat Mach-O's magic and is no binary to read.
    expect(texts.map(t => t.name)).not.toContain("DebugProbesKt.bin");
  });

  it("classifies by bytes, never by name", () => {
    expect(scan.nativeKind("anything", elf.subarray(0, 8))).toBe("elf");
    expect(scan.nativeKind("no-extension", machO.subarray(0, 8))).toBe("macho");
    expect(scan.nativeKind("x.so", Buffer.from("text...."))).toBeNull();
    expect(scan.nativeKind("base/resources.arsc", Buffer.alloc(8))).toBe("arsc");
  });

  it("keeps each string on its own line, apart from the next", () => {
    // OpenSSL's "Private-Key:" and the next string are two strings, not an assignment.
    const runs = scan.asciiRuns(Buffer.from("Private-Key:\0pkey_ecd_digestverify25519\0ab\0"));
    expect(runs).toBe(`Private-Key:${scan.RUN_SEPARATOR}pkey_ecd_digestverify25519`);
    expect(scan.textFileName(7, "lib/arm64-v8a/libcrypto.so", "ascii")).toBe(
      "00007-lib_arm64-v8a_libcrypto.so.ascii.txt",
    );
  });
});
