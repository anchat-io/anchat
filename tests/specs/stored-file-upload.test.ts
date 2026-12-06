/**
 * An attachment is a STORED FILE, sent in parts, resumable, named by its file id.
 *
 *  - `uploadStoredFile` (storedFileUpload.ts): created at the sealed file's exact size in parts
 *    of 8 MiB, the session kept BEFORE the first part, the parts the gateway holds never sent
 *    again, a session the gateway let go started over once, a session of another file refused
 *    by name (final), completed last.
 *  - `mintFileFetchCaps`: caps of that file, `lifetime: "file"`, refused by name when the gateway
 *    answers caps that expire or of another file.
 *  - the job keeps its sessions checked (`sessionsOf`), and `refusalOfUpload` names a mismatch
 *    final; a row naming a content id is a file from an older version (`older_version`), and a
 *    job naming one is refused by name (`NOT_A_STORED_FILE`).
 *  - `deleteStoredFile`: done on 200, 202 and the answer that names the
 *    file as gone (404 NOT_FOUND "no such file"), never on a bare 404; the files a job created
 *    are the ones its sessions name (`createdFileIdsOf`), and a failed delete is never final.
 *
 * Every rule has a MUTATION note: the case that fails when it is broken.
 */
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBaseURL: () => "https://ns.example" } } }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ getJwt: () => "jwt-alice" }),
}));

import {
  PART_BYTES,
  isStoredFileGoneAnswer,
  SessionGoneError,
  StoredFileMismatchError,
  missingParts,
  partCountOf,
  partLengthOf,
  uploadStoredFile,
  type StoredFileSession,
  type StoredFileStatus,
  type StoredFileTransport,
} from "@/data/attachments/storedFileUpload";
import { deleteStoredFile, mintFileFetchCaps } from "@/data/attachments/storageTransfer";
import {
  createdFileIdsOf,
  refusalOfUpload,
  StoredFilesNotDeletedError,
  sessionsOf,
  UploadUnreadableError,
  withSession,
  type QueuedUploadPayload,
} from "@/core/use-cases/attachments/queuedUploadJob";
import { classifyMediaLoadFailure } from "@/shared/mediaLoadFailure";
import { NotAStoredFileError, isStoredFileId, storedFileIdOf } from "@/shared/storedFile";
import { FetchCapUnsealableError } from "@/data/crypto/v2/fetchCaps";

const ID = "0123456789abcdef0123456789abcdef";
const ID2 = "fedcba9876543210fedcba9876543210";
const MB = 1024 * 1024;

/** A fake gateway: one stored file per create, parts by index, and every call in order. */
function gateway(opts: { held?: Record<string, StoredFileStatus | null> } = {}) {
  const calls: string[] = [];
  const created: Array<{ size: number; partSize: number }> = [];
  const parts: Array<{ id: string; index: number; from: number; length: number }> = [];
  const goneOnPut = new Set<string>();
  let next = [ID, ID2];
  const t: StoredFileTransport = {
    async create(size, partSize) {
      calls.push("create");
      created.push({ size, partSize });
      const id = next[0];
      next = next.slice(1);
      return { id };
    },
    async status(id) {
      calls.push(`status ${id}`);
      return opts.held?.[id] ?? null;
    },
    async putPart(id, index, from, length, onBytes) {
      calls.push(`put ${index}`);
      if (goneOnPut.has(id)) {
        goneOnPut.delete(id);
        throw new SessionGoneError(id);
      }
      onBytes(length / 2);
      parts.push({ id, index, from, length });
    },
    async complete(id) {
      calls.push(`complete ${id}`);
    },
  };
  return { t, calls, created, parts, goneOnPut };
}

describe("the parts of a stored file", () => {
  it("cuts a file into parts of 8 MiB, the last holding what is left", () => {
    expect(PART_BYTES).toBe(8 * MB);
    expect(partCountOf(20 * MB + 3, PART_BYTES)).toBe(3);
    expect(partLengthOf(2, 20 * MB + 3, PART_BYTES)).toBe(4 * MB + 3);
    expect(partLengthOf(0, 100, PART_BYTES)).toBe(100);
    // A part the gateway names outside the file is no part of it.
    expect(missingParts(20 * MB, PART_BYTES, [1, 7])).toEqual([0, 2]);
  });
});

describe("uploadStoredFile", () => {
  const size = 20 * MB + 5;

  it("keeps the session before the first part, sends every part, then completes", async () => {
    const g = gateway();
    const order: string[] = [];
    const progress: number[] = [];
    const id = await uploadStoredFile(
      {
        size,
        resume: null,
        onSession: async s => void order.push(`session ${s.file_id} ${s.size} ${s.part_size}`),
        onProgress: f => progress.push(f),
        beforeEach: () => {},
      },
      {
        ...g.t,
        putPart: (...a) => (order.push("put"), g.t.putPart(...a)),
      },
    );
    expect(id).toBe(ID);
    expect(g.created).toEqual([{ size, partSize: PART_BYTES }]);
    // MUTATION: the session kept after the parts — a kill mid-upload starts the file over.
    expect(order).toEqual([`session ${ID} ${size} ${PART_BYTES}`, "put", "put", "put"]);
    expect(g.parts.map(p => [p.index, p.from, p.length])).toEqual([
      [0, 0, PART_BYTES],
      [1, PART_BYTES, PART_BYTES],
      [2, 2 * PART_BYTES, 4 * MB + 5],
    ]);
    // MUTATION: the file used before it was completed — the claim finds it uploading.
    expect(g.calls.at(-1)).toBe(`complete ${ID}`);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
  });

  it("resumes: the parts the gateway holds are not sent again, into the same file", async () => {
    const g = gateway({
      held: { [ID]: { state: "uploading", size, part_size: PART_BYTES, received: [0, 2] } },
    });
    const session: StoredFileSession = { file_id: ID, part_size: PART_BYTES, size };
    const id = await uploadStoredFile(
      { size, resume: session, onSession: async () => {}, beforeEach: () => {} },
      g.t,
    );
    expect(id).toBe(ID);
    // MUTATION: the resume ignored — a 500 MB file sent whole again after every kill.
    expect(g.parts.map(p => p.index)).toEqual([1]);
    expect(g.created).toEqual([]);
  });

  it("a file already completed is its file id, nothing sent", async () => {
    const g = gateway({
      held: { [ID]: { state: "complete", size, part_size: PART_BYTES, received: [] } },
    });
    const id = await uploadStoredFile(
      {
        size,
        resume: { file_id: ID, part_size: PART_BYTES, size },
        onSession: async () => {},
        beforeEach: () => {},
      },
      g.t,
    );
    expect(id).toBe(ID);
    expect(g.calls).toEqual([`status ${ID}`]);
  });

  it("a session the gateway let go is started over, once per run", async () => {
    // Gone at the resume's read: a new file.
    const g = gateway({ held: { [ID]: null } });
    const kept: string[] = [];
    const id = await uploadStoredFile(
      {
        size: 100,
        resume: { file_id: ID, part_size: PART_BYTES, size: 100 },
        onSession: async s => void kept.push(s.file_id),
        beforeEach: () => {},
      },
      g.t,
    );
    expect(id).toBe(ID);
    expect(kept).toEqual([ID]);

    // Gone while this run sends (410 on a part): a new file once, then the run goes on.
    const h = gateway();
    h.goneOnPut.add(ID);
    const kept2: string[] = [];
    const id2 = await uploadStoredFile(
      {
        size: 100,
        resume: null,
        onSession: async s => void kept2.push(s.file_id),
        beforeEach: () => {},
      },
      h.t,
    );
    // MUTATION: the lapsed session thrown as it came — every run meets it again, for ever.
    expect(id2).toBe(ID2);
    expect(kept2).toEqual([ID, ID2]);

    // A second loss in one run is thrown: no loop.
    const k = gateway();
    k.goneOnPut.add(ID);
    k.goneOnPut.add(ID2);
    await expect(
      uploadStoredFile(
        { size: 100, resume: null, onSession: async () => {}, beforeEach: () => {} },
        k.t,
      ),
    ).rejects.toBeInstanceOf(SessionGoneError);
  });

  it("a session of another file is refused by name, and nothing is sent", async () => {
    const g = gateway({
      held: { [ID]: { state: "uploading", size: size + 1, part_size: PART_BYTES, received: [] } },
    });
    // MUTATION: a session of another size resumed — its parts are another file's bytes.
    await expect(
      uploadStoredFile(
        {
          size,
          resume: { file_id: ID, part_size: PART_BYTES, size: size + 1 },
          onSession: async () => {},
          beforeEach: () => {},
        },
        g.t,
      ),
    ).rejects.toBeInstanceOf(StoredFileMismatchError);
    await expect(
      uploadStoredFile(
        {
          size,
          resume: { file_id: ID, part_size: PART_BYTES, size },
          onSession: async () => {},
          beforeEach: () => {},
        },
        g.t,
      ),
    ).rejects.toBeInstanceOf(StoredFileMismatchError);
    expect(g.parts).toEqual([]);
  });

  it("a created id of another shape is refused before anything is kept", async () => {
    const g = gateway();
    const kept: string[] = [];
    await expect(
      uploadStoredFile(
        {
          size: 100,
          resume: null,
          onSession: async s => void kept.push(s.file_id),
          beforeEach: () => {},
        },
        { ...g.t, create: async () => ({ id: "../files/x" }) },
      ),
    ).rejects.toBeInstanceOf(StoredFileMismatchError);
    expect(kept).toEqual([]);
  });

  it("asks before every request: a stop between parts sends nothing more", async () => {
    const g = gateway();
    let asked = 0;
    await expect(
      uploadStoredFile(
        {
          size,
          resume: null,
          onSession: async () => {},
          beforeEach: () => {
            if (++asked === 3) throw new Error("stopped");
          },
        },
        g.t,
      ),
    ).rejects.toThrow("stopped");
    // MUTATION: the check once per file — a logout mid-file keeps sending under the old session.
    expect(g.parts).toHaveLength(1);
    expect(g.calls.some(c => c.startsWith("complete"))).toBe(false);
  });
});

describe("a take-back stops the upload between parts", () => {
  it("awaits the job's own check before every part: a take-back read there sends no more", async () => {
    const g = gateway();
    let asked = 0;
    await expect(
      uploadStoredFile(
        {
          size: 20 * MB + 5,
          resume: null,
          onSession: async () => {},
          // The job reads its state from the database: an answer that comes later.
          beforeEach: async () => {
            await new Promise(r => setImmediate(r));
            if (++asked === 3) throw new Error("taken back");
          },
        },
        g.t,
      ),
    ).rejects.toThrow("taken back");
    // MUTATION: the check not awaited — the part is sent while the take-back is being read, and
    // the rejection surfaces after the whole file went up.
    expect(g.parts.map(p => p.index)).toEqual([0]);
    expect(g.calls.some(c => c.startsWith("complete"))).toBe(false);
  });
});

describe("a stored file an unsent message leaves is deleted", () => {
  const GONE = {
    ok: false,
    error: { code: "NOT_FOUND", message: "no such file", retryable: false },
  };
  const deletes: Array<{ url: string; method?: string; auth: string | null }> = [];
  const answerDelete = (status: number, body: unknown) =>
    (globalThis.fetch = (async (url: string, init?: RequestInit) => {
      deletes.push({
        url,
        method: init?.method,
        auth: new Headers(init?.headers).get("Authorization"),
      });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as typeof fetch);
  beforeEach(() => (deletes.length = 0));

  it("deletes by file id, under the session, and is done when the file is gone", async () => {
    answerDelete(200, { status: "ok", id: ID, evicted: "pending" });
    await expect(deleteStoredFile(ID)).resolves.toBe("deleted");
    expect(deletes).toEqual([
      {
        url: `https://ns.example/v1/storage/files/${ID}`,
        method: "DELETE",
        auth: "Bearer jwt-alice",
      },
    ]);
    answerDelete(202, { status: "deleting", id: ID });
    await expect(deleteStoredFile(ID)).resolves.toBe("deleting");
    // A second delete, or a session the gateway let lapse: the gateway's words for gone.
    answerDelete(404, GONE);
    await expect(deleteStoredFile(ID)).resolves.toBe("gone");
  });

  it("a 404 that does not name the file, or any other answer, is no delete", async () => {
    // MUTATION: any 404 read as gone — a node without the route deletes nothing and the job
    // forgets a file that stays stored for good.
    for (const [status, body] of [
      [404, "404 page not found"],
      [404, {}],
      [404, { ok: false, error: { code: "NOT_FOUND", message: "no such stored-file route" } }],
      [500, { ok: false, error: { code: "INTERNAL", message: "failed to unpin" } }],
      [503, {}],
    ] as const) {
      answerDelete(status, body);
      await expect(deleteStoredFile(ID)).rejects.toMatchObject({ httpStatus: status });
    }
    expect(isStoredFileGoneAnswer(404, JSON.stringify(GONE))).toBe(true);
    expect(isStoredFileGoneAnswer(410, JSON.stringify(GONE))).toBe(false);
    expect(isStoredFileGoneAnswer(404, JSON.stringify({ error: "no such file" }))).toBe(false);
  });

  it("never names a content id", async () => {
    answerDelete(200, {});
    await expect(
      deleteStoredFile("QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"),
    ).rejects.toBeInstanceOf(NotAStoredFileError);
    expect(deletes).toEqual([]);
  });

  it("the files a job created are every session it kept, file and thumbnail", () => {
    const s: StoredFileSession = { file_id: ID, part_size: PART_BYTES, size: 9 };
    const payload = withSession(
      withSession({ message_id: "m", conversation_id: "c", files: [] }, "a1", "file", s),
      "a2",
      "thumbnail",
      { ...s, file_id: ID2 },
    ) as unknown as QueuedUploadPayload;
    // MUTATION: the rows read instead — a file created and not yet completed is on none.
    expect(createdFileIdsOf(payload)).toEqual([ID, ID2]);
    expect(createdFileIdsOf({ ...payload, sessions: undefined })).toEqual([]);
  });

  it("a delete that failed is never a final answer", () => {
    // MUTATION: final — the job fails with the file still stored, and nothing deletes it.
    expect(refusalOfUpload(new StoredFilesNotDeletedError([ID], new Error("503")))).toBeNull();
  });
});

describe("the caps the uploader mints live as long as the file", () => {
  const answer = (body: unknown, status = 200) =>
    (globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch);
  const sent: Array<{ body: unknown; headers: Headers }> = [];
  beforeEach(() => (sent.length = 0));

  it("asks for the file's lifetime, by file id, under the session", async () => {
    answer({
      file_id: ID,
      lifetime: "file",
      caps: [
        { id: "a", token: "p0.m0", revoke_key: "r", expires_at: null },
        { id: "b", token: "p1.m1", revoke_key: "r", expires_at: null },
      ],
    });
    await expect(mintFileFetchCaps(ID, 2)).resolves.toEqual({ caps: ["p0.m0", "p1.m1"] });
    // MUTATION: a ttl asked, or the content id named — caps that lapse, or of no stored file.
    expect(sent[0].body).toEqual({ file_id: ID, count: 2, lifetime: "file" });
    expect(sent[0].headers.get("Authorization")).toBe("Bearer jwt-alice");
  });

  it("refuses caps that expire, or of another file, before anything is sealed", async () => {
    answer({ file_id: ID, lifetime: "file", caps: [{ token: "p.m", expires_at: 1800000000 }] });
    await expect(mintFileFetchCaps(ID, 1)).rejects.toBeInstanceOf(StoredFileMismatchError);
    answer({ file_id: ID2, lifetime: "file", caps: [{ token: "p.m", expires_at: null }] });
    await expect(mintFileFetchCaps(ID, 1)).rejects.toBeInstanceOf(StoredFileMismatchError);
    answer({ file_id: ID, lifetime: "file", caps: [{ token: "not a cap", expires_at: null }] });
    await expect(mintFileFetchCaps(ID, 1)).rejects.toBeInstanceOf(FetchCapUnsealableError);
  });

  it("never names a content id", async () => {
    answer({});
    await expect(
      mintFileFetchCaps("QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", 1),
    ).rejects.toBeInstanceOf(NotAStoredFileError);
    expect(sent).toEqual([]);
  });
});

describe("what the job keeps, and what is final", () => {
  const job = (sessions: unknown): QueuedUploadPayload =>
    ({ message_id: "m", conversation_id: "c", files: [], sessions }) as QueuedUploadPayload;

  it("keeps a session per attachment and role, and reads it back checked", () => {
    const s: StoredFileSession = { file_id: ID, part_size: PART_BYTES, size: 9 };
    const payload = withSession(
      withSession({ message_id: "m" }, "a1", "file", s),
      "a1",
      "thumbnail",
      {
        ...s,
        file_id: ID2,
      },
    );
    expect(sessionsOf(payload as unknown as QueuedUploadPayload, "a1")).toEqual({
      file: s,
      thumbnail: { ...s, file_id: ID2 },
    });
    expect(sessionsOf(job(undefined), "a1")).toEqual({});
    // MUTATION: a session of another shape resumed — a URL built from what the row holds.
    for (const bad of [
      { a1: { file: { file_id: "x/../y", part_size: PART_BYTES, size: 9 } } },
      { a1: { file: { file_id: ID, part_size: 0, size: 9 } } },
      { a1: "nope" },
    ]) {
      expect(() => sessionsOf(job(bad), "a1")).toThrow(UploadUnreadableError);
    }
  });

  it("a session that is not the file's is a final answer; a lapsed one is not", () => {
    // MUTATION: retried — a job that can never complete spends its attempts, parked every boot.
    expect(refusalOfUpload(new StoredFileMismatchError("x"))).toBe("rejected:STORED_FILE_MISMATCH");
    expect(refusalOfUpload(new SessionGoneError(ID))).toBeNull();
  });

  it("a row naming a content id is a file from an older version, never asked again", () => {
    expect(isStoredFileId(ID)).toBe(true);
    expect(isStoredFileId(ID.toUpperCase())).toBe(false);
    expect(isStoredFileId("ipfs://" + ID)).toBe(false);
    expect(() =>
      storedFileIdOf("ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", "a1"),
    ).toThrow(NotAStoredFileError);
    // MUTATION: drawn as a lost connection — the download tried on every reconnect, for ever.
    expect(classifyMediaLoadFailure(new NotAStoredFileError("a1")).kind).toBe("older_version");
  });

  it("an upload job of an older build that names a content id is refused by name", () => {
    // MUTATION: left to the status rule — the job is retried, parked, and sent at every boot.
    expect(refusalOfUpload(new NotAStoredFileError("a1"))).toBe("rejected:NOT_A_STORED_FILE");
  });
});
