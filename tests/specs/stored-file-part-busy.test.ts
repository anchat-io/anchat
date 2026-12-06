/**
 * A part the gateway still holds for a request that is gone is a WAIT, not a failed attempt
 * (Pixel).
 *
 * The bug: a stored-file upload was cut mid-part by a network loss. On resume, every PUT of that
 * part was answered 409 PART_IN_PROGRESS until Orama noticed the dead connection (~2.5 minutes;
 * its `partTakeover` is 10 minutes). Each 409 spent an attempt and the job backed off along the
 * outbox curve (2 s … 1800 s, parked after 8): the upload could wait 30+ minutes after the part
 * was free.
 *
 *  - the transport names the answer (`partAnswerError`: 409 PART_IN_PROGRESS → `PartBusyError`);
 *  - the job waits it out on a short fixed interval (`PART_BUSY_RECHECK_MS`), spending nothing,
 *    the first busy answer's time kept on the job so a restart keeps the bound;
 *  - past `PART_BUSY_BOUND_MS` (Orama's takeover window) the answer falls through to the
 *    ordinary failure path.
 *
 * On real SQLite, through the production upload step and the flusher; the storage is scripted.
 */
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBaseURL: () => "https://ns.example" } } }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ getJwt: () => "jwt-alice" }),
}));

import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { sealQueuedSend } from "@/core/use-cases/messages/queuedSend";
import {
  PART_BUSY_BOUND_MS,
  PART_BUSY_REASON,
  PART_BUSY_RECHECK_MS,
  UploadPartBusy,
  refusalOfUpload,
} from "@/core/use-cases/attachments/queuedUploadJob";
import {
  failQueuedUpload,
  runQueuedUpload,
  type QueuedUploadDeps,
} from "@/core/use-cases/attachments/runQueuedUpload";
import { PartBusyError, SessionGoneError } from "@/data/attachments/storedFileUpload";
import { partAnswerError } from "@/data/attachments/storageTransfer";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { waitOf } from "@/infrastructure/sync/outboxWait";
import { OutboxWait } from "@/infrastructure/sync/types";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const CONV = "group-1";
const MESSAGE = "m-1";
const NEVER_RETRY_MS = 3_600_000;
const FILE = "0123456789abcdef0123456789abcdef";
const OTHER_FILE = "fedcba9876543210fedcba9876543210";

let f: LocalDbFixture;
const wire = { calls: 0 };
const uploadScript: Array<() => Promise<{ fileId: string; thumbnailFileId: string | null }>> = [];
let uploads = 0;

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  wire.calls = 0;
  uploads = 0;
  uploadScript.length = 0;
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

const ownPort = {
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

const groupPort = {
  async sendVersionFor() {
    return GROUP_V2_ENCRYPTION_VERSION;
  },
  async encrypt() {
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

function uploadDeps(): QueuedUploadDeps {
  const r = repos();
  return {
    db: f.db,
    outbox: r.outbox,
    attachments: r.attachmentRepo,
    messageRepo: r.messageRepo,
    upload: async () => {
      uploads += 1;
      const step = uploadScript.shift();
      if (step) return step();
      return { fileId: FILE, thumbnailFileId: null };
    },
    sessionAccount: () => ME,
    reserve: async () => {},
    sealedBytesOf: plain => plain + 89,
    claim: async () => {
      throw new Error("claim: a public group's file is never claimed");
    },
    thumbnailObjectOf: async () => {
      throw new Error("thumbnailObjectOf: no thumbnail here");
    },
    caps: {
      mintCaps: async input => ({ caps: [`cap${input.fileId}.mac`] }),
      openOwnCopy: sealed => ownPort.openOwn(sealed),
      sealOwnCopy: body => ownPort.sealForSelf(body.text, body.linkPreview, body.attachmentKeys),
    },
    discardSealed: async () => {},
    deleteStoredFiles: async () => {},
    rememberSentCopy: async () => {},
  };
}

function tap() {
  return sendTextMessage(
    {
      conversationId: CONV,
      conversationType: "GROUP",
      userId: ME,
      text: "📷 Image",
      messageId: MESSAGE,
      sentAt: "2026-11-26T10:00:00.000Z",
      versionId: "a".repeat(32),
      contentType: "IMAGE",
      attachments: [
        {
          attachment_type: "IMAGE",
          attachment_id: "att-1",
          local_uri: "file:///own/att-1.jpg",
          upload_status: "PENDING",
          has_thumbnail: false,
          encryption_key: "sealed-key",
          file_size: 1000,
          file_hash: "hash",
          mime_type: "image/jpeg",
          metadata: { width: 10, height: 20, filename: "att-1.jpg" },
        },
      ],
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: ownPort as never,
      groupCrypto: groupPort as never,
      ...repos(),
    },
  );
}

function startFlusher() {
  const r = repos();
  const invoke = async () => {
    wire.calls += 1;
    return { server_seq: 5, created_seq: 5, server_timestamp: 1 };
  };
  const rpc = {
    invoke,
    subscribe: () => () => {},
    onStateChange: () => () => {},
    getConnectionState: () => "connected",
  };
  const { deps } = makeDeps(makeOutbox([]), invoke as never);
  const qd = uploadDeps();
  const live = {
    ...deps,
    rpc,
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
        directCrypto: ownPort as never,
        groupCrypto: groupPort as never,
        addressedDevices: new MessageAddressedDeviceRepository(f.db as never),
      }),
    runQueuedUpload: (input: never) => runQueuedUpload(input, qd),
    failQueuedUpload: (input: never) => failQueuedUpload(input, qd),
  };
  return OutboxFlusher.create(live as never, {
    backoffMs: [NEVER_RETRY_MS],
    kickDebounceMs: 1,
    maxAttempts: 8,
  });
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 6000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};

interface JobRow {
  status: string;
  attempts: number;
  failed_reason: string | null;
  next_attempt_at: string | null;
  payload: string;
}
const job = () =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = 'attachment.upload'`).get() as JobRow | undefined;
const mark = () =>
  (JSON.parse(job()!.payload) as { part_busy?: { file_id: string; part: number; since: number } })
    .part_busy;
const due = () => f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL`).run();
const busy =
  (part: number, file = FILE) =>
  async () => {
    throw new PartBusyError(file, part);
  };

describe("the transport names a busy part", () => {
  const envelope = (code: string) =>
    JSON.stringify({ ok: false, error: { code, message: "m", retryable: true } });

  it("409 PART_IN_PROGRESS is PartBusyError, with the part", () => {
    const err = partAnswerError(FILE, 3, 409, envelope("PART_IN_PROGRESS"));
    // MUTATION: left as the refusal — the job cannot tell a busy part from any 409.
    expect(err).toBeInstanceOf(PartBusyError);
    expect(err).toMatchObject({ fileId: FILE, part: 3, code: "PART_IN_PROGRESS" });
  });

  it("a 409 with another code is the refusal; 410 the session gone; 2xx nothing", () => {
    const conflict = partAnswerError(FILE, 3, 409, envelope("CONFLICT"));
    expect(conflict).not.toBeInstanceOf(PartBusyError);
    expect(conflict).toMatchObject({ httpStatus: 409, code: "CONFLICT" });
    expect(partAnswerError(FILE, 3, 410, "")).toBeInstanceOf(SessionGoneError);
    expect(partAnswerError(FILE, 3, 200, "")).toBeNull();
  });

  it("a busy part is never a final answer", () => {
    expect(refusalOfUpload(new PartBusyError(FILE, 0))).toBeNull();
  });

  it("the job's busy-part wait is a short fixed wait, no attempt spent", () => {
    const wait = waitOf(new UploadPartBusy(2, 1_000), { op: "attachment.upload", sentCalls: 0 });
    expect(wait).toBeInstanceOf(OutboxWait);
    expect(wait).toMatchObject({
      reason: PART_BUSY_REASON,
      recheckMs: PART_BUSY_RECHECK_MS,
      growing: false,
    });
    // The raw transport error alone is no wait: the bound is the job's to judge.
    expect(
      waitOf(new PartBusyError(FILE, 2), { op: "attachment.upload", sentCalls: 0 }),
    ).toBeNull();
  });
});

describe("A busy part is waited out, bounded by Orama's takeover window", () => {
  it("waits without spending an attempt, keeps the first answer's time, and sends once free", async () => {
    await tap();
    uploadScript.push(busy(2), busy(2));
    const flusher = startFlusher();
    const before = Date.now();
    await flusher.start();
    await settle(() => job()!.failed_reason === PART_BUSY_REASON);

    // MUTATION: counted as a failure — attempts 1 and the outbox curve's backoff.
    expect(job()).toMatchObject({ status: "PENDING", attempts: 0 });
    const next = Date.parse(job()!.next_attempt_at!);
    expect(next - before).toBeGreaterThanOrEqual(PART_BUSY_RECHECK_MS);
    expect(next - Date.now()).toBeLessThanOrEqual(PART_BUSY_RECHECK_MS);
    const first = mark()!;
    expect(first).toMatchObject({ file_id: FILE, part: 2 });

    // Asked again: still busy, the bound counts from the FIRST answer.
    due();
    flusher.kick();
    // Deferred again: `due()` cleared the time, the wait writes it back.
    await settle(() => uploads === 2 && job()!.next_attempt_at !== null);
    expect(job()!.failed_reason).toBe(PART_BUSY_REASON);
    expect(job()!.attempts).toBe(0);
    // MUTATION: the mark rewritten at every answer — the bound never arrives.
    expect(mark()).toEqual(first);

    // Free: the part lands, the job settles, and the spell is over.
    due();
    flusher.kick();
    await settle(() => job()!.status === "SYNCED");
    await flusher.stop();
    expect(uploads).toBe(3);
    // MUTATION: the mark left behind — a later busy answer is judged against an old spell.
    expect(mark()).toBeUndefined();
  });

  it("past the bound, the busy answer is an ordinary failure: an attempt is spent", async () => {
    await tap();
    // A restart after a long spell: the job kept the first answer's time.
    const since = Date.now() - PART_BUSY_BOUND_MS - 1_000;
    const payload = JSON.parse(job()!.payload) as Record<string, unknown>;
    f.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE op = 'attachment.upload'`)
      .run(JSON.stringify({ ...payload, part_busy: { file_id: FILE, part: 2, since } }));
    uploadScript.push(busy(2));
    const flusher = startFlusher();
    await flusher.start();
    await settle(() => job()!.attempts === 1);
    await flusher.stop();
    // MUTATION: no bound — the part is asked every 15 s for ever, attempts 0.
    expect(job()).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(job()!.failed_reason).not.toBe(PART_BUSY_REASON);
    expect(mark()!.since).toBe(since);
  });

  it("a busy answer for another part or file starts its own spell", async () => {
    await tap();
    const since = Date.now() - PART_BUSY_BOUND_MS - 1_000;
    const payload = JSON.parse(job()!.payload) as Record<string, unknown>;
    f.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE op = 'attachment.upload'`)
      .run(JSON.stringify({ ...payload, part_busy: { file_id: OTHER_FILE, part: 2, since } }));
    uploadScript.push(busy(5));
    const flusher = startFlusher();
    await flusher.start();
    await settle(() => job()!.failed_reason === PART_BUSY_REASON);
    await flusher.stop();
    expect(job()!.attempts).toBe(0);
    expect(mark()).toMatchObject({ file_id: FILE, part: 5 });
    expect(mark()!.since).toBeGreaterThan(since);
  });

  it("any other outcome ends the spell: the next busy answer is counted anew", async () => {
    await tap();
    const since = Date.now() - PART_BUSY_BOUND_MS - 1_000;
    const payload = JSON.parse(job()!.payload) as Record<string, unknown>;
    f.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE op = 'attachment.upload'`)
      .run(JSON.stringify({ ...payload, part_busy: { file_id: FILE, part: 2, since } }));
    uploadScript.push(async () => {
      throw Object.assign(new Error("storage said SERVICE_UNAVAILABLE"), {
        httpStatus: 503,
        code: "SERVICE_UNAVAILABLE",
      });
    });
    const flusher = startFlusher();
    await flusher.start();
    await settle(() => job()!.attempts === 1);
    await flusher.stop();
    // MUTATION: the mark kept across a 503 — a part a new dead request holds is never waited for.
    expect(mark()).toBeUndefined();
  });
});
