/**
 * An attachment is sealed at the tap and uploaded by the outbox — on
 * real SQLite, through the production use cases, the upload step and the flusher.
 *
 * The bug (device): a Pixel offline tapped send on an image and the
 * screen said "Couldn't send attachment — Network request failed". The tap
 * compressed, encrypted and UPLOADED, and only then wrote the message and its
 * outbox job, so offline nothing was queued. Text was already durable; an
 * image was not.
 *
 * What is faked is the edge: the storage upload (`upload`, scripted), the sealed
 * files (a set of ids standing for files on the disk), the connection (a
 * controllable rpc) and the crypto port (as queued-send.test.ts does). What is
 * real is everything that decides whether the message survives: the
 * transaction, the two jobs and the link between them, the flusher, the
 * completion transaction, the take-back.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 *
 * A DIRECT message is a `dm.send` now (deposits, planned and sealed per
 * device by the deposit scheduler), and its files' completion is not this
 * upload's `message.create` child; every case here runs in a group, whose
 * create is still sealed by `sealQueuedSend`.
 */
import { reactNativeAbortController } from "../helpers/reactNativeAbort";
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { sealQueuedSend } from "@/core/use-cases/messages/queuedSend";
import { deleteMessage, deleteMessages } from "@/core/use-cases/messages/deleteMessage";
import {
  readQueuedUpload,
  refusalOfUpload,
  UploadUnreadableError,
  UploadWaitingForConnection,
} from "@/core/use-cases/attachments/queuedUploadJob";
import {
  failQueuedUpload,
  runQueuedUpload,
  type QueuedUploadDeps,
} from "@/core/use-cases/attachments/runQueuedUpload";
import {
  assertWithinStorageQuota,
  StorageQuotaExceededError,
} from "@/core/use-cases/attachments/storageQuota";
import { OutgoingFileLostError } from "@/shared/attachmentErrors";
import { SEND_REFUSED } from "@/shared/sendFailure";
import { messageFailureNote } from "@/shared/errorMessages";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const CONV = "group-1";
const SENT_AT = "2026-10-29T10:00:00.000Z";
const NEVER_RETRY_MS = 3_600_000;
const MESSAGE = "m-1";

let f: LocalDbFixture;
const wire = { calls: 0 };

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

// ── The edge, scripted ──────────────────────────────────────────────────────

/** The sealed files on the "disk": an id is present while its file is. */
const disk = new Set<string>(); // `${account}:${attachment id}`
const onDisk = (id: string, account = ME) => disk.has(`${account}:${id}`);
/** The stored file id the scripted storage answers with: 32 lower-case hex, like a real one. */
const cidOf = (id: string) => Buffer.from(id).toString("hex").padEnd(32, "0").slice(0, 32);
const FILE1 = cidOf("att-1");
const FILE2 = cidOf("att-2");
/** The session signed in now: an upload goes out under its token. */
const session: { user: string | null } = { user: ME };
const discarded: string[][] = [];
const remembered: string[] = [];

type UploadStep = (
  id: string,
  signal: AbortSignal,
  input: Parameters<QueuedUploadDeps["upload"]>[0],
) => Promise<{ fileId: string; thumbnailFileId: string | null }>;
/** The stored files the job asked to delete, per call, and the answers scripted for them. */
const storedDeletes: string[][] = [];
const deleteScript: Array<() => Promise<void>> = [];
const uploads: string[] = [];
const uploadScript: UploadStep[] = [];
/** The reservations asked for, in order, and the answers scripted for them. */
const reserves: Array<{ attachmentId: string; sealedBytes: number }> = [];
const reserveScript: Array<() => Promise<void>> = [];

/** An upload that answers when the test says so. */
function holdUpload() {
  const held = { release: () => {}, started: false };
  uploadScript.push(
    id =>
      new Promise(resolve => {
        held.started = true;
        held.release = () => resolve({ fileId: cidOf(id), thumbnailFileId: null });
      }),
  );
  return held;
}

const sdkError = (httpStatus: number | undefined, code: string) =>
  Object.assign(new Error(`storage said ${code}`), { httpStatus, code });

/** A connection the test opens and closes. */
function makeRpc(initial: "connected" | "disconnected") {
  let state: string = initial;
  const listeners = new Set<(s: string) => void>();
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  return {
    sent,
    setState(next: "connected" | "disconnected") {
      state = next;
      for (const l of listeners) l(next);
    },
    api: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (state !== "connected") throw new RequestNeverSentError("offline", true, "offline");
        wire.calls += 1;
        sent.push({ op, payload: { ...payload } });
        return { server_seq: 5, created_seq: 5, server_timestamp: 1 };
      },
      subscribe: () => () => {},
      onStateChange: (cb: (s: string) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getConnectionState: () => state,
    },
  };
}

function directPort() {
  return {
    async sealForSelf(text: string, preview?: unknown, keys?: unknown) {
      return `self:${Buffer.from(JSON.stringify({ text, linkPreview: preview, attachmentKeys: keys })).toString("base64")}`;
    },
    async openOwn(sealed: string) {
      return JSON.parse(Buffer.from(sealed.slice("self:".length), "base64").toString());
    },
    async openAttachmentKey(sealed: string) {
      return `raw-${sealed}`;
    },
  };
}

/** The group's crypto: the chain fetch that may fail (a transient fault), and a seal. */
function groupPort(failSeal = false) {
  return {
    async sendVersionFor() {
      return GROUP_V2_ENCRYPTION_VERSION;
    },
    async encrypt() {
      if (failSeal) throw new Error("the chain could not be fetched");
      return {
        payload: "cipher",
        encryptionVersion: GROUP_V2_ENCRYPTION_VERSION,
        localContent: "unused",
        archiveKeyMinted: null,
        distribution: null,
        commit: async () => async () => {},
      };
    },
  };
}

beforeEach(async () => {
  wire.calls = 0;
  disk.clear();
  discarded.length = 0;
  remembered.length = 0;
  uploads.length = 0;
  uploadScript.length = 0;
  reserves.length = 0;
  reserveScript.length = 0;
  storedDeletes.length = 0;
  deleteScript.length = 0;
  session.user = ME;
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', 'archive')`,
    )
    .run(CONV, ME);
});
afterEach(async () => {
  await f.close();
});

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
});

function uploadDeps(): QueuedUploadDeps {
  const r = repos();
  return {
    db: f.db,
    outbox: r.outbox,
    attachments: r.attachmentRepo,
    messageRepo: r.messageRepo,
    upload: async input => {
      uploads.push(input.attachmentId);
      if (!onDisk(input.attachmentId, input.accountId)) {
        throw new OutgoingFileLostError(input.attachmentId);
      }
      const step = uploadScript.shift();
      if (step) return step(input.attachmentId, input.signal, input);
      return { fileId: cidOf(input.attachmentId), thumbnailFileId: null };
    },
    sessionAccount: () => session.user,
    reserve: async input => {
      reserves.push(input);
      const step = reserveScript.shift();
      if (step) await step();
    },
    sealedBytesOf: plain => plain + 89,
    // A public group's file is registered through its message, never claimed.
    claim: async () => {
      throw new Error("claim: a public group's file is never claimed");
    },
    // No file of these jobs has a thumbnail: a thumbnail's claim is never asked for.
    thumbnailObjectOf: async () => {
      throw new Error("thumbnailObjectOf: no attachment of this spec has a thumbnail");
    },
    caps: {
      mintCaps: async input => ({
        caps: [`cap${input.fileId}.mac`],
      }),
      openOwnCopy: sealed => directPort().openOwn(sealed),
      sealOwnCopy: body =>
        directPort().sealForSelf(body.text, body.linkPreview, body.attachmentKeys),
    },
    discardSealed: async (ids, accountId) => {
      discarded.push([...ids]);
      for (const id of ids) disk.delete(`${accountId}:${id}`);
    },
    deleteStoredFiles: async fileIds => {
      const step = deleteScript.shift();
      if (step) await step();
      storedDeletes.push([...fileIds]);
    },
    rememberSentCopy: async input => void remembered.push(input.fileId),
  };
}

const descriptor = (id: string, over: Record<string, unknown> = {}) => ({
  attachment_type: "IMAGE",
  attachment_id: id,
  local_uri: `file:///own/${id}.jpg`,
  upload_status: "PENDING",
  has_thumbnail: false,
  encryption_key: "sealed-key",
  file_size: 1000,
  file_hash: "hash",
  mime_type: "image/jpeg",
  metadata: { width: 10, height: 20, filename: `${id}.jpg` },
  ...over,
});

/** What the hook does: the files are sealed (on the disk), then the message is written. */
function tap(ids: string[] = ["att-1"], deps: Partial<Parameters<typeof sendTextMessage>[1]> = {}) {
  for (const id of ids) disk.add(`${ME}:${id}`);
  return sendTextMessage(
    {
      conversationId: CONV,
      conversationType: "GROUP",
      userId: ME,
      text: "📷 Image",
      messageId: MESSAGE,
      sentAt: SENT_AT,
      versionId: "a".repeat(32),
      contentType: "IMAGE",
      attachments: ids.map(id => descriptor(id)),
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: directPort() as never,
      groupCrypto: groupPort() as never,
      ...repos(),
      ...deps,
    },
  );
}

function startFlusher(
  rpc: ReturnType<typeof makeRpc>,
  opts: {
    maxAttempts?: number;
    seal?: boolean;
    uploadStopBudgetMs?: number;
    uploadOverrides?: Partial<QueuedUploadDeps>;
  } = {},
) {
  const r = repos();
  const { deps } = makeDeps(makeOutbox([]), rpc.api.invoke as never);
  const qd = { ...uploadDeps(), ...opts.uploadOverrides };
  const live = {
    ...deps,
    rpc: rpc.api,
    outbox: r.outbox,
    emitter: f.emitter,
    db: f.db,
    messageRepo: r.messageRepo,
    sentCallCount: () => wire.calls,
    sealQueuedSend: (input: never) =>
      sealQueuedSend(input, {
        db: f.db,
        outbox: r.outbox,
        messageRepo: r.messageRepo,
        directCrypto: directPort() as never,
        groupCrypto: groupPort(opts.seal === false) as never,
        addressedDevices: new MessageAddressedDeviceRepository(f.db as never),
      }),
    runQueuedUpload: (input: never) => runQueuedUpload(input, qd),
    failQueuedUpload: (input: never) => failQueuedUpload(input, qd),
  };
  return OutboxFlusher.create(live as never, {
    backoffMs: [NEVER_RETRY_MS],
    kickDebounceMs: 1,
    maxAttempts: opts.maxAttempts ?? 8,
    ...(opts.uploadStopBudgetMs !== undefined
      ? { uploadStopBudgetMs: opts.uploadStopBudgetMs }
      : {}),
  });
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 6000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};

interface OutboxRowShape {
  outbox_id: string;
  op: string;
  status: string;
  attempts: number;
  terminal: number;
  payload: string;
  failed_reason: string | null;
  parent_outbox_id: string | null;
}
const job = (op: string) =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = ?`).get(op) as OutboxRowShape | undefined;
const count = (table: string, where = "1=1") =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
const messageRow = () =>
  f.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(MESSAGE) as
    { client_status: string; client_failed_reason: string | null; metadata: string } | undefined;
const attachmentRow = (id = "att-1") =>
  f.raw.prepare(`SELECT * FROM message_attachments WHERE attachment_id = ?`).get(id) as
    | {
        client_upload_status: string;
        client_upload_progress: number | null;
        encrypted_file_url: string;
        thumbnail_url: string | null;
        client_local_path: string | null;
        encryption_key: string;
      }
    | undefined;
const networkBack = () => f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL`).run();
const parseMeta = (text: string) =>
  JSON.parse(text) as { attachments: Array<Record<string, unknown>> };

// ── The tap ─────────────────────────────────────────────────────────────────

describe("the tap queues the upload and touches no network", () => {
  it("writes the message, its PENDING attachment row and the upload job with the create behind it", async () => {
    const rpc = makeRpc("disconnected");
    await tap();

    // No network at the tap: nothing was uploaded, nothing was sent.
    // MUTATION: the upload put back in the tap — it runs here, and offline throws.
    expect(uploads).toEqual([]);
    expect(rpc.sent).toEqual([]);
    expect(wire.calls).toBe(0);

    expect(messageRow()).toMatchObject({ client_status: "PENDING" });
    expect(attachmentRow()).toMatchObject({
      client_upload_status: "PENDING",
      client_upload_progress: null,
      // Not stored yet: the table's own "file unknown" representation.
      encrypted_file_url: "",
      thumbnail_url: null,
      // The bubble draws from the sender's own copy, offline.
      client_local_path: "file:///own/att-1.jpg",
      // Sealed for this device.
      encryption_key: "sealed-key",
    });
    expect(onDisk("att-1")).toBe(true);

    // MUTATION: the parent link dropped — the create would reach the server
    // before its files are stored, and carry no content ids.
    const upload = job("attachment.upload")!;
    const create = job("message.create")!;
    expect(upload).toMatchObject({ status: "PENDING", parent_outbox_id: null });
    expect(create.parent_outbox_id).toBe(upload.outbox_id);
    expect(readQueuedUpload(upload.payload)).toEqual({
      message_id: MESSAGE,
      conversation_id: CONV,
      files: [
        {
          attachment_id: "att-1",
          file_name: "att-1.jpg",
          mime_type: "image/jpeg",
          thumbnail: false,
        },
      ],
    });
  });

  it("keeps every key and every path out of the outbox", async () => {
    await tap();
    // The outbox table is not encrypted.
    for (const op of ["attachment.upload", "message.create"]) {
      const payload = job(op)!.payload;
      expect(payload).not.toContain("sealed-key");
      expect(payload).not.toContain("raw-sealed-key");
      expect(payload).not.toContain("file:///own");
    }
  });

  it("sends recipients a descriptor with no stored file yet and nothing that is this phone's own", async () => {
    await tap();
    const { attachments } = parseMeta(JSON.parse(job("message.create")!.payload).metadata);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toEqual({
      attachment_type: "IMAGE",
      attachment_id: "att-1",
      file_size: 1000,
      file_hash: "hash",
      mime_type: "image/jpeg",
      metadata: { width: 10, height: 20 },
    });
    // MUTATION: the wire descriptor not stripped — the sender's path, the
    // tap's flags, or the file's name (it rides in the sealed
    // body) reach the server.
    expect(JSON.stringify(attachments)).not.toContain("local_uri");
    expect(messageRow()!.metadata).toBe(JSON.parse(job("message.create")!.payload).metadata);
  });

  it("refuses an attachment that names a stored file: the upload is the outbox's", async () => {
    disk.add("att-1");
    await expect(
      sendTextMessage(
        {
          conversationId: CONV,
          conversationType: "GROUP",
          userId: ME,
          text: "x",
          messageId: MESSAGE,
          attachments: [descriptor("att-1", { encrypted_file_url: "bafy" })],
        } as never,
        {
          db: f.db,
          encryption: {} as never,
          directCrypto: directPort() as never,
          groupCrypto: groupPort() as never,
          ...repos(),
        },
      ),
    ).rejects.toMatchObject({ code: "ATTACHMENT_ALREADY_UPLOADED" });
    expect(count("messages")).toBe(0);
    expect(count("outbox")).toBe(0);
  });

  it("writes nothing when the attachment rows cannot be written", async () => {
    await expect(tap(["att-1"], { attachmentRepo: undefined })).rejects.toMatchObject({
      code: "ATTACHMENT_REPO_UNAVAILABLE",
    });
    expect(count("messages")).toBe(0);
    expect(count("outbox")).toBe(0);
  });

  it("writes the two jobs of several attachments as one upload job", async () => {
    await tap(["att-1", "att-2"]);
    expect(count("outbox", "op = 'attachment.upload'")).toBe(1);
    expect(
      readQueuedUpload(job("attachment.upload")!.payload).files.map(x => x.attachment_id),
    ).toEqual(["att-1", "att-2"]);
    expect(count("message_attachments")).toBe(2);
  });
});

// ── The outbox uploads, then sends ──────────────────────────────────────────

describe("the outbox uploads when it can, and sends after", () => {
  it("offline: no attempt is spent and nothing is tried; online: upload, then create, then registration — once each", async () => {
    const rpc = makeRpc("disconnected");
    await tap();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.failed_reason === "NOT_SENT");

    // The never-sent rule: waiting for the connection spends no attempt.
    // MUTATION: the connection not asked — the upload is tried offline and
    // burns an attempt (eight of them in minutes, and the message is parked).
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(uploads).toEqual([]);
    expect(rpc.sent).toEqual([]);
    expect(attachmentRow()!.client_upload_status).toBe("PENDING");
    expect(messageRow()!.client_status).toBe("PENDING");

    rpc.setState("connected");
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();

    // MUTATION: the create sent before the upload landed — its metadata has no content ids.
    expect(rpc.sent.map(s => s.op)).toEqual(["message.create", "attachment.upload-meta"]);
    expect(uploads).toEqual(["att-1"]);
    // MUTATION: the registration names the file — the server
    // stored and announced what the person called it.
    expect(rpc.sent[1].payload).not.toHaveProperty("original_name");
    expect(JSON.stringify(rpc.sent[1].payload)).not.toContain("att-1.jpg");
    const create = rpc.sent[0].payload;
    expect(parseMeta(create.metadata as string).attachments[0]).toMatchObject({
      attachment_id: "att-1",
      encrypted_file_url: FILE1,
    });
    expect(rpc.sent[1].payload).toMatchObject({
      attachment_id: "att-1",
      message_id: MESSAGE,
      file_id: FILE1,
    });
    // The row, the local message and the sealed file agree with what was sent.
    expect(attachmentRow()).toMatchObject({
      client_upload_status: "UPLOADED",
      client_upload_progress: 100,
      encrypted_file_url: FILE1,
    });
    expect(messageRow()!.metadata).toBe(create.metadata);
    expect(messageRow()!.client_status).toBe("SENT");
    expect(job("attachment.upload")!.status).toBe("SYNCED");
    expect(onDisk("att-1")).toBe(false);
    expect(remembered).toEqual([FILE1]);
  });

  it("online from the start: one upload, one create, one registration", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    expect(uploads).toEqual(["att-1"]);
    expect(rpc.sent.map(s => s.op)).toEqual(["message.create", "attachment.upload-meta"]);
  });

  it("a restart between the tap and the send still sends it once", async () => {
    const offline = makeRpc("disconnected");
    await tap();
    const first = startFlusher(offline);
    await first.start();
    await settle(() => job("attachment.upload")!.failed_reason === "NOT_SENT");
    await first.stop(); // the app is closed with the message queued

    // The next launch: the connection comes up after the flusher starts.
    const online = makeRpc("disconnected");
    const second = startFlusher(online);
    await second.start();
    online.setState("connected");
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await second.stop();

    expect(uploads).toEqual(["att-1"]);
    expect(online.sent.map(s => s.op)).toEqual(["message.create", "attachment.upload-meta"]);
    expect(offline.sent).toEqual([]);
  });

  it("an app killed in the middle of an upload sends it again, and the message once", async () => {
    const rpc = makeRpc("connected");
    await tap();
    // The first upload never answers: it ends only when it is aborted.
    uploadScript.push(
      (_id, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { code: "ABORTED" })),
          ),
        ),
    );
    const first = startFlusher(rpc);
    await first.start();
    await settle(() => attachmentRow()!.client_upload_status === "UPLOADING");
    expect(job("attachment.upload")!.status).toBe("INFLIGHT");
    await first.stop();
    // A stop writes nothing on its way out (the database may be closing): the row
    // stays INFLIGHT and the attachment UPLOADING, until the next boot resets both.
    expect(job("attachment.upload")!.status).toBe("INFLIGHT");
    expect(attachmentRow()!.client_upload_status).toBe("UPLOADING");
    expect(rpc.sent).toEqual([]);

    const second = startFlusher(rpc);
    await second.start(); // rehydrates the INFLIGHT row, and its attachments
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await second.stop();

    // The blob is content-addressed: the repeated upload names the same file.
    expect(uploads).toEqual(["att-1", "att-1"]);
    expect(rpc.sent.filter(s => s.op === "message.create")).toHaveLength(1);
  });

  it("shows UPLOADING while the upload runs, with no invented percentage", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const held = holdUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.started);
    expect(attachmentRow()).toMatchObject({
      client_upload_status: "UPLOADING",
      client_upload_progress: null,
    });
    held.release();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
  });

  it("a later attachment's transient failure keeps the stored ones: only the missing one is uploaded again", async () => {
    const rpc = makeRpc("connected");
    await tap(["att-1", "att-2"]);
    uploadScript.push(
      async id => ({ fileId: cidOf(id), thumbnailFileId: null }),
      async () => {
        throw sdkError(503, "SERVICE_UNAVAILABLE");
      },
    );
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.attempts === 1);

    // A transient answer spends an attempt and fails nothing.
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(attachmentRow("att-1")).toMatchObject({
      client_upload_status: "UPLOADED",
      encrypted_file_url: FILE1,
    });
    expect(attachmentRow("att-2")).toMatchObject({
      client_upload_status: "PENDING",
      encrypted_file_url: "",
    });
    expect(rpc.sent).toEqual([]);
    // Sealed files stay until everything is stored.
    expect(onDisk("att-2")).toBe(true);

    networkBack();
    flusher.kick();
    await settle(
      () => count("outbox", "op = 'attachment.upload-meta' AND status = 'SYNCED'") === 2,
    );
    await flusher.stop();

    // MUTATION: the stored attachment uploaded again.
    expect(uploads).toEqual(["att-1", "att-2", "att-2"]);
    const sentMeta = parseMeta(
      rpc.sent.find(s => s.op === "message.create")!.payload.metadata as string,
    );
    expect(sentMeta.attachments.map(a => a.encrypted_file_url)).toEqual([FILE1, FILE2]);
    expect(rpc.sent.filter(s => s.op === "attachment.upload-meta")).toHaveLength(2);
  });

  it("a transport failure after the connection dropped is waiting, not a failed attempt", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async () => {
      rpc.setState("disconnected");
      throw sdkError(undefined, "NETWORK_ERROR");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.failed_reason === "NOT_SENT");
    // MUTATION: the drop counted as an attempt.
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(attachmentRow()!.client_upload_status).toBe("PENDING");

    rpc.setState("connected");
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
  });

  it("a text sent to another chat while a file uploads does not wait for the upload", async () => {
    const rpc = makeRpc("connected");
    await tap();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('dm-2', 'GROUP', 'ACTIVE', ?, 't', 't', 'archive')`,
      )
      .run(ME);
    const held = holdUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.started);

    await sendTextMessage(
      {
        conversationId: "dm-2",
        conversationType: "GROUP",
        userId: ME,
        text: "hello",
        messageId: "m-2",
      },
      {
        db: f.db,
        encryption: {} as never,
        directCrypto: directPort() as never,
        groupCrypto: groupPort() as never,
        ...repos(),
      },
    );
    // MUTATION: the upload awaited inside the pass — this text waits for the last byte.
    await settle(() => rpc.sent.some(s => s.op === "message.create"));
    expect(rpc.sent[0].payload.message_id).toBe("m-2");
    expect(job("attachment.upload")!.status).toBe("INFLIGHT");
    held.release();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
  });
});

// ── A take-back ─────────────────────────────────────────────────────────────

describe("a take-back removes the jobs, the row and the sealed file", () => {
  const del = () => {
    const r = repos();
    return deleteMessage(
      { messageId: MESSAGE, userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: r.messageRepo,
        outbox: r.outbox,
        discardSealed: async ids => {
          discarded.push([...ids]);
          for (const id of ids) disk.delete(`${ME}:${id}`);
        },
      },
    );
  };

  it("before anything ran: jobs, message, attachment rows and the sealed files all go, and nothing is sent", async () => {
    await tap(["att-1", "att-2"]);
    await del();
    // MUTATION: the upload job left behind — it uploads a file for a message
    // that no longer exists.
    expect(count("outbox")).toBe(0);
    expect(count("messages")).toBe(0);
    expect(count("message_attachments")).toBe(0);
    expect(count("message_receipts")).toBe(0);
    // MUTATION: the files not removed — ciphertext nothing names.
    expect(disk.size).toBe(0);
    expect(discarded).toEqual([["att-1", "att-2"]]);

    const rpc = makeRpc("connected");
    const flusher = startFlusher(rpc);
    await flusher.start();
    await flusher.drainDue(300);
    await flusher.stop();
    expect(rpc.sent).toEqual([]);
    expect(uploads).toEqual([]);
  });

  it("in a bulk delete too", async () => {
    await tap();
    const r = repos();
    const out = await deleteMessages(
      { conversationId: CONV, messageIds: [MESSAGE], userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: r.messageRepo,
        outbox: r.outbox,
        discardSealed: async ids => {
          discarded.push([...ids]);
          for (const id of ids) disk.delete(`${ME}:${id}`);
        },
      },
    );
    expect(out.deleted).toEqual([MESSAGE]);
    expect(count("outbox")).toBe(0);
    expect(count("message_attachments")).toBe(0);
    expect(disk.size).toBe(0);
  });

  it("while the upload runs: the upload ends moot, the create is never sent, nothing is left", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const held = holdUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.started);

    await del(); // claimed by the upload, but the message has not left: taken back
    expect(count("messages")).toBe(0);
    // The running job is not removed under its feet: it may have claimed, so it is
    // told to end itself, and does at its next step — with the create hanging off it.
    expect(JSON.parse(job("attachment.upload")!.payload)).toMatchObject({ cancelled: true });
    expect(discarded).toEqual([]);

    held.release();
    await settle(() => discarded.length >= 1);
    await flusher.stop();
    // MUTATION: the completion writes into a create that is gone, or sends one.
    expect(rpc.sent).toEqual([]);
    expect(count("outbox")).toBe(0);
    expect(count("message_attachments")).toBe(0);
    expect(disk.size).toBe(0);
  });

  it("after the upload landed, before the create left: the create and its registration go", async () => {
    const rpc = makeRpc("connected");
    await tap();
    // The seal fails transiently, so the create stays queued after the upload.
    const flusher = startFlusher(rpc, { seal: false });
    await flusher.start();
    await settle(() => job("message.create")!.attempts === 1);
    expect(job("attachment.upload")!.status).toBe("SYNCED");
    expect(job("attachment.upload-meta")).toBeDefined();

    await del();
    await flusher.stop();
    // The settled job alone stays, told to end itself (it deletes what it stored: below).
    expect(count("outbox", "op <> 'attachment.upload'")).toBe(0);
    expect(JSON.parse(job("attachment.upload")!.payload)).toMatchObject({ cancelled: true });
    expect(count("messages")).toBe(0);
    expect(count("message_attachments")).toBe(0);
    expect(rpc.sent).toEqual([]);
  });

  it("a message already sent is deleted the ordinary way, and its sealed files were removed with its upload", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    await del();
    expect(messageRow()).toBeDefined();
    expect(job("message.delete")).toBeDefined();
    expect(onDisk("att-1")).toBe(false);
  });
});

// ── Reserved before a byte is sent ─────────────────────────────────

const refusal = (code: string, details: Record<string, unknown>) =>
  new RpcError({ code: code as never, message: "refused", retryable: false, details });

describe("an upload is reserved before a byte of it is sent", () => {
  it("asks for each file's reservation, with its plaintext size, before its upload", async () => {
    const rpc = makeRpc("connected");
    await tap(["att-1", "att-2"]);
    const order: string[] = [];
    reserveScript.push(
      async () => void order.push("reserve att-1"),
      async () => void order.push("reserve att-2"),
    );
    uploadScript.push(
      async id => (order.push(`upload ${id}`), { fileId: cidOf(id), thumbnailFileId: null }),
      async id => (order.push(`upload ${id}`), { fileId: cidOf(id), thumbnailFileId: null }),
    );
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")?.status === "SYNCED");
    await flusher.stop();
    // MUTATION: the upload before its reservation — a file the server would
    // refuse is uploaded first.
    expect(order).toEqual(["reserve att-1", "upload att-1", "reserve att-2", "upload att-2"]);
    expect(reserves).toEqual([
      { attachmentId: "att-1", sealedBytes: 1089 },
      { attachmentId: "att-2", sealedBytes: 1089 },
    ]);
  });

  it("a file over its tier's cap fails at its own job: nothing uploaded, no create sent, the cap named", async () => {
    const rpc = makeRpc("connected");
    await tap();
    reserveScript.push(async () => {
      throw refusal("TIER_GATE", { reason: "file_too_large", limit_bytes: 52428800 });
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("message.create")!.status === "FAILED");
    await flusher.stop();

    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: "file-too-large:52428800",
    });
    // MUTATION: the reservation's refusal retried, or the upload sent anyway.
    expect(uploads).toEqual([]);
    expect(rpc.sent).toEqual([]);
    expect(job("message.create")).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(onDisk("att-1")).toBe(false);
    expect(messageFailureNote(messageRow()!.client_failed_reason)).toBe(
      "That file is too large. On Free, a file can be up to 50 MB. (UPL-005)",
    );
  });

  it("a full quota fails it the same way, as the storage limit", async () => {
    const rpc = makeRpc("connected");
    await tap();
    reserveScript.push(async () => {
      throw refusal("TIER_GATE", { reason: "storage_quota_exceeded", limit_bytes: 524288000 });
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => messageRow()!.client_status === "FAILED");
    await flusher.stop();
    expect(messageRow()!.client_failed_reason).toBe("rejected:TIER_GATE");
    expect(uploads).toEqual([]);
    expect(messageFailureNote("rejected:TIER_GATE")).toMatch(/UPL-003/);
  });

  it("an answer that may change is retried, and nothing fails", async () => {
    const rpc = makeRpc("connected");
    await tap();
    reserveScript.push(async () => {
      throw new RpcError({ code: "SERVER_ERROR", message: "try again", retryable: true });
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.attempts === 1);
    // MUTATION: a transient answer read as a refusal — the message fails for a
    // gateway hiccup.
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(uploads).toEqual([]);

    networkBack();
    flusher.kick();
    await settle(() => job("attachment.upload")?.status === "SYNCED");
    await flusher.stop();
    expect(reserves.length).toBe(2);
    expect(uploads).toEqual(["att-1"]);
  });
});

// ── Refused for good ────────────────────────────────────────────────────────

describe("an upload refused for good fails the message with its reason", () => {
  it("TIER_GATE: FAILED with the answer's code, attachments FAILED, the file removed, nothing sent", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async () => {
      throw sdkError(403, "TIER_GATE");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("message.create")!.status === "FAILED");
    await flusher.stop();

    // MUTATION: the refusal retried — a message that can never go keeps its clock.
    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: "rejected:TIER_GATE",
    });
    expect(attachmentRow()!.client_upload_status).toBe("FAILED");
    expect(job("attachment.upload")).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(job("attachment.upload")!.failed_reason).toContain("UPLOAD_REFUSED");
    // The create follows its parent into failure, and is never sent.
    expect(job("message.create")).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(rpc.sent).toEqual([]);
    expect(uploads).toEqual(["att-1"]);
    // MUTATION: the sealed file left on the disk.
    expect(onDisk("att-1")).toBe(false);
    expect(messageFailureNote("rejected:TIER_GATE")).toMatch(/UPL-003/);
  });

  it("a sealed file that is gone is final and says so", async () => {
    const rpc = makeRpc("connected");
    await tap();
    disk.delete(`${ME}:att-1`); // the file is gone from the phone
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.status === "FAILED");
    await flusher.stop();
    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: SEND_REFUSED.attachmentFileLost,
    });
    expect(messageFailureNote(SEND_REFUSED.attachmentFileLost)).toMatch(/UPL-008/);
    expect(rpc.sent).toEqual([]);
  });

  it("a deleted failed message is taken back like any other", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async () => {
      throw sdkError(413, "PAYLOAD_TOO_LARGE");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => messageRow()!.client_status === "FAILED");
    await flusher.stop();
    const r = repos();
    await deleteMessage(
      { messageId: MESSAGE, userId: ME, userRole: "MEMBER" },
      { db: f.db, messageRepo: r.messageRepo, outbox: r.outbox, discardSealed: async () => {} },
    );
    expect(count("messages")).toBe(0);
    expect(count("outbox")).toBe(0);
  });

  it("refusalOfUpload is the only place that says an upload error is final", () => {
    expect(refusalOfUpload(new OutgoingFileLostError("a"))).toBe(SEND_REFUSED.attachmentFileLost);
    expect(refusalOfUpload(new UploadUnreadableError("x"))).toBe(SEND_REFUSED.sealUnreadable);
    // Final: the storage names the REQUEST as the fault, or the account's quota.
    expect(refusalOfUpload(sdkError(403, "TIER_GATE"))).toBe("rejected:TIER_GATE");
    expect(refusalOfUpload(sdkError(413, "HTTP_413"))).toBe("rejected:HTTP_413");
    expect(refusalOfUpload(sdkError(400, ""))).toBe("rejected:HTTP_400");
    expect(refusalOfUpload(sdkError(422, "VALIDATION_FAILED"))).toBe("rejected:VALIDATION_FAILED");
    // Retried: the connection, the session, the gateway, a rate — and the node:
    // a node missing the storage route (404, the open platform issues), a scope or a
    // configuration (403 with any other code, or none).
    for (const transient of [
      sdkError(404, "NOT_FOUND"),
      sdkError(404, "HTTP_404"),
      sdkError(403, "SCOPE_INSUFFICIENT"),
      sdkError(403, ""),
      sdkError(401, "AUTH_REQUIRED"),
      sdkError(408, "TIMEOUT"),
      sdkError(425, "TOO_EARLY"),
      sdkError(429, "RATE_LIMITED"),
      sdkError(500, "SERVER_ERROR"),
      sdkError(503, "SERVICE_UNAVAILABLE"),
      sdkError(undefined, "NETWORK_ERROR"),
      new UploadWaitingForConnection(),
      new Error("anything this module does not know"),
    ]) {
      expect(refusalOfUpload(transient)).toBeNull();
    }
  });

  it("a node without the storage route or a scope refusal is retried and the sealed file is kept", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(
      async () => {
        throw sdkError(404, "NOT_FOUND");
      },
      async () => {
        throw sdkError(403, "SCOPE_INSUFFICIENT");
      },
    );
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.attempts === 1);
    // MUTATION: every 4xx final — the message fails and the file that cannot be
    // made again is deleted, over a route one node lacks.
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(onDisk("att-1")).toBe(true);
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });

    networkBack();
    flusher.kick();
    await settle(() => job("attachment.upload")!.attempts === 2);
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(onDisk("att-1")).toBe(true);

    networkBack();
    flusher.kick();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    expect(rpc.sent.map(s => s.op)).toEqual(["message.create", "attachment.upload-meta"]);
  });
});

// ── The upload belongs to the account that owns the job ─────────────────────

describe("an upload is bound to the account that owns it", () => {
  it("waits, and fails nothing, while another account's session is the resident one", async () => {
    const rpc = makeRpc("connected");
    await tap();
    session.user = "someone-else"; // an account switch is under way
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.failed_reason === "SESSION_MISMATCH");
    // MUTATION: no session check — the file goes out under the other account's token.
    expect(uploads).toEqual([]);
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", attempts: 0, terminal: 0 });
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(onDisk("att-1")).toBe(true);

    session.user = ME; // its own session is back
    networkBack();
    flusher.kick();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    expect(uploads).toEqual(["att-1"]);
  });

  it("names the sealed files from the job's account, whoever is active", async () => {
    const rpc = makeRpc("connected");
    await tap();
    // Another account's directory holds a file of the same id; it is not this job's.
    disk.add("someone-else:att-1");
    const accounts: string[] = [];
    const base = uploadDeps();
    const flusher = startFlusher(rpc, {
      uploadOverrides: {
        upload: async input => {
          accounts.push(input.accountId);
          return base.upload(input);
        },
      },
    });
    await flusher.start();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    // MUTATION: the active account's directory read — here a file of B's.
    expect(accounts).toEqual([ME]);
    expect(onDisk("att-1", "someone-else")).toBe(true); // untouched
    expect(onDisk("att-1")).toBe(false);
  });
});

// ── A drain waits on a running upload without scanning again ───────────────

describe("a drain in the OS's time while an upload runs", () => {
  it("counts the upload as work going and scans no more until it ends", async () => {
    const rpc = makeRpc("connected");
    await tap();
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    uploadScript.push(async id => {
      await held;
      return { fileId: cidOf(id), thumbnailFileId: null };
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => attachmentRow()!.client_upload_status === "UPLOADING");
    const scans = jest.spyOn(OutboxRepository.prototype, "peekDue");
    const drained = await flusher.drainDue(1_000);
    const scanned = scans.mock.calls.length;
    scans.mockRestore();
    release();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    // The upload is work still going: not drained, and nothing due was kicked meanwhile.
    expect(drained.drained).toBe(false);
    // MUTATION (an upload not counted as work going): a full scan at every 100 ms poll.
    expect(scanned).toBeLessThanOrEqual(1);
  });
});

describe("two drains side by side (the drain at leaving and the lock's round)", () => {
  it("share one poll: the same reads as one drain alone", async () => {
    const reads = jest.spyOn(OutboxRepository.prototype, "countDueOrInflight");
    const measure = async (drains: number) => {
      await tap();
      const flusher = startFlusher(makeRpc("disconnected"));
      await flusher.start();
      await new Promise(r => setTimeout(r, 50));
      // A row in flight that no work of this flusher holds: every poll reads it as work going.
      f.raw.prepare("UPDATE outbox SET status = 'INFLIGHT'").run();
      reads.mockClear();
      await Promise.all(Array.from({ length: drains }, () => flusher.drainDue(600)));
      const n = reads.mock.calls.length;
      await flusher.stop();
      f.raw.prepare("DELETE FROM outbox").run();
      f.raw.prepare("DELETE FROM message_attachments").run();
      f.raw.prepare("DELETE FROM messages").run();
      return n;
    };
    const alone = await measure(1);
    const together = await measure(2);
    reads.mockRestore();
    expect(alone).toBeGreaterThan(0);
    // MUTATION (each drain polling on its own): twice the reads on the write lane.
    expect(together).toBeLessThanOrEqual(alone + 1);
  });
});

// ── A long upload holds no later message of the conversation ───────────────

describe("a message waiting for its files is passed over", () => {
  it("a text written after it is sent while the upload runs; the photo follows when stored", async () => {
    const rpc = makeRpc("connected");
    await tap();
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    uploadScript.push(async id => {
      await held;
      return { fileId: cidOf(id), thumbnailFileId: null };
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => attachmentRow()!.client_upload_status === "UPLOADING");
    await sendTextMessage(
      {
        conversationId: CONV,
        conversationType: "GROUP",
        userId: ME,
        text: "after the photo",
        messageId: "text-after",
        sentAt: SENT_AT,
        versionId: "b".repeat(32),
      } as never,
      {
        db: f.db,
        encryption: {} as never,
        directCrypto: directPort() as never,
        groupCrypto: groupPort() as never,
        ...repos(),
      },
    );
    flusher.kick();
    const creates = () =>
      rpc.sent.filter(c => c.op === "message.create").map(c => c.payload.message_id);
    // MUTATION: the lane stops at the photo's create (its parent unsettled).
    await settle(() => creates().includes("text-after"));
    expect(creates()).not.toContain(MESSAGE);
    release();
    await settle(() => creates().includes(MESSAGE));
    await flusher.stop();
    expect(creates()).toEqual(["text-after", MESSAGE]);
  });
});

// ── The sender's ring reads how much of the file has been sent ─────────────

describe("the upload's progress is on the row (a 390 MB file showed only a clock)", () => {
  it("in whole percent, forward only, below 100 until the file is stored", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const base = uploadDeps();
    const seen: (number | null)[] = [];
    const progressOf = () => attachmentRow()!.client_upload_progress;
    const flusher = startFlusher(rpc, {
      uploadOverrides: {
        upload: async input => {
          input.onProgress(0.104);
          await settle(() => progressOf() === 10);
          seen.push(progressOf());
          // A late, smaller report never moves it back.
          input.onProgress(0.05);
          input.onProgress(0.5);
          await settle(() => progressOf() === 50);
          seen.push(progressOf());
          // The whole body sent is not "stored": the row says so when the answer lands.
          input.onProgress(1);
          await settle(() => progressOf() === 99);
          seen.push(progressOf());
          return base.upload(input);
        },
      },
    });
    await flusher.start();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    // MUTATION: no write from onProgress, or a write per report without the forward guard.
    expect(seen).toEqual([10, 50, 99]);
    expect(attachmentRow()!.client_upload_status).toBe("UPLOADED");
  });
});

// ── What the storage answers is checked before it is recorded ───────────────

describe("a file id of an unknown shape is not recorded", () => {
  it("is retried, and nothing is written into the row or the create", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async () => ({ fileId: "ipfs://x/../etc", thumbnailFileId: null }));
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.attempts === 1);
    // MUTATION: the answer stored as it came.
    expect(attachmentRow()).toMatchObject({
      encrypted_file_url: "",
      client_upload_status: "PENDING",
    });
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(messageRow()!.client_status).toBe("PENDING");
    await flusher.stop();
  });

  it("holds a thumbnail's id to the same shape", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async () => ({ fileId: FILE1, thumbnailFileId: "no spaces allowed" }));
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.attempts === 1);
    expect(attachmentRow()!.encrypted_file_url).toBe("");
    await flusher.stop();
  });
});

// ── A kill leaves nothing spinning ──────────────────────────────────────────

describe("a real kill is not a stop", () => {
  it("a restart makes the attachments of an interrupted upload PENDING again, without anyone calling stop()", async () => {
    await tap();
    // The process died mid-upload: the job INFLIGHT, the attachment UPLOADING —
    // nothing ran stop(), nothing released anything.
    f.raw.exec(`UPDATE outbox SET status = 'INFLIGHT' WHERE op = 'attachment.upload'`);
    f.raw.exec(`UPDATE message_attachments SET client_upload_status = 'UPLOADING'`);

    const offline = makeRpc("disconnected");
    const next = startFlusher(offline);
    await next.start(); // the boot: rehydrateInflightOnBoot
    // MUTATION: only the outbox rows revived — a bubble spins for ever.
    expect(job("attachment.upload")!.status).toBe("PENDING");
    expect(attachmentRow()!.client_upload_status).toBe("PENDING");
    await next.stop();
  });

  it("leaves another account's attachments alone", async () => {
    await tap();
    f.raw.exec(`UPDATE message_attachments SET client_upload_status = 'UPLOADING'`);
    f.raw.exec(`UPDATE messages SET sender_id = 'someone-else'`);
    const offline = makeRpc("disconnected");
    const next = startFlusher(offline);
    await next.start();
    expect(attachmentRow()!.client_upload_status).toBe("UPLOADING");
    await next.stop();
  });
});

// ── A take-back during a multi-file upload ──────────────────────────────────

describe("a take-back mid-upload ends the job moot, never as a refusal", () => {
  const failed: Array<{ code: string }> = [];
  beforeEach(() => {
    failed.length = 0;
    f.emitter.on("outbox_op_failed", (p?: { code: string }) => void (p && failed.push(p)));
  });
  const del = () => {
    const r = repos();
    return deleteMessage(
      { messageId: MESSAGE, userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: r.messageRepo,
        outbox: r.outbox,
        discardSealed: async ids => {
          for (const id of ids) disk.delete(`${ME}:${id}`);
        },
      },
    );
  };

  it("does not upload the second file of a message that was taken back during the first", async () => {
    const rpc = makeRpc("connected");
    await tap(["att-1", "att-2"]);
    const held = holdUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.started);
    await del();
    held.release();
    await settle(() => count("outbox") === 0 && discarded.length > 0);
    await flusher.stop();
    // MUTATION: no re-check between files — att-2 is uploaded for nobody.
    expect(uploads).toEqual(["att-1"]);
    expect(rpc.sent).toEqual([]);
    expect(count("messages")).toBe(0);
    expect(failed).toEqual([]);
  });

  it("reads a sealed file removed by the take-back as the take-back, not as a lost file", async () => {
    const rpc = makeRpc("connected");
    await tap(["att-1", "att-2"]);
    uploadScript.push(
      async id => ({ fileId: cidOf(id), thumbnailFileId: null }),
      async id => {
        // The take-back lands while the second file is being read: it removes the
        // message, the jobs and the sealed files, and this read finds nothing.
        await del();
        throw new OutgoingFileLostError(id);
      },
    );
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => count("outbox") === 0 && discarded.length > 0);
    await flusher.stop();
    // MUTATION: the error read as it came — FAILED, UPLOAD_REFUSED, a red mark.
    expect(failed).toEqual([]);
    expect(count("messages")).toBe(0);
    expect(rpc.sent).toEqual([]);
  });
});

// ── The stored files of an unsent message are deleted ──

describe("the job deletes the stored files its unsent message leaves", () => {
  const STORED = (id: string) => ({ file_id: cidOf(id), part_size: 8 * 1024 * 1024, size: 1089 });
  const del = () => {
    const r = repos();
    return deleteMessage(
      { messageId: MESSAGE, userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: r.messageRepo,
        outbox: r.outbox,
        discardSealed: async ids => {
          for (const id of ids) disk.delete(`${ME}:${id}`);
        },
      },
    );
  };

  /**
   * An upload that creates its stored file, sends its first part, and waits for the test before
   * the next one; every part asks the job first, as `uploadStoredFile` does.
   */
  function partsUpload() {
    const held = { release: () => {}, firstPartSent: false, parts: [] as number[] };
    uploadScript.push(async (id, _signal, input) => {
      await input.onSession("file", STORED(id));
      for (let part = 0; part < 3; part++) {
        await input.beforeEach();
        held.parts.push(part);
        if (part === 0) {
          held.firstPartSent = true;
          await new Promise<void>(r => (held.release = r));
        }
      }
      await input.beforeEach();
      return { fileId: cidOf(id), thumbnailFileId: null };
    });
    return held;
  }

  it("a take-back between parts stops at the next part and deletes the file it created", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const held = partsUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.firstPartSent);
    await del();
    held.release();
    await settle(() => count("outbox") === 0);
    await flusher.stop();
    // MUTATION: the job's state not asked before each part — the other two parts are sent for
    // a message that is gone.
    expect(held.parts).toEqual([0]);
    // MUTATION: no delete — the stored file is kept until deleted, and nothing ever names it.
    expect(storedDeletes).toEqual([[FILE1]]);
    expect(rpc.sent).toEqual([]);
    expect(count("messages")).toBe(0);
  });

  it("a delete that fails keeps the job, told to end, and its next run deletes before it goes", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const held = partsUpload();
    deleteScript.push(async () => {
      throw sdkError(503, "SERVICE_UNAVAILABLE");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.firstPartSent);
    await del();
    held.release();
    await settle(() => job("attachment.upload")?.attempts === 1);
    // MUTATION: the failure swallowed — the job goes, the file stays stored for good.
    expect(JSON.parse(job("attachment.upload")!.payload)).toMatchObject({
      cancelled: true,
      sessions: { "att-1": { file: STORED("att-1") } },
    });
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(storedDeletes).toEqual([]);

    networkBack();
    flusher.kick();
    await settle(() => count("outbox") === 0);
    await flusher.stop();
    expect(storedDeletes).toEqual([[FILE1]]);
    expect(rpc.sent).toEqual([]);
  });

  it("a refusal for good deletes what the job stored before the message fails", async () => {
    const rpc = makeRpc("connected");
    await tap(["att-1", "att-2"]);
    uploadScript.push(
      async (id, _signal, input) => {
        await input.onSession("file", STORED(id));
        await input.beforeEach();
        return { fileId: cidOf(id), thumbnailFileId: null };
      },
      async () => {
        throw sdkError(413, "PAYLOAD_TOO_LARGE");
      },
    );
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.status === "FAILED");
    await flusher.stop();
    // MUTATION: no delete on a refusal — att-1's file stays stored for a message never sent.
    expect(storedDeletes).toEqual([[FILE1]]);
    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: "rejected:PAYLOAD_TOO_LARGE",
    });
    expect(rpc.sent).toEqual([]);
  });

  it("a refusal whose delete failed is not reported yet: the job is retried and deletes again", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const stored = async (id: string, _signal: AbortSignal, input: Parameters<UploadStep>[2]) => {
      await input.onSession("file", STORED(id));
      throw sdkError(413, "PAYLOAD_TOO_LARGE");
    };
    uploadScript.push(stored, stored);
    deleteScript.push(async () => {
      throw sdkError(500, "INTERNAL");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.attempts === 1);
    // MUTATION: the refusal reported with the file still stored — a job refused for good never
    // runs again, and nothing deletes it.
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(messageRow()!.client_status).toBe("PENDING");

    networkBack();
    flusher.kick();
    await settle(() => job("attachment.upload")!.status === "FAILED");
    await flusher.stop();
    expect(storedDeletes).toEqual([[FILE1]]);
    expect(messageRow()!.client_failed_reason).toBe("rejected:PAYLOAD_TOO_LARGE");
  });

  it("offline, the delete waits for the connection and spends nothing", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const held = partsUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.firstPartSent);
    await del();
    rpc.setState("disconnected");
    held.release();
    await settle(() => job("attachment.upload")?.failed_reason === "NOT_SENT");
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(storedDeletes).toEqual([]);
    rpc.setState("connected");
    await settle(() => count("outbox") === 0);
    await flusher.stop();
    expect(storedDeletes).toEqual([[FILE1]]);
  });

  it("a take-back after the job settled, its message not sent: the job ends itself and deletes the file", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async (id, _signal, input) => {
      await input.onSession("file", STORED(id));
      await input.beforeEach();
      return { fileId: cidOf(id), thumbnailFileId: null };
    });
    // The job completes; the create, its child, is not sent yet.
    const outcome = await runQueuedUpload(
      {
        row: job("attachment.upload") as never,
        signal: new AbortController().signal,
        connected: () => true,
      },
      uploadDeps(),
    );
    expect(outcome).toBe("uploaded");
    expect(job("attachment.upload")!.status).toBe("SYNCED");
    expect(job("message.create")!.status).toBe("PENDING");
    await del();
    expect(job("message.create")).toBeUndefined();
    expect(count("messages")).toBe(0);
    // MUTATION: the settled job left SYNCED (only its claims released) — a public group's file,
    // never claimed and now registered by nothing, is kept until deleted, for good.
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(JSON.parse(job("attachment.upload")!.payload)).toMatchObject({
      cancelled: true,
      sessions: { "att-1": { file: STORED("att-1") } },
    });
    expect(storedDeletes).toEqual([]);

    // A delete that fails keeps the job; the next run deletes before it goes.
    deleteScript.push(async () => {
      throw sdkError(503, "SERVICE_UNAVAILABLE");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")?.attempts === 1);
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(storedDeletes).toEqual([]);
    networkBack();
    flusher.kick();
    await settle(() => count("outbox") === 0);
    await flusher.stop();
    expect(storedDeletes).toEqual([[FILE1]]);
    expect(rpc.sent).toEqual([]);
  });
});

// ── Files left behind after a commit change nothing ─────────────────────────

describe("a failure to remove sealed files after a commit is said, never acted on", () => {
  const throwing: Partial<QueuedUploadDeps> = {
    discardSealed: async () => {
      throw new Error("the disk said no");
    },
  };

  it("a completed upload stays SYNCED and its message goes on to be sent", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const flusher = startFlusher(rpc, { uploadOverrides: throwing });
    await flusher.start();
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    // MUTATION: the throw let out — the SYNCED upload is revived, and the
    // message can be flipped to FAILED over files that are merely left behind.
    expect(job("attachment.upload")!.status).toBe("SYNCED");
    expect(messageRow()!.client_status).toBe("SENT");
    expect(rpc.sent.filter(s => s.op === "message.create")).toHaveLength(1);
  });

  it("a refusal still fails the message and the job for good", async () => {
    const rpc = makeRpc("connected");
    await tap();
    uploadScript.push(async () => {
      throw sdkError(403, "TIER_GATE");
    });
    const flusher = startFlusher(rpc, { uploadOverrides: throwing });
    await flusher.start();
    await settle(() => job("attachment.upload")!.status === "FAILED");
    await flusher.stop();
    expect(job("attachment.upload")).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(messageRow()!.client_failed_reason).toBe("rejected:TIER_GATE");
  });

  it("a moot job is settled all the same", async () => {
    await tap();
    f.raw.exec(`DELETE FROM message_attachments; DELETE FROM messages;`);
    const outcome = await runQueuedUpload(
      {
        row: job("attachment.upload") as never,
        signal: new AbortController().signal,
        connected: () => true,
      },
      { ...uploadDeps(), ...throwing },
    );
    expect(outcome).toBe("moot");
    expect(count("outbox", "op = 'attachment.upload'")).toBe(0);
  });
});

// ── Stopping is bounded ─────────────────────────────────────────────────────

describe("stop() does not wait for an upload it cannot abort", () => {
  it("returns within the budget, names what it left, and the late upload writes nothing", async () => {
    const rpc = makeRpc("connected");
    await tap();
    // The JWT call before the request takes no signal: this upload ignores abort.
    let late!: () => void;
    let started = false;
    uploadScript.push(
      id =>
        new Promise(resolve => {
          started = true;
          late = () => resolve({ fileId: cidOf(id), thumbnailFileId: null });
        }),
    );
    const flusher = startFlusher(rpc, { uploadStopBudgetMs: 40 });
    await flusher.start();
    await settle(() => started);

    const t0 = Date.now();
    await flusher.stop();
    // MUTATION: stop() awaiting the upload — it never returns.
    expect(Date.now() - t0).toBeLessThan(1500);

    late(); // the answer comes after the stop
    for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
    expect(attachmentRow()).toMatchObject({
      encrypted_file_url: "",
      client_upload_status: "UPLOADING",
    });
    expect(job("attachment.upload")!.status).toBe("INFLIGHT");
    expect(rpc.sent).toEqual([]);
  });
});

// ── The quota is decided from local state ───────────────────────────────────

describe("the quota is checked at the tap from local state", () => {
  const MB = 1024 * 1024;
  const seed = (id: string, bytes: number, status: string, sender = ME) => {
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES (?, ?, ?, 'x', 't')`,
      )
      .run(`msg-${id}`, CONV, sender);
    f.raw
      .prepare(
        `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_size, client_upload_status)
         VALUES (?, ?, 'IMAGE', ?, ?)`,
      )
      .run(id, `msg-${id}`, bytes, status);
  };
  // Only the fresh read: the check reaches nothing else, so it cannot reach the network.
  const deps = () => ({
    db: { getAllFresh: f.db.getAllFresh.bind(f.db) },
    tierOf: async () => "FREE" as const,
  });

  it("counts the files still waiting to be uploaded, so two offline sends cannot both pass", async () => {
    seed("a", 300 * MB, "UPLOADED");
    seed("b", 150 * MB, "PENDING");
    // MUTATION: pending rows left out of the sum — 360 MB passes, and two
    // offline sends each pass against the same used amount.
    await expect(assertWithinStorageQuota(ME, 60 * MB, deps())).rejects.toBeInstanceOf(
      StorageQuotaExceededError,
    );
    // 450 used + 50 is exactly the FREE cap of 500 MB: allowed (used + file <= limit).
    await expect(assertWithinStorageQuota(ME, 50 * MB, deps())).resolves.toBeUndefined();
  });

  it("does not count a file whose upload was refused: it was never stored", async () => {
    seed("a", 300 * MB, "UPLOADED");
    seed("b", 150 * MB, "FAILED");
    await expect(assertWithinStorageQuota(ME, 100 * MB, deps())).resolves.toBeUndefined();
  });

  it("does not count a file the network released: the row is kept for the device, not the quota", async () => {
    seed("a", 300 * MB, "UPLOADED");
    seed("b", 150 * MB, "UPLOADED");
    f.raw
      .prepare(
        `UPDATE message_attachments SET unpinned_at = 1760000000000 WHERE attachment_id = 'b'`,
      )
      .run();
    // MUTATION: released rows summed — 450 used + 100 passes the 500 cap.
    await expect(assertWithinStorageQuota(ME, 100 * MB, deps())).resolves.toBeUndefined();
  });

  it("counts this account's files only", async () => {
    seed("a", 450 * MB, "UPLOADED", "someone-else");
    await expect(assertWithinStorageQuota(ME, 400 * MB, deps())).resolves.toBeUndefined();
  });

  it("asks nobody for a tier it does not already have", async () => {
    const tierOf = jest.fn(async () => "VIP" as const);
    await expect(
      assertWithinStorageQuota(ME, 10_000 * MB, { ...deps(), tierOf }),
    ).resolves.toBeUndefined();
    expect(tierOf).toHaveBeenCalledWith(ME);
  });
});

// ── The executor on its own ─────────────────────────────────────────────────

describe("the upload step settles what it cannot do", () => {
  it("is moot for a message that is gone: the job goes, the files go", async () => {
    await tap();
    f.raw.exec(`DELETE FROM message_attachments; DELETE FROM messages;`);
    const outcome = await runQueuedUpload(
      {
        row: job("attachment.upload") as never,
        signal: new AbortController().signal,
        connected: () => true,
      },
      uploadDeps(),
    );
    expect(outcome).toBe("moot");
    expect(count("outbox", "op = 'attachment.upload'")).toBe(0);
    expect(uploads).toEqual([]);
    expect(disk.size).toBe(0);
  });

  it("waits for the connection before it attempts anything", async () => {
    await tap();
    await expect(
      runQueuedUpload(
        {
          row: job("attachment.upload") as never,
          signal: new AbortController().signal,
          connected: () => false,
        },
        uploadDeps(),
      ),
    ).rejects.toBeInstanceOf(UploadWaitingForConnection);
    expect(uploads).toEqual([]);
  });

  it("refuses a create that was sealed before its files were stored", async () => {
    await tap();
    const create = job("message.create")!;
    const sealed = { ...JSON.parse(create.payload), encrypted_content: "c" };
    delete sealed.seal;
    f.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE op = 'message.create'`)
      .run(JSON.stringify(sealed));
    await expect(
      runQueuedUpload(
        {
          row: job("attachment.upload") as never,
          signal: new AbortController().signal,
          connected: () => true,
        },
        uploadDeps(),
      ),
    ).rejects.toBeInstanceOf(UploadUnreadableError);
  });
});

// ── The completion, once the stack is stopped or the account has moved on ───

describe("the completion respects the stop and the open account", () => {
  /** The executor's outbox with a hook at the points the completion passes. */
  function hooked(hooks: {
    afterFindCreate?: () => void;
    updatePayload?: (real: () => Promise<number>) => Promise<number>;
  }) {
    const o = repos().outbox;
    return {
      findById: o.findById.bind(o),
      markSynced: o.markSynced.bind(o),
      enqueue: o.enqueue.bind(o),
      discardTree: o.discardTree.bind(o),
      findByOpAndKey: async (op: string, key: string) => {
        const row = await o.findByOpAndKey(op, key);
        if (op === "message.create") hooks.afterFindCreate?.();
        return row;
      },
      updatePayload: (id: string, payload: Record<string, unknown>, tx?: never) =>
        hooks.updatePayload
          ? hooks.updatePayload(() => o.updatePayload(id, payload, tx))
          : o.updatePayload(id, payload, tx),
    };
  }
  const run = (controller: AbortController, outbox: ReturnType<typeof hooked>) =>
    runQueuedUpload(
      { row: job("attachment.upload") as never, signal: controller.signal, connected: () => true },
      { ...uploadDeps(), outbox: outbox as never },
    );

  it("writes nothing when the stack is stopped between the reads and the transaction", async () => {
    await tap();
    const controller = new AbortController();
    await expect(
      run(controller, hooked({ afterFindCreate: () => controller.abort() })),
    ).rejects.toThrow();
    // MUTATION: no check immediately before the transaction — the completion
    // is written into a database that is closing.
    expect(job("attachment.upload")!.status).not.toBe("SYNCED");
    expect(count("outbox", "op = 'attachment.upload-meta'")).toBe(0);
    expect(JSON.parse(job("message.create")!.payload).metadata).not.toContain(FILE1);
  });

  it("a stopped stack does not settle the job as moot, whatever failed", async () => {
    await tap();
    const controller = new AbortController();
    // The create looks gone just as the stack is stopped.
    const outbox = hooked({
      updatePayload: async () => {
        controller.abort();
        return 0;
      },
    });
    await expect(run(controller, outbox)).rejects.toThrow();
    // MUTATION: the row-gone branch asked before the abort — it deletes the
    // job's whole tree on a stack that is going away.
    expect(count("outbox", "op = 'attachment.upload'")).toBe(1);
    expect(count("outbox", "op = 'message.create'")).toBe(1);
  });

  it("indexes the sender's own copy in the cache only for the account that is still signed in", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const base = uploadDeps();
    const flusher = startFlusher(rpc, {
      uploadOverrides: {
        // The user switches account while the last request of the job is in
        // the air: the mint of its fetch caps, which is asked for under
        // the job's own session like the upload before it.
        caps: {
          ...base.caps,
          mintCaps: async input => {
            const out = await base.caps.mintCaps(input);
            session.user = "someone-else";
            return out;
          },
        },
      },
    });
    await flusher.start();
    await settle(() => job("attachment.upload")?.status === "SYNCED");
    await flusher.stop();
    // MUTATION: the cache entry written for whoever is signed in now.
    expect(remembered).toEqual([]);
    expect(attachmentRow()!.client_upload_status).toBe("UPLOADED");
  });

  it("indexes it for the account that owns the job", async () => {
    const rpc = makeRpc("connected");
    await tap();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")?.status === "SYNCED");
    await flusher.stop();
    expect(remembered).toEqual([FILE1]);
  });
});

// ── React Native's AbortSignal ──────────────────────────────────────────────

describe("the upload runs under React Native's AbortController", () => {
  // On a phone, every upload failed with "throwIfAborted is not a
  // function". React Native installs the `abort-controller` package's
  // AbortController, whose signal has `aborted` and nothing newer; Node's, which
  // the rest of this file runs under, has `throwIfAborted`, so it hid the fault.
  // MUTATION: `signal.throwIfAborted()` back in runQueuedUpload — this fails.
  const nodeAbortController = globalThis.AbortController;
  beforeEach(() => {
    globalThis.AbortController = reactNativeAbortController();
  });
  afterEach(() => {
    globalThis.AbortController = nodeAbortController;
  });

  it("offline then online: the image is uploaded and sent once", async () => {
    expect("throwIfAborted" in new AbortController().signal).toBe(false);
    const rpc = makeRpc("disconnected");
    await tap();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job("attachment.upload")!.failed_reason === "NOT_SENT");
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", attempts: 0 });

    rpc.setState("connected");
    await settle(() => job("attachment.upload-meta")?.status === "SYNCED");
    await flusher.stop();
    expect(uploads).toEqual(["att-1"]);
    expect(rpc.sent.map(s => s.op)).toEqual(["message.create", "attachment.upload-meta"]);
    expect(messageRow()!.client_status).toBe("SENT");
  });
});
