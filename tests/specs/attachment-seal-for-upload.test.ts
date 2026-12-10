/**
 * The tap seals an attachment on this phone and does no network, in
 * the core's one file format, file to file.
 *
 * `AttachmentManager.sealForUpload` is everything the tap does with a file:
 * ciphertext in app storage — the sealed stream alone, the bytes of the stored
 * file it becomes — the sender's own copy beside it, a key that leaves only as
 * raw bytes for the caller to seal. `uploadSealed` is the one place the outbox's
 * upload writes to storage: a STORED FILE in parts, each part cut from
 * that file on disk and sent as a file body. Both run here over the REAL disk
 * (tests/helpers/nodeFs.ts) with the REAL native core; only the platform
 * bridges and the storage endpoint are replaced. The endpoint records every
 * request, so "no network at the tap" is an assertion on a counter.
 *
 * RULE FOR THIS FILE: every case traces to the sealing and upload described above.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";

const mockUploads: Array<{
  url: string;
  file: string;
  body: Buffer;
  headers: Record<string, string>;
}> = [];
const mockClientCalls = { getClient: 0 };
let mockUploadAnswer: (body: Buffer) => { status: number; body: string } = () => ({
  status: 200,
  body: JSON.stringify({ ok: true }),
});
/** The fake gateway's stored files (`/v1/storage/files`): size, part size, parts, state. */
const mockFiles = new Map<
  string,
  { size: number; partSize: number; parts: Map<number, Buffer>; complete: boolean }
>();
const mockCalls: Array<{ method: string; url: string; body?: unknown; auth?: string | null }> = [];
let mockNextFileId = 0;
/** Runs while a seal is in progress: where a test switches the open account. */
let mockDuringSeal: (() => void) | null = null;

// One module answers both `expo-file-system/legacy` and `expo-file-system` (jest.config's
// mapper): the legacy calls over the real disk, and the `File` a part is cut with.
jest.mock("expo-file-system/legacy", () => {
  const fs = require("../helpers/nodeFs").nodeFs();
  const { readFileSync: read } = require("node:fs");
  const nodeFsMod = require("node:fs");
  const real = (u: string) => require("../helpers/nodeFs").realPath(u);
  class FakeFile {
    mockUri: string;
    constructor(u: string) {
      this.mockUri = u;
    }
    get exists() {
      return nodeFsMod.existsSync(real(this.mockUri));
    }
    delete() {
      nodeFsMod.rmSync(real(this.mockUri));
    }
    create() {
      nodeFsMod.writeFileSync(real(this.mockUri), Buffer.alloc(0));
    }
    open() {
      const path = real(this.mockUri);
      const handle = {
        offset: 0 as number | null,
        size: null,
        readBytes: (length: number) => {
          const all: Buffer = nodeFsMod.readFileSync(path);
          const from = handle.offset ?? 0;
          handle.offset = from + length;
          return new Uint8Array(all.subarray(from, from + length));
        },
        writeBytes: (bytes: Uint8Array) => nodeFsMod.appendFileSync(path, Buffer.from(bytes)),
        close: () => {},
      };
      return handle;
    }
  }
  return {
    ...fs,
    File: FakeFile,
    FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
    createUploadTask: (
      url: string,
      file: string,
      options: { headers: Record<string, string>; uploadType: number },
      progress?: (p: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void,
    ) => ({
      cancelAsync: async () => {},
      uploadAsync: async () => {
        // BINARY_CONTENT: the file IS the body, streamed by the platform.
        if (options.uploadType !== 0) throw new Error("only a file body is streamed");
        const body = read(file.replace(/^file:\/\//, ""));
        // The platform reports the body half sent, then all of it.
        progress?.({ totalBytesSent: body.length / 2, totalBytesExpectedToSend: body.length });
        progress?.({ totalBytesSent: body.length, totalBytesExpectedToSend: body.length });
        mockUploads.push({ url, file, body, headers: options.headers });
        // A part of a stored file: the fake gateway keeps it.
        const m = url.match(/\/v1\/storage\/files\/([0-9a-f]{32})\/parts\/(\d+)$/);
        if (m) {
          const answer = mockUploadAnswer(body);
          if (answer.status === 200) mockFiles.get(m[1])?.parts.set(Number(m[2]), body);
          return { ...answer, headers: {} };
        }
        return { ...mockUploadAnswer(body), headers: {} };
      },
    }),
  };
});
jest.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg" },
  manipulateAsync: async () => {
    const FS = require("expo-file-system/legacy");
    const dir = `${FS.cacheDirectory}ImageManipulator/`;
    await FS.makeDirectoryAsync(dir);
    await FS.writeAsStringAsync(`${dir}thumb.jpg`, Buffer.from("thumb-bytes").toString("base64"), {
      encoding: "base64",
    });
    return { uri: `${dir}thumb.jpg` };
  },
}));
jest.mock("expo-video-thumbnails", () => ({
  getThumbnailAsync: async () => {
    const FS = require("expo-file-system/legacy");
    const dir = `${FS.cacheDirectory}VideoThumbnails/`;
    await FS.makeDirectoryAsync(dir);
    await FS.writeAsStringAsync(`${dir}frame.jpg`, Buffer.from("frame-bytes").toString("base64"), {
      encoding: "base64",
    });
    return { uri: `${dir}frame.jpg` };
  },
}));
jest.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Image: {
    getSize: (_uri: string, ok: (w: number, h: number) => void) => {
      mockDuringSeal?.();
      ok(640, 480);
    },
  },
}));
jest.mock("react-native-compressor", () => ({ Video: {} }));
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => {
    mockClientCalls.getClient += 1;
    return { storage: { httpClient: { getBaseURL: () => "https://ns.example" } } };
  },
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ getJwt: () => "jwt-alice" }),
}));
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: { set: jest.fn(async () => {}) },
}));
jest.mock("@/data/attachments/storageAuth", () => ({
  withStorageAuthRetry: async (fn: () => Promise<unknown>) => fn(),
  ensureStorageReadSession: async () => {},
}));

import * as FileSystem from "expo-file-system/legacy";

/** The gateway's JSON routes of a stored file, as `noStoreFetch` reaches them. */
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const auth = new Headers(init?.headers).get("Authorization");
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  mockCalls.push({ method, url, body, auth });
  const json = (status: number, b: unknown) =>
    new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
  if (method === "POST" && url.endsWith("/v1/storage/files")) {
    const id = (++mockNextFileId).toString(16).padStart(32, "0");
    mockFiles.set(id, {
      size: body.size,
      partSize: body.part_size,
      parts: new Map(),
      complete: false,
    });
    return json(201, { id, state: "uploading", size: body.size, part_size: body.part_size });
  }
  const m = url.match(/\/v1\/storage\/files\/([0-9a-f]{32})(\/complete)?$/);
  const f = m ? mockFiles.get(m[1]) : undefined;
  if (!m || !f) return json(404, { error: "no such file", code: "NOT_FOUND" });
  if (m[2]) {
    const count = Math.ceil(f.size / f.partSize);
    if (f.parts.size !== count) return json(409, { error: "incomplete", code: "FILE_INCOMPLETE" });
    f.complete = true;
    return json(200, { id: m[1], state: "complete" });
  }
  return json(200, {
    id: m[1],
    state: f.complete ? "complete" : "uploading",
    size: f.size,
    part_size: f.partSize,
    received: [...f.parts.keys()],
  });
}) as typeof fetch;

import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { AttachmentManager } from "@/data/attachments/AttachmentManager";
import { decryptBytes, sealedFileSize } from "@/data/crypto/core/files";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { MAX_FILE_BYTES } from "@/features/subscription/constants";
import {
  AttachmentAccountChangedError,
  AttachmentNotSavedError,
  AttachmentTooLargeError,
  AttachmentUnreadableError,
  OutgoingFileLostError,
} from "@/shared/attachmentErrors";
import { humanizeUploadError } from "@/shared/errorMessages";
import {
  outgoingFilePathFor,
  outgoingThumbnailPathFor,
  outgoingRootFor,
  sentAttachmentsDirFor,
  sentThumbnailPathFor,
  setMediaAccount,
  isErasablePath,
  mediaRootFor,
  owedOwnCopiesDirFor,
  owedOwnCopyPathsFor,
  presealedUploadsDirFor,
} from "@/shared/mediaPaths";
import { filesOfAttachment } from "@/core/use-cases/conversations/wipeFiles";
import {
  adoptRecordedVoiceMemo,
  deriveMediaKey,
  holdMediaKey,
  holdMediaKeyLocked,
  writeSealedMedia,
} from "@/shared/plainMedia";
import {
  discardPresealedUpload,
  erasePresealedUploads,
  sweepPresealedUploads,
  takePresealedUpload,
} from "@/shared/presealedMemos";
import {
  OWED_MAX_AGE_MS,
  eraseOwedOwnCopies,
  isOwnCopyOwed,
} from "@/data/attachments/owedOwnCopies";
import { discardUnsentAttachments } from "@/data/attachments/outgoingFiles";
import { eraseAccountFiles } from "@/features/settings/services/eraseAccountFiles";
import persistentCache from "@/shared/persistentCache";

const manager = AttachmentManager.getInstance();
const CACHE = FileSystem.cacheDirectory as string;
const PICKED = `${CACHE}ImagePicker/p.jpg`;
const PLAIN = "the bytes of a photograph, in the clear";
// The account's wrap key; the media key the own copy is sealed under derives from it.
const WRAP_KEY = new Uint8Array(32).fill(9);

const disk = (uri: string) => readFileSync(realPath(uri));
const put = (uri: string, bytes: Buffer | string) => {
  mkdirSync(realPath(uri.slice(0, uri.lastIndexOf("/") + 1)), { recursive: true });
  writeFileSync(realPath(uri), bytes);
};
/** Every file under a directory (none when it does not exist). */
function filesUnder(uri: string): string[] {
  const root = realPath(uri);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(d => d.isFile())
    .map(d => `${d.parentPath}/${d.name}`);
}
const written = () => [
  ...filesUnder(mediaRootFor("alice")),
  ...filesUnder(mediaRootFor("bob")),
  ...filesUnder(outgoingRootFor("alice")),
  ...filesUnder(outgoingRootFor("bob")),
];

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => removeNodeFsRoot());

beforeEach(() => {
  rmSync(realPath(CACHE), { recursive: true, force: true });
  rmSync(realPath(FileSystem.documentDirectory as string), { recursive: true, force: true });
  mkdirSync(realPath(CACHE), { recursive: true });
  mockUploads.length = 0;
  mockFiles.clear();
  mockCalls.length = 0;
  mockClientCalls.getClient = 0;
  mockDuringSeal = null;
  mockUploadAnswer = () => ({ status: 200, body: JSON.stringify({ ok: true }) });
  setMediaAccount("alice");
  holdMediaKey("alice", WRAP_KEY);
  put(PICKED, PLAIN);
});

const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const seal = (over: Record<string, unknown> = {}) =>
  manager.sealForUpload({
    accountId: "alice",
    uri: PICKED,
    type: "image",
    filename: "photo.jpg",
    tier: "FREE",
    maxFileBytes: MAX_FILE_BYTES.FREE,
    ...over,
  } as never);

describe("sealForUpload keeps ciphertext in app storage and touches no network", () => {
  it("writes the file sealed under the key it returns, the stored file's bytes alone", async () => {
    const sealed = (await seal())!;
    const body = disk(outgoingFilePathFor("alice", sealed.id));
    // MUTATION: the plaintext written to the queue — it would sit there for as
    // long as the message waits.
    expect(body.includes(Buffer.from(PLAIN))).toBe(false);
    // MUTATION: a multipart frame written around it (the avatar's upload body) — the stored
    // file would not be an ANCHFILE v2 object of its reserved size.
    const stream = body;
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(PLAIN);
    // MUTATION: the size of the frame counted as the file's.
    expect(sealed.encryptedSize).toBe(stream.length);
    expect(sealed.encryptedSize).toBe(sealedFileSize(PLAIN.length));
    expect(sealed.size).toBe(PLAIN.length);
    // The plaintext's SHA-256, computed by the core as it streamed through.
    expect(sealed.fileHash).toBe(createHash("sha256").update(PLAIN).digest("hex"));
    expect(sealed.width).toBe(640);
  });

  it("names nothing of the user's file to the storage", async () => {
    const sealed = (await seal())!;
    const head = disk(outgoingFilePathFor("alice", sealed.id)).toString("latin1");
    expect(head).not.toContain("photo.jpg");
    await manager.uploadSealed(uploadOf(sealed.id, false));
    // MUTATION: the file's name given to the stored file — the gateway records it.
    expect(mockCalls.find(c => c.method === "POST")?.body).toEqual({
      size: sealed.encryptedSize,
      part_size: 8 * 1024 * 1024,
      retain_seconds: 0,
    });
  });

  it("keeps the sealed file in the documents directory, which the system does not purge", async () => {
    const sealed = (await seal())!;
    const sealedPath = outgoingFilePathFor("alice", sealed.id);
    // MUTATION: the cache directory — the OS may clear it during a long offline
    // spell, and a sealed file cannot be made again.
    expect(sealedPath.startsWith(`${FileSystem.documentDirectory}outgoing/alice/`)).toBe(true);
    expect(sealedPath.startsWith(CACHE)).toBe(false);
    expect(existsSync(realPath(sealedPath))).toBe(true);
    expect(isErasablePath(sealedPath, "alice")).toBe(true);
    expect(isErasablePath(sealedPath, "bob")).toBe(false);
  });

  it("refuses, and puts nothing in either account's directories, when the account switches mid-seal", async () => {
    mockDuringSeal = () => setMediaAccount("bob");
    await expect(seal()).rejects.toBeInstanceOf(AttachmentAccountChangedError);
    // MUTATION: paths from the active account — alice's ciphertext and own copy
    // land in bob's directories.
    expect(written()).toEqual([]);
    expect(humanizeUploadError(new AttachmentAccountChangedError()).code).toBe("UPL-009");
  });

  it("refuses at once when the open account is not the one that tapped", async () => {
    await expect(seal({ accountId: "bob" })).rejects.toBeInstanceOf(AttachmentAccountChangedError);
    expect(written()).toEqual([]);
  });

  it("makes no request at all", async () => {
    await seal();
    // MUTATION: the upload put back in the tap — the storage client is built and called.
    expect(mockClientCalls.getClient).toBe(0);
    expect(mockUploads).toEqual([]);
  });

  it("keeps the sender's own copy for the bubble, sealed under the account's media key", async () => {
    const sealed = (await seal())!;
    expect(sealed.localUri.startsWith(sentAttachmentsDirFor("alice"))).toBe(true);
    expect(sealed.localUri).toMatch(/_photo\.jpg$/);
    const own = disk(sealed.localUri);
    expect(own.includes(Buffer.from(PLAIN))).toBe(false);
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), own)).toString()).toBe(PLAIN);
  });

  it("seals a recorded memo — itself sealed under the account's key — without writing its plaintext", async () => {
    const memo = `${mediaRootFor("alice")}voice/memo.m4a`;
    put(memo, "");
    await writeSealedMedia(memo, Buffer.from("a voice memo"));
    const sealed = (await seal({ uri: memo, type: "audio", filename: "memo.m4a" }))!;
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "a voice memo",
    );
    // MUTATION: the memo's sealed size taken for its content's.
    expect(sealed.size).toBe("a voice memo".length);
  });

  it("seals a video's thumbnail under a key of its own, alone, and removes the plaintext frame", async () => {
    put(PICKED, "video-bytes");
    const sealed = (await seal({ type: "video", filename: "clip.mp4" }))!;
    expect(sealed.hasThumbnail).toBe(true);
    expect(sealed.thumbnailEncryptionKey).not.toBe(sealed.encryptionKey);
    const stream = disk(outgoingThumbnailPathFor("alice", sealed.id));
    expect(
      Buffer.from(decryptBytes(fromHex(sealed.thumbnailEncryptionKey!), stream)).toString(),
    ).toBe("frame-bytes");
    // The plaintext frame existed only to be sealed.
    expect(existsSync(realPath(`${CACHE}VideoThumbnails/frame.jpg`))).toBe(false);
    // What stays is the sender's OWN copy, sealed under the account's key: the
    // pending video's bubble draws it. No plaintext stays.
    const own = sentThumbnailPathFor("alice", sealed.id);
    expect(filesUnder(`${mediaRootFor("alice")}thumbnails/`).map(f => f.split("/").pop())).toEqual([
      own.split("/").pop(),
    ]);
    expect(disk(own).includes(Buffer.from("frame-bytes"))).toBe(false);
    // MUTATION: the own thumbnail not kept (the bare icon while the upload waits).
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(own))).toString()).toBe(
      "frame-bytes",
    );
  });

  it("keeps no own thumbnail for an image: its own copy is drawn whole", async () => {
    put(PICKED, "image-bytes");
    const sealed = (await seal({ type: "image", filename: "photo.jpg" }))!;
    expect(existsSync(realPath(sentThumbnailPathFor("alice", sealed.id)))).toBe(false);
  });

  it("refuses a file over its tier's cap at the tap, before anything is sealed", async () => {
    // A sparse file of 50 MB + 1 byte: the cap is judged on its size, not read.
    put(`${CACHE}ImagePicker/big.mov`, "");
    truncateSync(realPath(`${CACHE}ImagePicker/big.mov`), MAX_FILE_BYTES.FREE + 1);
    // MUTATION: the cap of the type (or no cap) — a 50 MB + 1 video sent on FREE.
    await expect(seal({ uri: `${CACHE}ImagePicker/big.mov`, type: "video" })).rejects.toMatchObject(
      {
        constructor: AttachmentTooLargeError,
        tier: "FREE",
        maxBytes: MAX_FILE_BYTES.FREE,
      },
    );
    expect(written()).toEqual([]);
  });

  it("says what is wrong with a file that cannot be sent", async () => {
    await expect(seal({ uri: `${CACHE}ImagePicker/gone.jpg` })).rejects.toMatchObject({
      constructor: AttachmentUnreadableError,
      why: "missing",
    });
    put(`${CACHE}ImagePicker/empty.jpg`, "");
    await expect(seal({ uri: `${CACHE}ImagePicker/empty.jpg` })).rejects.toMatchObject({
      constructor: AttachmentUnreadableError,
      why: "empty",
    });
    expect(written()).toEqual([]);
  });

  it("words the cap with the tier, and nothing raw reaches the screen", () => {
    expect(
      humanizeUploadError(new AttachmentTooLargeError("FREE", MAX_FILE_BYTES.FREE, 1)).message,
    ).toBe("That file is too large. On Free, a file can be up to 50 MB.");
    expect(
      humanizeUploadError(new AttachmentTooLargeError("VIP", MAX_FILE_BYTES.VIP, 1)).message,
    ).toBe("That file is too large. On VIP, a file can be up to 500 MB.");
    expect(humanizeUploadError(new AttachmentTooLargeError("FREE", 1, 2)).code).toBe("UPL-005");
    expect(humanizeUploadError(new AttachmentUnreadableError("missing")).code).toBe("UPL-006");
    expect(
      humanizeUploadError(new AttachmentNotSavedError("the sealed file could not be written")).code,
    ).toBe("UPL-007");
    expect(
      humanizeUploadError(new AttachmentNotSavedError("x", new Error("Network request failed")))
        .message,
    ).not.toMatch(/Network request failed/);
  });

  it("fails loudly and leaves nothing when the phone cannot write the sealed file", async () => {
    // A file where the account's outgoing directory must be: the directory
    // cannot be made, as on a phone whose storage refused it.
    put(outgoingRootFor("alice").slice(0, -1), "not a directory");
    await expect(seal()).rejects.toBeInstanceOf(AttachmentNotSavedError);
    expect(filesUnder(mediaRootFor("alice"))).toEqual([]);
  });

  it("fails loudly when the sender's own copy cannot be written, and takes the sealed file back", async () => {
    put(sentAttachmentsDirFor("alice").slice(0, -1), "not a directory");
    await expect(seal()).rejects.toBeInstanceOf(AttachmentNotSavedError);
    expect(filesUnder(outgoingRootFor("alice"))).toEqual([]);
  });

  it("leaves nothing when the preparation was cancelled", async () => {
    const abort = new AbortController();
    abort.abort();
    expect(await seal({ abortSignal: abort.signal })).toBeNull();
    expect(written()).toEqual([]);
  });
});

/** An `uploadSealed` call of the job, with no saved session and no stop. */
function uploadOf(
  attachmentId: string,
  hasThumbnail: boolean,
  over: Partial<Parameters<AttachmentManager["uploadSealed"]>[0]> = {},
): Parameters<AttachmentManager["uploadSealed"]>[0] {
  return {
    accountId: "alice",
    attachmentId,
    hasThumbnail,
    sessions: {},
    onSession: async () => {},
    beforeEach: () => {},
    onProgress: () => {},
    ...over,
  };
}

describe("uploadSealed sends each sealed file as a stored file, in parts", () => {
  it("creates a stored file of its exact size, sends its parts, completes it, and returns the file ids", async () => {
    put(PICKED, "video-bytes");
    const sealed = (await seal({ type: "video", filename: "clip.mp4" }))!;
    const sessions: Array<[string, unknown]> = [];
    const progress: number[] = [];
    const out = await manager.uploadSealed(
      uploadOf(sealed.id, true, {
        onSession: async (role, s) => void sessions.push([role, s]),
        onProgress: fraction => progress.push(fraction),
      }),
    );
    const [fileId, thumbId] = [...mockFiles.keys()];
    expect(out).toEqual({ fileId, thumbnailFileId: thumbId });
    // Each part is the sealed file's bytes, and the stored file holds the file as it is on disk.
    // MUTATION: a part cut at the wrong offset — the stored file is not the sealed object.
    expect(mockFiles.get(fileId)!.parts.get(0)).toEqual(
      disk(outgoingFilePathFor("alice", sealed.id)),
    );
    expect(mockFiles.get(thumbId)!.parts.get(0)).toEqual(
      disk(outgoingThumbnailPathFor("alice", sealed.id)),
    );
    expect([...mockFiles.values()].every(f => f.complete)).toBe(true);
    // The sessions were kept before the parts went: the file's, then the thumbnail's.
    expect(sessions.map(([role]) => role)).toEqual(["file", "thumbnail"]);
    expect(sessions[0][1]).toEqual({
      file_id: fileId,
      part_size: 8 * 1024 * 1024,
      size: sealed.encryptedSize,
    });
    // The progress is the file's alone, ending whole.
    expect(progress.at(-1)).toBe(1);
    for (const u of mockUploads) {
      expect(u.url).toMatch(/^https:\/\/ns\.example\/v1\/storage\/files\/[0-9a-f]{32}\/parts\/0$/);
      expect(u.headers.Authorization).toBe("Bearer jwt-alice");
      expect(u.headers["Content-Type"]).toBe("application/octet-stream");
    }
    // Every JSON call carries the session, as an upload does.
    expect(mockCalls.every(c => c.auth === "Bearer jwt-alice")).toBe(true);
    // What leaves the phone is cut from the sealed files, never the sender's copy, and the part
    // files are gone once sent.
    expect(mockUploads.map(u => u.body.includes(Buffer.from("video-bytes")))).toEqual([
      false,
      false,
    ]);
    expect(filesUnder(`${CACHE}upload-parts/`)).toEqual([]);
  });

  it("resumes a saved session: the parts the gateway holds are not sent again", async () => {
    const sealed = (await seal())!;
    const first = await manager.uploadSealed(uploadOf(sealed.id, false));
    const sent = mockUploads.length;
    mockFiles.get(first.fileId)!.complete = false;
    const session = {
      file_id: first.fileId,
      part_size: 8 * 1024 * 1024,
      size: sealed.encryptedSize,
    };
    const again = await manager.uploadSealed(
      uploadOf(sealed.id, false, { sessions: { file: session } }),
    );
    // MUTATION: a resume that starts over — a 500 MB file sent whole again after every kill.
    expect(again.fileId).toBe(first.fileId);
    expect(mockUploads).toHaveLength(sent);
    expect(mockFiles.size).toBe(1);
  });

  it("a sealed file that is gone is OutgoingFileLostError and nothing is sent", async () => {
    await expect(manager.uploadSealed(uploadOf("never-sealed", false))).rejects.toBeInstanceOf(
      OutgoingFileLostError,
    );
    expect(mockUploads).toEqual([]);
    expect(mockCalls).toEqual([]);
  });

  it("a sealed thumbnail that is gone is the same final fact", async () => {
    const sealed = (await seal())!;
    rmSync(realPath(outgoingThumbnailPathFor("alice", sealed.id)), { force: true });
    await expect(manager.uploadSealed(uploadOf(sealed.id, true))).rejects.toBeInstanceOf(
      OutgoingFileLostError,
    );
    expect(mockUploads).toEqual([]);
  });

  it("a refusal of a part is the SDK's error for its status and body, as refusalOfUpload reads it", async () => {
    const sealed = (await seal())!;
    mockUploadAnswer = () => ({
      status: 400,
      body: JSON.stringify({ error: "part 0 is 12 bytes", code: "VALIDATION_FAILED" }),
    });
    await expect(manager.uploadSealed(uploadOf(sealed.id, false))).rejects.toMatchObject({
      httpStatus: 400,
    });
    // The cut part is not left behind.
    expect(filesUnder(`${CACHE}upload-parts/`)).toEqual([]);
  });

  it("indexes the sender's own copy under the stored file id once it is stored", async () => {
    const sealed = (await seal())!;
    await manager.rememberSentCopy({
      fileId: "0123456789abcdef0123456789abcdef",
      localPath: sealed.localUri,
      type: "file",
      fileHash: sealed.fileHash,
    });
    expect(persistentCache.set).toHaveBeenCalledWith(
      "0123456789abcdef0123456789abcdef",
      expect.objectContaining({
        uri: sealed.localUri,
        cid: "0123456789abcdef0123456789abcdef",
        type: "document",
      }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the sender's own copy never holds the send back: owed while the vault is closed", () => {
  const owedDir = () => owedOwnCopiesDirFor("alice");
  const pay = (held: (id: string) => Promise<boolean> = async () => true) =>
    manager.payOwedOwnCopies("alice", held);

  afterEach(async () => {
    await eraseOwedOwnCopies("alice");
  });

  it("the phone locked during the send: the upload is sealed and goes, the own copy is owed", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal())!;
    // The recipients' file: sealed under the file's own key alone, no vault needed.
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(PLAIN);
    // The own copy: not written, owed, its source kept in the account's own documents.
    expect(existsSync(realPath(sealed.localUri))).toBe(false);
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
    expect(readFileSync(realPath(`${owedDir()}${sealed.id}.src`)).toString()).toBe(PLAIN);
    expect(isErasablePath(`${owedDir()}${sealed.id}.src`, "alice")).toBe(true);
  });

  it("the vault closed for the background: owed at once, never a wait for the return", async () => {
    holdMediaKeyLocked("alice", "reopening");
    // MUTATION: the own copy waits for the vault's reopening — the send waits with it.
    const answer = await Promise.race([
      seal(),
      new Promise<"waited">(r => setTimeout(() => r("waited"), 2_000)),
    ]);
    expect(answer).not.toBe("waited");
    expect(isOwnCopyOwed((answer as { id: string }).id)).toBe(true);
  });

  it("the next opening writes it from the kept source, then deletes both", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal())!;
    holdMediaKey("alice", WRAP_KEY);
    expect(await pay()).toBe(1);
    expect(
      Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(sealed.localUri))).toString(),
    ).toBe(PLAIN);
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("an opening that cannot write it yet leaves it owed for the next", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal())!;
    expect(await pay()).toBe(0);
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
    holdMediaKey("alice", WRAP_KEY);
    expect(await pay()).toBe(1);
  });

  it("survives a restart: what is on disk is paid, whatever this process remembers", async () => {
    // As a previous process left it: a source and its record, nothing in memory.
    const id = "restart-1";
    const localUri = `${sentAttachmentsDirFor("alice")}${id}_photo.jpg`;
    put(`${owedDir()}${id}.src`, PLAIN);
    put(
      `${owedDir()}${id}.json`,
      JSON.stringify({ attachmentId: id, localUri, kind: "image", owedAt: Date.now() }),
    );
    expect(await pay()).toBe(1);
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(localUri))).toString()).toBe(
      PLAIN,
    );
  });

  it("a video's own thumbnail is made when its copy is paid", async () => {
    put(PICKED, "video-bytes");
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal({ type: "video", filename: "clip.mp4" }))!;
    expect(existsSync(realPath(sentThumbnailPathFor("alice", sealed.id)))).toBe(false);
    holdMediaKey("alice", WRAP_KEY);
    await pay();
    const own = disk(sentThumbnailPathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), own)).toString()).toBe("frame-bytes");
  });

  it("a file (a document) is owed and paid the same way", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal({ type: "file", filename: "doc.pdf" }))!;
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
    holdMediaKey("alice", WRAP_KEY);
    expect(await pay()).toBe(1);
    expect(existsSync(realPath(sealed.localUri))).toBe(true);
  });

  it("a leftover whose message is gone goes after the bound; a young one waits for its row", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal())!;
    holdMediaKey("alice", WRAP_KEY);
    expect(await pay(async () => false)).toBe(0);
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
    const record = JSON.parse(readFileSync(realPath(`${owedDir()}${sealed.id}.json`)).toString());
    put(
      `${owedDir()}${sealed.id}.json`,
      JSON.stringify({ ...record, owedAt: Date.now() - OWED_MAX_AGE_MS - 1 }),
    );
    await pay(async () => false);
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("a send that was not written, or was cancelled, owes nothing", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal())!;
    await discardUnsentAttachments(
      [{ attachment_id: sealed.id, local_uri: sealed.localUri }],
      "alice",
    );
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("every erase deletes what is owed: the account's files, and a plain logout", async () => {
    holdMediaKeyLocked("alice", "locked");
    const a = (await seal())!;
    await eraseAccountFiles("alice");
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(a.id)).toBe(false);
    put(PICKED, PLAIN);
    const b = (await seal())!;
    await eraseOwedOwnCopies("alice");
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(b.id)).toBe(false);
  });

  it("until it is paid the bubble and the collage draw their loading state, never a broken file (sources)", () => {
    const src = (p: string) => readFileSync(`${__dirname}/../../src/${p}`, "utf8");
    const bubble = src("ui/AttachmentBubble/AttachmentBubble.tsx");
    expect(bubble).toMatch(/attachment\.local_uri && !ownCopyOwed/);
    expect(bubble).toMatch(/isFromUser && \(isUploading \|\| ownCopyOwed\)/);
    const grid = src("ui/AttachmentGrid/AttachmentGrid.tsx");
    expect(grid).toMatch(/attachment\.local_uri &&\s*!ownCopyOwed &&/);
    expect(grid).toMatch(/tile\?\.kind === "loading" \|\| ownCopyOwed/);
  });

  it("a message deleted (for me, for everyone, its chat, expired, by its sender) takes its owed copy at once", async () => {
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal())!;
    // Every delete of a message erases what `filesOfAttachment` names for its rows.
    const named = filesOfAttachment(
      {
        attachment_id: sealed.id,
        message_id: "m-1",
        attachment_type: "IMAGE",
        file_name: "photo.jpg",
        encrypted_file_url: null,
        mime_type: null,
        thumbnail_url: null,
        file_hash: null,
        client_local_path: sealed.localUri,
      },
      "alice",
    ).message.paths;
    expect(named).toEqual(expect.arrayContaining(owedOwnCopyPathsFor("alice", sealed.id)));
    for (const path of named) await FileSystem.deleteAsync(path, { idempotent: true });
    expect(filesUnder(owedDir())).toEqual([]);
    // And the next opening knows it is no longer owed.
    holdMediaKey("alice", WRAP_KEY);
    await pay();
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("every erase path reaches it (sources)", () => {
    const src = (p: string) => readFileSync(`${__dirname}/../../src/${p}`, "utf8");
    // The account's files: Forget, duress (appLockDestruct → logoutAndForget), a removed
    // device, Vanish and the owed erase all erase through `eraseAccountFiles`.
    expect(src("features/settings/services/eraseAccountFiles.ts")).toMatch(
      /await quietly\(\(\) => eraseOwedOwnCopies\(accountId\)\);/,
    );
    const teardown = src("features/settings/services/accountTeardown.ts");
    expect(teardown).toMatch(
      /if \(forgetSeed\) \{[\s\S]{0,400}if \(userId\) await eraseAccountFiles\(userId\);/,
    );
    // A plain logout too: nothing pays them once the account is not open.
    expect(teardown).toMatch(/if \(userId\) \{\s*try \{\s*await eraseOwedOwnCopies\(userId\);/);
    expect(src("features/settings/services/vanishUserService.ts")).toMatch(
      /await eraseAccountFiles\(userId\);/,
    );
    expect(src("features/settings/services/owedAccountErase.ts")).toMatch(
      /await eraseAccountFiles\(userId\);/,
    );
    for (const path of [
      "features/auth/appLock/appLockDestruct.ts",
      "providers/DeviceRemovedGate.tsx",
    ]) {
      expect(src(path)).toMatch(/forgetSeed: true/);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("a recorded voice memo is sent with no media key", () => {
  const RECORDED = `${CACHE}recordings/rec-1.m4a`;
  const presealedDir = () => presealedUploadsDirFor("alice");

  afterEach(async () => {
    await erasePresealedUploads("alice");
  });

  /** A memo recorded with the vault open: kept sealed, its upload sealed beside it. */
  async function record(): Promise<string> {
    put(RECORDED, "a voice memo, in the clear");
    return adoptRecordedVoiceMemo(RECORDED);
  }

  it("recorded, then the phone locked before the send: it goes, no media.locked", async () => {
    const memo = await record();
    expect(filesUnder(presealedDir())).toHaveLength(1);
    holdMediaKeyLocked("alice", "locked");
    const sealed = (await seal({ uri: memo, type: "audio", filename: "memo.m4a" }))!;
    // The recipients' file: the memo's words under the file key alone.
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "a voice memo, in the clear",
    );
    expect(sealed.size).toBe("a voice memo, in the clear".length);
    // The sender's own copy for playback: the memo's own ciphertext, under the media key.
    expect(
      Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(sealed.localUri))).toString(),
    ).toBe("a voice memo, in the clear");
    // Taken by the send: nothing left in the presealed directory.
    expect(filesUnder(presealedDir())).toEqual([]);
  });

  it("a memo deleted from the composer takes its sealed upload with it", async () => {
    const memo = await record();
    await discardPresealedUpload(memo);
    expect(filesUnder(presealedDir())).toEqual([]);
    // Gone for good: a later send seals it as before (the key is held here).
    expect(takePresealedUpload("alice", memo)).toBeNull();
  });

  it("a send that is not written leaves no sealed upload behind", async () => {
    const memo = await record();
    const sealed = (await seal({ uri: memo, type: "audio", filename: "memo.m4a" }))!;
    await discardUnsentAttachments(
      [{ attachment_id: sealed.id, local_uri: sealed.localUri }],
      "alice",
    );
    expect(filesUnder(presealedDir())).toEqual([]);
    expect(existsSync(realPath(outgoingFilePathFor("alice", sealed.id)))).toBe(false);
  });

  it("every erase deletes it: the account's files, and a plain logout", async () => {
    await record();
    await eraseAccountFiles("alice");
    expect(filesUnder(presealedDir())).toEqual([]);
    put(PICKED, PLAIN);
    await record();
    await erasePresealedUploads("alice");
    expect(filesUnder(presealedDir())).toEqual([]);
    const src = (p: string) => readFileSync(`${__dirname}/../../src/${p}`, "utf8");
    expect(src("features/settings/services/eraseAccountFiles.ts")).toMatch(
      /await quietly\(\(\) => erasePresealedUploads\(accountId\)\);/,
    );
    expect(src("features/settings/services/accountTeardown.ts")).toMatch(
      /await eraseOwedOwnCopies\(userId\);\s*await erasePresealedUploads\(userId\);/,
    );
  });

  it("a memo that leaves the composer in any way takes its sealed upload (source)", () => {
    const input = readFileSync(`${__dirname}/../../src/ui/ChatInput/ChatInput.tsx`, "utf8");
    // Deleted, cleared, or the chat left (unmount): the effect's cleanup for that memo.
    expect(input).toMatch(
      /const composedMemoUri = recordedMemo\?\.uri;\s*useEffect\(\(\) => \{\s*if \(!composedMemoUri\) return;\s*return \(\) => \{\s*discardPresealedUpload\(composedMemoUri\)/,
    );
  });

  it("the leftover sweep deletes a sealed upload whose key this process does not hold", async () => {
    const memo = await record();
    // As a previous process left one: no key for it anywhere.
    put(`${presealedDir()}old-memo.m4a.bin`, "ciphertext nobody can open");
    await manager.payOwedOwnCopies("alice", async () => true);
    await new Promise(r => setImmediate(r));
    expect(filesUnder(presealedDir()).map(f => f.split("/").pop())).toEqual(["rec-1.m4a.bin"]);
    expect(await sweepPresealedUploads("alice")).toBe(0);
    await discardPresealedUpload(memo);
  });

  it("recording stopped with the vault closed: no sealed upload, said, and sent as before", async () => {
    holdMediaKeyLocked("alice", "reopening");
    put(RECORDED, "late memo");
    const adopting = adoptRecordedVoiceMemo(RECORDED);
    holdMediaKey("alice", WRAP_KEY);
    const memo = await adopting;
    expect(filesUnder(presealedDir())).toEqual([]);
    const sealed = (await seal({ uri: memo, type: "audio", filename: "memo.m4a" }))!;
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "late memo",
    );
  });
});
