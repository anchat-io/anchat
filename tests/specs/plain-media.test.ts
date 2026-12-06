/**
 * Media is ciphertext at rest, and a plaintext file exists only while it is shown.
 *
 * The REAL gate (`plainMedia.ts`) and the real envelope cipher over the real
 * disk (tests/helpers/nodeFs.ts), the wrap key and media key as the app derives
 * them. Only the iOS data-protection call is a stub that records what it was
 * asked to protect.
 *
 * RULE FOR THIS FILE: every case traces to the media-at-rest rule — what
 * is on disk under `accounts/` is an envelope under the account's media key; the
 * only plaintext is under `plain/`, protected, held while a consumer holds it,
 * deleted with its last holder, and swept at launch and on a return from the
 * background.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
// The real core's file decrypt, wrapped so ONE case can hold it half-way.
jest.mock("@/data/crypto/core/files", () => {
  const actual = jest.requireActual("@/data/crypto/core/files");
  return { ...actual, decryptFile: jest.fn(actual.decryptFile) };
});

import { ensureHistoryKey } from "@/data/crypto/v2/historyVault";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import * as FileSystem from "expo-file-system/legacy";
import * as quickLook from "anchat-quick-look";

import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import * as files from "@/data/crypto/core/files";
import {
  decryptBytes,
  encryptBytes,
  sealedFileSize,
  SealedFileError,
} from "@/data/crypto/core/files";
import { logger } from "@/infrastructure/logger";
import { copyWithFriendlyFilename } from "@/shared/mediaFilename";
import { mediaRootFor, pickerAvatarDirFor, setMediaAccount } from "@/shared/mediaPaths";
import {
  adoptRecordedVoiceMemo,
  deriveMediaKey,
  dropMediaKey,
  handOffCopy,
  holdMediaKey,
  isPartialOf,
  isSealedMediaPath,
  openPlainMedia,
  readMediaBytes,
  readSealedMedia,
  sealedSizeOf,
  sealFileInto,
  sealMediaFile,
  sealPlaintextFile,
  adoptSealedFile,
  IN_MEMORY_MAX_BYTES,
  sweepPlainMedia,
  withPlainMedia,
  writeSealedMedia,
  writeSealedMediaAtomic,
  writeSealedMediaBase64,
} from "@/shared/plainMedia";

const protectStub = quickLook as unknown as {
  __protectedPaths: string[];
  __failProtect: (m: string | null) => void;
  __lock: () => void;
  __unlock: () => void;
  __reset: () => void;
};

const WRAP = new Uint8Array(32).fill(11);
const ACCOUNT = "alice";
const PLAIN = Buffer.from("a photograph, in the clear, with enough bytes to be a file");

const cache = realPath(FileSystem.cacheDirectory as string);
const plainDir = `${cache}plain/`;
const sealedUri = (name: string) => `${mediaRootFor(ACCOUNT)}${name}`;
const onDisk = (uri: string) => readFileSync(realPath(uri));
const plainFiles = () => (existsSync(plainDir) ? readdirSync(plainDir) : []);

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  protectStub.__reset();
  setMediaAccount(ACCOUNT);
  holdMediaKey(ACCOUNT, WRAP);
  await FileSystem.deleteAsync(mediaRootFor(ACCOUNT), { idempotent: true });
  await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}plain/`, { idempotent: true });
  mkdirSync(realPath(mediaRootFor(ACCOUNT)), { recursive: true });
});

describe("what is on disk is a sealed file under the account's media key", () => {
  it("is not the plaintext, and opens only under the media key derived from the wrap key", async () => {
    const uri = sealedUri("attachment-a.jpg");
    const length = await writeSealedMedia(uri, PLAIN);
    const file = onDisk(uri);
    // MUTATION: the bytes written as they are.
    expect(file.includes(PLAIN)).toBe(false);
    expect(file.length).toBe(length);
    expect(file.length).toBe(sealedSizeOf(PLAIN.length));
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP), file))).toEqual(PLAIN);
    // Not the wrap key, nor a key of another account.
    expect(() => decryptBytes(WRAP, file)).toThrow(SealedFileError);
    expect(deriveMediaKey(WRAP)).not.toEqual(WRAP);
    expect(deriveMediaKey(new Uint8Array(32).fill(12))).not.toEqual(deriveMediaKey(WRAP));
  });

  it("reads back what it wrote, from base64 too", async () => {
    const uri = sealedUri("avatar-x.jpg");
    await writeSealedMediaBase64(uri, PLAIN.toString("base64"));
    expect(Buffer.from(await readSealedMedia(uri))).toEqual(PLAIN);
    expect(Buffer.from(await readMediaBytes(uri))).toEqual(PLAIN);
  });

  it("writes only where the gate opens: under accounts/, never beside it", async () => {
    await expect(
      writeSealedMedia(`${FileSystem.cacheDirectory}elsewhere.jpg`, PLAIN),
    ).rejects.toMatchObject({ code: "media.not_a_media_path" });
    expect(existsSync(`${cache}elsewhere.jpg`)).toBe(false);
  });

  it("is refused without the open account's key — no key, or another account's", async () => {
    const uri = sealedUri("attachment-b.jpg");
    await writeSealedMedia(uri, PLAIN);
    dropMediaKey(ACCOUNT);
    await expect(writeSealedMedia(uri, PLAIN)).rejects.toMatchObject({
      code: "media.key_unavailable",
    });
    await expect(readSealedMedia(uri)).rejects.toMatchObject({ code: "media.key_unavailable" });
    // The key held for bob is not alice's.
    holdMediaKey("bob", WRAP);
    await expect(readSealedMedia(uri)).rejects.toMatchObject({ code: "media.key_unavailable" });
  });

  it("a file that is not an envelope is an error, never shown as it is", async () => {
    const uri = sealedUri("attachment-c.jpg");
    writeFileSync(realPath(uri), PLAIN);
    await expect(readSealedMedia(uri)).rejects.toMatchObject({ code: "media.unseal_failed" });
    await expect(openPlainMedia(uri)).rejects.toMatchObject({ code: "media.unseal_failed" });
    expect(plainFiles()).toEqual([]);
    // One byte of the envelope changed: the tag refuses it.
    const good = sealedUri("attachment-d.jpg");
    await writeSealedMedia(good, PLAIN);
    const bytes = onDisk(good);
    bytes[bytes.length - 20] ^= 1;
    writeFileSync(realPath(good), bytes);
    await expect(openPlainMedia(good)).rejects.toMatchObject({ code: "media.unseal_failed" });
    expect(plainFiles()).toEqual([]);
  });
});

describe("a plaintext file exists only while it is held", () => {
  it("is made under plain/, protected, with the plaintext — and deleted by the release", async () => {
    const uri = sealedUri("attachment-e.jpg");
    await writeSealedMedia(uri, PLAIN);
    expect(plainFiles()).toEqual([]);

    const media = await openPlainMedia(uri);
    expect(media.uri.startsWith(`${FileSystem.cacheDirectory}plain/`)).toBe(true);
    expect(media.uri.endsWith(".jpg")).toBe(true);
    expect(readFileSync(realPath(media.uri))).toEqual(PLAIN);
    // Both the directory and the file were given the strictest protection class
    // (NSFileProtectionComplete on iOS, the stub's record here).
    expect(protectStub.__protectedPaths).toEqual(
      expect.arrayContaining([`${FileSystem.cacheDirectory}plain/`, media.uri]),
    );

    await media.release();
    // MUTATION: the release leaves the file for the sweep.
    expect(plainFiles()).toEqual([]);
    // The sealed file is untouched.
    expect(onDisk(uri).includes(PLAIN)).toBe(false);
  });

  it("shares one file between holders and deletes it with the last", async () => {
    const uri = sealedUri("attachment-f.jpg");
    await writeSealedMedia(uri, PLAIN);
    const a = await openPlainMedia(uri);
    const b = await openPlainMedia(uri);
    expect(b.uri).toBe(a.uri);
    expect(plainFiles()).toHaveLength(1);
    await a.release();
    // MUTATION: the first release deletes — the second holder's image goes blank.
    expect(existsSync(realPath(a.uri))).toBe(true);
    await a.release(); // idempotent: one holder is one count
    expect(existsSync(realPath(a.uri))).toBe(true);
    await b.release();
    expect(plainFiles()).toEqual([]);
  });

  it("opens again after a release under a new name, never into a file being deleted", async () => {
    const uri = sealedUri("attachment-g.jpg");
    await writeSealedMedia(uri, PLAIN);
    const a = await openPlainMedia(uri);
    await a.release();
    const b = await openPlainMedia(uri);
    expect(b.uri).not.toBe(a.uri);
    expect(readFileSync(realPath(b.uri))).toEqual(PLAIN);
    await b.release();
  });

  it("names a sealed file that is not on disk, says it once for every holder, and makes nothing", async () => {
    // Seen on a Pixel: an avatar the index still named had been evicted; three bubbles opened it
    // and each logged the core's "No such file" as an error before the retry fetched it.
    const warn = jest.spyOn(logger, "warn");
    const uri = sealedUri("avatars/avatar-gone.jpg");
    const opens = [openPlainMedia(uri), openPlainMedia(uri), openPlainMedia(uri)];
    // MUTATION: missingOrUnsealFailure removed — the core's SealedFileIoError arrives as it is.
    for (const open of opens) {
      await expect(open).rejects.toMatchObject({ code: "media.file_missing" });
    }
    // MUTATION: the warn moved to each holder — three lines for one missing file.
    expect(warn.mock.calls.filter(([event]) => event === "media.plain_file_missing")).toEqual([
      ["media.plain_file_missing", { area: "avatars" }],
    ]);
    expect(plainFiles()).toEqual([]);
    warn.mockRestore();
  });

  it("a file that is there but will not open is not 'missing'", async () => {
    const uri = sealedUri("attachment-damaged.jpg");
    writeFileSync(realPath(uri), Buffer.from("not an envelope at all, just bytes on disk"));
    await expect(openPlainMedia(uri)).rejects.not.toMatchObject({ code: "media.file_missing" });
  });

  it("leaves no plaintext when the protection cannot be applied", async () => {
    const uri = sealedUri("attachment-h.jpg");
    await writeSealedMedia(uri, PLAIN);
    const first = await openPlainMedia(uri); // makes and protects the directory
    await first.release();
    protectStub.__failProtect("data protection refused");
    // The file was written before it could be protected: it must not stay.
    await expect(openPlainMedia(uri)).rejects.toThrow("data protection refused");
    expect(plainFiles()).toEqual([]);
  });

  it("passes anything that is not a media path through untouched, making nothing", async () => {
    for (const uri of [
      "https://example.org/a.png",
      "data:image/png;base64,AAAA",
      `${FileSystem.cacheDirectory}ImagePicker/pick.jpg`,
    ]) {
      expect(isSealedMediaPath(uri)).toBe(false);
      const media = await openPlainMedia(uri);
      expect(media.uri).toBe(uri);
      await media.release();
    }
    expect(plainFiles()).toEqual([]);
  });

  it("withPlainMedia releases when the work throws", async () => {
    const uri = sealedUri("attachment-i.jpg");
    await writeSealedMedia(uri, PLAIN);
    await expect(
      withPlainMedia(uri, async plain => {
        expect(existsSync(realPath(plain))).toBe(true);
        throw new Error("the player failed");
      }),
    ).rejects.toThrow("the player failed");
    expect(plainFiles()).toEqual([]);
  });
});

describe("the sweep empties what nobody holds", () => {
  it("at launch (nothing held) empties plain/, hand-offs included", async () => {
    const uri = sealedUri("attachment-j.jpg");
    await writeSealedMedia(uri, PLAIN);
    // A process killed with a photo open: the file stays and nothing holds it.
    const held = await openPlainMedia(uri);
    const copy = await handOffCopy(uri, "Holiday.jpg");
    expect(plainFiles().sort()).toEqual(["handoff", held.uri.split("/").pop()].sort());
    // Simulate the next launch: no live holder, and no owner of any hand-off
    // (ownership lives in the process that died).
    await held.release();
    copy.leaveToSweep();
    const orphan = `${plainDir}orphan-1.jpg`;
    writeFileSync(orphan, PLAIN);
    expect(await sweepPlainMedia()).toBeGreaterThanOrEqual(2);
    expect(plainFiles()).toEqual([]);
    await copy.discard();
  });

  it("on a return from the background spares exactly what a mounted consumer holds", async () => {
    const uri = sealedUri("attachment-k.jpg");
    await writeSealedMedia(uri, PLAIN);
    const held = await openPlainMedia(uri);
    writeFileSync(`${plainDir}stale-1.jpg`, PLAIN);
    await sweepPlainMedia();
    // MUTATION: the sweep takes the live file — the image on screen goes blank.
    expect(plainFiles()).toEqual([held.uri.split("/").pop()]);
    await held.release();
    expect(plainFiles()).toEqual([]);
  });

  it("with no plain/ directory has nothing to do", async () => {
    expect(await sweepPlainMedia()).toBe(0);
  });
});

describe("the sweep spares the partial file of a decrypt still writing a live file", () => {
  it("names a partial file by the live target, a dot, anything, and .part — nothing else", () => {
    expect(isPartialOf("abc-3.jpg.4711-0.part", "abc-3.jpg")).toBe(true);
    expect(isPartialOf("abc-3.jpg.part", "abc-3.jpg")).toBe(false);
    expect(isPartialOf("abc-3.jpg..part", "abc-3.jpg")).toBe(false);
    expect(isPartialOf("abc-3.jpg", "abc-3.jpg")).toBe(false);
    expect(isPartialOf("abc-3.jpgx.1-0.part", "abc-3.jpg")).toBe(false);
    expect(isPartialOf("abc-3.jpg.1-0.partial", "abc-3.jpg")).toBe(false);
    expect(isPartialOf("abc-30.jpg.1-0.part", "abc-3.jpg")).toBe(false);
  });

  it("is the name the core writes beside its target (native/crypto-core/src/stream.rs)", () => {
    // The rule above is ours; the name is the core's. A change to the core's
    // naming fails here instead of a sweep deleting a decrypt in flight.
    const stream = readFileSync(`${__dirname}/../../native/crypto-core/src/stream.rs`, "utf8");
    expect(stream).toContain('name.push(format!(".{}-{n}.part", std::process::id()));');
    expect(stream).toContain("let mut name = target.as_os_str().to_owned();");
  });

  it("leaves a decrypt in flight its partial file, and the open lands", async () => {
    const uri = sealedUri("attachment-part.jpg");
    await writeSealedMedia(uri, PLAIN);
    const decryptFile = files.decryptFile as jest.MockedFunction<typeof files.decryptFile>;
    const real = jest.requireActual("@/data/crypto/core/files")
      .decryptFile as typeof files.decryptFile;
    let partial: string | null = null;
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let reached!: () => void;
    const atGate = new Promise<void>(r => (reached = r));
    // The core's own naming, beside the target the gate registered as live: what
    // a decrypt half-way through leaves in plain/ when the app comes back.
    decryptFile.mockImplementationOnce(async (inUri, outUri, key) => {
      partial = `${realPath(outUri)}.${process.pid}-0.part`;
      writeFileSync(partial, PLAIN.subarray(0, 8));
      reached();
      await gate;
      // The core renames its own partial; this one stands in for it.
      const spared = existsSync(partial);
      require("node:fs").unlinkSync(partial);
      if (!spared) throw new Error("the partial file was swept under the decrypt");
      return real(inUri, outUri, key);
    });
    try {
      const opening = openPlainMedia(uri);
      await atGate;
      writeFileSync(`${plainDir}stale-2.jpg`, PLAIN);
      // MUTATION: the sweep spares only the live name — the partial goes.
      expect(await sweepPlainMedia()).toBe(1);
      expect(existsSync(partial!)).toBe(true);
      release();
      const media = await opening;
      expect(readFileSync(realPath(media.uri))).toEqual(PLAIN);
      await media.release();
    } finally {
      release();
    }
    expect(plainFiles()).toEqual([]);
  });
});

describe("a hand-off copy is its caller's until discarded or left", () => {
  it("is spared by a return-from-background sweep while owned, and ended by discard", async () => {
    const uri = sealedUri("attachment-h1.pdf");
    await writeSealedMedia(uri, PLAIN);
    const copy = await handOffCopy(uri, "Report.pdf");
    // Quick Look is open on it, or a share sheet is still handing it over.
    await sweepPlainMedia();
    // MUTATION: the sweep takes every hand-off — the previewer's file is gone.
    expect(readFileSync(realPath(copy.uri))).toEqual(PLAIN);
    await copy.discard();
    expect(existsSync(realPath(copy.uri))).toBe(false);
  });

  it("goes with the next sweep once left, and only the copies left go", async () => {
    const uri = sealedUri("attachment-h2.pdf");
    await writeSealedMedia(uri, PLAIN);
    const viewed = await handOffCopy(uri, "Viewed.pdf");
    const previewing = await handOffCopy(uri, "Previewing.pdf");
    // Handed to an Android viewer, which never says when it is done.
    viewed.leaveToSweep();
    expect(await sweepPlainMedia()).toBe(1);
    expect(existsSync(realPath(viewed.uri))).toBe(false);
    expect(readFileSync(realPath(previewing.uri))).toEqual(PLAIN);
    await previewing.discard();
    expect(await sweepPlainMedia()).toBeGreaterThanOrEqual(0);
  });

  it("an erase takes even the owned ones", async () => {
    const uri = sealedUri("attachment-h3.pdf");
    await writeSealedMedia(uri, PLAIN);
    const copy = await handOffCopy(uri, "Secret.pdf");
    await sweepPlainMedia({ takeOwnedHandOffs: true });
    expect(existsSync(realPath(copy.uri))).toBe(false);
    await copy.discard(); // the caller's late discard finds nothing, and does not throw
  });

  it("a share copy's discard ends that copy and no other share's", async () => {
    const uri = sealedUri("attachment-h4.jpg");
    await writeSealedMedia(uri, PLAIN);
    const first = await copyWithFriendlyFilename(uri, false);
    const second = await copyWithFriendlyFilename(uri, false);
    // MUTATION: a discard that ends every share copy (the old cleanupShareFiles).
    await first.discard();
    expect(existsSync(realPath(first.uri))).toBe(false);
    expect(readFileSync(realPath(second.uri))).toEqual(PLAIN);
    await second.discard();
  });
});

describe("a copy for another app is named, plain only there, and discarded", () => {
  it("is decrypted into plain/handoff/ under the human name, safe as one path segment", async () => {
    const uri = sealedUri("attachment-l.pdf");
    await writeSealedMedia(uri, PLAIN);
    const copy = await handOffCopy(uri, "../../Invoice #12.pdf");
    expect(copy.uri.startsWith(`${FileSystem.cacheDirectory}plain/handoff/`)).toBe(true);
    expect(copy.uri.endsWith("/.._.._Invoice _12.pdf")).toBe(true);
    expect(readFileSync(realPath(copy.uri))).toEqual(PLAIN);
    expect(protectStub.__protectedPaths).toContain(copy.uri);
    await copy.discard();
    expect(existsSync(realPath(copy.uri))).toBe(false);
    await copy.discard(); // idempotent
  });

  it("copies a file the user just picked the same way, so what leaves the app leaves from plain/", async () => {
    const picked = `${FileSystem.cacheDirectory}ImagePicker/pick.jpg`;
    mkdirSync(realPath(`${FileSystem.cacheDirectory}ImagePicker/`), { recursive: true });
    writeFileSync(realPath(picked), PLAIN);
    const copy = await handOffCopy(picked, "pick.jpg");
    expect(copy.uri.startsWith(`${FileSystem.cacheDirectory}plain/handoff/`)).toBe(true);
    expect(readFileSync(realPath(copy.uri))).toEqual(PLAIN);
    await copy.discard();
  });
});

describe("a recording is sealed when the account adopts it", () => {
  const recorder = () => `${FileSystem.cacheDirectory}Audio/recording-1.m4a`;

  it("moves the recorder's plaintext into an envelope and deletes the original", async () => {
    mkdirSync(realPath(`${FileSystem.cacheDirectory}Audio/`), { recursive: true });
    writeFileSync(realPath(recorder()), PLAIN);
    const sealed = await adoptRecordedVoiceMemo(recorder());
    expect(sealed.startsWith(mediaRootFor(ACCOUNT))).toBe(true);
    // MUTATION: the original left in the recorder's folder.
    expect(existsSync(realPath(recorder()))).toBe(false);
    expect(onDisk(sealed).includes(PLAIN)).toBe(false);
    expect(Buffer.from(await readMediaBytes(sealed))).toEqual(PLAIN);
  });

  it("keeps the recording where it is, and says so, when it cannot be sealed", async () => {
    mkdirSync(realPath(`${FileSystem.cacheDirectory}Audio/`), { recursive: true });
    writeFileSync(realPath(recorder()), PLAIN);
    dropMediaKey(ACCOUNT);
    await expect(adoptRecordedVoiceMemo(recorder())).rejects.toMatchObject({
      code: "media.key_unavailable",
    });
    // Nothing is half-moved: the caller still has its file.
    expect(existsSync(realPath(recorder()))).toBe(true);
    expect(readdirSync(realPath(`${mediaRootFor(ACCOUNT)}voice/`))).toEqual([]);
  });

  it("a large file is sealed and opened file to file, never read into memory", async () => {
    // 3 chunks and a part: the chunking is the core's, the bytes the same.
    const big = Buffer.alloc(3 * 65536 + 777);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
    const picked = `${FileSystem.cacheDirectory}ImagePicker/big.mov`;
    mkdirSync(realPath(`${FileSystem.cacheDirectory}ImagePicker/`), { recursive: true });
    writeFileSync(realPath(picked), big);
    const uri = sealedUri("attachment-big.mov");
    const sealed = await sealMediaFile(picked, uri);
    expect(sealed.plainBytes).toBe(big.length);
    expect(onDisk(uri).length).toBe(sealedFileSize(big.length));
    // MUTATION: the gate's open through memory — readAsStringAsync on the sealed file.
    const readSpy = jest.spyOn(FileSystem, "readAsStringAsync");
    const media = await openPlainMedia(uri);
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
    expect(readFileSync(realPath(media.uri)).equals(big)).toBe(true);
    await media.release();
    expect(plainFiles()).toEqual([]);
  });

  it("opens into memory only a small file", async () => {
    const uri = sealedUri("attachment-huge.bin");
    writeFileSync(realPath(uri), Buffer.alloc(IN_MEMORY_MAX_BYTES + 1));
    // MUTATION: the bound removed — a 500 MB video read whole into JS.
    await expect(readSealedMedia(uri)).rejects.toMatchObject({
      code: "media.too_large_for_memory",
    });
  });

  it("refuses the retired AES-GCM envelope by name", async () => {
    const uri = sealedUri("attachment-old.jpg");
    writeFileSync(realPath(uri), Buffer.concat([Buffer.from("ANCHGCM1"), Buffer.alloc(40)]));
    await expect(openPlainMedia(uri)).rejects.toMatchObject({
      code: "media.unseal_failed",
      message: expect.stringContaining("LegacyEnvelope"),
      // A field, not only words: the bubble names it and never retries.
      reason: "LegacyEnvelope",
    });
    expect(plainFiles()).toEqual([]);
  });

  it("names the retired envelope as the reason when a DOWNLOAD is one", async () => {
    const download = `${FileSystem.cacheDirectory}downloads/old.bin`;
    mkdirSync(realPath(`${FileSystem.cacheDirectory}downloads/`), { recursive: true });
    writeFileSync(realPath(download), Buffer.concat([Buffer.from("ANCHGCM1"), Buffer.alloc(40)]));
    await expect(
      adoptSealedFile(download, new Uint8Array(32).fill(5), sealedUri("attachment-old2.jpg")),
    ).rejects.toMatchObject({ code: "media.unseal_failed", reason: "LegacyEnvelope" });
  });

  it("seals a file known to be plaintext even under accounts/ (the sender's own thumbnail)", async () => {
    const plainThumb = sealedUri("thumbnails/lib-output.jpg");
    mkdirSync(realPath(sealedUri("thumbnails/")), { recursive: true });
    writeFileSync(realPath(plainThumb), PLAIN);
    // sealMediaFile takes a file under accounts/ for an envelope and refuses it.
    await expect(
      sealMediaFile(plainThumb, sealedUri("thumbnails/own-x.jpg")),
    ).rejects.toMatchObject({
      code: "media.unseal_failed",
    });
    const size = await sealPlaintextFile(plainThumb, sealedUri("thumbnails/own-x.jpg"));
    expect(size).toBe(sealedSizeOf(PLAIN.length));
    expect(onDisk(sealedUri("thumbnails/own-x.jpg")).includes(PLAIN)).toBe(false);
    expect(Buffer.from(await readSealedMedia(sealedUri("thumbnails/own-x.jpg")))).toEqual(PLAIN);
  });

  it("adopts a file sealed under another key without its plaintext ever being written", async () => {
    const fileKey = new Uint8Array(32).fill(77);
    const download = `${FileSystem.cacheDirectory}downloads/x.bin`;
    mkdirSync(realPath(`${FileSystem.cacheDirectory}downloads/`), { recursive: true });
    writeFileSync(realPath(download), encryptBytes(fileKey, PLAIN));
    const uri = sealedUri("attachment-adopted.jpg");
    await adoptSealedFile(download, fileKey, uri);
    expect(Buffer.from(await readSealedMedia(uri))).toEqual(PLAIN);
    expect(plainFiles()).toEqual([]);
    // Under the wrong key it is refused, and nothing is kept.
    const other = sealedUri("attachment-refused.jpg");
    await expect(adoptSealedFile(download, new Uint8Array(32), other)).rejects.toMatchObject({
      code: "media.unseal_failed",
    });
    expect(existsSync(realPath(other))).toBe(false);
  });

  it("sealFileInto leaves a picked file's content readable by readMediaBytes either way", async () => {
    const picked = `${FileSystem.cacheDirectory}ImagePicker/p2.jpg`;
    mkdirSync(realPath(`${FileSystem.cacheDirectory}ImagePicker/`), { recursive: true });
    writeFileSync(realPath(picked), PLAIN);
    // A pick that was never sealed is read as it is…
    expect(Buffer.from(await readMediaBytes(picked))).toEqual(PLAIN);
    // …and once sealed, the same call opens the envelope.
    const target = sealedUri("voice-x.m4a");
    mkdirSync(realPath(mediaRootFor(ACCOUNT)), { recursive: true });
    await sealFileInto(picked, target);
    expect(Buffer.from(await readMediaBytes(target))).toEqual(PLAIN);
  });
});

describe("the login picker's avatar copy is opened with its root's key, nobody signed in", () => {
  const ROOT_A = "aaaa1111bbbb2222";
  const ROOT_B = "cccc3333dddd4444";
  const copyOf = (root: string) => `${pickerAvatarDirFor(root)}d.img`;

  beforeEach(async () => {
    await ensureHistoryKey(nativeHistoryKeySource, ROOT_A);
    await ensureHistoryKey(nativeHistoryKeySource, ROOT_B);
    await FileSystem.deleteAsync(`${FileSystem.documentDirectory}picker-avatars/`, {
      idempotent: true,
    });
    mkdirSync(realPath(pickerAvatarDirFor(ROOT_A)), { recursive: true });
    mkdirSync(realPath(pickerAvatarDirFor(ROOT_B)), { recursive: true });
    // Nobody is signed in: no account is open and no media key is held.
    dropMediaKey(ACCOUNT);
    setMediaAccount(null);
  });

  it("is an envelope on disk and opens into plain/ under the root's wrap key alone", async () => {
    await writeSealedMediaAtomic(copyOf(ROOT_A), PLAIN.toString("base64"));
    expect(isSealedMediaPath(copyOf(ROOT_A))).toBe(true);
    // MUTATION: the picture written as it was given.
    expect(onDisk(copyOf(ROOT_A)).includes(PLAIN)).toBe(false);
    expect(
      Buffer.from(
        decryptBytes(
          deriveMediaKey((await nativeHistoryKeySource.read(ROOT_A)) as Uint8Array),
          onDisk(copyOf(ROOT_A)),
        ),
      ),
    ).toEqual(PLAIN);

    const media = await openPlainMedia(copyOf(ROOT_A));
    expect(media.uri.startsWith(`${FileSystem.cacheDirectory}plain/`)).toBe(true);
    expect(readFileSync(realPath(media.uri))).toEqual(PLAIN);
    await media.release();
    expect(plainFiles()).toEqual([]);
  });

  it("does not open under another root's key", async () => {
    await writeSealedMediaAtomic(copyOf(ROOT_A), PLAIN.toString("base64"));
    // The same bytes under B's name: B's key is not A's.
    writeFileSync(realPath(copyOf(ROOT_B)), onDisk(copyOf(ROOT_A)));
    await expect(openPlainMedia(copyOf(ROOT_B))).rejects.toMatchObject({
      code: "media.unseal_failed",
    });
    expect(plainFiles()).toEqual([]);
  });

  it("is refused by name, and mints nothing, for a root with no history key", async () => {
    const lonely = "eeee5555ffff6666";
    mkdirSync(realPath(pickerAvatarDirFor(lonely)), { recursive: true });
    await expect(
      writeSealedMediaAtomic(copyOf(lonely), PLAIN.toString("base64")),
    ).rejects.toMatchObject({ code: "media.key_unavailable" });
    writeFileSync(realPath(copyOf(lonely)), PLAIN);
    await expect(openPlainMedia(copyOf(lonely))).rejects.toMatchObject({
      code: "media.key_unavailable",
    });
    expect(await nativeHistoryKeySource.read(lonely)).toBeNull();
    expect(plainFiles()).toEqual([]);
  });

  it("is written whole or not at all: a reader never meets the partial file", async () => {
    await writeSealedMediaAtomic(copyOf(ROOT_A), PLAIN.toString("base64"));
    expect(readdirSync(realPath(pickerAvatarDirFor(ROOT_A)))).toEqual(["d.img"]);
  });
});

describe("a locked iPhone: the copy waits for the unlock, it never fails", () => {
  it("makes nothing while locked, and opens at the unlock", async () => {
    const uri = sealedUri("avatar-locked.jpg");
    await writeSealedMedia(uri, PLAIN);
    protectStub.__lock();
    let settled: "opened" | "failed" | null = null;
    const opening = openPlainMedia(uri).then(
      media => {
        settled = "opened";
        return media;
      },
      err => {
        settled = "failed";
        throw err;
      },
    );
    await new Promise(r => setImmediate(r));
    // MUTATION: no wait before the write — the copy is made while locked (EPERM on a phone).
    expect(settled).toBeNull();
    expect(plainFiles()).toEqual([]);

    protectStub.__unlock();
    const media = await opening;
    expect(settled).toBe("opened");
    expect(readFileSync(realPath(media.uri))).toEqual(PLAIN);
    await media.release();
  });
});
