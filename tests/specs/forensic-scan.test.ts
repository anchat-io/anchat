/**
 * The pure parts of the forensic scan (scripts/forensic/scan-lib.cjs):
 * a canary is found in every encoding a phone stores text in, a hit is placed on
 * the database page or WAL frame it lies in (freelist vs in use, current vs stale
 * frame), a picture or sound in the clear is named, a text value is described by
 * its shape alone, and a JSON field that holds a secret is named, never shown.
 *
 * The SQLite and WAL files below are built by hand to the file-format spec
 * (sqlite.org/fileformat2.html): the scan is run against real pulls, and these
 * pin what each byte offset means.
 */

interface Pattern {
  encoding: string;
  bytes: Buffer;
}
interface DbHeader {
  pageSize: number;
  pageCount: number;
  firstFreelistTrunk: number;
  freelistCount: number;
  walMode: boolean;
}
interface WalHeader {
  pageSize: number;
  checkpointSeq: number;
  salt1: number;
  salt2: number;
  frames: number;
}
interface Lib {
  canaryPatterns(canary: string): Pattern[];
  base64Core(bytes: Buffer, shift: number): string;
  findAll(haystack: Buffer, needle: Buffer): number[];
  sniffMedia(head: Buffer): string | null;
  entropy(buf: Buffer): number;
  sqliteHeader(buf: Buffer): DbHeader | null;
  freelistPages(buf: Buffer, header: DbHeader): Set<number>;
  locateInDatabase(
    offset: number,
    header: DbHeader,
    free: Set<number>,
  ): { page: number; region: string };
  walHeader(buf: Buffer): WalHeader | null;
  locateInWal(
    offset: number,
    buf: Buffer,
    header: WalHeader,
  ): { region: string; frame?: number; page?: number };
  textShape(value: unknown): string;
  shapeCounts(values: unknown[]): Record<string, number>;
  secretFieldPaths(jsonText: string): string[];
  genericName(name: string): string;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/forensic/scan-lib.cjs");

const CANARY = "fc-canary-7Q2 orchid";

describe("canary patterns", () => {
  it("finds the canary as UTF-8, UTF-16LE, UTF-16BE and base64 at any alignment", () => {
    const patterns = lib.canaryPatterns(CANARY);
    const find = (hay: Buffer) =>
      patterns.filter(p => lib.findAll(hay, p.bytes).length > 0).map(p => p.encoding);

    expect(find(Buffer.from(`x${CANARY}y`, "utf8"))).toContain("utf8");
    expect(find(Buffer.from(`x${CANARY}y`, "utf16le"))).toContain("utf16le");
    const be = Buffer.from(`x${CANARY}y`, "utf16le");
    be.swap16();
    expect(find(be)).toContain("utf16be");
    for (const prefix of ["", "a", "ab", "abc", "abcd"]) {
      const b64 = Buffer.from(
        Buffer.from(`${prefix}${CANARY}tail`, "utf8").toString("base64"),
        "ascii",
      );
      expect(find(b64).some(e => e.startsWith("base64+"))).toBe(true);
    }
  });

  it("does not find a different string", () => {
    const patterns = lib.canaryPatterns(CANARY);
    const hay = Buffer.from("fc-canary-7Q2 orchie and other words", "utf8");
    expect(patterns.some(p => lib.findAll(hay, p.bytes).length > 0)).toBe(false);
  });

  it("refuses a canary short enough to match noise", () => {
    expect(() => lib.canaryPatterns("abc")).toThrow(/at least 6/);
  });

  it("finds overlapping occurrences", () => {
    expect(lib.findAll(Buffer.from("aaaa"), Buffer.from("aa"))).toEqual([0, 1, 2]);
  });
});

describe("media in the clear", () => {
  const head = (...bytes: number[]) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(32)]);
  const ascii = (s: string) => Buffer.concat([Buffer.from(s, "latin1"), Buffer.alloc(32)]);

  it("names pictures, sounds, video and PDF by their magic", () => {
    expect(lib.sniffMedia(head(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(lib.sniffMedia(head(0x89, 0x50, 0x4e, 0x47))).toBe("image/png");
    expect(lib.sniffMedia(ascii("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(lib.sniffMedia(ascii("\0\0\0\x18ftypheic"))).toBe("image/heif");
    expect(lib.sniffMedia(ascii("\0\0\0\x18ftypM4A "))).toBe("audio/mp4");
    expect(lib.sniffMedia(ascii("\0\0\0\x18ftypisom"))).toBe("video/mp4");
    expect(lib.sniffMedia(ascii("%PDF-1.7"))).toBe("application/pdf");
    expect(lib.sniffMedia(ascii("caff"))).toBe("audio/x-caf");
  });

  it("names nothing for random bytes (a sealed file)", () => {
    const sealed = Buffer.from(
      "a3f19c0e5b7d2286c4e90f1d3b5a7c9e0123456789abcdef0011223344556677",
      "hex",
    );
    expect(lib.sniffMedia(sealed)).toBeNull();
  });
});

describe("SQLite: where a hit lies", () => {
  const PAGE = 1024;
  // Four pages: 1 header + schema, 2 in use, 3 a freelist trunk listing leaf 4.
  function database(): Buffer {
    const buf = Buffer.alloc(PAGE * 4);
    buf.write("SQLite format 3\0", 0, "latin1");
    buf.writeUInt16BE(PAGE, 16);
    buf[18] = 2;
    buf[19] = 2;
    buf.writeUInt32BE(4, 28);
    buf.writeUInt32BE(3, 32);
    buf.writeUInt32BE(2, 36);
    const trunk = 2 * PAGE;
    buf.writeUInt32BE(0, trunk);
    buf.writeUInt32BE(1, trunk + 4);
    buf.writeUInt32BE(4, trunk + 8);
    buf.write(CANARY, PAGE + 100, "utf8");
    buf.write(CANARY, 3 * PAGE + 200, "utf8");
    return buf;
  }

  it("reads a plaintext header and its freelist", () => {
    const buf = database();
    const header = lib.sqliteHeader(buf)!;
    expect(header).toMatchObject({ pageSize: PAGE, pageCount: 4, freelistCount: 2, walMode: true });
    expect([...lib.freelistPages(buf, header)].sort()).toEqual([3, 4]);
  });

  it("places a hit on an in-use page or on the freelist", () => {
    const buf = database();
    const header = lib.sqliteHeader(buf)!;
    const free = lib.freelistPages(buf, header);
    const [inUse, freed] = lib.findAll(buf, Buffer.from(CANARY, "utf8"));
    expect(lib.locateInDatabase(inUse, header, free)).toEqual({ page: 2, region: "in-use page" });
    expect(lib.locateInDatabase(freed, header, free)).toEqual({ page: 4, region: "freelist" });
  });

  it("says an SQLCipher file is not a plaintext database", () => {
    const cipher = Buffer.alloc(4096);
    for (let i = 0; i < cipher.length; i++) cipher[i] = (i * 197 + 89) & 0xff;
    expect(lib.sqliteHeader(cipher)).toBeNull();
  });

  it("never loops on a freelist chain that points at itself", () => {
    const buf = database();
    buf.writeUInt32BE(3, 2 * PAGE); // the trunk names itself as the next trunk
    expect([...lib.freelistPages(buf, lib.sqliteHeader(buf)!)].sort()).toEqual([3, 4]);
  });
});

describe("WAL: current and stale frames", () => {
  const PAGE = 512;
  function wal(): Buffer {
    const frame = 24 + PAGE;
    const buf = Buffer.alloc(32 + 2 * frame);
    buf.writeUInt32BE(0x377f0682, 0);
    buf.writeUInt32BE(3007000, 4);
    buf.writeUInt32BE(PAGE, 8);
    buf.writeUInt32BE(9, 12);
    buf.writeUInt32BE(0x11111111, 16);
    buf.writeUInt32BE(0x22222222, 20);
    // frame 0: this generation, an image of page 5
    buf.writeUInt32BE(5, 32);
    buf.writeUInt32BE(0x11111111, 32 + 8);
    buf.writeUInt32BE(0x22222222, 32 + 12);
    buf.write(CANARY, 32 + 24 + 10, "utf8");
    // frame 1: an earlier generation's salts, an image of page 7
    buf.writeUInt32BE(7, 32 + frame);
    buf.writeUInt32BE(0x0a0a0a0a, 32 + frame + 8);
    buf.writeUInt32BE(0x0b0b0b0b, 32 + frame + 12);
    buf.write(CANARY, 32 + frame + 24 + 10, "utf8");
    return buf;
  }

  it("reads the header and counts frames", () => {
    expect(lib.walHeader(wal())).toMatchObject({ pageSize: PAGE, checkpointSeq: 9, frames: 2 });
  });

  it("places a hit in a current frame or in a stale one", () => {
    const buf = wal();
    const header = lib.walHeader(buf)!;
    const [a, b] = lib.findAll(buf, Buffer.from(CANARY, "utf8"));
    expect(lib.locateInWal(a, buf, header)).toEqual({
      frame: 0,
      page: 5,
      region: "wal frame (current)",
    });
    expect(lib.locateInWal(b, buf, header)).toEqual({
      frame: 1,
      page: 7,
      region: "wal frame (stale, from an earlier generation)",
    });
  });

  it("is not a WAL without its magic", () => {
    expect(lib.walHeader(Buffer.alloc(1024))).toBeNull();
  });
});

describe("the shape of a text value, never the value", () => {
  it("tells prose from ciphertext and ids", () => {
    expect(lib.textShape("see you at the harbour at nine")).toBe("prose");
    expect(lib.textShape("θα τα πούμε αύριο")).toBe("prose");
    expect(lib.textShape("q83v9mF0bH1+YWxsb3dlZC9vbmx5PT0yMDI2LTExLTIz")).toBe("base64");
    expect(lib.textShape("deadbeefcafebabe0011223344556677")).toBe("hex");
    expect(lib.textShape("4f8a1c2e-9b3d-4e5f-8a7b-6c5d4e3f2a1b")).toBe("uuid");
    expect(lib.textShape("2026-11-23T10:00:00Z")).toBe("timestamp");
    expect(lib.textShape('{"a":1}')).toBe("json");
    expect(lib.textShape("anchat-device-accounts-v5")).toBe("token");
    expect(lib.textShape("")).toBe("empty");
    expect(lib.textShape(null)).toBe("null");
  });

  it("counts shapes", () => {
    expect(lib.shapeCounts(["hi there", "dGhpcyBpcyBhIHRlc3QgdmFsdWU=", "ok go"])).toEqual({
      prose: 2,
      base64: 1,
    });
  });
});

describe("secret-named fields, by name only", () => {
  it("names a filled secret field, nested JSON strings included", () => {
    const store = JSON.stringify({
      accounts: JSON.stringify([{ rootId: "r", avatarEncryptionKey: "00ff", username: "u" }]),
      refreshToken: "",
      session: { jwt: "a.b.c", keyId: "k1", publicKey: "pk" },
    });
    expect(lib.secretFieldPaths(store)).toEqual(["accounts<json>[0].avatarEncryptionKey"]);
  });

  it("returns nothing for text that is not JSON", () => {
    expect(lib.secretFieldPaths("not json")).toEqual([]);
  });

  it("never returns a value", () => {
    const found = lib.secretFieldPaths(JSON.stringify({ seed: "SECRET-VALUE-123" }));
    expect(found).toEqual(["seed"]);
    expect(JSON.stringify(found)).not.toContain("SECRET-VALUE-123");
  });

  it("takes the account ids out of a storage name", () => {
    expect(
      lib.genericName(
        "anchat-group-key-v4-0123456789abcdef0123_4f8a1c2e-9b3d-4e5f-8a7b-6c5d4e3f2a1b_3",
      ),
    ).toBe("anchat-group-key-v4-<hex>_<uuid>_3");
  });
});

describe("entropy", () => {
  it("reads text low and spread bytes high", () => {
    expect(lib.entropy(Buffer.from("aaaaaaaaaaaaaaaa"))).toBe(0);
    const spread = Buffer.alloc(256 * 16);
    for (let i = 0; i < spread.length; i++) spread[i] = i & 0xff;
    expect(lib.entropy(spread)).toBeCloseTo(8, 5);
  });
});
