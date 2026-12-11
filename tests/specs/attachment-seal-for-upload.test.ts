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
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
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
import { teardownLog } from "@/infrastructure/logger/teardownLog";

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

import { holdNextDelete, realPath, removeNodeFsRoot } from "../helpers/nodeFs";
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
  sentThumbnailsDirFor,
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
  claimPresealedUploads,
  discardPresealedUpload,
  dropUntakenPresealedUploads,
  erasePresealedUploads,
  presealRecordedMemo,
  releaseTakenPresealedUpload,
  sweepPresealedUploads,
  takePresealedUpload,
} from "@/shared/presealedMemos";
import {
  OWED_MAX_AGE_MS,
  OWED_MAX_FAILURES,
  OwedErasedError,
  eraseOwedOwnCopies,
  isOwnCopyOwed,
  oweOwnCopy,
  registerOwedOwnCopies,
  requestOwedPay,
} from "@/data/attachments/owedOwnCopies";
import { randomBytes } from "node:crypto";
import * as plainMediaModule from "@/shared/plainMedia";
import { PlainMediaError } from "@/shared/plainMedia";
import { HistoryVault, INBOX_PREFIX, mintInboxKey } from "@/data/crypto/v2/historyVault";
import { historyClosed } from "@/infrastructure/db/historyClosed";
import { discardUnsentAttachments } from "@/data/attachments/outgoingFiles";
import {
  eraseAccountFiles,
  sweepSendScratch,
} from "@/features/settings/services/eraseAccountFiles";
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
/**
 * The account's history as the composition root registers it for owed copies: a REAL vault,
 * closed with the media key (a lock) and opened with it.
 */
let historyVault: HistoryVault;
let payRequests = 0;
let unregisterOwed: (() => void) | null = null;

async function openAccountHistory(): Promise<void> {
  // A source that hands out a copy each read: the vault zeroes what it held at every lock.
  const historyKey = new Uint8Array(randomBytes(32));
  const inbox = mintInboxKey(historyKey);
  historyVault = new HistoryVault("root-alice", inbox.publicKey, inbox.secretSealed, {
    read: async () => historyKey.slice(),
    store: async () => undefined,
    delete: async () => undefined,
  });
  await historyVault.unlock();
  unregisterOwed = registerOwedOwnCopies("alice", {
    vault: { seal: b => historyVault.seal(b), open: v => historyVault.open(v, "owed key") },
    pay: () => {
      payRequests += 1;
    },
  });
}
/** The phone locks: the vault closes and the media key goes. */
function lockPhone(): void {
  historyVault.lock();
  holdMediaKeyLocked("alice", "locked");
}
async function unlockPhone(): Promise<void> {
  await historyVault.unlock();
  holdMediaKey("alice", WRAP_KEY);
}
/** Every file in the app's own folders that holds `plain` in the clear (the picked copy aside). */
function plaintextFiles(plain: string): string[] {
  return [...filesUnder(FileSystem.documentDirectory as string), ...filesUnder(CACHE)].filter(
    f => !f.endsWith("/ImagePicker/p.jpg") && readFileSync(f).includes(Buffer.from(plain)),
  );
}

describe("the sender's own copy never holds the send back: owed while the vault is closed", () => {
  const owedDir = () => owedOwnCopiesDirFor("alice");
  const pay = (held: (id: string) => Promise<boolean> = async () => true) =>
    manager.payOwedOwnCopies("alice", held);

  beforeEach(async () => {
    payRequests = 0;
    await openAccountHistory();
  });
  afterEach(async () => {
    unregisterOwed?.();
    await eraseOwedOwnCopies("alice");
  });

  it("the phone locked during the send: the upload goes, the copy is owed, and no plaintext is kept", async () => {
    lockPhone();
    const sealed = (await seal())!;
    // The recipients' file: sealed under the file's own key alone, no vault needed.
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(PLAIN);
    expect(existsSync(realPath(sealed.localUri))).toBe(false);
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
    // A locked phone holds nothing it can read: the kept source is ciphertext, its key sealed to
    // the history's inbox form.
    // MUTATION: the plaintext kept as the owed source.
    expect(plaintextFiles(PLAIN)).toEqual([]);
    const record = JSON.parse(
      readFileSync(realPath(owedOwnCopyPathsFor("alice", sealed.id)[1])).toString(),
    );
    expect(record.sealedKey.startsWith(INBOX_PREFIX)).toBe(true);
    expect(record.sealedKey).not.toContain(sealed.encryptionKey);
  });

  it("the vault closed for the background: owed at once, never a wait for the return", async () => {
    holdMediaKeyLocked("alice", "reopening");
    const answer = await Promise.race([
      seal(),
      new Promise<"waited">(r => setTimeout(() => r("waited"), 2_000)),
    ]);
    expect(answer).not.toBe("waited");
    expect(isOwnCopyOwed((answer as { id: string }).id)).toBe(true);
  });

  it("the next opening re-seals the kept ciphertext under the media key, then deletes it", async () => {
    lockPhone();
    const sealed = (await seal())!;
    await unlockPhone();
    expect(await pay()).toBe(1);
    expect(
      Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(sealed.localUri))).toString(),
    ).toBe(PLAIN);
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("an opening that cannot open the key yet leaves it owed, and spends no attempt", async () => {
    lockPhone();
    const sealed = (await seal())!;
    expect(await pay()).toBe(0);
    const record = JSON.parse(
      readFileSync(realPath(owedOwnCopyPathsFor("alice", sealed.id)[1])).toString(),
    );
    expect(record.failures).toBeUndefined();
    await unlockPhone();
    expect(await pay()).toBe(1);
  });

  it("survives a restart: what is on disk is paid, whatever this process remembers", async () => {
    lockPhone();
    const sealed = (await seal())!;
    // A new process: what this one remembers is gone, the files are as the old one left them.
    const kept = owedOwnCopyPathsFor("alice", sealed.id).filter(p => existsSync(realPath(p)));
    const saved = kept.map(p => [p, readFileSync(realPath(p))] as const);
    await eraseOwedOwnCopies("alice");
    for (const [p, bytes] of saved) put(p, bytes);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
    await unlockPhone();
    expect(await pay()).toBe(1);
    expect(existsSync(realPath(sealed.localUri))).toBe(true);
  });

  it("a video's own thumbnail is made from its sealed thumbnail when its copy is paid", async () => {
    put(PICKED, "video-bytes");
    lockPhone();
    const sealed = (await seal({ type: "video", filename: "clip.mp4" }))!;
    expect(existsSync(realPath(sentThumbnailPathFor("alice", sealed.id)))).toBe(false);
    expect(plaintextFiles("frame-bytes")).toEqual([]);
    await unlockPhone();
    await pay();
    const own = disk(sentThumbnailPathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), own)).toString()).toBe("frame-bytes");
  });

  it("a file (a document) is owed and paid the same way", async () => {
    lockPhone();
    const sealed = (await seal({ type: "file", filename: "doc.pdf" }))!;
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
    await unlockPhone();
    expect(await pay()).toBe(1);
    expect(existsSync(realPath(sealed.localUri))).toBe(true);
  });

  it("its message deleted while the copy is written: the copy goes again", async () => {
    lockPhone();
    const sealed = (await seal({ type: "video", filename: "clip.mp4" }))!;
    await unlockPhone();
    // Held when the pass asks, gone by the time the copy is written.
    let asks = 0;
    expect(await pay(async () => (asks += 1) === 1)).toBe(0);
    expect(existsSync(realPath(sealed.localUri))).toBe(false);
    expect(existsSync(realPath(sentThumbnailPathFor("alice", sealed.id)))).toBe(false);
    expect(filesUnder(owedDir())).toEqual([]);
  });

  it("a written message asks for a payment, and a copy owed during a payment is paid by it", async () => {
    requestOwedPay("alice");
    expect(payRequests).toBe(1);
    // The send asks once its message row is written (a hook: read where it runs).
    expect(
      readFileSync(`${__dirname}/../../src/features/chats/hooks/useSendWithAttachments.ts`, "utf8"),
    ).toMatch(/written = true;[\s\S]{0,300}requestOwedPay\(userId\);/);
    // A second send's copy, owed while the first is being paid (after the pass read its list).
    const second = (await seal())!;
    rmSync(realPath(second.localUri));
    lockPhone();
    const first = (await seal())!;
    await unlockPhone();
    let owedSecond = false;
    const paid = await pay(async () => {
      if (!owedSecond) {
        owedSecond = true;
        await oweOwnCopy(
          "alice",
          { attachmentId: second.id, localUri: second.localUri, kind: "image" },
          {
            sealedPath: outgoingFilePathFor("alice", second.id),
            fileKey: fromHex(second.encryptionKey),
          },
        );
      }
      return true;
    });
    // MUTATION: no second pass — the copy owed during it waits for the next opening.
    expect(paid).toBe(2);
    expect(isOwnCopyOwed(first.id)).toBe(false);
    expect(isOwnCopyOwed(second.id)).toBe(false);
    expect(
      Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(second.localUri))).toString(),
    ).toBe(PLAIN);
  });

  it("a write the lock interrupts spends no attempt", async () => {
    lockPhone();
    const sealed = (await seal())!;
    await historyVault.unlock();
    // The vault's key opens, the media key is gone: a wait, not a failure.
    expect(await pay()).toBe(0);
    const record = JSON.parse(
      readFileSync(realPath(owedOwnCopyPathsFor("alice", sealed.id)[1])).toString(),
    );
    expect(record.failures).toBeUndefined();
  });

  it("bounded: a copy that keeps failing, or that is too old, is given up", async () => {
    lockPhone();
    const failing = (await seal())!;
    await unlockPhone();
    // Its directory is a file: every write fails for a reason that is not the lock.
    rmSync(realPath(sentAttachmentsDirFor("alice")), { recursive: true, force: true });
    put(sentAttachmentsDirFor("alice").slice(0, -1), "not a directory");
    for (let i = 0; i < OWED_MAX_FAILURES; i += 1) await pay();
    expect(isOwnCopyOwed(failing.id)).toBe(false);
    expect(filesUnder(owedDir())).toEqual([]);
    rmSync(realPath(sentAttachmentsDirFor("alice").slice(0, -1)), { force: true });

    lockPhone();
    const old = (await seal())!;
    const recordPath = owedOwnCopyPathsFor("alice", old.id)[1];
    const record = JSON.parse(readFileSync(realPath(recordPath)).toString());
    put(recordPath, JSON.stringify({ ...record, owedAt: Date.now() - OWED_MAX_AGE_MS - 1 }));
    await unlockPhone();
    expect(await pay()).toBe(0);
    expect(isOwnCopyOwed(old.id)).toBe(false);
    expect(filesUnder(owedDir())).toEqual([]);
  });

  it("a write that fails for its message gone or its record erased leaves nothing to rewrite", async () => {
    lockPhone();
    const sealed = (await seal())!;
    await unlockPhone();
    rmSync(realPath(sentAttachmentsDirFor("alice")), { recursive: true, force: true });
    put(sentAttachmentsDirFor("alice").slice(0, -1), "not a directory");
    // Held when the pass asks, gone when the failed write asks again.
    let asks = 0;
    await pay(async () => (asks += 1) === 1);
    // MUTATION: the record rewritten with its failure, for a message that is gone.
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
    rmSync(realPath(sentAttachmentsDirFor("alice").slice(0, -1)), { force: true });
  });

  it("the sweep deletes at once any file in owed/ no valid record names, an earlier build's .src too", async () => {
    lockPhone();
    const sealed = (await seal())!;
    put(`${owedDir()}earlier-build.src`, "a plaintext source an earlier build kept");
    put(`${owedDir()}orphan.bin`, "ciphertext no record names");
    put(`${owedDir()}broken.json`, "not a record");
    expect(await pay()).toBe(0);
    expect(
      filesUnder(owedDir())
        .map(f => f.split("/").pop())
        .sort(),
    ).toEqual([`${sealed.id}.bin`, `${sealed.id}.json`].sort());
  });

  it("an account switch, or a media key not held yet, is a wait and spends no attempt", async () => {
    lockPhone();
    const sealed = (await seal())!;
    await historyVault.unlock();
    // The open account is another (a switch): the write is refused for it.
    setMediaAccount("bob");
    expect(await pay()).toBe(0);
    setMediaAccount("alice");
    const record = JSON.parse(
      readFileSync(realPath(owedOwnCopyPathsFor("alice", sealed.id)[1])).toString(),
    );
    // MUTATION: the switch counted as a failure.
    expect(record.failures).toBeUndefined();
  });

  it("a young record whose message row is not there yet waits for it", async () => {
    lockPhone();
    const sealed = (await seal())!;
    await unlockPhone();
    expect(await pay(async () => false)).toBe(0);
    expect(isOwnCopyOwed(sealed.id)).toBe(true);
  });

  it("an erase during the owing keeps nothing and makes no directory again", async () => {
    lockPhone();
    const owing = oweOwnCopy(
      "alice",
      {
        attachmentId: "erased-1",
        localUri: `${sentAttachmentsDirFor("alice")}x.jpg`,
        kind: "image",
      },
      { sealedPath: PICKED, fileKey: new Uint8Array(32).fill(1) },
    );
    await eraseOwedOwnCopies("alice");
    await expect(owing).rejects.toBeInstanceOf(OwedErasedError);
    expect(existsSync(realPath(owedDir()))).toBe(false);
  });

  it("a send that was not written, or was cancelled, owes nothing", async () => {
    lockPhone();
    const sealed = (await seal())!;
    await discardUnsentAttachments(
      [{ attachment_id: sealed.id, local_uri: sealed.localUri }],
      "alice",
    );
    expect(filesUnder(owedDir())).toEqual([]);
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("every erase deletes what is owed: the account's files, and the teardown's own erase", async () => {
    lockPhone();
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
    lockPhone();
    const sealed = (await seal({ type: "video", filename: "clip.mp4" }))!;
    // Every delete of a message erases what `filesOfAttachment` names for its rows.
    const named = filesOfAttachment(
      {
        attachment_id: sealed.id,
        message_id: "m-1",
        attachment_type: "VIDEO",
        file_name: "clip.mp4",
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
    await unlockPhone();
    await pay();
    expect(isOwnCopyOwed(sealed.id)).toBe(false);
  });

  it("every erase path reaches it (sources where no run is possible)", () => {
    const src = (p: string) => readFileSync(`${__dirname}/../../src/${p}`, "utf8");
    expect(src("features/settings/services/eraseAccountFiles.ts")).toMatch(
      /await quietly\(\(\) => eraseOwedOwnCopies\(accountId\)\);/,
    );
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

  beforeEach(async () => {
    await openAccountHistory();
  });
  afterEach(async () => {
    unregisterOwed?.();
    await erasePresealedUploads("alice");
    await eraseOwedOwnCopies("alice");
  });

  /** A memo recorded with the vault open: kept sealed, its upload sealed beside it. */
  async function record(): Promise<string> {
    put(RECORDED, "a voice memo, in the clear");
    return adoptRecordedVoiceMemo(RECORDED);
  }

  it("send tapped, the phone locked at once: it goes, no media.locked", async () => {
    const memo = await record();
    expect(filesUnder(presealedDir())).toHaveLength(1);
    const sending = seal({ uri: memo, type: "audio", filename: "memo.m4a" });
    // The lock lands as the send starts: what the tap took is the send's.
    lockPhone();
    await historyClosed("alice", "device");
    const sealed = (await sending)!;
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "a voice memo, in the clear",
    );
    expect(sealed.size).toBe("a voice memo, in the clear".length);
    // The sender's own copy for playback: the memo's own ciphertext, under the media key.
    expect(
      Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(sealed.localUri))).toString(),
    ).toBe("a voice memo, in the clear");
    expect(filesUnder(presealedDir())).toEqual([]);
  });

  it("a lock right after the tap still sends: the send claimed the upload before it waited", async () => {
    const memo = await record();
    // `sendItems` claims at the tap, before its tier, quota and compression awaits.
    const claimed = claimPresealedUploads("alice", [memo]);
    // The lock lands while the send prepares: it drops only what nobody claimed.
    lockPhone();
    await historyClosed("alice", "device");
    const sealed = (await seal({
      uri: memo,
      type: "audio",
      filename: "memo.m4a",
      presealed: claimed.get(memo) ?? null,
    }))!;
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "a voice memo, in the clear",
    );
    // The hook claims before its first await (a hook: read where it runs).
    const hook = readFileSync(
      `${__dirname}/../../src/features/chats/hooks/useSendWithAttachments.ts`,
      "utf8",
    );
    const body = hook.slice(hook.indexOf("const sendItems = useCallback("));
    expect(body.indexOf("claimPresealedUploads(")).toBeGreaterThan(-1);
    expect(body.indexOf("claimPresealedUploads(")).toBeLessThan(body.indexOf("await "));
  });

  it("a claimed upload no seal took is released with its key", async () => {
    const memo = await record();
    const claimed = claimPresealedUploads("alice", [memo]);
    await releaseTakenPresealedUpload(claimed.get(memo)!);
    expect(filesUnder(presealedDir())).toEqual([]);
  });

  it("a sealing still in flight at a device lock is not kept after it", async () => {
    put(RECORDED, "a voice memo, in the clear");
    const memo = `${mediaRootFor("alice")}voice/late.m4a`;
    const sealing = presealRecordedMemo("alice", RECORDED, memo);
    await dropUntakenPresealedUploads();
    await sealing;
    // MUTATION: registered after the lock — its key in memory, its blob on disk.
    expect(takePresealedUpload("alice", memo)).toBeNull();
    expect(filesUnder(presealedDir())).toEqual([]);
  });

  it("the vault closing during the own copy's seal: the memo's ciphertext is copied, it plays", async () => {
    const memo = await record();
    const realSeal = plainMediaModule.sealMediaFile;
    const spy = jest.spyOn(plainMediaModule, "sealMediaFile").mockImplementationOnce(async () => {
      holdMediaKeyLocked("alice", "locked");
      throw new PlainMediaError("media.locked", "the vault closed during the seal");
    });
    try {
      const sealed = (await seal({ uri: memo, type: "audio", filename: "memo.m4a" }))!;
      expect(
        Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(sealed.localUri))).toString(),
      ).toBe("a voice memo, in the clear");
      expect(isOwnCopyOwed(sealed.id)).toBe(false);
    } finally {
      spy.mockRestore();
      expect(plainMediaModule.sealMediaFile).toBe(realSeal);
    }
  });

  it("a device lock drops every sealed upload no send has taken, with its key", async () => {
    const memo = await record();
    await historyClosed("alice", "device");
    expect(filesUnder(presealedDir())).toEqual([]);
    expect(takePresealedUpload("alice", memo)).toBeNull();
  });

  it("the app behind drops every sealed upload no send has taken, and the memo still sends once the key is back", async () => {
    const memo = await record();
    await historyClosed("alice", "background");
    // MUTATION: a device lock only — the blob and its key outlive the app going behind.
    expect(filesUnder(presealedDir())).toEqual([]);
    expect(takePresealedUpload("alice", memo)).toBeNull();
    let settled = false;
    const sending = seal({ uri: memo, type: "audio", filename: "memo.m4a" }).then(s => {
      settled = true;
      return s;
    });
    await new Promise(r => setTimeout(r, 50));
    expect(settled).toBe(false);
    await unlockPhone();
    const sealed = (await sending)!;
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "a voice memo, in the clear",
    );
    expect(
      Buffer.from(decryptBytes(deriveMediaKey(WRAP_KEY), disk(sealed.localUri))).toString(),
    ).toBe("a voice memo, in the clear");
  });

  it("a send that claimed its upload keeps it through the app going behind", async () => {
    const memo = await record();
    const claimed = claimPresealedUploads("alice", [memo]);
    await historyClosed("alice", "background");
    const sealed = (await seal({
      uri: memo,
      type: "audio",
      filename: "memo.m4a",
      presealed: claimed.get(memo) ?? null,
    }))!;
    const stream = disk(outgoingFilePathFor("alice", sealed.id));
    expect(Buffer.from(decryptBytes(fromHex(sealed.encryptionKey), stream)).toString()).toBe(
      "a voice memo, in the clear",
    );
  });

  it("the sweep leaves a memo sealed while it was deleting another", async () => {
    // The blob name the next recording gets, read from a first recording.
    const first = takePresealedUpload("alice", await record())!;
    first.settled();
    // Listed by the sweep before the recording below registers it: a leftover first, then it.
    put(`${presealedDir()}0-leftover.bin`, "a blob from a process that is gone");
    let release!: () => void;
    holdNextDelete(new Promise<void>(r => (release = r)));
    const sweeping = sweepPresealedUploads("alice");
    await new Promise(r => setTimeout(r, 20));
    // The recording stops while the sweep awaits the leftover's delete.
    const memo = await record();
    release();
    // MUTATION: what is held asked once before the loop — the new memo's blob is swept.
    expect(await sweeping).toBe(1);
    const pre = takePresealedUpload("alice", memo)!;
    expect(pre.blobPath).toBe(first.blobPath);
    expect(existsSync(realPath(pre.blobPath))).toBe(true);
    pre.settled();
  });

  it("the sweep leaves the partial file of a blob being written or moved", async () => {
    const memo = await record();
    const taken = takePresealedUpload("alice", memo)!;
    const part = `${taken.blobPath}.999-0.part`;
    put(part, "half a sealed upload");
    // MUTATION: the partial file not spared — the first sweep answers 1.
    expect(await sweepPresealedUploads("alice")).toBe(0);
    expect(existsSync(realPath(taken.blobPath))).toBe(true);
    expect(existsSync(realPath(part))).toBe(true);
    taken.settled();
    expect(await sweepPresealedUploads("alice")).toBe(2);
  });

  it("the sweep never takes a blob a send is moving", async () => {
    const memo = await record();
    const taken = takePresealedUpload("alice", memo)!;
    expect(await sweepPresealedUploads("alice")).toBe(0);
    expect(existsSync(realPath(taken.blobPath))).toBe(true);
    taken.settled();
    expect(await sweepPresealedUploads("alice")).toBe(1);
  });

  it("an erase during the sealing keeps nothing and makes no directory again", async () => {
    put(RECORDED, "a voice memo, in the clear");
    const sealing = presealRecordedMemo("alice", RECORDED, `${mediaRootFor("alice")}voice/x.m4a`);
    await erasePresealedUploads("alice");
    await sealing;
    expect(existsSync(realPath(presealedDir()))).toBe(false);
  });

  it("a memo deleted from the composer takes its sealed upload with it", async () => {
    const memo = await record();
    await discardPresealedUpload(memo);
    expect(filesUnder(presealedDir())).toEqual([]);
    expect(takePresealedUpload("alice", memo)).toBeNull();
  });

  it("a send that stops before it moves the blob leaves none behind", async () => {
    const memo = await record();
    const abort = new AbortController();
    abort.abort();
    expect(
      await seal({ uri: memo, type: "audio", filename: "memo.m4a", abortSignal: abort.signal }),
    ).toBeNull();
    expect(filesUnder(presealedDir())).toEqual([]);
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

  it("every erase deletes it", async () => {
    await record();
    await eraseAccountFiles("alice");
    expect(filesUnder(presealedDir())).toEqual([]);
    await record();
    await erasePresealedUploads("alice");
    expect(filesUnder(presealedDir())).toEqual([]);
    expect(
      readFileSync(
        `${__dirname}/../../src/features/settings/services/eraseAccountFiles.ts`,
        "utf8",
      ),
    ).toMatch(/await quietly\(\(\) => erasePresealedUploads\(accountId\)\);/);
  });

  it("a memo that leaves the composer in any way takes its sealed upload (source: no renderer here)", () => {
    const input = readFileSync(`${__dirname}/../../src/ui/ChatInput/ChatInput.tsx`, "utf8");
    expect(input).toMatch(
      /const composedMemoUri = recordedMemo\?\.uri;\s*useEffect\(\(\) => \{\s*if \(!composedMemoUri\) return;\s*return \(\) => \{\s*discardPresealedUpload\(composedMemoUri\)/,
    );
  });

  it("the leftover sweep deletes a sealed upload whose key this process does not hold", async () => {
    const memo = await record();
    put(`${presealedDir()}old-memo.m4a.bin`, "ciphertext nobody can open");
    await manager.payOwedOwnCopies("alice", async () => true);
    await new Promise(r => setImmediate(r));
    expect(filesUnder(presealedDir()).map(f => f.split("/").pop())).toEqual(["rec-1.m4a.bin"]);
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

// ─────────────────────────────────────────────────────────────────────────────
describe("the plaintext an unfinished send left is swept at the next start", () => {
  const old = (uri: string) => {
    const t = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(realPath(uri), t, t);
  };

  it("picker, compressor and thumbnail scratch from before the process goes; this process's, the share inbox and the queue stay", async () => {
    const picked = `${CACHE}ImagePicker/old.jpg`;
    const docPicked = `${CACHE}DocumentPicker/old.pdf`;
    const compressed = `${CACHE}0b6b5a2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.mp4`;
    const thumbScratch = `${sentThumbnailsDirFor("alice")}6f1c-scratch.jpg`;
    const ownThumb = sentThumbnailPathFor("alice", "kept");
    const shared = `${CACHE}ShareIntent/arriving.jpg`;
    const queued = outgoingFilePathFor("alice", "queued");
    for (const uri of [picked, docPicked, compressed, thumbScratch, ownThumb, shared, queued]) {
      put(uri, PLAIN);
      old(uri);
    }
    // A pick made by this process (after it started).
    const fresh = `${CACHE}ImagePicker/fresh.jpg`;
    put(fresh, PLAIN);
    utimesSync(realPath(fresh), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));

    await sweepSendScratch("alice");

    for (const uri of [picked, docPicked, compressed, thumbScratch]) {
      // MUTATION: nothing swept at the start — a killed send's plaintext stays to the erase.
      expect(existsSync(realPath(uri))).toBe(false);
    }
    // A written message still goes out: its sealed upload is not touched, nor the own thumbnail,
    // nor a share arriving with the launch, nor this process's pick.
    for (const uri of [ownThumb, shared, queued, fresh])
      expect(existsSync(realPath(uri))).toBe(true);
  });

  it("a folder never made is nothing to sweep, said nowhere; a failed read of one that is there still is", async () => {
    rmSync(realPath(CACHE), { recursive: true, force: true });
    mkdirSync(realPath(CACHE), { recursive: true });
    const warn = jest.spyOn(teardownLog, "warn");
    try {
      await sweepSendScratch("alice");
      // MUTATION: every folder read whether or not it exists — a warning per start, per folder.
      expect(warn).not.toHaveBeenCalled();
      // A folder that is there, whose read fails (it may not be listed): the failure is said.
      const picker = realPath(`${CACHE}ImagePicker/`);
      mkdirSync(picker, { recursive: true });
      chmodSync(picker, 0o000);
      try {
        await sweepSendScratch("alice");
      } finally {
        chmodSync(picker, 0o755);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("teardown.erase_step_failed", {
        error: expect.any(String),
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("runs once per account at the start of the stack (source: the composition root)", () => {
    const root = readFileSync(`${__dirname}/../../src/infrastructure/CompositionRoot.ts`, "utf8");
    expect(root).toMatch(
      /if \(!sendScratchSwept\.has\(mediaAccount\)\) \{\s*sendScratchSwept\.add\(mediaAccount\);[\s\S]{0,200}sweepSendScratch\(mediaAccount\)/,
    );
  });
});
