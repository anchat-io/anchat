/**
 * A message is written at the tap and sealed when the outbox sends it — on real SQLite, through the production use case, seal and flusher.
 *
 * The bug (device): a new contact's first message was sealed BEFORE it
 * was written, in the tap's own call. Sealing for a peer this device had not
 * met fetched their roster, the socket dropped, `roster.chain` lost its answer
 * and the message — no row, no outbox job — stayed a red bubble the user had to
 * retype. The crypto is faked at its port (DirectMessageCrypto,
 * GroupMessageCrypto) with scripted failures; what is real is everything that
 * decides whether the message survives: the transaction, the outbox row, the
 * flusher, the seal and its commit.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
import { openHistoryVault } from "../helpers/historyVault";
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import {
  SealUnreadableError,
  readQueuedEdit,
  readQueuedSend,
  refusalOf,
  sealQueuedSend,
} from "@/core/use-cases/messages/queuedSend";
import { uploadMetaOp } from "@/core/use-cases/attachments/uploadMeta";
import { OwnCopyUnreadableError } from "@/infrastructure/crypto/DirectMessageCrypto";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { sealMessageContent } from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { encodeMessageBody } from "@/data/crypto/v2/messageBody";
import { editMessage } from "@/core/use-cases/messages/editMessage";
import { deleteMessage, deleteMessages } from "@/core/use-cases/messages/deleteMessage";
import { pinMessage, unpinMessage } from "@/core/use-cases/messages/pins";
import { toggleReaction } from "@/core/use-cases/messages/reactions";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";
import {
  DirectMessageCryptoError,
  NoDeviceSealedError,
  PeerRosterBehindError,
  PeerRosterNotPublishedError,
  PeerRosterNotYetError,
  PeerRosterUnverifiableError,
  RecipientInactiveError,
} from "@/infrastructure/crypto/directTargets";
import { DeviceRemovedError } from "@/infrastructure/crypto/deviceRemoved";
import { GroupStateUnsendableError } from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  ARCHIVE_KEY_AWAITED_REASON,
  ArchiveKeyAwaitedError,
} from "@/core/use-cases/archive/sendArchiveMessage";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { messageFailureNote } from "@/shared/errorMessages";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const PEER = "peer";
const DM = "dm-1";
const GROUP = "group-1";
const SENT_AT = "2026-10-28T10:00:00.000Z";
const NEVER_RETRY_MS = 3_600_000;

let f: LocalDbFixture;
// Calls sent from the device so far: what the flusher reads around a row's attempt.
const wire = { calls: 0 };

beforeAll(() => {
  // The real seal of a message body (the adapter case below) draws a nonce.
  runRngHealthCheck();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  wire.calls = 0;
  f = await makeLocalDb();
  for (const [id, type] of [
    [DM, "DIRECT"],
    [GROUP, "GROUP"],
  ]) {
    f.raw
      .prepare(
        // The server path of a group's send is a PUBLIC group's (archive): a private group's is a
        // `grp.send` deposit (`group-taps-private.test.ts`).
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(id, type, ME, type === "GROUP" ? "archive" : "sender-keys");
  }
  // Stands for the ratchet state a seal advances: written only by a commit.
  f.raw.exec(`CREATE TABLE session_marks (n INTEGER)`);
});
afterEach(async () => {
  await f.close();
});

// ── The crypto ports, scripted ──────────────────────────────────────────────

type FanOutStep = () => Promise<unknown> | unknown;

/**
 * The ports a send reaches: the own copy (the direct port's `sealForSelf` /
 * `openOwn`, in any conversation) and the group's chain, scripted step by step
 * (the last step repeats; a step that returns a result is the seal's result).
 * `commit` is what the seal's commit writes: replaceable, to lose a race in it.
 */
function sendPorts(steps: FanOutStep[] = []) {
  const calls = { encrypt: [] as Array<Record<string, unknown>>, commits: 0 };
  let n = 0;
  const own = {
    async sealForSelf(text: string, preview?: unknown, keys?: unknown) {
      // Opaque, like the real seal: the plaintext is not readable in the string.
      const body = JSON.stringify({ text, linkPreview: preview, attachmentKeys: keys });
      return `self:${Buffer.from(body).toString("base64")}`;
    },
    async openOwn(sealed: string) {
      return JSON.parse(Buffer.from(sealed.slice("self:".length), "base64").toString());
    },
    async openAttachmentKey(sealed: string) {
      return `raw-${sealed}`;
    },
  };
  const ports = {
    port: own,
    calls,
    commit: async (tx: { execute: (sql: string) => Promise<unknown> }) => {
      calls.commits += 1;
      await tx.execute(`INSERT INTO session_marks (n) VALUES (1)`);
      return async () => {};
    },
    group: null as unknown as ReturnType<typeof groupPort>,
  };
  ports.group = {
    calls,
    port: {
      async sendVersionFor() {
        return GROUP_V2_ENCRYPTION_VERSION;
      },
      async encrypt(input: Record<string, unknown>) {
        calls.encrypt.push(input);
        const step = steps[Math.min(n++, steps.length - 1)];
        if (step) {
          const out = await step();
          if (out) return out;
        }
        return {
          payload: `group-cipher-${calls.encrypt.length}`,
          encryptionVersion: GROUP_V2_ENCRYPTION_VERSION,
          localContent: "unused",
          archiveKeyMinted: null,
          distribution: null,
          commit: (tx: { execute: (sql: string) => Promise<unknown> }) => ports.commit(tx),
        };
      },
    },
  } as unknown as ReturnType<typeof groupPort>;
  return ports;
}

/** A minted archive key, as the crypto hands it back: owed to these members. */
const MINTED = { keyId: "minted-key-1", memberUserIds: [ME, PEER, "carol"] };

function groupPort(opts: {
  steps?: FanOutStep[];
  version?: number;
  archiveKeyMinted?: typeof MINTED;
}) {
  const calls = { encrypt: [] as Array<Record<string, unknown>>, commits: 0 };
  let n = 0;
  const port = {
    async sendVersionFor() {
      return opts.version ?? GROUP_V2_ENCRYPTION_VERSION;
    },
    async encrypt(input: Record<string, unknown>) {
      calls.encrypt.push(input);
      const step = (opts.steps ?? [])[n++];
      if (step) await step();
      return {
        payload: `group-cipher-${calls.encrypt.length}`,
        encryptionVersion: opts.version ?? GROUP_V2_ENCRYPTION_VERSION,
        localContent: "unused",
        archiveKeyMinted: opts.archiveKeyMinted ?? null,
        distribution: null,
        commit: async (tx: { execute: (sql: string) => Promise<unknown> }) => {
          calls.commits += 1;
          await tx.execute(`INSERT INTO session_marks (n) VALUES (1)`);
          return async () => {};
        },
      };
    },
  };
  return { port, calls };
}

const notConnected = () => {
  throw new RpcError({
    code: "NOT_CONNECTED",
    message: "RPC 'roster.chain' lost its answer — the socket it was sent on closed",
    retryable: true,
    details: { answerLost: true },
  });
};

// ── The use case and the flusher, real ──────────────────────────────────────

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
});

function tap(
  direct: ReturnType<typeof sendPorts>,
  group: ReturnType<typeof groupPort> | null,
  over: Record<string, unknown> = {},
) {
  return sendTextMessage(
    {
      conversationId: GROUP,
      conversationType: "GROUP",
      userId: ME,
      text: "hello pix2",
      messageId: "m-1",
      sentAt: SENT_AT,
      versionId: "a".repeat(32),
      ...over,
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: direct.port as never,
      groupCrypto: (group ?? direct.group).port as never,
      ...repos(),
    },
  );
}

function startFlusher(
  direct: ReturnType<typeof sendPorts>,
  group: ReturnType<typeof groupPort> | null,
  maxAttempts = 8,
) {
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const script: Array<() => unknown> = [];
  const invoke = async (op: string, payload: Record<string, unknown>) => {
    sent.push({ op, payload: { ...payload } });
    const step = script.shift();
    if (step) return step();
    return { server_seq: 5, created_seq: 5, server_timestamp: 1 };
  };
  const { deps } = makeDeps(makeOutbox([]), invoke as never);
  const r = repos();
  const live = {
    ...deps,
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
        directCrypto: direct.port as never,
        groupCrypto: (group ?? direct.group).port as never,
        addressedDevices: new MessageAddressedDeviceRepository(f.db as never),
      }),
  };
  // A retry is scheduled an hour out: a test that wants the network "back"
  // says so (`networkBack`), and none runs on its own.
  const flusher = OutboxFlusher.create(live as never, {
    backoffMs: [NEVER_RETRY_MS],
    kickDebounceMs: 1,
    maxAttempts,
  });
  return { flusher, sent, script };
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 4000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};

const outboxRow = (op = "message.create") =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = ?`).get(op) as
    | {
        outbox_id: string;
        status: string;
        attempts: number;
        terminal: number;
        payload: string;
        failed_reason: string | null;
        next_attempt_at: string | null;
      }
    | undefined;
const messageRow = (id = "m-1") =>
  f.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(id) as
    | {
        client_status: string;
        client_failed_reason: string | null;
        encrypted_content: string;
        encryption_version: number;
      }
    | undefined;
const marks = () =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM session_marks`).get() as { n: number }).n;
const networkBack = () => f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL`).run();
// A take-back with no sealed files to remove.
const noFiles = async () => {};

/**
 * The state a message with an attachment is in once its upload has landed: the upload job settled and pruned, the create — unsealed, still to
 * be sent — no longer waiting for it. The cases below are about the create and
 * what hangs off it; the upload itself is outbox-attachment-upload.test.ts.
 */
function uploadLanded(): void {
  f.raw.exec(`DELETE FROM outbox WHERE op = 'attachment.upload'`);
  f.raw.exec(`UPDATE outbox SET parent_outbox_id = NULL WHERE op = 'message.create'`);
}

/**
 * The registration of an uploaded attachment, queued behind the message's create
 * the way the upload's completion queues it: the state a message is
 * in once its file is stored and before it is sent.
 */
async function queueRegistration(): Promise<void> {
  const r = repos();
  const create = outboxRow()!;
  await f.db.runInTransaction(async tx => {
    await r.outbox.enqueue(
      tx,
      uploadMetaOp({
        attachmentId: "att-1",
        messageId: "m-1",
        conversationId: GROUP,
        attachmentType: "IMAGE",
        fileId: "0123456789abcdef0123456789abcdef",
        sealedBytes: 1089,
        parentOutboxId: create.outbox_id,
      }),
    );
  });
}

// ── The tap ─────────────────────────────────────────────────────────────────

describe("the tap persists the message and touches no network", () => {
  it("writes a PENDING row and an unsealed outbox job without a single fan-out", async () => {
    const direct = sendPorts();
    await tap(direct, null);

    // MUTATION: the fan-out put back before the local write.
    expect(direct.calls.encrypt).toHaveLength(0);
    expect(messageRow()).toMatchObject({
      client_status: "PENDING",
      encryption_version: GROUP_V2_ENCRYPTION_VERSION,
    });
    // The row keeps the copy sealed under this device's own key, as ever.
    expect(messageRow()!.encrypted_content).toMatch(/^self:/);
    const job = outboxRow()!;
    expect(job.status).toBe("PENDING");
    const queued = readQueuedSend(JSON.parse(job.payload))!;
    expect(queued.seal).toMatchObject({
      kind: "group",
      recipient_user_id: null,
      sent_at: SENT_AT,
    });
    // No ciphertext yet: the server is sent only what the seal makes.
    expect(JSON.parse(job.payload).encrypted_content).toBeUndefined();
  });

  it("keeps the plaintext out of the outbox: only the body sealed under this device's key is queued", async () => {
    await tap(sendPorts(), null);
    // The outbox table is not encrypted: the text must not sit in it.
    // What it holds of the body is exactly the copy the message row keeps.
    expect(outboxRow()!.payload).not.toContain("hello pix2");
    expect(JSON.parse(outboxRow()!.payload).seal.self_sealed).toBe(messageRow()!.encrypted_content);
  });

  it("writes message, receipt, conversation bump and job in one transaction", async () => {
    // A second message with the same id breaks the unique key mid-transaction:
    // nothing of it may remain.
    const direct = sendPorts();
    await tap(direct, null);
    await expect(tap(direct, null)).rejects.toThrow();
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual({ n: 1 });
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM message_receipts`).get()).toEqual({ n: 1 });
  });

  it("stamps a group message from what the group's crypto says, before anything is sealed", async () => {
    const group = groupPort({ version: 7 });
    await tap(sendPorts(), group, { conversationId: GROUP });
    expect(messageRow()!.encryption_version).toBe(7);
    expect(group.calls.encrypt).toHaveLength(0);
    expect(readQueuedSend(JSON.parse(outboxRow()!.payload))!.seal.kind).toBe("group");
  });

  it("writes an attachment row in the message's own transaction and queues no file key", async () => {
    await tap(sendPorts(), null, {
      attachments: [
        {
          attachment_id: "att-1",
          attachment_type: "IMAGE",
          encryption_key: "sealed-file-key",
          mime_type: "image/jpeg",
          local_uri: "file:///own-copy.jpg",
          metadata: { filename: "photo.jpg" },
        },
      ],
    });
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM message_attachments`).get()).toEqual({ n: 1 });
    // The raw key travels inside the self-sealed body only.
    expect(outboxRow()!.payload).not.toContain("raw-sealed-file-key");
    const body = await sendPorts().port.openOwn(JSON.parse(outboxRow()!.payload).seal.self_sealed);
    // The file's name rides with its key, in the sealed body...
    expect(body.attachmentKeys).toEqual({
      "att-1": { key: "raw-sealed-file-key", name: "photo.jpg" },
    });
    // ...and in no plaintext the server stores.
    expect(JSON.parse(outboxRow()!.payload).metadata ?? "").not.toContain("photo.jpg");
  });

  it("links an attachment's registration to its message, so it cannot reach the server first", async () => {
    await tap(sendPorts(), null);
    await queueRegistration();
    // MUTATION: the parent link dropped — a message backing off while its
    // attachment is due sends the attachment into "parent message not found".
    expect(outboxRow("attachment.upload-meta")).toBeDefined();
    expect(
      (
        f.raw
          .prepare(`SELECT parent_outbox_id FROM outbox WHERE op = 'attachment.upload-meta'`)
          .get() as {
          parent_outbox_id: string;
        }
      ).parent_outbox_id,
    ).toBe(outboxRow()!.outbox_id);
  });
});

// ── A transient failure never fails the message ─────────────────────────────

describe("a dropped socket while sealing leaves the message PENDING", () => {
  it("keeps the row and the job, then sends exactly one fan-out when the network is back", async () => {
    // The device case: a brand-new contact, roster.chain lost its answer.
    const direct = sendPorts([notConnected, () => null]);
    await tap(direct, null);
    const { flusher, sent } = startFlusher(direct, null);

    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);

    // Never FAILED, never sent, nothing advanced.
    // MUTATION: a transient error marks the message FAILED.
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(messageRow()!.client_failed_reason).toBeNull();
    expect(outboxRow()).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(sent).toHaveLength(0);
    expect(marks()).toBe(0);
    expect(direct.calls.encrypt).toHaveLength(1);

    networkBack();
    flusher.kick();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();

    // Exactly one fan-out succeeded; the failed one advanced nothing.
    expect(direct.calls.encrypt).toHaveLength(2);
    expect(marks()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].op).toBe("message.create");
    expect(sent[0].payload).toMatchObject({
      message_id: "m-1",
      encrypted_content: "group-cipher-2",
      encryption_version: GROUP_V2_ENCRYPTION_VERSION,
      sent_at: SENT_AT,
    });
    // What the server is sent never carries the seal request.
    expect(sent[0].payload.seal).toBeUndefined();
    // The ack settles the bubble.
    expect(messageRow()!.client_status).toBe("SENT");
  });

  it("binds the fan-out to the tap's time and seals on this device's clock", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const { flusher } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();

    const call = direct.calls.encrypt[0];
    expect(call.sentAtMs).toBe(Date.parse(SENT_AT));
    // The sessions record the sealing's own time, not an hour-old tap's.
    expect(Date.parse(call.nowIso as string)).toBeGreaterThan(Date.parse(SENT_AT));
    expect(call.purpose).toBe("message");
    expect(call.text).toBe("hello pix2");
  });

  it.each([
    ["a timeout", new RpcError({ code: "TIMEOUT", message: "t", retryable: true })],
    ["a gateway fault", new RpcError({ code: "INVOKE_FAILED", message: "i" })],
    ["an error nothing recognises", new Error("boom")],
  ])("keeps the message PENDING for %s", async (_name, err) => {
    const direct = sendPorts([
      () => {
        throw err;
      },
    ]);
    await tap(direct, null);
    const { flusher } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    await flusher.stop();
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(outboxRow()!.status).toBe("PENDING");
  });
});

// ── Idempotent: a message is fanned out once, with one set of keys ──────────

describe("a retry never fans out twice with different keys", () => {
  it("resends the same sealed bytes after a lost answer, without sealing again", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const { flusher, sent, script } = startFlusher(direct, null);
    // The first send is sealed and goes out, but its answer is lost.
    script.push(() => {
      throw new RpcError({
        code: "NOT_CONNECTED",
        message: "lost its answer",
        retryable: true,
        details: { answerLost: true },
      });
    });

    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);

    // Sealed once: the row now holds the ciphertext and no seal request.
    // MUTATION: the stored payload not replaced — the retry seals again.
    const stored = JSON.parse(outboxRow()!.payload);
    expect(stored.encrypted_content).toBe("group-cipher-1");
    expect(stored.seal).toBeUndefined();
    expect(marks()).toBe(1);

    networkBack();
    flusher.kick();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();

    expect(direct.calls.encrypt).toHaveLength(1);
    expect(marks()).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1].payload.encrypted_content).toBe(sent[0].payload.encrypted_content);
    // Same idempotency material both times.
    expect(sent[1].payload.nonce).toBe(sent[0].payload.nonce);
  });

  it("commits the ratchet state and the sealed payload together, or neither", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const base = direct.commit;
    let lost = 0;
    direct.commit = async (tx: { execute: (sql: string) => Promise<unknown> }) => {
      const raise = await base(tx);
      // The race for the state it stepped (migration 0061), lost AFTER the
      // sessions were written: everything of the attempt rolls back whole.
      if (lost++ === 0) throw new ConcurrentStateWrite("a session");
      return raise;
    };

    const r = repos();
    const queued = readQueuedSend(JSON.parse(outboxRow()!.payload))!;
    const out = await sealQueuedSend(
      { outboxId: outboxRow()!.outbox_id, queued },
      {
        db: f.db,
        outbox: r.outbox,
        messageRepo: r.messageRepo,
        directCrypto: direct.port as never,
        groupCrypto: direct.group.port as never,
        addressedDevices: new MessageAddressedDeviceRepository(f.db as never),
      },
    );

    // The first attempt rolled back (no mark, no sealed payload); the second
    // started over from the top and committed both.
    expect(direct.calls.encrypt).toHaveLength(2);
    expect(marks()).toBe(1);
    expect(out).toMatchObject({ encrypted_content: "group-cipher-2" });
    expect(JSON.parse(outboxRow()!.payload).encrypted_content).toBe("group-cipher-2");
  });

  it("leaves the row unsealed and the state untouched when the seal never reaches its commit", async () => {
    const direct = sendPorts([notConnected]);
    await tap(direct, null);
    const r = repos();
    const queued = readQueuedSend(JSON.parse(outboxRow()!.payload))!;
    await expect(
      sealQueuedSend(
        { outboxId: outboxRow()!.outbox_id, queued },
        {
          db: f.db,
          outbox: r.outbox,
          messageRepo: r.messageRepo,
          directCrypto: direct.port as never,
          groupCrypto: direct.group.port as never,
          addressedDevices: new MessageAddressedDeviceRepository(f.db as never),
        },
      ),
    ).rejects.toBeInstanceOf(RpcError);
    expect(marks()).toBe(0);
    expect(readQueuedSend(JSON.parse(outboxRow()!.payload))).not.toBeNull();
  });
});

// ── A final answer fails the message, with its own reason ───────────────────

describe("only a final answer marks the message FAILED, with its reason", () => {
  const finals: Array<[string, () => unknown, string]> = [
    [
      "every device of the recipient lapsed",
      () => {
        throw new RecipientInactiveError(PEER);
      },
      "recipient-inactive",
    ],
    [
      "a roster that does not verify",
      () => {
        throw new PeerRosterUnverifiableError(PEER, "refused");
      },
      "roster-unverified",
    ],
    [
      "every device of the recipient failed verification",
      () => {
        throw new NoDeviceSealedError("none", [
          { userId: PEER, deviceId: "d", reason: "bad-prekey-signature" },
        ]);
      },
      "no-device-sealable",
    ],
    [
      "no shared conversation",
      () => {
        throw new NoSharedConversationError(PEER);
      },
      "no-shared-conversation",
    ],
    [
      "this device was removed",
      () => {
        throw new DeviceRemovedError();
      },
      "device-stopped",
    ],
  ];

  it.each(finals)("%s", async (_name, boom, reason) => {
    const direct = sendPorts([boom as FanOutStep]);
    await tap(direct, null);
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.status === "FAILED");
    await flusher.stop();

    expect(messageRow()).toMatchObject({ client_status: "FAILED", client_failed_reason: reason });
    // Terminal: boot never revives a doomed row.
    expect(outboxRow()).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(sent).toHaveLength(0);
    expect(marks()).toBe(0);
  });

  it("tells the user why a message to an inactive recipient was not delivered (MSG-011)", async () => {
    expect(messageFailureNote("recipient-inactive")).toMatch(
      /Not delivered — their device is inactive.*MSG-011/,
    );
    expect(messageFailureNote("roster-unverified")).toMatch(/MSG-013/);
    // A block is never told to the blocked, and a stopped device has its own screen.
    expect(messageFailureNote("blocked")).toBeUndefined();
    expect(messageFailureNote("device-stopped")).toBeUndefined();
    expect(messageFailureNote(null)).toBeUndefined();
  });

  it("marks the message FAILED when the SERVER refuses the send for good, naming a block as one", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const { flusher, script } = startFlusher(direct, null);
    script.push(() => {
      throw new RpcError({
        code: "AUTH_FORBIDDEN",
        message: "blocked",
        retryable: false,
        details: { reason: "BLOCKED_BY_THEM" },
      });
    });
    await flusher.start();
    await settle(() => outboxRow()!.status === "FAILED");
    await flusher.stop();
    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: "blocked",
    });
  });

  it("does not mark a message the server may still take (a refusal that waits)", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const { flusher, script } = startFlusher(direct, null);
    script.push(() => {
      throw new RpcError({ code: "DEVICE_EXPIRED", message: "lapsed", retryable: false });
    });
    await flusher.start();
    await settle(() => outboxRow()!.failed_reason === "DEVICE_EXPIRED");
    await flusher.stop();
    // It waits for the revive; it is not an answer. MUTATION: any refusal
    // marks the message FAILED.
    expect(messageRow()).toMatchObject({ client_status: "PENDING", client_failed_reason: null });
    expect(outboxRow()!.status).toBe("PENDING");
  });
});

// ── Groups do the same network work before the write, and now do it after ───

describe("a group message is sealed when sent, with the same guarantees", () => {
  it("keeps the message PENDING when the chain fetch drops, then commits the chain with the payload", async () => {
    const group = groupPort({ steps: [notConnected] });
    const direct = sendPorts();
    await tap(direct, group, { conversationId: GROUP });
    const { flusher, sent } = startFlusher(direct, group);

    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(marks()).toBe(0);

    networkBack();
    flusher.kick();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();

    expect(group.calls.encrypt).toHaveLength(2);
    expect(group.calls.commits).toBe(1);
    expect(marks()).toBe(1);
    expect(sent[0].payload).toMatchObject({
      encrypted_content: "group-cipher-2",
      encryption_version: GROUP_V2_ENCRYPTION_VERSION,
    });
    expect(group.calls.encrypt[1]).toMatchObject({
      purpose: "message",
      sentAtMs: Date.parse(SENT_AT),
    });
  });

  it("queues the minted archive key's hand-over to EVERY member in one row, behind the message's own job", async () => {
    const group = groupPort({ archiveKeyMinted: MINTED });
    await tap(sendPorts(), group, { conversationId: GROUP });
    const { flusher } = startFlusher(sendPorts(), group);
    await flusher.start();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();

    const rows = f.raw
      .prepare(
        `SELECT parent_outbox_id, conversation_id, payload FROM outbox WHERE op = 'archivekey.distribute'`,
      )
      .all() as Array<{ parent_outbox_id: string; conversation_id: string; payload: string }>;
    // ONE row, naming every member of the head the send was sealed against, the
    // sender's own other devices among them — not only the sender's own, and not
    // one row (one sealing, one RPC) per member.
    expect(rows).toHaveLength(1);
    expect(
      [...(JSON.parse(rows[0].payload).archive_handover as { user_ids: string[] }).user_ids].sort(),
    ).toEqual([...MINTED.memberUserIds].sort());
    for (const row of rows) {
      expect(row.parent_outbox_id).toBe(outboxRow()!.outbox_id);
      expect(row.conversation_id).toBe(GROUP);
      // What is owed is the key the message was written under, named: not
      // "the newest key held", which another era's key landing could replace.
      expect(JSON.parse(row.payload).archive_handover.minted_key_id).toBe(MINTED.keyId);
    }
  });

  it("queues no hand-over for a send that minted nothing (it adopted, or reused a bound key)", async () => {
    const group = groupPort({});
    await tap(sendPorts(), group, { conversationId: GROUP });
    const { flusher } = startFlusher(sendPorts(), group);
    await flusher.start();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();
    expect(
      f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'archivekey.distribute'`).get(),
    ).toEqual({ n: 0 });
  });

  it("rolls the hand-over back with the seal: a message whose seal does not commit owes no key", async () => {
    // The key and the rows that hand it over are the seal's own transaction.
    const group = groupPort({ archiveKeyMinted: MINTED });
    const real = group.port.encrypt;
    group.port.encrypt = async input => {
      const sealed = await real(input);
      return {
        ...sealed,
        commit: async () => {
          throw new Error("the seal's transaction did not commit");
        },
      };
    };
    await tap(sendPorts(), group, { conversationId: GROUP });
    const { flusher } = startFlusher(sendPorts(), group);
    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    await flusher.stop();
    expect(
      f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'archivekey.distribute'`).get(),
    ).toEqual({ n: 0 });
  });

  it("holds a message that has no archive key to write with, named, without spending an attempt; the key landing sends it", async () => {
    let held = true;
    const group = groupPort({});
    const real = group.port.encrypt;
    group.port.encrypt = async input => {
      if (held) throw new ArchiveKeyAwaitedError(GROUP);
      return real(input);
    };
    await tap(sendPorts(), group, { conversationId: GROUP });
    const { flusher, sent } = startFlusher(sendPorts(), group);
    await flusher.start();
    await settle(() => outboxRow()!.failed_reason === ARCHIVE_KEY_AWAITED_REASON);
    // Waiting, not failing: PENDING on both, no attempt spent, nothing sent.
    expect(outboxRow()).toMatchObject({
      status: "PENDING",
      attempts: 0,
      failed_reason: ARCHIVE_KEY_AWAITED_REASON,
    });
    expect(messageRow()!.client_status).toBe("PENDING");
    expect(messageRow()!.client_failed_reason).toBeNull();
    expect(sent.filter(c => c.op === "message.create")).toHaveLength(0);
    expect(marks()).toBe(0);

    // The key lands on this device: the held message is due now and seals with it.
    held = false;
    await flusher.noteArchiveKeysCollected(GROUP);
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();
    expect(sent.filter(c => c.op === "message.create")).toHaveLength(1);
    expect(messageRow()!.client_status).toBe("SENT");
  });

  it("does not release a message held for another reason when a key lands", async () => {
    const group = groupPort({});
    await tap(sendPorts(), group, { conversationId: GROUP });
    // Backing off for a transport fault, an hour out.
    f.raw
      .prepare(
        `UPDATE outbox SET status = 'PENDING', next_attempt_at = ?, failed_reason = 'TIMEOUT' WHERE op = 'message.create'`,
      )
      .run(new Date(Date.now() + NEVER_RETRY_MS).toISOString());
    const { flusher } = startFlusher(sendPorts(), group);
    await flusher.noteArchiveKeysCollected(GROUP);
    expect(outboxRow()!.next_attempt_at).not.toBeNull();
  });

  it("holds a message again, due at once, when the key landed during the attempt that found none", async () => {
    // The release cannot reach a row in flight: the attempt that threw is told
    // afterwards, and the row is due now rather than at the floor of the wait.
    const group = groupPort({});
    const real = group.port.encrypt;
    let flusherRef: OutboxFlusher | null = null;
    let first = true;
    group.port.encrypt = async input => {
      if (first) {
        first = false;
        await flusherRef!.noteArchiveKeysCollected(GROUP);
        throw new ArchiveKeyAwaitedError(GROUP);
      }
      return real(input);
    };
    await tap(sendPorts(), group, { conversationId: GROUP });
    const { flusher } = startFlusher(sendPorts(), group);
    flusherRef = flusher;
    await flusher.start();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();
    expect(outboxRow()!.attempts).toBe(0);
  });

  it("fails the message for a chain verdict that is a finding, but not for one that is only empty", async () => {
    const forked = groupPort({
      steps: [
        () => {
          throw new GroupStateUnsendableError(GROUP, "forked");
        },
      ],
    });
    await tap(sendPorts(), forked, { conversationId: GROUP });
    let run = startFlusher(sendPorts(), forked);
    await run.flusher.start();
    await settle(() => outboxRow()!.status === "FAILED");
    await run.flusher.stop();
    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: "group-state-unverified",
    });

    // `empty` is "no genesis fetched yet": the next fetch may fix it.
    f.raw.exec(`DELETE FROM outbox; DELETE FROM message_receipts; DELETE FROM messages`);
    const empty = groupPort({
      steps: [
        () => {
          throw new GroupStateUnsendableError(GROUP, "empty");
        },
      ],
    });
    await tap(sendPorts(), empty, { conversationId: GROUP, messageId: "m-2" });
    run = startFlusher(sendPorts(), empty);
    await run.flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    await run.flusher.stop();
    expect(messageRow("m-2")!.client_status).toBe("PENDING");
  });

  it("refuses to stamp a row for a group whose model is not known yet", async () => {
    const group = groupPort({});
    group.port.sendVersionFor = async () => {
      throw new Error("conversation has no known crypto model (unknown)");
    };
    await expect(tap(sendPorts(), group, { conversationId: GROUP })).rejects.toThrow(
      /no known crypto model/,
    );
    expect(messageRow()).toBeUndefined();
  });
});

// ── Edges ───────────────────────────────────────────────────────────────────

describe("edges of the queued send", () => {
  it("removes a job whose message is no longer on this device, without sealing", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    f.raw.exec(`DELETE FROM message_receipts; DELETE FROM messages`);
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow() === undefined);
    await flusher.stop();
    expect(direct.calls.encrypt).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("sends a job enqueued sealed (an earlier build) as it is, and never seals it", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const sealedPayload = {
      ...JSON.parse(outboxRow()!.payload),
      encrypted_content: "legacy-cipher",
    };
    delete sealedPayload.seal;
    f.raw.prepare(`UPDATE outbox SET payload = ?`).run(JSON.stringify(sealedPayload));
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();
    expect(direct.calls.encrypt).toHaveLength(0);
    expect(sent[0].payload.encrypted_content).toBe("legacy-cipher");
  });

  it("refuses a seal request it cannot read, as a final answer", () => {
    expect(() => readQueuedSend({ message_id: "m", seal: { kind: "direct" } })).toThrow(
      /unreadable seal request/,
    );
  });

  it("refuses a whole direct seal request: a DM is deposits, its fan-out is gone (suite 2)", () => {
    // Every field an earlier build wrote for a DM's `message.create`, well formed.
    const wire = {
      message_id: "m",
      conversation_id: "dm-1",
      sender_id: "me",
      encryption_version: 4,
      version_id: "a".repeat(32),
      sent_at: SENT_AT,
    };
    const seal = {
      user_id: "me",
      recipient_user_id: "peer",
      version_id: wire.version_id,
      sent_at: SENT_AT,
      self_sealed: "self:x",
    };
    // MUTATION: the direct kind accepted again — a row no reader seals, retried for ever.
    expect(() => readQueuedSend({ ...wire, seal: { ...seal, kind: "direct" } })).toThrow(
      SealUnreadableError,
    );
    expect(() =>
      readQueuedEdit({
        ...wire,
        edit_nonce: wire.version_id,
        edited_at: SENT_AT,
        seal: { ...seal, kind: "direct" },
      }),
    ).toThrow(SealUnreadableError);
    // The group's request with the same fields is read.
    expect(
      readQueuedSend({ ...wire, seal: { ...seal, kind: "group", recipient_user_id: null } }),
    ).not.toBeNull();
  });
});

// ── What can change is never a final answer ─────────────────────────────────

describe("a fact the next attempt may find changed leaves the message PENDING", () => {
  const refusal = (reason: string) =>
    new NoDeviceSealedError("none", [{ userId: PEER, deviceId: "d", reason } as never]);
  const transients: Array<[string, () => unknown]> = [
    [
      "a roster the peer has not published yet",
      () => {
        throw new PeerRosterNotPublishedError(PEER);
      },
    ],
    [
      // The refresh answered and the copy is still behind its announcement.
      "a roster still behind the version the server announced",
      () => {
        throw new PeerRosterBehindError(PEER, 1, 3);
      },
    ],
    [
      "a roster dated ahead of this clock",
      () => {
        throw new PeerRosterNotYetError(PEER);
      },
    ],
    [
      "a device that has not published its prekeys",
      () => {
        throw refusal("not-published");
      },
    ],
    [
      "a credential at the edge of its window",
      () => {
        throw refusal("credential-expired");
      },
    ],
    [
      "a session this build could not read",
      () => {
        throw refusal("session-unreadable");
      },
    ],
    [
      "a refresh nothing can call a verdict",
      () => {
        throw new DirectMessageCryptoError("no verified roster (purged)");
      },
    ],
  ];

  it.each(transients)("for %s", async (_name, boom) => {
    // MUTATION: any DirectMessageCryptoError final — the new contact's case
    // (their device setup unfinished) becomes a permanent red message.
    const direct = sendPorts([boom as FanOutStep]);
    await tap(direct, null);
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    await flusher.stop();

    expect(messageRow()).toMatchObject({ client_status: "PENDING", client_failed_reason: null });
    expect(outboxRow()).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(sent).toHaveLength(0);
  });
});

// ── The Keychain not being readable yet is not a verdict on a message ───────

describe("openOwn failing to LOAD its key leaves the message PENDING", () => {
  it.each([
    ["a plain error", new Error("boom")],
    [
      "a Keychain that is not readable before the first unlock",
      new Error("User interaction is not allowed."),
    ],
    ["a device identity not provisioned yet", new Error("this device holds no identity yet")],
  ])("for %s", async (_name, err) => {
    // MUTATION: any openOwn failure final — a reboot, then a message queued
    // before the first unlock, is a permanent red message.
    const direct = sendPorts();
    await tap(direct, null);
    direct.port.openOwn = async () => {
      throw err;
    };
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    await flusher.stop();

    expect(messageRow()).toMatchObject({ client_status: "PENDING", client_failed_reason: null });
    expect(outboxRow()).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(outboxRow()!.next_attempt_at).not.toBeNull();
    expect(direct.calls.encrypt).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("is told apart in the real adapter: a rejected config load passes through, a bad copy is typed", async () => {
    const wrapKey = new Uint8Array(32).fill(7);
    const keychainDown = new DirectMessageCryptoAdapter(async () => {
      throw new Error("User interaction is not allowed.");
    });
    await expect(keychainDown.openOwn("anything")).rejects.toThrow(
      "User interaction is not allowed.",
    );
    await expect(keychainDown.openOwn("anything")).rejects.not.toBeInstanceOf(
      OwnCopyUnreadableError,
    );

    const adapter = new DirectMessageCryptoAdapter(
      async () => ({ wrapKey, history: await openHistoryVault(wrapKey) }) as never,
    );
    const sealed = sealMessageContent(encodeMessageBody({ text: "hi" }), wrapKey);
    await expect(adapter.openOwn(sealed)).resolves.toMatchObject({ text: "hi" });
    // Not a sealed row, a copy under another key, a body that is not a body.
    await expect(adapter.openOwn("plain text")).rejects.toBeInstanceOf(OwnCopyUnreadableError);
    await expect(
      new DirectMessageCryptoAdapter(
        async () => ({ history: await openHistoryVault(new Uint8Array(32).fill(8)) }) as never,
      ).openOwn(sealed),
    ).rejects.toBeInstanceOf(OwnCopyUnreadableError);
    await expect(adapter.openOwn(sealMessageContent("not json", wrapKey))).rejects.toBeInstanceOf(
      OwnCopyUnreadableError,
    );
  });
});

// ── A seal that can never succeed is final, not parked for ever ─────────────

describe("a message that can never be sealed is FAILED with its reason", () => {
  const rewrite = (change: (p: Record<string, any>) => Record<string, unknown>) =>
    f.raw
      .prepare(`UPDATE outbox SET payload = ?`)
      .run(JSON.stringify(change(JSON.parse(outboxRow()!.payload))));

  async function failsFor(direct: ReturnType<typeof sendPorts>, group = null as never) {
    const { flusher, sent } = startFlusher(direct, group);
    await flusher.start();
    await settle(() => outboxRow()!.status === "FAILED");
    await flusher.stop();
    expect(messageRow()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: "seal-unreadable",
    });
    expect(outboxRow()).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(sent).toHaveLength(0);
    expect(marks()).toBe(0);
  }

  it.each<[string, (p: Record<string, any>) => Record<string, unknown>]>([
    ["a version that differs from its request's", p => ({ ...p, version_id: "b".repeat(32) })],
    [
      "a sent_at that differs from its request's",
      p => ({ ...p, sent_at: "2026-10-28T10:00:01.000Z" }),
    ],
    ["a sender that differs from its request's", p => ({ ...p, sender_id: "someone-else" })],
    [
      "a request without its sealed body",
      p => ({ ...p, seal: { ...p.seal, self_sealed: undefined } }),
    ],
  ])("for %s", async (_name, change) => {
    // MUTATION: the cross-checks dropped — the seal binds a version the server
    // stores under another, and every recipient refuses it for good.
    const direct = sendPorts();
    await tap(direct, null);
    rewrite(change);
    await failsFor(direct);
    expect(direct.calls.encrypt).toHaveLength(0);
  });

  it("for an own sealed copy that was reached and does not open", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    direct.port.openOwn = async () => {
      throw new OwnCopyUnreadableError(new Error("sealed message failed to authenticate"));
    };
    await failsFor(direct);
    expect(direct.calls.encrypt).toHaveLength(0);
  });

  it("for a group whose crypto makes another version than the row was stamped with", async () => {
    const group = groupPort({ version: 7 });
    const direct = sendPorts();
    await tap(direct, group, { conversationId: GROUP });
    const sealWithOther = group.port.encrypt;
    group.port.encrypt = async input => ({
      ...(await sealWithOther(input)),
      encryptionVersion: 8,
    });
    await failsFor(direct, group as never);
    // Nothing of the mismatched seal was committed.
    expect(group.calls.commits).toBe(0);
  });
});

// ── A message that only waits keeps what hangs off it ───────────────────────

describe("a child of a parent parked non-terminally waits, and is not killed", () => {
  const attach = queueRegistration;
  const child = () => outboxRow("attachment.upload-meta")!;

  it("waits for the message revived at boot, then follows it", async () => {
    // The message runs out of attempts offline (here: one): parked FAILED,
    // not terminal, to be revived at the next boot.
    const direct = sendPorts([notConnected, () => null]);
    await tap(direct, null);
    await attach();
    const { flusher, sent } = startFlusher(direct, null, 1);
    await flusher.start();
    await settle(() => outboxRow()!.status === "FAILED");
    expect(outboxRow()).toMatchObject({ terminal: 0 });
    // MUTATION: the cascade without the terminal check fails the child here.
    // The drain does not count it either: nothing will send it before boot.
    const drain = await flusher.drainDue(1000);
    expect(drain).toMatchObject({ drained: true, due: 0 });
    expect(child()).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(sent).toHaveLength(0);

    // Boot: rehydrateInflightOnBoot revives a non-terminal failure.
    f.raw.exec(
      `UPDATE outbox SET status = 'PENDING', next_attempt_at = NULL WHERE op = 'message.create'`,
    );
    flusher.kick();
    await settle(() => child().status === "SYNCED");
    await flusher.stop();
    expect(sent.map(s => s.op)).toEqual(["message.create", "attachment.upload-meta"]);
  });

  it("still fails with a parent that was refused for good", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    await attach();
    f.raw.exec(
      `UPDATE outbox SET status = 'FAILED', terminal = 1, failed_reason = 'TIER_GATE'
        WHERE op = 'message.create'`,
    );
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => child().status === "FAILED");
    await flusher.stop();
    expect(child()).toMatchObject({
      terminal: 1,
      failed_reason: expect.stringMatching(/^PARENT_FAILED/),
    });
    expect(sent).toHaveLength(0);
  });
});

// ── Writes about a message wait for the message's own job ───────────────────

describe("an edit, delete, pin or reaction cannot reach the server before its message", () => {
  const parentOf = (op: string, nth = 0) =>
    (
      f.raw
        .prepare(
          `SELECT parent_outbox_id AS p FROM outbox WHERE op = ? ORDER BY rowid LIMIT 1 OFFSET ?`,
        )
        .get(op, nth) as { p: string | null } | undefined
    )?.p;
  const createId = () => outboxRow()!.outbox_id;
  const NOW = () => new Date("2026-10-28T10:05:00.000Z");

  const edit = (direct: ReturnType<typeof sendPorts>) =>
    editMessage(
      {
        messageId: "m-1",
        newText: "edited",
        userId: ME,
        conversationType: "GROUP",
      },
      {
        db: f.db,
        directCrypto: direct.port as never,
        groupCrypto: direct.group.port as never,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        now: NOW,
      },
    );
  const react = (emoji: string) =>
    toggleReaction(
      { messageId: "m-1", conversationId: GROUP, userId: ME, emoji },
      {
        db: f.db,
        reactionRepo: new MessageReactionRepository(f.db as never),
        outbox: repos().outbox,
        now: NOW,
      },
    );

  it("links an edit to the message's job", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    await edit(direct);
    // MUTATION: no link — the edit is refused "message not found", for good.
    expect(parentOf("message.edit")).toBe(createId());
  });

  it("links a delete of a message already sealed, a pin and an unpin", async () => {
    await tap(sendPorts(), null);
    // Sealed, so possibly on its way: the delete follows it rather than taking it back.
    const sealedPayload = { ...JSON.parse(outboxRow()!.payload), encrypted_content: "c" };
    delete sealedPayload.seal;
    f.raw.prepare(`UPDATE outbox SET payload = ?`).run(JSON.stringify(sealedPayload));
    const r = repos();
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      { db: f.db, messageRepo: r.messageRepo, outbox: r.outbox, discardSealed: noFiles, now: NOW },
    );
    const pins = {
      db: f.db,
      pinRepo: new MessagePinRepository(f.db as never),
      outbox: r.outbox,
      now: NOW,
    };
    await pinMessage({ conversationId: GROUP, messageId: "m-1", userId: ME }, pins);
    await unpinMessage({ conversationId: GROUP, messageId: "m-1", userId: ME }, pins);
    expect(parentOf("message.delete")).toBe(createId());
    expect(parentOf("message.pin")).toBe(createId());
    expect(parentOf("message.unpin")).toBe(createId());
  });

  it("links a reaction, its removal, and chains a replacement behind its removal", async () => {
    await tap(sendPorts(), null);
    await react("👍");
    expect(parentOf("reaction.add")).toBe(createId());
    await react("🎉"); // replaces: remove 👍, add 🎉
    expect(parentOf("reaction.remove")).toBe(createId());
    const removeId = (
      f.raw.prepare(`SELECT outbox_id FROM outbox WHERE op = 'reaction.remove'`).get() as {
        outbox_id: string;
      }
    ).outbox_id;
    expect(parentOf("reaction.add", 1)).toBe(removeId);
    await react("🎉"); // the same again: remove
    expect(parentOf("reaction.remove", 1)).toBe(createId());
  });

  it("links nothing once the message has landed", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    f.raw.exec(`UPDATE outbox SET status = 'SYNCED' WHERE op = 'message.create'`);
    await edit(direct);
    await react("👍");
    expect(parentOf("message.edit")).toBeNull();
    expect(parentOf("reaction.add")).toBeNull();
  });

  it("holds an edit behind a message whose job is backing off", async () => {
    // The message's seal does not go through (an edit seals nothing at its tap, and is not sealed while it waits).
    const direct = sendPorts([notConnected]);
    await tap(direct, null);
    await edit(direct);
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => outboxRow()!.attempts === 1);
    await flusher.stop();
    // MUTATION: with no link the edit goes first and is refused for good.
    expect(sent).toHaveLength(0);
    expect(outboxRow("message.edit")).toMatchObject({ status: "PENDING", attempts: 0 });
  });
});

// ── A parked message does not wall its conversation ─────────────────────────

describe("a chain behind a parked message does not hold the conversation's lane", () => {
  const NOW = () => new Date("2026-10-28T10:05:00.000Z");

  it("sends the next message although a reaction replace waits behind a parked one", async () => {
    // m-1 runs out of attempts offline (one attempt here): parked, FAILED not
    // terminal. A reaction and its replacement hang off it — the add behind the
    // remove behind the message — and a second message follows in the same lane.
    const direct = sendPorts([notConnected, () => null]);
    await tap(direct, null);
    const react = (emoji: string) =>
      toggleReaction(
        { messageId: "m-1", conversationId: GROUP, userId: ME, emoji },
        {
          db: f.db,
          reactionRepo: new MessageReactionRepository(f.db as never),
          outbox: repos().outbox,
          now: NOW,
        },
      );
    await react("👍");
    await react("🎉");
    await tap(direct, null, { messageId: "m-2", versionId: "c".repeat(32) });

    const { flusher, sent } = startFlusher(direct, null, 1);
    await flusher.start();
    // MUTATION: a child of a PENDING child of a parked message is a wall (break).
    await settle(() => sent.some(s => s.op === "message.create"));
    await flusher.stop();

    expect(sent.map(s => (s.payload as { message_id?: string }).message_id)).toEqual(["m-2"]);
    expect(
      (
        f.raw
          .prepare(`SELECT status FROM outbox WHERE op = 'message.create' ORDER BY rowid`)
          .all() as {
          status: string;
        }[]
      ).map(r => r.status),
    ).toEqual(["FAILED", "SYNCED"]);
    // The chain waits, unfailed, for the revival at boot.
    expect(
      (
        f.raw.prepare(`SELECT status FROM outbox WHERE op LIKE 'reaction.%'`).all() as {
          status: string;
        }[]
      ).every(r => r.status === "PENDING"),
    ).toBe(true);
  });
});

// ── Deleting what was never sent sends nothing ──────────────────────────────

describe("a message deleted before it was sent is not sent", () => {
  const NOW = () => new Date("2026-10-28T10:05:00.000Z");
  const del = () => {
    const r = repos();
    return deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      { db: f.db, messageRepo: r.messageRepo, outbox: r.outbox, discardSealed: noFiles, now: NOW },
    );
  };
  const count = (table: string, where = "1=1") =>
    (f.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;

  async function undelivered() {
    const direct = sendPorts();
    await tap(direct, null, {
      attachments: [
        {
          attachment_id: "att-1",
          attachment_type: "IMAGE",
          encryption_key: "k",
          local_uri: "file:///own-copy.jpg",
          metadata: { filename: "photo.jpg" },
        },
      ],
    });
    uploadLanded();
    await queueRegistration();
    const r = repos();
    await toggleReaction(
      { messageId: "m-1", conversationId: GROUP, userId: ME, emoji: "👍" },
      {
        db: f.db,
        reactionRepo: new MessageReactionRepository(f.db as never),
        outbox: r.outbox,
        now: NOW,
      },
    );
    return direct;
  }

  it("takes the job, its attachment and reaction, and the local message, in one step", async () => {
    const direct = await undelivered();
    expect(count("outbox")).toBe(3);

    await del();

    // MUTATION: chaining the delete behind the job instead delivers the message
    // and then deletes it.
    expect(count("outbox")).toBe(0);
    for (const table of [
      "messages",
      "message_receipts",
      "message_attachments",
      "message_reactions",
    ]) {
      expect(count(table)).toBe(0);
    }
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await flusher.drainDue(500);
    await flusher.stop();
    expect(sent).toHaveLength(0);
    expect(direct.calls.encrypt).toHaveLength(0);
  });

  it("takes a parked (FAILED, not terminal) message back as well", async () => {
    await undelivered();
    f.raw.exec(`UPDATE outbox SET status = 'FAILED', terminal = 0 WHERE op = 'message.create'`);
    await del();
    expect(count("outbox")).toBe(0);
    expect(count("messages")).toBe(0);
  });

  it("takes it back in a bulk delete too, and asks the server for nothing", async () => {
    await undelivered();
    const r = repos();
    const out = await deleteMessages(
      { conversationId: GROUP, messageIds: ["m-1"], userId: ME, userRole: "MEMBER" },
      { db: f.db, messageRepo: r.messageRepo, outbox: r.outbox, discardSealed: noFiles, now: NOW },
    );
    expect(out.deleted).toEqual(["m-1"]);
    expect(count("outbox")).toBe(0);
    expect(count("messages")).toBe(0);
  });

  it("chains the delete behind a job already sealed, which may be on its way", async () => {
    await undelivered();
    const sealedPayload = {
      ...JSON.parse(outboxRow()!.payload),
      encrypted_content: "c",
    };
    delete sealedPayload.seal;
    f.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE op = 'message.create'`)
      .run(JSON.stringify(sealedPayload));
    await del();
    expect(count("messages", "deleted_at IS NOT NULL")).toBe(1);
    expect(outboxRow("message.delete")).toBeDefined();
    expect(
      (
        f.raw
          .prepare(`SELECT parent_outbox_id AS p FROM outbox WHERE op = 'message.delete'`)
          .get() as {
          p: string;
        }
      ).p,
    ).toBe(outboxRow()!.outbox_id);
  });

  it("chains the delete behind a job in flight: claimed, so not taken back", async () => {
    await undelivered();
    f.raw.exec(`UPDATE outbox SET status = 'INFLIGHT' WHERE op = 'message.create'`);
    await del();
    expect(outboxRow()).toBeDefined();
    expect(outboxRow("message.delete")).toBeDefined();
  });

  it("is not sealed if a delete reached the row while its job was in flight (second guard)", async () => {
    const direct = await undelivered();
    // The row is deleted behind the job's back, as a delete racing the claim would.
    f.raw.exec(`UPDATE messages SET deleted_at = '2026-10-28T10:01:00.000Z'`);
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await settle(() => count("outbox") === 0);
    await flusher.stop();
    // MUTATION: no deleted_at guard — the message is sealed and delivered.
    expect(direct.calls.encrypt).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(marks()).toBe(0);
    // And the deleted row is not left behind for ever (it would sit hidden,
    // with no job to settle it). MUTATION: moot without removing the row.
    expect(count("messages")).toBe(0);
    expect(count("message_receipts")).toBe(0);
  });
});

// ── A wipe that lands while the seal runs ───────────────────────────────────

describe("a job wiped while it is being sealed commits nothing", () => {
  it("rolls the seal back whole and sends nothing", async () => {
    // The row and the message are removed inside the fan-out, as a wipe landing
    // after the seal's checks would.
    const direct = sendPorts([
      () => {
        f.raw.exec(`DELETE FROM outbox; DELETE FROM message_receipts; DELETE FROM messages`);
        return null;
      },
    ]);
    await tap(direct, null);
    const { flusher, sent } = startFlusher(direct, null);
    await flusher.start();
    await flusher.drainDue(500);
    await flusher.stop();

    expect(direct.calls.encrypt).toHaveLength(1);
    // MUTATION: updatePayload's row count ignored — the sessions are stepped
    // for a message nothing will ever send.
    expect(marks()).toBe(0);
    expect(direct.calls.commits).toBe(0);
    expect(sent).toHaveLength(0);
  });
});

// ── One place decides final versus transient ────────────────────────────────

describe("refusalOf is the only place that says an error is final", () => {
  it("maps each final error to its reason and leaves everything else retried", () => {
    expect(refusalOf(new OwnCopyUnreadableError(new Error("tag")))).toBe("seal-unreadable");
    expect(refusalOf(new SealUnreadableError("two facts disagree"))).toBe("seal-unreadable");
    expect(refusalOf(new GroupStateUnsendableError(GROUP, "forked"))).toBe(
      "group-state-unverified",
    );
    expect(refusalOf(new GroupStateUnsendableError(GROUP, "empty"))).toBeNull();
    expect(new GroupStateUnsendableError(GROUP, "empty").isFinal).toBe(false);
    expect(new GroupStateUnsendableError(GROUP, "broken").isFinal).toBe(true);
    expect(refusalOf(new Error("User interaction is not allowed."))).toBeNull();
    expect(refusalOf(new RpcError({ code: "TIMEOUT", message: "t", retryable: true }))).toBeNull();
  });
});

// ── Taking a job back reads its payload honestly ────────────────────────────

describe("the take-back predicate does not swallow a corrupt row", () => {
  it("throws on a payload that is not JSON, and the delete with it", async () => {
    await tap(sendPorts(), null);
    f.raw.prepare(`UPDATE outbox SET payload = '{not json'`).run();
    const r = repos();
    // MUTATION: a catch around the parse reads it as "sealed" and sends it.
    await expect(
      deleteMessage(
        { messageId: "m-1", userId: ME, userRole: "MEMBER" },
        { db: f.db, messageRepo: r.messageRepo, outbox: r.outbox, discardSealed: noFiles },
      ),
    ).rejects.toThrow();
    // The transaction rolled back whole: the message is still there.
    expect(messageRow()).toBeDefined();
    expect(messageRow()!.client_status).toBe("PENDING");
  });
});

// ── Round b: nothing of the attempt reached the server, or the attempt was tried ──

describe("an attempt that found no connection spends an attempt only if an earlier call of it was sent", () => {
  const neverSent = () =>
    new RequestNeverSentError("RPC 'x' not sent — no connection", true, "offline");
  const cutAtTheFirstCall: FanOutStep = () => {
    throw neverSent();
  };
  // The prekey fetch was answered (a one-time prekey is claimed on the server),
  // then the next call found the link cut.
  const cutAfterAnAnsweredFetch: FanOutStep = () => {
    wire.calls += 1;
    throw neverSent();
  };
  // What a reconnect does to the outbox (`OutboxFlusher.handleConnectionRestored`).
  const reconnect = async (flusher: OutboxFlusher) => {
    await new OutboxRepository(f.db as never, ME).clearBackoffForCurrentUser();
    flusher.kick();
  };

  it("(a) offline from the first call: no attempt, whatever the count, and sent once on reconnect", async () => {
    const direct = sendPorts([
      cutAtTheFirstCall,
      cutAtTheFirstCall,
      cutAtTheFirstCall,
      cutAtTheFirstCall,
      () => null,
    ]);
    await tap(direct, null);
    const { flusher, sent } = startFlusher(direct, null, 3);
    await flusher.start();

    for (let cycle = 1; cycle <= 4; cycle++) {
      await settle(
        () =>
          direct.calls.encrypt.length === cycle &&
          outboxRow()!.status === "PENDING" &&
          outboxRow()!.failed_reason === "NOT_SENT",
      );
      // MUTATION: the defer removed — a fourth refusal is past maxAttempts 3.
      expect(outboxRow()).toMatchObject({ status: "PENDING", attempts: 0 });
      expect(messageRow()!.client_status).toBe("PENDING");
      if (cycle < 4) await reconnect(flusher);
    }
    expect(sent).toHaveLength(0);
    expect(marks()).toBe(0);

    await reconnect(flusher);
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();
    expect(sent).toHaveLength(1);
    expect(messageRow()!.client_status).toBe("SENT");
  });

  it("(b) a fetch answered, then a later call with no connection: the attempt was tried, spends one, and stays bounded", async () => {
    const direct = sendPorts([cutAfterAnAnsweredFetch]);
    await tap(direct, null);
    const { flusher, sent } = startFlusher(direct, null, 3);
    await flusher.start();

    for (let cycle = 1; cycle <= 3; cycle++) {
      await settle(
        () =>
          (direct.calls.encrypt.length === cycle &&
            outboxRow()!.failed_reason !== null &&
            outboxRow()!.next_attempt_at !== null) ||
          outboxRow()!.status === "FAILED",
      );
      if (cycle < 3) {
        // MUTATION: the seal reports the error as it came — the attempt is free
        // and the next one claims another one-time prekey.
        expect(outboxRow()).toMatchObject({ status: "PENDING", attempts: cycle });
        expect(outboxRow()!.failed_reason).not.toBe("NOT_SENT");
        networkBack();
        flusher.kick();
      }
    }
    await settle(() => outboxRow()!.status === "FAILED");
    await flusher.stop();

    // Three seals, three claims, and then it stops: the budget bounds it.
    expect(direct.calls.encrypt).toHaveLength(3);
    expect(outboxRow()!.failed_reason).toMatch(/^MAX_ATTEMPTS_EXCEEDED/);
    expect(sent).toHaveLength(0);
    expect(marks()).toBe(0);
  });

  it("(c) an already-sealed row that finds no connection to send: no attempt, no second seal, the same bytes on reconnect", async () => {
    const direct = sendPorts();
    await tap(direct, null);
    const { flusher, sent, script } = startFlusher(direct, null, 3);
    for (let i = 0; i < 4; i++) {
      script.push(() => {
        throw neverSent();
      });
    }
    await flusher.start();

    for (let cycle = 1; cycle <= 4; cycle++) {
      await settle(
        () =>
          sent.length === cycle &&
          outboxRow()!.status === "PENDING" &&
          outboxRow()!.failed_reason === "NOT_SENT",
      );
      expect(outboxRow()).toMatchObject({ status: "PENDING", attempts: 0 });
      if (cycle < 4) await reconnect(flusher);
    }
    await reconnect(flusher);
    await settle(() => outboxRow()!.status === "SYNCED");
    await flusher.stop();

    // Sealed once; every send carried those bytes.
    expect(direct.calls.encrypt).toHaveLength(1);
    expect(marks()).toBe(1);
    expect(sent).toHaveLength(5);
    expect(new Set(sent.map(s => s.payload.encrypted_content))).toEqual(
      new Set(["group-cipher-1"]),
    );
  });
});
