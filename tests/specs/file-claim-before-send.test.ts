/**
 * A sent file is claimed before the message that reveals it.
 *
 * A recipient learns a file's content id from the message. Claimed only after the
 * message, the content id could be named by someone else first (a public group's
 * message), and the uploader's claim was then refused `file_taken` for good. The
 * claim is now a STEP OF THE UPLOAD JOB — reserve → upload → record → claim → mint
 * caps → complete — and the message's send stays the job's child, so it cannot start
 * before every claim was answered yes.
 *
 * The first attempt (claims as outbox rows queued ahead of the send, the send
 * re-parented onto them) was withdrawn on a HIGH race: the flusher started the send
 * from the row it selected at the start of the pass. Here every start path claims
 * with `claimForStart` — a compare-and-set on the status and on the parent being
 * SYNCED that returns the row as it stands — and hands THAT on.
 *
 * Whatever ends a file message unsent releases what its job may have claimed, in the
 * transaction that ends it (`releaseUnsentFilesOf`); a job that may have a claim in
 * the air is told to end itself, and releases exactly what it logged.
 *
 * The REAL flusher, upload job, repositories and use cases over SQLite; the storage,
 * the claim and the deposits are faked at their ports, each call recorded in order.
 */
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { deleteMessage } from "@/core/use-cases/messages/deleteMessage";
import {
  failQueuedUpload,
  runQueuedUpload,
  type QueuedUploadDeps,
} from "@/core/use-cases/attachments/runQueuedUpload";
import { releaseUnsentFilesOf } from "@/core/use-cases/attachments/attachmentClaim";
import { ClaimRefusedError, refusalOfUpload } from "@/core/use-cases/attachments/queuedUploadJob";
import { drainConversationWipes } from "@/core/use-cases/conversations/wipeConversation";
import { armConversationWipe } from "@/data/repositories/conversationWipes";
import { dmContentPlanners } from "@/core/use-cases/dm/registrations";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { thumbnailClaimIdOf } from "@/data/crypto/v2/thumbnailClaim";
import { SEND_REFUSED } from "@/shared/sendFailure";
import { messageFailureNote } from "@/shared/errorMessages";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { claimRow, makeDeps, makeOutbox } from "../helpers/outbox";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const DM = "33333333-3333-4333-8333-333333333333";
const GROUP = "55555555-5555-4555-8555-555555555555";
const CID = "0123456789abcdef0123456789abcdef";
const THUMB_CID = "fedcba9876543210fedcba9876543210";
const THUMB_KEY = "cd".repeat(32);
/** The content ids as the attachment rows hold them once stored. */
const STORED = CID;
const STORED_THUMB = THUMB_CID;
const THUMB_CLAIM = thumbnailClaimIdOf(THUMB_KEY);
const NOW_MS = Date.parse("2026-10-28T10:00:05.000Z");

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3_000) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
/** Every port call, in order: reserve, upload, claim, mint, deposit. */
let calls: string[];
/** The claims' answers by claim id; absent = yes. */
let claimAnswers: Map<string, () => Promise<void>>;
let discarded: string[];

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  calls = [];
  claimAnswers = new Map();
  discarded = [];
  for (const [id, type, model] of [
    [DM, "DIRECT", "sender-keys"],
    [GROUP, "GROUP", "sender-keys"],
  ] as const) {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(id, type, ME, model);
  }
  for (const [conv, user] of [
    [DM, ME],
    [DM, PEER],
    [GROUP, ME],
  ]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`p-${conv}-${user}`, conv, user);
  }
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  jest.restoreAllMocks();
  await f.close();
});

const own = {
  async sealForSelf(text: string, linkPreview?: unknown, attachmentKeys?: unknown) {
    return `self:${Buffer.from(JSON.stringify({ text, linkPreview, attachmentKeys })).toString("base64")}`;
  },
  async openOwn(sealed: string) {
    return JSON.parse(Buffer.from(sealed.slice(5), "base64").toString());
  },
  async openAttachmentKey(sealed: string) {
    return sealed.replace("sealed-", "");
  },
};

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  reactionRepo: new MessageReactionRepository(f.db as never),
  pinRepo: new MessagePinRepository(f.db as never),
  outbox,
  attachmentRepo: new AttachmentRepository(f.db as never),
});

function tap(kind: "image" | "video", conversation: "dm" | "group" = "dm") {
  const video = kind === "video";
  return sendTextMessage(
    {
      conversationId: conversation === "dm" ? DM : GROUP,
      conversationType: conversation === "dm" ? "DIRECT" : "GROUP",
      ...(conversation === "dm" ? { recipientUserId: PEER } : {}),
      userId: ME,
      text: "",
      messageId: "m-1",
      sentAt: "2026-10-28T10:00:00.000Z",
      versionId: "a".repeat(32),
      contentType: video ? "VIDEO" : "IMAGE",
      attachments: [
        {
          attachment_type: video ? "VIDEO" : "IMAGE",
          attachment_id: "att-1",
          local_uri: video ? "file:///own/att-1.mp4" : "file:///own/att-1.jpg",
          has_thumbnail: video,
          encryption_key: "sealed-" + "ab".repeat(32),
          ...(video ? { thumbnail_encryption_key: "sealed-" + THUMB_KEY } : {}),
          file_size: 1000,
          file_hash: "hash",
          mime_type: video ? "video/mp4" : "image/jpeg",
          metadata: { width: 10, height: 20, filename: video ? "att-1.mp4" : "att-1.jpg" },
        },
      ],
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: own as never,
      groupCrypto: { sendVersionFor: async () => 4 } as never,
      ...repos(),
    },
  );
}

function uploadDeps(): QueuedUploadDeps {
  const r = repos();
  return {
    db: f.db,
    outbox: r.outbox,
    attachments: r.attachmentRepo,
    messageRepo: r.messageRepo,
    upload: async input => {
      calls.push(`upload:${input.attachmentId}`);
      return { fileId: CID, thumbnailFileId: input.hasThumbnail ? THUMB_CID : null };
    },
    sessionAccount: () => ME,
    reserve: async input => {
      calls.push(`reserve:${input.attachmentId}`);
    },
    claim: async request => {
      const id = request.payload.attachment_id as string;
      calls.push(`claim:${id}`);
      await claimAnswers.get(id)?.();
    },
    sealedBytesOf: plain => plain + 89,
    thumbnailObjectOf: async input => ({
      claimId: thumbnailClaimIdOf(await own.openAttachmentKey(input.sealedThumbnailKey)),
      sealedBytes: 7_400,
    }),
    caps: {
      mintCaps: async input => {
        calls.push(`mint:${input.fileId}`);
        return { caps: [`cap${input.fileId.slice(-6)}.mac`] };
      },
      openOwnCopy: sealed => own.openOwn(sealed),
      sealOwnCopy: body => own.sealForSelf(body.text, body.linkPreview, body.attachmentKeys),
    },
    discardSealed: async ids => {
      discarded.push(...ids);
    },
    deleteStoredFiles: async fileIds => {
      calls.push(...fileIds.map(id => `delete:${id}`));
    },
    rememberSentCopy: async () => {},
  };
}

const job = (op: string): OutboxRow | undefined =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = ? ORDER BY rowid DESC LIMIT 1`).get(op) as never;
const rowOf = (id: string) =>
  f.raw.prepare(`SELECT * FROM outbox WHERE outbox_id = ?`).get(id) as OutboxRow | undefined;
const releases = () =>
  (
    f.raw
      .prepare(
        `SELECT payload, parent_outbox_id FROM outbox WHERE op = 'attachment.release' ORDER BY rowid`,
      )
      .all() as Array<{ payload: string; parent_outbox_id: string | null }>
  ).map(r => ({ ...JSON.parse(r.payload), parent: r.parent_outbox_id }));
const messageOf = (id = "m-1") =>
  f.raw
    .prepare(
      `SELECT client_status AS s, client_failed_reason AS r FROM messages WHERE message_id = ?`,
    )
    .get(id) as { s: string; r: string | null } | undefined;
const logOf = (row: OutboxRow | undefined) =>
  row ? (JSON.parse(row.payload) as { claims_sent?: unknown; cancelled?: unknown }) : undefined;

const runJob = (row: OutboxRow, deps = uploadDeps(), signal = new AbortController().signal) =>
  runQueuedUpload({ row, signal, connected: () => true }, deps);

const takeBack = () =>
  deleteMessage(
    { messageId: "m-1", userId: ME, userRole: "MEMBER" },
    {
      db: f.db,
      messageRepo: repos().messageRepo,
      outbox,
      discardSealed: async ids => {
        discarded.push(...ids);
      },
    },
  );

type Deposit = {
  op: string;
  payload: Record<string, unknown>;
  jobStatus?: string;
  before: string[];
};

type UploadInput = Parameters<typeof runQueuedUpload>[0];

/**
 * The real flusher over the real outbox; the upload job runs for real, deposits are recorded.
 * `runner` stands between the flusher and the job (a gate, say).
 */
function startFlusher(
  opts: {
    deps?: QueuedUploadDeps;
    maxAttempts?: number;
    runner?: (input: UploadInput, deps: QueuedUploadDeps) => ReturnType<typeof runQueuedUpload>;
    /** The answer to each RPC the flusher sends; default `{}`. */
    invoke?: (op: string) => Promise<unknown>;
  } = {},
) {
  const deps = opts.deps ?? uploadDeps();
  const runner = opts.runner ?? runQueuedUpload;
  const deposits: Deposit[] = [];
  const sent: string[] = [];
  const base = makeDeps(makeOutbox([]), async () => ({})).deps;
  flusher = OutboxFlusher.create(
    {
      ...base,
      outbox,
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      rpc: {
        invoke: async (op: string) => {
          sent.push(op);
          return opts.invoke ? opts.invoke(op) : {};
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
      deliveries: {
        run: async (row: OutboxRow) => {
          const parent = row.parent_outbox_id ? rowOf(row.parent_outbox_id) : undefined;
          deposits.push({
            op: row.op,
            payload: JSON.parse(row.payload),
            jobStatus: parent?.status,
            before: [...calls],
          });
          calls.push(`deposit:${row.op}`);
          await outbox.markSynced(row.outbox_id);
        },
        stop: async () => {},
      },
      runQueuedUpload: (input: UploadInput) => runner(input, deps),
      failQueuedUpload: (input: Parameters<typeof failQueuedUpload>[0]) =>
        failQueuedUpload(input, deps),
    } as never,
    { maxAttempts: opts.maxAttempts ?? 8, kickDebounceMs: 1 },
  );
  return { started: flusher.start(), deposits, sent };
}

describe("claimForStart: the claim is the invariant, and it hands on the row as it stands", () => {
  it("two starters on one row: exactly one proceeds, with the payload written after the select", async () => {
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, { op: "call.start", idempotency_key: "k", payload: { v: "selected" } }),
    );
    const [selected] = await outbox.peekDue(10);
    await outbox.updatePayload(outbox_id, { v: "fresh" });
    const claims = await Promise.all([
      outbox.claimForStart(outbox_id),
      outbox.claimForStart(outbox_id),
    ]);
    const won = claims.flatMap(c => (c.kind === "claimed" ? [c.row] : []));
    // The loser is told the row is held by the other start, not that it is settled.
    expect(claims.filter(c => c.kind !== "claimed")).toEqual([
      { kind: "not-pending", status: "INFLIGHT" },
    ]);
    // MUTATION: `status = 'PENDING'` dropped from the claim — both starters send the row.
    expect(won).toHaveLength(1);
    expect(won[0].status).toBe("INFLIGHT");
    expect(won[0].last_attempt_at).not.toBeNull();
    // MUTATION: the claim returns the selected row — the starter works from a stale payload.
    expect(JSON.parse(won[0].payload)).toEqual({ v: "fresh" });
    expect(JSON.parse(selected.payload)).toEqual({ v: "selected" });
  });

  it("a row whose parent is not SYNCED is not claimed; once it is, it is", async () => {
    const parent = (
      await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, { op: "call.start", idempotency_key: "p", payload: {} }),
      )
    ).outbox_id;
    const child = (
      await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "call.end",
          idempotency_key: "c",
          payload: {},
          parent_outbox_id: parent,
        }),
      )
    ).outbox_id;
    // MUTATION: the parent clause dropped — a child starts while its parent is on its way.
    expect(await outbox.claimForStart(child)).toEqual({
      kind: "parent-unsettled",
      parent_status: "PENDING",
    });
    await outbox.markParked(parent, "out of attempts");
    expect(await outbox.claimForStart(child)).toEqual({
      kind: "parent-unsettled",
      parent_status: "FAILED",
    });
    await outbox.markSynced(parent);
    expect((await claimRow(outbox, child)).status).toBe("INFLIGHT");
  });
});

describe("a row revived for a door forgets its parent (adjacent)", () => {
  it("it is claimed again even after its parent was pruned", async () => {
    const parent = (
      await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, { op: "attachment.upload", idempotency_key: "m-9", payload: {} }),
      )
    ).outbox_id;
    const send = (
      await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "grp.send",
          idempotency_key: "m-9",
          payload: { message_id: "m-9" },
          parent_outbox_id: parent,
        }),
      )
    ).outbox_id;
    await outbox.markSynced(parent);
    await outbox.markSynced(send);
    // Seven days on: the parent went with the prune (its child was SYNCED), then a door arrived.
    f.raw.prepare(`DELETE FROM outbox WHERE outbox_id = ?`).run(parent);
    expect(await outbox.reviveSynced([send])).toBe(1);
    // MUTATION: the link kept — the revived row names a parent that is gone: never claimed, and
    // closed PARENT_MISSING; the late member never gets the message.
    expect(rowOf(send)?.parent_outbox_id).toBeNull();
    expect((await claimRow(outbox, send)).status).toBe("INFLIGHT");
  });
});

describe("the race the first attempt lost: the job completes between the select and the lane", () => {
  /** The job, started by the flusher, held at a gate: it runs beside the pass. */
  function gatedRunner() {
    let open!: () => void;
    const gate = new Promise<void>(r => (open = r));
    const state = { started: null as OutboxRow | null, done: null as Promise<unknown> | null };
    const runner = (input: UploadInput, deps: QueuedUploadDeps) => {
      state.started = input.row;
      const done = gate.then(() => runQueuedUpload(input, deps));
      state.done = done;
      return done;
    };
    return { runner, open, state };
  }

  it("the send starts only after the job is SYNCED, from the row that carries the caps", async () => {
    await tap("image");
    const upload = job("attachment.upload")!.outbox_id;
    const gated = gatedRunner();
    const realPeek = outbox.peekDue.bind(outbox);
    let raced = false;
    outbox.peekDue = async (limit: number) => {
      const batch = await realPeek(limit);
      if (!raced && gated.state.started && batch.some(r => r.op === "dm.send")) {
        raced = true;
        // The completion commits after the select returned the send, before its lane runs.
        gated.open();
        await until(() => rowOf(upload)?.status === "SYNCED");
      }
      return batch;
    };
    const run = startFlusher({ runner: gated.runner });
    await run.started;
    await until(() => run.deposits.length > 0);
    await sleep(30);
    expect(raced).toBe(true);
    expect(run.deposits).toHaveLength(1);
    const [deposit] = run.deposits;
    expect(deposit.jobStatus).toBe("SYNCED");
    expect(deposit.before).toEqual([
      "reserve:att-1",
      "upload:att-1",
      "claim:att-1",
      `mint:${STORED}`,
    ]);
    // MUTATION: the batch's row handed to the scheduler — it seals from a payload with no caps,
    // and the recipient can never download the file.
    const body = await own.openOwn(deposit.payload.self_sealed as string);
    expect(body.attachmentKeys["att-1"].caps).toEqual([`cap${STORED.slice(-6)}.mac`]);
  });

  it("a send judged ready from a read that thought its job landed is not started", async () => {
    await tap("image");
    const upload = job("attachment.upload")!.outbox_id;
    const gated = gatedRunner();
    const realFind = outbox.findById.bind(outbox);
    // A reader that judged the job landed while it runs (a lagging read, a judgement from before).
    outbox.findById = async (id: string) => {
      const row = await realFind(id);
      return row && id === upload ? { ...row, status: "SYNCED" as const } : row;
    };
    const run = startFlusher({ runner: gated.runner });
    await run.started;
    await until(() => gated.state.started !== null);
    // The lane reaches the send's claim after the upload has started, and says the refusal
    // there: wait for that line, then give a send that wrongly went a beat to show.
    await until(() =>
      (logger.info as jest.Mock).mock.calls.some(c => c[0] === "outbox.claim_parent_unsettled"),
    );
    await sleep(60);
    // MUTATION: `claimForStart` without the parent clause — the send is deposited while its file
    // is unclaimed: the original failure itself.
    expect(run.deposits).toEqual([]);
    expect(calls).toEqual([]);
    expect(job("dm.send")!.status).toBe("PENDING");
    // Said as what it is — the parent not SYNCED at the claim — never as a settled row.
    expect(logger.info).toHaveBeenCalledWith(
      "outbox.claim_parent_unsettled",
      expect.objectContaining({ op: "dm.send", parent_status: "INFLIGHT", lane: "wall" }),
    );
    outbox.findById = realFind;
    gated.open();
    await until(() => run.deposits.length === 1);
    expect(run.deposits[0].before).toContain("claim:att-1");
    expect(run.deposits[0].jobStatus).toBe("SYNCED");
  });
});

describe("the order: reserve → upload → claim → mint, and only then a deposit", () => {
  it("a DM's video: the file's claim, then its thumbnail's, before the message", async () => {
    await tap("video");
    const run = startFlusher();
    await run.started;
    await until(() => run.deposits.length === 1);
    // MUTATION: the claims after the completion (as rows, or not at all) — the deposit comes
    // before `claim:*`, and the message reveals content ids nothing holds.
    expect(calls).toEqual([
      "reserve:att-1",
      `reserve:${THUMB_CLAIM}`,
      "upload:att-1",
      "claim:att-1",
      `claim:${THUMB_CLAIM}`,
      `mint:${STORED}`,
      `mint:${STORED_THUMB}`,
      "deposit:dm.send",
    ]);
    // No claim row: the claim is the job's step.
    expect(job("attachment.claim")).toBeUndefined();
    // The log names both claims; the job settled with it.
    expect(logOf(job("attachment.upload"))?.claims_sent).toEqual([
      { claim_id: "att-1", file_id: STORED },
      { claim_id: THUMB_CLAIM, file_id: STORED_THUMB },
    ]);
  });

  it("a private group's image: claimed before its grp.send", async () => {
    await tap("image", "group");
    const run = startFlusher();
    await run.started;
    await until(() => run.deposits.length === 1);
    // MUTATION: `grp.send` not treated as a claimed send — no claim, and its members learn a
    // content id nothing holds.
    expect(calls).toEqual([
      "reserve:att-1",
      "upload:att-1",
      "claim:att-1",
      `mint:${STORED}`,
      "deposit:grp.send",
    ]);
  });
});

describe("a claim refused for good fails the message by name and releases what landed", () => {
  it("file_taken on the thumbnail: FAILED with UPL-013, the file's claim released, no deposit", async () => {
    await tap("video");
    claimAnswers.set(THUMB_CLAIM, async () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "taken",
        retryable: false,
        details: { reason: "file_taken" },
      });
    });
    const run = startFlusher();
    await run.started;
    const upload = job("attachment.upload")!.outbox_id;
    await until(() => rowOf(upload)?.status === "FAILED" && job("dm.send")?.status === "FAILED");
    expect(messageOf()).toEqual({ s: "FAILED", r: SEND_REFUSED.attachmentNotClaimed });
    expect(messageFailureNote(SEND_REFUSED.attachmentNotClaimed)).toMatch(/UPL-013/);
    // MUTATION: the log not narrowed to what landed — the refused thumbnail is named too.
    // MUTATION: no release in `failQueuedUpload` — the file stays claimed for the tier's retention.
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
    expect(logOf(rowOf(upload))?.claims_sent).toEqual([]);
    expect(rowOf(upload)).toMatchObject({ terminal: 1 });
    expect(discarded).toContain("att-1");
    expect(run.deposits).toEqual([]);
    expect(job("dm.send")!.failed_reason).toMatch(/^PARENT_FAILED/);
    // The release is a row of its own, sent in the account's lane beside the send's close: wait
    // for it, then give anything else that wrongly went a beat to show.
    await until(() => run.sent.includes("attachment.release"));
    await sleep(30);
    // The release goes; nothing else does.
    expect(run.sent).toEqual(["attachment.release"]);
  });

  it("the stored files the job created are deleted before the refusal is reported", async () => {
    await tap("video");
    claimAnswers.set(THUMB_CLAIM, async () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "taken",
        retryable: false,
        details: { reason: "file_taken" },
      });
    });
    const base = uploadDeps();
    const session = (file_id: string) => ({ file_id, part_size: 8 * 1024 * 1024, size: 1089 });
    const run = startFlusher({
      deps: {
        ...base,
        upload: async input => {
          await input.onSession("file", session(CID));
          await input.onSession("thumbnail", session(THUMB_CID));
          return base.upload(input);
        },
      },
    });
    await run.started;
    await until(() => messageOf()?.s === "FAILED");
    // MUTATION: no delete on a refusal — the refused thumbnail's file is claimed by nobody and
    // kept until deleted, and the file's own is left to a release that may never be sent.
    expect(calls.filter(c => c.startsWith("delete:"))).toEqual([
      `delete:${CID}`,
      `delete:${THUMB_CID}`,
    ]);
    expect(messageOf()).toEqual({ s: "FAILED", r: SEND_REFUSED.attachmentNotClaimed });
    expect(run.deposits).toEqual([]);
  });

  it("reservation_expired on the only claim: FAILED by name, nothing to release", async () => {
    await tap("image");
    claimAnswers.set("att-1", async () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "expired",
        retryable: false,
        details: { reason: "reservation_expired" },
      });
    });
    const run = startFlusher();
    await run.started;
    await until(() => messageOf()?.s === "FAILED");
    expect(messageOf()).toEqual({ s: "FAILED", r: SEND_REFUSED.attachmentNotClaimed });
    expect(releases()).toEqual([]);
    expect(run.deposits).toEqual([]);
  });

  it("failQueuedUpload releases in the transaction that fails the message, before the send is closed", async () => {
    await tap("video");
    const running = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    claimAnswers.set(THUMB_CLAIM, async () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "taken",
        retryable: false,
        details: { reason: "file_taken" },
      });
    });
    const err = await runJob(running).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaimRefusedError);
    const reason = refusalOfUpload(err)!;
    expect(reason).toBe(SEND_REFUSED.attachmentNotClaimed);
    await failQueuedUpload({ row: running, reason }, uploadDeps());
    // MUTATION: no release here — only the send's later close would name the landed claim, and a
    // send removed meanwhile (a take-back of the failed message) never closes.
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
    expect(messageOf()).toEqual({ s: "FAILED", r: SEND_REFUSED.attachmentNotClaimed });
    expect(job("dm.send")!.status).toBe("PENDING");
  });

  it("a claim refused for the SESSION is a wait, never a refusal of the message", async () => {
    await tap("image");
    let unbound = true;
    claimAnswers.set("att-1", async () => {
      if (unbound)
        throw new RpcError({ code: "DEVICE_UNBOUND", message: "unbound", retryable: false });
    });
    const run = startFlusher();
    await run.started;
    const upload = job("attachment.upload")!.outbox_id;
    await until(() => rowOf(upload)?.failed_reason === "DEVICE_UNBOUND");
    // MUTATION: every non-retryable claim answer taken as final — the message FAILED with
    // UPL-013, its stored file released, where the send would have waited for the binding.
    expect(rowOf(upload)).toMatchObject({ status: "PENDING", attempts: 0, terminal: 0 });
    expect(messageOf()?.s).not.toBe("FAILED");
    expect(logOf(rowOf(upload))?.claims_sent).toEqual([{ claim_id: "att-1", file_id: STORED }]);
    expect(releases()).toEqual([]);
    unbound = false;
    f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(upload);
    flusher!.kick();
    await until(() => run.deposits.length === 1);
    expect(run.deposits).toHaveLength(1);
  });

  it("a non-retryable answer that names neither the file nor a wait is retried, never refused", async () => {
    await tap("image");
    claimAnswers.set("att-1", async () => {
      throw new RpcError({ code: "AUTH_FORBIDDEN", message: "no", retryable: false });
    });
    const run = startFlusher();
    await run.started;
    const upload = job("attachment.upload")!.outbox_id;
    await until(() => rowOf(upload)?.attempts === 1);
    // MUTATION: the flusher's own non-retryable branch for an upload row — the job refused for
    // good with nothing failed or released, its send closed PARENT_FAILED behind it.
    expect(rowOf(upload)).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(job("dm.send")!.status).toBe("PENDING");
    expect(messageOf()?.s).not.toBe("FAILED");
    expect(logOf(rowOf(upload))?.claims_sent).toEqual([{ claim_id: "att-1", file_id: STORED }]);
    expect(run.deposits).toEqual([]);
  });

  it("an answer that may change is retried with the log kept, and the message goes after it", async () => {
    await tap("image");
    let first = true;
    claimAnswers.set("att-1", async () => {
      if (first) {
        first = false;
        throw new RpcError({ code: "SERVER_ERROR", message: "busy", retryable: true });
      }
    });
    const run = startFlusher();
    await run.started;
    const upload = job("attachment.upload")!.outbox_id;
    await until(() => rowOf(upload)?.attempts === 1);
    expect(logOf(rowOf(upload))?.claims_sent).toEqual([{ claim_id: "att-1", file_id: STORED }]);
    expect(run.deposits).toEqual([]);
    f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(upload);
    flusher!.kick();
    await until(() => run.deposits.length === 1);
    expect(calls.filter(c => c === "claim:att-1")).toHaveLength(2);
    expect(releases()).toEqual([]);
  });
});

describe("a take-back in each state of the job", () => {
  it("never run: the job and its send go, nothing was claimed, nothing is released", async () => {
    await tap("image");
    await takeBack();
    expect(job("attachment.upload")).toBeUndefined();
    expect(job("dm.send")).toBeUndefined();
    expect(releases()).toEqual([]);
    expect(discarded).toEqual(["att-1"]);
    expect(calls).toEqual([]);
  });

  it("in flight with its claim in the air: the job is kept, ends itself, and releases that claim", async () => {
    await tap("image");
    const running = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    let keptDuringClaim: unknown;
    claimAnswers.set("att-1", async () => {
      // The take-back lands while the claim is on its way.
      await takeBack();
      keptDuringClaim = logOf(job("attachment.upload"));
    });
    // MUTATION: the cancel not read by the completion — the job completes, and the send goes.
    expect(await runJob(running)).toBe("moot");
    // MUTATION: the take-back removes a job that ran — its log goes with it and the claim stays.
    expect(keptDuringClaim).toMatchObject({
      cancelled: true,
      claims_sent: [{ claim_id: "att-1" }],
    });
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
    expect(job("attachment.upload")).toBeUndefined();
    expect(job("dm.send")).toBeUndefined();
    expect(messageOf()).toBeUndefined();
    expect(discarded).toContain("att-1");
  });

  it("told to end itself by the rule with its message and send still there: it never completes", async () => {
    await tap("image");
    const running = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    claimAnswers.set("att-1", async () => {
      // Whatever ended the message (the rule's caller says it ends unsent), while the claim flies.
      const outcome = await f.db.runInTransaction(tx =>
        releaseUnsentFilesOf({ messageId: "m-1" }, tx, outbox),
      );
      expect(outcome).toEqual({ job: "cancelled" });
    });
    // MUTATION: the completion does not read the cancel — the job settles SYNCED and the send,
    // still queued, leaves with the files of a message that was ended.
    expect(await runJob(running)).toBe("moot");
    expect(job("dm.send")).toBeUndefined();
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
  });

  it("killed while told to end itself, revived at boot: the same end", async () => {
    await tap("image");
    const running = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    const deps = uploadDeps();
    const stop = new AbortController();
    // The claim landed; the process dies at the mint (stopped: the row stays INFLIGHT).
    deps.caps.mintCaps = async () => {
      stop.abort();
      throw new Error("killed");
    };
    await expect(runJob(running, deps, stop.signal)).rejects.toThrow();
    expect(job("attachment.upload")!.status).toBe("INFLIGHT");
    await takeBack();
    expect(logOf(job("attachment.upload"))).toMatchObject({ cancelled: true });
    await outbox.rehydrateInflightOnBoot();
    const revived = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    expect(await runJob(revived)).toBe("moot");
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
    expect(job("attachment.upload")).toBeUndefined();
  });

  it("parked, then revived with its attempts reset to 0: still released (the test is last_attempt_at)", async () => {
    await tap("image");
    const running = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    const deps = uploadDeps();
    deps.caps.mintCaps = async () => {
      throw new Error("storage gateway unreachable");
    };
    await expect(runJob(running, deps)).rejects.toThrow("unreachable");
    await outbox.markParked(running.outbox_id, "out of attempts");
    await outbox.rehydrateInflightOnBoot();
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", attempts: 0 });
    await takeBack();
    // MUTATION: "never sent" judged by `attempts = 0` — the job is removed, its claim never released.
    expect(logOf(job("attachment.upload"))).toMatchObject({ cancelled: true });
    const revived = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    expect(await runJob(revived)).toBe("moot");
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
  });

  it("settled and unsent: the job ends itself, deletes what it stored and releases both claims", async () => {
    await tap("video");
    const deps = uploadDeps();
    deps.upload = async input => {
      calls.push(`upload:${input.attachmentId}`);
      await input.onSession("file", { file_id: CID, part_size: 8 * 1024 * 1024, size: 1089 });
      await input.onSession("thumbnail", {
        file_id: THUMB_CID,
        part_size: 8 * 1024 * 1024,
        size: 7_400,
      });
      return { fileId: CID, thumbnailFileId: THUMB_CID };
    };
    expect(await runJob(job("attachment.upload")!, deps)).toBe("uploaded");
    expect(job("attachment.upload")!.status).toBe("SYNCED");
    await takeBack();
    expect(job("dm.send")).toBeUndefined();
    // MUTATION: the settled job left SYNCED — nothing ever runs it again, and the files it
    // stored are kept until deleted.
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING", synced_at: null });
    expect(logOf(job("attachment.upload"))).toMatchObject({ cancelled: true });
    expect(await runJob(job("attachment.upload")!)).toBe("moot");
    expect(calls.filter(c => c.startsWith("delete:"))).toEqual([
      `delete:${CID}`,
      `delete:${THUMB_CID}`,
    ]);
    // MUTATION: the take-back of a settled job releases nothing — both stay claimed for months.
    expect(releases()).toEqual([{ attachment_ids: ["att-1", THUMB_CLAIM], parent: null }]);
    expect(job("attachment.upload")).toBeUndefined();
  });
});

describe("a send refused for good, then deleted", () => {
  it("the delete chains nothing under the refused send", async () => {
    await tap("image");
    expect(await runJob(job("attachment.upload")!)).toBe("uploaded");
    const planners = new Map(
      dmContentPlanners({
        messageRepo: repos().messageRepo,
        reactionRepo: repos().reactionRepo,
        pinRepo: repos().pinRepo,
        outbox,
        directCrypto: own as never,
        now: () => NOW_MS,
      }),
    );
    await f.db.runInTransaction(tx => planners.get("dm.send" as never)!.plan(job("dm.send")!, tx));
    // Refused by every peer (DepositScheduler.refuseRow, which released the files: its own spec).
    await outbox.markFailed(job("dm.send")!.outbox_id, "deposits refused");
    f.raw.prepare(`UPDATE messages SET client_status = 'FAILED'`).run();
    await takeBack();
    // MUTATION: `pendingCreateJobOf` returns the refused row — the delete is closed PARENT_FAILED
    // and never takes the copies this account's own devices hold.
    expect(job("dm.delete")!.parent_outbox_id).toBeNull();
  });
});

describe("a parked job draws its message PARKED", () => {
  it("PARKED with Send now, then PENDING again", async () => {
    await tap("image");
    const deps = uploadDeps();
    deps.upload = async () => {
      throw new Error("storage gateway unreachable");
    };
    const run = startFlusher({ deps, maxAttempts: 1 });
    await run.started;
    await until(() => messageOf()?.s === "PARKED");
    // MUTATION: `messageIdsWaitingOn` reads `message.create` only — a DM's photo keeps a clock
    // until the next boot, with no "Send now".
    expect(messageOf()).toEqual({ s: "PARKED", r: null });
    await flusher!.stop();
    flusher = null;
    await outbox.sendParkedNow();
    expect(messageOf()?.s).toBe("PENDING");
  });
});

describe("a conversation erased while its job is in flight", () => {
  it("the job is kept, ends itself and releases what it claimed", async () => {
    await tap("image");
    const running = await claimRow(outbox, job("attachment.upload")!.outbox_id);
    const deps = uploadDeps();
    const stop = new AbortController();
    deps.caps.mintCaps = async () => {
      stop.abort();
      throw new Error("stopped");
    };
    await expect(runJob(running, deps, stop.signal)).rejects.toThrow();
    await f.db.runInTransaction(tx =>
      armConversationWipe(tx, {
        conversationId: DM,
        userId: ME,
        reason: "deleted",
        markSelfLeft: true,
      }),
    );
    const empty = { paths: [], cacheKeys: [] };
    const result = await drainConversationWipes({
      db: f.db,
      outbox,
      filesOf: () => ({ blob: empty, message: empty, refused: 0 }),
      mediaAccount: () => ME,
      removeFile: async () => undefined,
      forgetCacheKeys: async () => undefined,
      unsubscribe: () => undefined,
      forgetFromMemory: () => undefined,
      dismissNotifications: async () => undefined,
    } as never);
    expect(result.wiped).toBe(1);
    expect(job("dm.send")).toBeUndefined();
    // MUTATION: the erase deletes the job with the conversation's rows — its log goes, the claim stays.
    expect(logOf(job("attachment.upload"))).toMatchObject({ cancelled: true });
    const current = (await outbox.findById(running.outbox_id))!;
    expect(await runJob(current)).toBe("moot");
    expect(releases()).toEqual([{ attachment_ids: ["att-1"], parent: null }]);
    expect(job("attachment.upload")).toBeUndefined();
  });
});

describe("a release waiting for its parent is passed over", () => {
  it("it does not hold the account's later writes behind it", async () => {
    const enqueue = (op: string, key: string, parent?: string) =>
      f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op,
          idempotency_key: key,
          payload: op === "attachment.release" ? { attachment_ids: ["att-1"] } : {},
          parent_outbox_id: parent,
        }),
      );
    // A delete of the account's lane that keeps failing, its release behind it, a later write.
    const parent = (await enqueue("call.start", "p")).outbox_id;
    await enqueue("attachment.release", "r", parent);
    const later = (await enqueue("call.end", "later")).outbox_id;
    const run = startFlusher({
      invoke: async op => {
        if (op === "call.start") {
          throw new RpcError({ code: "SERVER_ERROR", message: "busy", retryable: true });
        }
        return {};
      },
    });
    await run.started;
    await until(() => rowOf(later)?.status === "SYNCED");
    // MUTATION: `attachment.release` not on the pass-over list — the lane stops at the release,
    // and every later write of the account waits for the delete.
    expect(rowOf(later)?.status).toBe("SYNCED");
    expect(run.sent).not.toContain("attachment.release");
  });
});
