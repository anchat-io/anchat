/**
 * A received attachment goes from the storage to a file, and from that file to
 * media at rest, file to file: `downloadAttachmentInto`.
 * RELAYED by its stored file id with one of the row's fetch caps and NO
 * credential: caps absent or refused are FETCH_CAPS_WANTED,
 * by name; a row naming no stored file (a content id) is NotAStoredFileError.
 *
 * The REAL gate and the REAL native core over the real disk
 * (tests/helpers/nodeFs.ts); the platform's download task is replaced by one
 * that writes what the "storage" holds to the target file, as
 * `URLSessionDownloadTask` / OkHttp's sink do. The point of the change is that
 * nothing reads the object into JS: the spec watches `readAsStringAsync`.
 *
 * RULE FOR THIS FILE: every case traces to the file-to-file download described above.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const mockStored = new Map<string, { status: number; body: Buffer }>();
const mockRequests: Array<{ url: string; headers: Record<string, string> }> = [];

/** A range start whose request fails on the way, once (the resume case). */
const mockDropRange = { start: -1 };
/** How long each request takes, so two downloads can be in the air at once. */
const mockDelay = { ms: 0 };
/** Answers given, one a request, before what `mockStored` holds is served. */
const mockFirstAnswers: Array<{ status: number; body: Buffer }> = [];
/** The waits the download asked for between its attempts (the real loop, no real wait). */
const mockSlept: number[] = [];
jest.mock("@/shared/storageAvailability", () => {
  const actual = jest.requireActual("@/shared/storageAvailability");
  return {
    ...actual,
    retryWhileNotYetAvailable: (attempt: () => Promise<unknown>, options: object) =>
      actual.retryWhileNotYetAvailable(attempt, {
        ...options,
        sleep: async (ms: number) => void mockSlept.push(ms),
      }),
  };
});
jest.mock("expo-file-system/legacy", () => {
  const fs = require("../helpers/nodeFs").nodeFs();
  const { writeFileSync: write } = require("node:fs");
  return {
    ...fs,
    createDownloadResumable: (
      url: string,
      target: string,
      options: { headers: Record<string, string> },
      progress?: (p: { totalBytesWritten: number; totalBytesExpectedToWrite: number }) => void,
    ) => ({
      cancelAsync: async () => {},
      downloadAsync: async () => {
        mockRequests.push({ url, headers: options.headers });
        if (mockDelay.ms > 0) await new Promise(r => setTimeout(r, mockDelay.ms));
        const cid = url.slice(url.lastIndexOf("/") + 1);
        // Answers the gateway gives before the stored one.
        const answer = mockFirstAnswers.shift() ?? mockStored.get(cid);
        if (!answer) throw new Error("The Internet connection appears to be offline.");
        const status = answer.status;
        // The gateway serves Range (Orama `parseRange`): a 206 with Content-Range.
        const m = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range ?? "");
        let body = answer.body;
        let headers: Record<string, string> = {};
        if (status === 200 && m) {
          const start = Number(m[1]);
          if (start === mockDropRange.start) {
            mockDropRange.start = -1;
            throw new Error("The network connection was lost.");
          }
          const end = Math.min(Number(m[2]), answer.body.length - 1);
          body = answer.body.subarray(start, end + 1);
          headers = { "Content-Range": `bytes ${start}-${end}/${answer.body.length}` };
        }
        write(target.replace(/^file:\/\//, ""), body);
        progress?.({ totalBytesWritten: body.length, totalBytesExpectedToWrite: body.length });
        return { uri: target, status: status === 200 && m ? 206 : status, headers };
      },
    }),
  };
});
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBaseURL: () => "https://ns.example" } } }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ getJwt: () => "jwt-bob" }),
}));
const mockReleased: string[] = [];
/** The attachment row's caps, as `fetchCapsFor` reads them (a DM's: the author's plane). */
const mockCapsRow = { fetch_caps: null as string | null };
const mockWants: Array<Record<string, unknown>> = [];
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    rpc: { invoke: async () => ({}) },
    // A DM's caps are asked of the author (`capsWant.ts`): the want is queued here.
    outboxRepo: {
      enqueue: async (_tx: unknown, op: { payload: Record<string, unknown> }) => {
        mockWants.push(op.payload);
        return { outbox_id: "o" };
      },
    },
    db: {
      runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
      getFresh: async () => ({
        fetch_caps: mockCapsRow.fetch_caps,
        sender_id: "alice",
        conversation_id: "dm-1",
        conversation_type: "DIRECT",
        crypto_model: null,
      }),
    },
    attachmentRepo: {
      markDirectFileReleased: async (cid: string) => {
        mockReleased.push(cid);
        return [];
      },
    },
  }),
}));
jest.mock("@/data/attachments/storageAuth", () => ({
  withStorageAuthRetry: async (fn: () => Promise<unknown>) => fn(),
  ensureStorageReadSession: async () => {},
}));

import * as FileSystem from "expo-file-system/legacy";

import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { decryptBytes, encryptBytes, sealedFileSize } from "@/data/crypto/core/files";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { downloadAttachmentInto } from "@/services/AttachmentService";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import { deriveMediaKey, holdMediaKey, openPlainMedia } from "@/shared/plainMedia";
import { encodeRowCaps, FetchCapsWantedError } from "@/data/crypto/v2/fetchCaps";
import { RANGE_BYTES } from "@/data/attachments/relayedDownload";
import { classifyMediaLoadFailure, retriesOnTap } from "@/shared/mediaLoadFailure";

const WRAP = new Uint8Array(32).fill(4);
const FILE_KEY = new Uint8Array(32).fill(21);
const CID = "0123456789abcdef0123456789abcdef";
const ATTACHMENT = { attachment_id: "att-video", encrypted_file_url: CID };
const CAPS = Array.from({ length: 4 }, (_, i) => `cap${i}payload.mac${i}`);
const target = () => `${mediaRootFor("bob")}attachment-video.mp4`;
const downloads = () => {
  const dir = realPath(`${FileSystem.cacheDirectory}downloads/`);
  return existsSync(dir) ? readdirSync(dir) : [];
};
const plainDir = () => {
  const dir = realPath(`${FileSystem.cacheDirectory}plain/`);
  return existsSync(dir) ? readdirSync(dir) : [];
};

/** A video of three chunks and a part, in the clear, as the sender had it. */
const VIDEO = Buffer.alloc(3 * 65536 + 4321);
for (let i = 0; i < VIDEO.length; i++) VIDEO[i] = (i * 13 + 5) & 0xff;

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());
beforeEach(() => {
  mockStored.clear();
  mockRequests.length = 0;
  rmSync(realPath(FileSystem.cacheDirectory as string), { recursive: true, force: true });
  mkdirSync(realPath(mediaRootFor("bob")), { recursive: true });
  setMediaAccount("bob");
  holdMediaKey("bob", WRAP);
  mockStored.set(CID, { status: 200, body: Buffer.from(encryptBytes(FILE_KEY, VIDEO)) });
  mockCapsRow.fetch_caps = encodeRowCaps({ caps: CAPS });
  mockDropRange.start = -1;
  mockDelay.ms = 0;
  mockFirstAnswers.length = 0;
  mockSlept.length = 0;
  mockReleased.length = 0;
});

describe("a download is kept sealed, file to file", () => {
  it("keeps the attachment under the account's media key, never in the clear, never through JS", async () => {
    const readSpy = jest.spyOn(FileSystem, "readAsStringAsync");
    const progress: number[] = [];
    const kept = await downloadAttachmentInto(
      ATTACHMENT,
      Buffer.from(FILE_KEY).toString("hex"),
      target(),
      p => progress.push(p),
    );
    // MUTATION: the object read into memory (getBinary + arrayBuffer, or a
    // base64 read of the downloaded file) to be decrypted in JS.
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();

    const onDisk = readFileSync(realPath(target()));
    expect(onDisk.includes(VIDEO.subarray(0, 64))).toBe(false);
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP), onDisk)).equals(VIDEO)).toBe(true);
    expect(kept.plainBytes).toBe(VIDEO.length);
    expect(kept.sealedBytes).toBe(sealedFileSize(VIDEO.length));
    expect(progress[progress.length - 1]).toBe(100);
    // The read is relayed with one of the caps, and carries NO credential.
    // MUTATION: the bearer added beside the cap — Orama refuses it (FETCH_CAP_NOT_ALONE).
    expect(mockRequests).toHaveLength(1);
    // MUTATION: the content-id route — a stored file is read by its file id.
    expect(mockRequests[0].url).toBe(`https://ns.example/v1/storage/relayed/files/${CID}`);
    expect(Object.keys(mockRequests[0].headers)).toEqual(["X-Orama-Fetch-Cap", "Range"]);
    expect(mockRequests[0].headers.Range).toBe(`bytes=0-${RANGE_BYTES - 1}`);
    expect(CAPS).toContain(mockRequests[0].headers["X-Orama-Fetch-Cap"]);
    // The download's ciphertext is gone, and no plaintext was written anywhere.
    expect(downloads()).toEqual([]);
    expect(plainDir()).toEqual([]);

    // And the gate shows it, file to file.
    const media = await openPlainMedia(target());
    expect(readFileSync(realPath(media.uri)).equals(VIDEO)).toBe(true);
    await media.release();
  });

  it("two downloads of one file at once share one transfer, and neither loses its file", async () => {
    mockDelay.ms = 20;
    const other = `${mediaRootFor("bob")}attachment-video-forwarded.mp4`;
    const key = Buffer.from(FILE_KEY).toString("hex");
    const progressA: number[] = [];
    const progressB: number[] = [];
    // MUTATION: no flight per CID — both write the same parts, the first to finish deletes the
    // directory under the second, which fails or opens a file cut short.
    const [a, b] = await Promise.all([
      downloadAttachmentInto(ATTACHMENT, key, target(), p => progressA.push(p)),
      downloadAttachmentInto(ATTACHMENT, key, other, p => progressB.push(p)),
    ]);
    expect(mockRequests).toHaveLength(1);
    for (const [kept, path] of [
      [a, target()],
      [b, other],
    ] as const) {
      expect(kept.plainBytes).toBe(VIDEO.length);
      const onDisk = readFileSync(realPath(path));
      expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP), onDisk)).equals(VIDEO)).toBe(true);
    }
    expect(progressA[progressA.length - 1]).toBe(100);
    expect(progressB[progressB.length - 1]).toBe(100);
    // Removed once, after the last of them settled.
    expect(downloads()).toEqual([]);
    // A later download is a transfer of its own.
    await downloadAttachmentInto(ATTACHMENT, key, target());
    expect(mockRequests).toHaveLength(2);
  });

  it("a stored object that does not open under its key is refused by name, and nothing is kept", async () => {
    await expect(
      downloadAttachmentInto(ATTACHMENT, "00".repeat(32), target()),
    ).rejects.toMatchObject({
      code: "media.unseal_failed",
      message: expect.stringContaining("HeaderAuthenticationFailed"),
    });
    expect(existsSync(realPath(target()))).toBe(false);
    expect(downloads()).toEqual([]);
  });

  it("a stored object cut short by the network or a node is Malformed (no padded size), and nothing is kept", async () => {
    const whole = mockStored.get(CID)!.body;
    mockStored.set(CID, { status: 200, body: whole.subarray(0, whole.length - 100) });
    await expect(
      downloadAttachmentInto(ATTACHMENT, Buffer.from(FILE_KEY).toString("hex"), target()),
    ).rejects.toMatchObject({ message: expect.stringContaining("Malformed") });
    expect(existsSync(realPath(target()))).toBe(false);
  });

  it("a refusal of the storage is its SDKError, status and code; nothing is kept", async () => {
    mockStored.set(CID, {
      status: 404,
      body: Buffer.from(
        JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "gone" } }),
      ),
    });
    await expect(
      downloadAttachmentInto(ATTACHMENT, Buffer.from(FILE_KEY).toString("hex"), target()),
    ).rejects.toMatchObject({ httpStatus: 404, code: "NOT_FOUND" });
    // The network no longer holds it — a DM's file is released here.
    // MUTATION: the 404 only thrown — the bubble asks for it on every render.
    expect(mockReleased).toEqual([CID]);
    expect(existsSync(realPath(target()))).toBe(false);
    expect(downloads()).toEqual([]);
    // A file that does not exist is not waited for.
    // MUTATION: every 404 retried — a released file spins for half a minute.
    expect(mockSlept).toEqual([]);
  });

  it("a transfer that never completed is NETWORK_ERROR, the outbox's and the bubble's 'no answer came'", async () => {
    mockStored.clear();
    await expect(
      downloadAttachmentInto(ATTACHMENT, Buffer.from(FILE_KEY).toString("hex"), target()),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    // The object's directory stays for the resume, holding nothing the
    // transfer did not complete.
    expect(downloads()).toEqual([CID]);
    expect(readdirSync(realPath(`${FileSystem.cacheDirectory}downloads/${CID}/`))).toEqual([]);
  });

  it("refuses a key that is not 32 bytes before anything is fetched", async () => {
    await expect(downloadAttachmentInto(ATTACHMENT, "abcd", target())).rejects.toThrow(
      /key length/,
    );
    expect(mockRequests).toEqual([]);
    writeFileSync(realPath(target()), "untouched");
    expect(readFileSync(realPath(target()), "utf8")).toBe("untouched");
  });
});

describe("the caps a download takes", () => {
  const key = () => Buffer.from(FILE_KEY).toString("hex");

  it("a row naming a content id (an older build's) is NotAStoredFileError, and nothing is asked", async () => {
    // MUTATION: the content id sent to the files route, or caps asked for a file nothing reads.
    await expect(
      downloadAttachmentInto(
        { attachment_id: "att-video", encrypted_file_url: "ipfs://QmVideo" },
        key(),
        target(),
      ),
    ).rejects.toMatchObject({ code: "NOT_A_STORED_FILE" });
    expect(mockRequests).toEqual([]);
    expect(mockWants).toEqual([]);
    expect(FetchCapsWantedError).toBeDefined();
  });

  it("a row with no caps is FETCH_CAPS_WANTED 'absent', never a read with the session", async () => {
    mockCapsRow.fetch_caps = null;
    await expect(downloadAttachmentInto(ATTACHMENT, key(), target())).rejects.toMatchObject({
      code: "FETCH_CAPS_WANTED",
      why: "absent",
    });
    expect(mockRequests).toEqual([]);
    // The author is asked for fresh ones.
    expect(mockWants.at(-1)).toMatchObject({
      type: "attachment.caps-want",
      peer_user_id: "alice",
      body: { attachment_id: "att-video" },
    });
  });

  it("a cap at its concurrency bound (429) moves to another cap", async () => {
    const good = mockStored.get(CID)!;
    let first = true;
    mockStored.set(CID, {
      get status() {
        const s = first ? 429 : 200;
        first = false;
        return s;
      },
      body: good.body,
    } as { status: number; body: Buffer });
    await downloadAttachmentInto(ATTACHMENT, key(), target());
    expect(mockRequests).toHaveLength(2);
    expect(mockRequests[0].headers["X-Orama-Fetch-Cap"]).not.toBe(
      mockRequests[1].headers["X-Orama-Fetch-Cap"],
    );
  });

  it("a cap the gateway refuses is FETCH_CAPS_WANTED 'refused', and nothing is kept", async () => {
    mockStored.set(CID, {
      status: 403,
      body: Buffer.from(JSON.stringify({ error: "not valid", code: "FETCH_CAP_INVALID" })),
    });
    await expect(downloadAttachmentInto(ATTACHMENT, key(), target())).rejects.toMatchObject({
      code: "FETCH_CAPS_WANTED",
      why: "refused",
    });
    expect(existsSync(realPath(target()))).toBe(false);
    expect(downloads()).toEqual([]);
  });
});

describe("an object past a relay stream's 64 MiB comes in ranges", () => {
  /** 70 MiB of plaintext: its sealed object is three ranges of at most 32 MiB. */
  const BIG = Buffer.alloc(70 * 1024 * 1024);
  for (let i = 0; i < BIG.length; i += 4096) BIG[i] = (i / 4096) & 0xff;
  const key = () => Buffer.from(FILE_KEY).toString("hex");
  const ranges = () =>
    mockRequests.map(r => {
      const [a, b] = r.headers.Range.slice("bytes=".length).split("-").map(Number);
      return b - a + 1;
    });

  beforeEach(() => {
    mockStored.set(CID, { status: 200, body: Buffer.from(encryptBytes(FILE_KEY, BIG)) });
  });

  it("asks at most 32 MiB a request, joins them, and the stream authenticates the whole", async () => {
    const sealed = mockStored.get(CID)!.body.length;
    expect(sealed).toBeGreaterThan(64 * 1024 * 1024);
    const kept = await downloadAttachmentInto(ATTACHMENT, key(), target());
    // MUTATION: one GET of the whole object — the relay cuts the stream at 64 MiB.
    expect(mockRequests).toHaveLength(Math.ceil(sealed / RANGE_BYTES));
    expect(Math.max(...ranges())).toBeLessThanOrEqual(RANGE_BYTES);
    expect(ranges().reduce((a, b) => a + b, 0)).toBe(sealed);
    expect(kept.plainBytes).toBe(BIG.length);
    const onDisk = readFileSync(realPath(target()));
    expect(Buffer.from(decryptBytes(deriveMediaKey(WRAP), onDisk)).equals(BIG)).toBe(true);
    expect(downloads()).toEqual([]);
  }, 60_000);

  it("a range lost on the way is resumed: the next attempt asks only for what it lacks", async () => {
    mockDropRange.start = RANGE_BYTES;
    await expect(downloadAttachmentInto(ATTACHMENT, key(), target())).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
    // The first range is kept for the resume, under the object's own directory.
    expect(downloads()).toHaveLength(1);
    mockRequests.length = 0;
    await downloadAttachmentInto(ATTACHMENT, key(), target());
    // MUTATION: the parts dropped on a lost connection — all three asked again.
    expect(mockRequests.map(r => r.headers.Range)).toEqual([
      `bytes=${RANGE_BYTES}-${2 * RANGE_BYTES - 1}`,
      `bytes=${2 * RANGE_BYTES}-${mockStored.get(CID)!.body.length - 1}`,
    ]);
    expect(downloads()).toEqual([]);
  }, 60_000);

  it("a range of another object fails the stream's authentication, and nothing is kept", async () => {
    const other = Buffer.from(encryptBytes(FILE_KEY, BIG));
    const mine = mockStored.get(CID)!.body;
    // The middle range of a different seal of the same size, same key: every tag
    // of it is another stream's.
    const spliced = Buffer.concat([
      mine.subarray(0, RANGE_BYTES),
      other.subarray(RANGE_BYTES, 2 * RANGE_BYTES),
      mine.subarray(2 * RANGE_BYTES),
    ]);
    mockStored.set(CID, { status: 200, body: spliced });
    await expect(downloadAttachmentInto(ATTACHMENT, key(), target())).rejects.toMatchObject({
      code: "media.unseal_failed",
    });
    expect(existsSync(realPath(target()))).toBe(false);
    expect(downloads()).toEqual([]);
  }, 60_000);
});

describe("A file the network has not served yet is waited for, never released", () => {
  const NOT_YET_VISIBLE = {
    status: 404,
    body: Buffer.from(
      JSON.stringify({
        ok: false,
        error: {
          code: "NOT_FOUND",
          message: `content ${CID} was pinned moments ago and is not yet visible on this node; retry shortly`,
        },
      }),
    ),
  };
  const CLUSTER_UNREACHABLE = {
    status: 500,
    body: Buffer.from(
      JSON.stringify({ error: "the storage cluster could not be reached to locate this content" }),
    ),
  };
  const keyHex = () => Buffer.from(FILE_KEY).toString("hex");

  it("the not-yet-visible 404 and the unreachable cluster are asked again, and the file is kept", async () => {
    mockFirstAnswers.push(NOT_YET_VISIBLE, CLUSTER_UNREACHABLE);
    const kept = await downloadAttachmentInto(ATTACHMENT, keyHex(), target());
    expect(kept.plainBytes).toBe(VIDEO.length);
    // MUTATION: no retry — the memo seen on a phone fails on its first answer.
    expect(mockSlept).toEqual([2_000, 4_000]);
    // MUTATION: the not-yet-visible 404 read as the release — "No longer stored", for good.
    expect(mockReleased).toEqual([]);
  });

  it("still not served after every wait: thrown as a wait (tap to retry), never released", async () => {
    mockFirstAnswers.push(...Array.from({ length: 5 }, () => NOT_YET_VISIBLE));
    const failure = await downloadAttachmentInto(ATTACHMENT, keyHex(), target()).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toMatchObject({ httpStatus: 404 });
    // Bounded: five attempts over the four waits, then the caller's.
    // MUTATION: retried without bound — the bubble loads forever.
    expect(mockSlept).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(mockRequests).toHaveLength(5);
    // MUTATION: the last 404 marks the row once the waits are spent.
    expect(mockReleased).toEqual([]);
    // The bubble, the tile and the memo name it alike, and a tap asks again.
    expect(classifyMediaLoadFailure(failure).kind).toBe("not_yet_available");
    expect(retriesOnTap(classifyMediaLoadFailure(failure).kind)).toBe(true);
    expect(existsSync(realPath(target()))).toBe(false);
  });
});
