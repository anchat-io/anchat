/**
 * Encrypted files, in the core's one format (`native/crypto-core/src/stream.rs`; version 2): every attachment on the
 * storage network and every file kept at rest under `accounts/`. The stream is
 * padded to a Padmé length and its true length rides inside the last chunk, so a
 * sealed size says only the padded one: it maps a plaintext size to a sealed size
 * (`sealedFileSize`) and never back.
 *
 * FILE TO FILE. `encryptFile` / `decryptFile` / `reencryptFile` hand the core two
 * paths and a key; the core reads and writes a 64 KiB chunk at a time on a worker
 * thread, so a 500 MB file never crosses the bridge and never sits whole in memory
 * on either side of it. `encryptBytes` / `decryptBytes` are the same format for
 * what is already in memory (a rendered thumbnail, a fetched avatar) — never a
 * picked file, a download or a recording.
 *
 * A refusal is named (`SealedFileError.kind`): the retired AES-GCM envelope, a
 * truncated stream, data after the last chunk, a dropped or reordered chunk, a
 * header from another stream, the wrong key. The suite facts keep the app's own
 * classes (`cipherSuite.ts`).
 */

import { Buffer } from "buffer";

import {
  CURRENT_SUITE,
  declinedSuiteError,
  MissingSuiteError,
  suiteByte,
  SuiteMismatchError,
} from "../v2/cipherSuite";
import { CryptoCoreError, RngHealthCheckError } from "./errors";
import { nativeCore as core } from "./native";

/** Every way the bytes of a sealed file can be refused (the core's own names). */
export type SealedFileRefusal =
  | "LegacyEnvelope"
  | "NotASealedFile"
  | "FileVersionRetired"
  | "UnsupportedVersion"
  | "UnsupportedChunkSize"
  | "HeaderTruncated"
  | "HeaderAuthenticationFailed"
  | "HeaderSwapped"
  | "Malformed"
  | "PaddingNotCanonical"
  | "Truncated"
  | "TrailingData"
  | "ChunkDropped"
  | "ChunkReordered"
  | "ChunkTampered";

const REFUSALS: ReadonlySet<string> = new Set<SealedFileRefusal>([
  "LegacyEnvelope",
  "NotASealedFile",
  "FileVersionRetired",
  "UnsupportedVersion",
  "UnsupportedChunkSize",
  "HeaderTruncated",
  "HeaderAuthenticationFailed",
  "HeaderSwapped",
  "Malformed",
  "PaddingNotCanonical",
  "Truncated",
  "TrailingData",
  "ChunkDropped",
  "ChunkReordered",
  "ChunkTampered",
]);

/** A sealed file whose bytes were refused, and how. Never carries a key or content. */
export class SealedFileError extends Error {
  readonly kind: SealedFileRefusal;
  /** The core's fields for the refusal (a chunk index, a count, a version). */
  readonly detail: Readonly<Record<string, number>>;
  constructor(kind: SealedFileRefusal, detail: Record<string, number>) {
    const said = Object.entries(detail)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    super(`sealed file refused: ${kind}${said ? ` (${said})` : ""}`);
    this.name = "SealedFileError";
    this.kind = kind;
    this.detail = Object.freeze({ ...detail });
  }
}

/** A path the core could not open, read, write or rename: the disk, not the bytes. */
export class SealedFileIoError extends Error {
  readonly operation: string;
  constructor(operation: string, reason: string) {
    super(`${operation} failed: ${reason}`);
    this.name = "SealedFileIoError";
    this.operation = operation;
  }
}

/** The file being sealed changed size while the core read it. */
export class SealedFileInputChangedError extends Error {
  constructor() {
    super("the file changed while it was being sealed");
    this.name = "SealedFileInputChangedError";
  }
}

const TYPE_NAME = Symbol.for("typeName");
const WHAT = "sealed file";

/** Translate a `FileCryptoError` of the bindings; anything else passes unchanged. */
export function mapFileCryptoError(e: unknown): unknown {
  if (typeof e !== "object" || e === null) return e;
  if ((e as Record<symbol, unknown>)[TYPE_NAME] !== "FileCryptoError") return e;
  const tag = String((e as { tag?: unknown }).tag);
  const inner = ((e as { inner?: unknown }).inner ?? {}) as Record<string, unknown>;
  const reason = typeof inner.reason === "string" ? inner.reason : "";
  if (REFUSALS.has(tag)) {
    const detail: Record<string, number> = {};
    for (const [k, v] of Object.entries(inner)) detail[k] = Number(v);
    return new SealedFileError(tag as SealedFileRefusal, detail);
  }
  switch (tag) {
    case "MissingSuite":
      return new MissingSuiteError(WHAT);
    case "UnexpectedSuite": {
      const declared = Number(inner.declared);
      // One it does not know: intact, and readable by a newer build. A session
      // suite: a file is never a session's object (`SuiteScopeError`).
      // Another suite of every object, other than the one it reads under: an edit.
      return (
        declinedSuiteError(declared, WHAT) ??
        new SuiteMismatchError(WHAT, declared, Number(inner.expected))
      );
    }
    case "Io":
      return new SealedFileIoError(String(inner.operation), reason);
    case "InputChanged":
      return new SealedFileInputChangedError();
    case "InvalidKey":
      return new CryptoCoreError(
        "InvalidLength",
        `file key must be 32 bytes, got ${String(inner.got)}`,
      );
    case "NoSuiteNamed":
      return new CryptoCoreError("InvalidInput", "no cipher suite was named for the file");
    case "RngNotChecked":
      return new RngHealthCheckError("keygen attempted before the boot-time check passed");
    case "RngFailed":
      return new CryptoCoreError("RngFailed", reason);
    case "Internal":
      return new CryptoCoreError("Internal", reason);
    default:
      return e;
  }
}

function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw mapFileCryptoError(e);
  }
}

async function callAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapFileCryptoError(e);
  }
}

function ab(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const hexOf = (b: ArrayBuffer): string => Buffer.from(new Uint8Array(b)).toString("hex");

/** The suite every file is sealed and read under: the registry's, asked once per call. */
function fileSuite(): number {
  return suiteByte(CURRENT_SUITE.id);
}

/**
 * The filesystem path of a `file://` URI, as the core opens it. A bare path is
 * returned as it is. Percent-escapes are decoded (iOS spells a space `%20`).
 */
export function pathOf(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  const path = uri.slice("file://".length);
  try {
    return decodeURI(path);
  } catch {
    // Not percent-encoding after all: the path as written.
    return path;
  }
}

export interface SealedFileInfo {
  /** The header (it carries the nonce prefix; not secret). */
  header: Uint8Array;
  plainBytes: number;
  sealedBytes: number;
  /** SHA-256 of the plaintext, hex, computed as it streamed through. */
  plainSha256: string;
}

export interface OpenedFileInfo {
  plainBytes: number;
  plainSha256: string;
}

/** Bytes an output carries around the sealed stream (a multipart body's frame). */
export interface FileFrame {
  head: Uint8Array;
  tail: Uint8Array;
}

function sealedInfo(s: {
  header: ArrayBuffer;
  plainBytes: bigint;
  sealedBytes: bigint;
  plainSha256: ArrayBuffer;
}): SealedFileInfo {
  return {
    header: new Uint8Array(s.header),
    plainBytes: Number(s.plainBytes),
    sealedBytes: Number(s.sealedBytes),
    plainSha256: hexOf(s.plainSha256),
  };
}

const frameOf = (f: FileFrame | undefined) =>
  f ? { head: ab(f.head), tail: ab(f.tail) } : undefined;

/** A fresh 32-byte file key from the core's CSPRNG, behind its health gate. */
export function generateFileKey(): Uint8Array {
  return new Uint8Array(call(() => core.randomBytes(32)));
}

/** Seal the file at `inUri` into `outUri` under `key`, inside `frame` when given. */
export async function encryptFile(
  inUri: string,
  outUri: string,
  key: Uint8Array,
  frame?: FileFrame,
): Promise<SealedFileInfo> {
  const suite = fileSuite();
  return sealedInfo(
    await callAsync(() =>
      core.encryptFile(pathOf(inUri), pathOf(outUri), ab(key), suite, frameOf(frame)),
    ),
  );
}

/** Known-answer tests only: the nonce prefix is supplied. */
export async function encryptFileDerand(
  inUri: string,
  outUri: string,
  key: Uint8Array,
  noncePrefix: Uint8Array,
): Promise<SealedFileInfo> {
  const suite = fileSuite();
  return sealedInfo(
    await callAsync(() =>
      core.encryptFileDerand(pathOf(inUri), pathOf(outUri), ab(key), suite, ab(noncePrefix)),
    ),
  );
}

/**
 * Open the sealed file at `inUri` into `outUri`. A refusal leaves `outUri` as it
 * was and no partial plaintext anywhere.
 */
export async function decryptFile(
  inUri: string,
  outUri: string,
  key: Uint8Array,
): Promise<OpenedFileInfo> {
  const suite = fileSuite();
  const opened = await callAsync(() =>
    core.decryptFile(pathOf(inUri), pathOf(outUri), ab(key), suite),
  );
  return { plainBytes: Number(opened.plainBytes), plainSha256: hexOf(opened.plainSha256) };
}

/**
 * Open the sealed file at `inUri` under `openKey` and seal it into `outUri` under
 * `sealKey`, chunk by chunk: the plaintext is never written anywhere.
 */
export async function reencryptFile(
  inUri: string,
  outUri: string,
  openKey: Uint8Array,
  sealKey: Uint8Array,
  frame?: FileFrame,
): Promise<SealedFileInfo> {
  const suite = fileSuite();
  return sealedInfo(
    await callAsync(() =>
      core.reencryptFile(
        pathOf(inUri),
        pathOf(outUri),
        ab(openKey),
        ab(sealKey),
        suite,
        frameOf(frame),
      ),
    ),
  );
}

/**
 * Join the files at `partUris`, in order, into `outUri`, in the core on a worker
 * thread (the ranges of a download larger than the relay carries in one stream).
 * Nothing is judged: opening the joined stream is what authenticates it. The
 * joined length.
 */
export async function joinFiles(partUris: readonly string[], outUri: string): Promise<number> {
  return Number(await callAsync(() => core.joinFiles(partUris.map(pathOf), pathOf(outUri))));
}

/** The file format for bytes already in memory. */
export function encryptBytes(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const suite = fileSuite();
  return new Uint8Array(call(() => core.encryptBytes(ab(key), suite, ab(plaintext))));
}

/** Known-answer tests only: the nonce prefix is supplied. */
export function encryptBytesDerand(
  key: Uint8Array,
  noncePrefix: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  const suite = fileSuite();
  return new Uint8Array(
    call(() => core.encryptBytesDerand(ab(key), suite, ab(noncePrefix), ab(plaintext))),
  );
}

/** Open a sealed file already in memory. */
export function decryptBytes(key: Uint8Array, sealed: Uint8Array): Uint8Array {
  const suite = fileSuite();
  return new Uint8Array(call(() => core.decryptBytes(ab(key), suite, ab(sealed))));
}

/** The format's sizes, as the core states them. */
export function fileFormat(): { headerBytes: number; chunkBytes: number; tagBytes: number } {
  return call(() => core.fileFormat());
}

/**
 * The size of the sealed file of `plainBytes` of plaintext (padded: many
 * plaintext sizes seal to one size, so there is no inverse).
 */
export function sealedFileSize(plainBytes: number): number {
  return Number(call(() => core.sealedFileSize(BigInt(plainBytes))));
}
