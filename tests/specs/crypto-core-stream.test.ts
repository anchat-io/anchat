/**
 * The encrypted-file format through the app's door to the core (version 2): `@/data/crypto/core/files`, which Jest maps to the SAME
 * Rust crate built as a Node addon (tests/jest.config.cjs).
 *
 * `tests/vectors/crypto-core-stream.json` was written by
 * `tests/scripts/crypto-core-stream-vectors.mjs` from @noble/ciphers and node:crypto —
 * not by the crate — and `cargo test` (native/crypto-core/tests/stream_vectors.rs)
 * reads the same file: a vector is checked through both doors. Here each sealed
 * case must come out byte for byte, in memory and file to file, and each refusal
 * must arrive in the app's own types, by name.
 *
 * RULE FOR THIS FILE: every assertion traces to the stated stream format.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  decryptBytes,
  decryptFile,
  encryptBytes,
  encryptBytesDerand,
  encryptFile,
  encryptFileDerand,
  fileFormat,
  pathOf,
  reencryptFile,
  SealedFileError,
  sealedFileSize,
} from "@/data/crypto/core/files";
import { CryptoAuthenticationError } from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { MissingSuiteError, SuiteScopeError } from "@/data/crypto/v2/cipherSuite";

type Case = Record<string, any>;
const vectors = JSON.parse(
  readFileSync(resolve(__dirname, "../vectors/crypto-core-stream.json"), "utf8"),
) as { format: Case; seal: Case[]; refuse: Case[] };

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function det(label: string, n: number): Uint8Array {
  const out: Buffer[] = [];
  let block = createHash("sha256").update(label).digest();
  while (out.length * 32 < n) {
    out.push(block);
    block = createHash("sha256").update(block).digest();
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, n));
}

const caseNamed = (name: string) => vectors.seal.find(c => c.name === name)!;
const plainOf = (c: Case) => det(c.plain_label, c.plain_bytes);
const sealedOf = (c: Case) => encryptBytesDerand(unhex(c.key), unhex(c.nonce_prefix), plainOf(c));

function edited(base: Uint8Array, edit: Case | undefined): Uint8Array {
  if (!edit) return base;
  const header = vectors.format.header_bytes as number;
  const sealedChunk = (vectors.format.chunk_bytes + vectors.format.tag_bytes) as number;
  const at = (i: number) => header + i * sealedChunk;
  const b = Buffer.from(base);
  switch (edit.op) {
    case "replace":
      Buffer.from(edit.hex, "hex").copy(b, edit.at);
      return b;
    case "cut":
      return b.subarray(0, edit.keep);
    case "append":
      return Buffer.concat([b, Buffer.from(edit.hex, "hex")]);
    case "append_chunk":
      return Buffer.concat([b, b.subarray(at(edit.index), at(edit.index + 1))]);
    case "drop_chunk":
      return Buffer.concat([
        b.subarray(0, at(edit.index)),
        b.subarray(at(edit.index + (edit.count ?? 1))),
      ]);
    case "swap_chunks": {
      const out = Buffer.from(b);
      b.subarray(at(edit.b), at(edit.b + 1)).copy(out, at(edit.a));
      b.subarray(at(edit.a), at(edit.a + 1)).copy(out, at(edit.b));
      return out;
    }
    case "copy_chunk": {
      const out = Buffer.from(b);
      b.subarray(at(edit.from), at(edit.from + 1)).copy(out, at(edit.to));
      return out;
    }
    case "flip":
      b[edit.at] ^= 1;
      return b;
    case "header_of":
      Buffer.from(sealedOf(caseNamed(edit.case)).subarray(0, header)).copy(b, 0);
      return b;
    case "object":
      return Buffer.from(edit.hex, "hex");
    default:
      throw new Error(`unknown edit ${edit.op}`);
  }
}

/** What the app's door must throw for a refusal of the vectors. */
function expectRefusal(err: unknown, r: Case): void {
  switch (r.error) {
    case "MissingSuite":
      expect(err).toBeInstanceOf(MissingSuiteError);
      return;
    case "UnexpectedSuite":
      // The vectors' other suite is 2, a SESSION suite: a file
      // is never a session's object, so the registry names the scope. (An unknown
      // suite is UnsupportedSuiteError: suite-scope.test.ts.)
      expect(err).toBeInstanceOf(SuiteScopeError);
      expect((err as SuiteScopeError).suite).toBe(r.fields.declared);
      return;
    default:
      expect(err).toBeInstanceOf(SealedFileError);
      expect((err as SealedFileError).kind).toBe(r.error);
      // The bindings name the fields in camelCase; the vectors as the crate does.
      expect((err as SealedFileError).detail).toEqual(
        Object.fromEntries(
          Object.entries(r.fields ?? {}).map(([k, v]) => [
            k.replace(/_([a-z])/g, (_m: string, ch: string) => ch.toUpperCase()),
            v,
          ]),
        ),
      );
  }
}

let dir: string;
beforeAll(() => {
  runRngHealthCheck();
  dir = mkdtempSync(join(tmpdir(), "anchat-stream-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("The format is the one the vectors state", () => {
  it("states its sizes as the vectors do", () => {
    expect(fileFormat()).toEqual({
      headerBytes: vectors.format.header_bytes,
      chunkBytes: vectors.format.chunk_bytes,
      tagBytes: vectors.format.tag_bytes,
    });
  });

  it("the sealed size is a function of the padded size alone", () => {
    for (const c of vectors.seal) {
      expect(sealedFileSize(c.plain_bytes)).toBe(c.sealed_bytes);
      expect(c.sealed_bytes).toBe(
        vectors.format.header_bytes +
          c.padded_bytes +
          vectors.format.tag_bytes * Math.ceil(c.padded_bytes / vectors.format.chunk_bytes),
      );
    }
    // 65 + P + 16 per chunk; an empty file is the 1 KiB floor in one chunk (every object under 1 KiB is one size).
    expect(sealedFileSize(0)).toBe(65 + 1024 + 16);
    // Every plaintext that pads to the same P seals to the same size.
    expect(sealedFileSize(0)).toBe(sealedFileSize(1016));
    expect(sealedFileSize(1017)).toBeGreaterThan(sealedFileSize(1016));
    // 500 MiB + 8 pads up to a multiple of 8 MiB (E = 28, S = 5, z = 23): 504 MiB.
    const padded = 504 * 1024 * 1024;
    expect(sealedFileSize(500 * 1024 * 1024)).toBe(65 + padded + 16 * (padded / 65536));
  });
});

describe("Every case seals to the vectors' bytes, in memory and file to file", () => {
  for (const c of vectors.seal) {
    it(c.name, async () => {
      const plain = plainOf(c);
      expect(sha(plain)).toBe(c.plain_sha256);
      const sealed = sealedOf(c);
      expect(sealed.length).toBe(c.sealed_bytes);
      expect(sha(sealed)).toBe(c.sealed_sha256);
      expect(hex(sealed.subarray(0, vectors.format.header_bytes))).toBe(c.header);
      if (c.sealed_hex) expect(hex(sealed)).toBe(c.sealed_hex);
      expect(hex(decryptBytes(unhex(c.key), sealed))).toBe(hex(plain));

      const p = join(dir, `${c.name}.plain`);
      const s = `file://${join(dir, `${c.name}.sealed`)}`;
      const o = join(dir, `${c.name}.opened`);
      writeFileSync(p, plain);
      const info = await encryptFileDerand(p, s, unhex(c.key), unhex(c.nonce_prefix));
      expect(sha(readFileSync(pathOf(s)))).toBe(c.sealed_sha256);
      expect(info).toEqual({
        header: unhex(c.header),
        plainBytes: c.plain_bytes,
        sealedBytes: c.sealed_bytes,
        plainSha256: c.plain_sha256,
      });
      expect(await decryptFile(s, o, unhex(c.key))).toEqual({
        plainBytes: c.plain_bytes,
        plainSha256: c.plain_sha256,
      });
      expect(sha(readFileSync(o))).toBe(c.plain_sha256);
    });
  }
});

describe("A refusal is named, in memory and file to file, and leaves no output", () => {
  vectors.refuse.forEach((r, k) => {
    it(r.name, async () => {
      const c = caseNamed(r.case);
      const bytes = edited(sealedOf(c), r.edit);
      const key = unhex(r.key ?? c.key);
      let caught: unknown = null;
      try {
        decryptBytes(key, bytes);
      } catch (e) {
        caught = e;
      }
      expectRefusal(caught, r);

      const s = join(dir, `refuse-${k}.sealed`);
      const o = join(dir, `refuse-${k}.opened`);
      writeFileSync(s, bytes);
      expectRefusal(await decryptFile(s, o, key).catch(e => e), r);
      expect(existsSync(o)).toBe(false);
    });
  });

  it("no partial plaintext is left beside any refused output", () => {
    expect(readdirSync(dir).filter(f => f.endsWith(".part"))).toEqual([]);
  });

  it("a refusal is never mistaken for a fault of the core's other AEADs", () => {
    // The two error enums share tags (MissingSuite, Internal); each keeps its own type.
    let caught: unknown;
    try {
      decryptBytes(new Uint8Array(32), new Uint8Array(Buffer.from("ANCHGCM1 and the rest")));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SealedFileError);
    expect(caught).not.toBeInstanceOf(CryptoAuthenticationError);
    expect((caught as SealedFileError).kind).toBe("LegacyEnvelope");
  });
});

describe("Fresh seals, re-seals and frames", () => {
  it("a fresh nonce prefix per file: the same content seals to other bytes", () => {
    const key = new Uint8Array(32).fill(5);
    const a = encryptBytes(key, Buffer.from("same"));
    const b = encryptBytes(key, Buffer.from("same"));
    expect(hex(a)).not.toBe(hex(b));
    expect(Buffer.from(decryptBytes(key, a)).toString()).toBe("same");
  });

  it("a re-seal opens under the new key only", async () => {
    const c = caseNamed("multi");
    const s = join(dir, "reseal.src");
    const o = join(dir, "reseal.out");
    writeFileSync(s, sealedOf(c));
    const newKey = new Uint8Array(32).fill(42);
    const out = await reencryptFile(s, o, unhex(c.key), newKey);
    expect(out.plainSha256).toBe(c.plain_sha256);
    expect(sha(decryptBytes(newKey, readFileSync(o)))).toBe(c.plain_sha256);
    expect(() => decryptBytes(unhex(c.key), readFileSync(o))).toThrow(SealedFileError);
  });

  it("a frame surrounds the sealed stream and nothing else changes", async () => {
    const p = join(dir, "framed.plain");
    const o = join(dir, "framed.sealed");
    writeFileSync(p, Buffer.alloc(70_000, 9));
    const key = new Uint8Array(32).fill(3);
    const head = Buffer.from("--b\r\n\r\n");
    const tail = Buffer.from("\r\n--b--\r\n");
    const info = await encryptFile(p, o, key, { head, tail });
    const body = readFileSync(o);
    expect(body.length).toBe(head.length + info.sealedBytes + tail.length);
    const inner = body.subarray(head.length, body.length - tail.length);
    expect(Buffer.from(decryptBytes(key, inner)).equals(Buffer.alloc(70_000, 9))).toBe(true);
  });

  it("a file URI is opened at its path, percent-escapes decoded", () => {
    expect(pathOf("file:///var/mobile/My%20File.jpg")).toBe("/var/mobile/My File.jpg");
    expect(pathOf("/already/a/path")).toBe("/already/a/path");
  });
});
