/**
 * The hand-over of a minted archive key follows the fate of the message that
 * minted it.
 *
 * A send that mints an archive key queues one `archivekey.distribute` row,
 * naming every member (it was one per member), in the transaction
 * that seals the message, as a CHILD of the message's own `message.create` row
 * (`parent_outbox_id`) — "a key hand-over is queued in the
 * outbox in the action's own transaction, behind the action's row". The outbox then gives the key the message's four ends:
 *   - the message is on its way: the hand-over waits, nothing is sealed or sent;
 *   - it is PARKED (out of attempts, sent again at the boot): the hand-over
 *     waits WITH it;
 *   - it is REFUSED for good: the hand-over rows are closed with their own
 *     named outcome (PARENT_FAILED / PARENT_MISSING), no envelope of the key is
 *     sealed, no key leaves the device — and the key itself is taken back, else
 *     the next send adopts it as "the group's current key" with no hand-over;
 *   - it landed: the row goes, and a member it could not reach yet is a row of
 *     its own that holds nobody else back.
 * And a later group message does not seal under a key whose minting job has not
 * landed (`AWAITS_MINTED_KEY`): were that job refused, the message would stay
 * shut to the whole group for good.
 *
 * REAL: the production use case (tap), the real GroupMessageCryptoAdapter
 * deciding the key (stubbed only at the chain and the pairwise sealing), the
 * real seal path (`sealQueuedSend`), the real archive key repository, the real
 * outbox repository over SQLite, the real flusher. SCRIPTED: the transport, and
 * the sealing of the members' envelopes (`prepareArchiveHandOver` — tested in
 * archive-key-handover).
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
import nacl from "tweetnacl";
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { editMessage } from "@/core/use-cases/messages/editMessage";
import { sealQueuedSend } from "@/core/use-cases/messages/queuedSend";
import {
  ARCHIVE_HANDOVER_OP,
  HANDOVER_KEY,
  queueArchiveHandOverRows,
  HANDOVER_UNREADABLE,
  readArchiveHandOver,
  sealedArchiveHandOver,
  type ArchiveHandOverPrepared,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import {
  HANDOVER_OP_SQL,
  MINTED_KEY_PATH_SQL,
  OutboxRepository,
} from "@/data/repositories/OutboxRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(5));

const ME = "me";
const BOB = "bob";
const CAROL = "carol";
const GROUP = "group-1";
const NEVER_RETRY_MS = 3_600_000;
const key = (n: number) => new Uint8Array(32).fill(n);
const member = (userId: string, n = 1) => ({ userId, accountPublicKey: key(n) });
const hash = (n: number) => new Uint8Array(32).fill(100 + n);

/** The group's membership: Carol was removed, so the key from before cannot write. */
const CHAIN = (() => {
  const membersAt = [
    [member(ME), member(BOB), member(CAROL)],
    [member(ME), member(BOB)],
  ];
  return {
    kind: "verified" as const,
    head: hash(1),
    hashes: [hash(0), hash(1)],
    membersAt,
    members: membersAt[1],
  };
})();

/** Moves when a case removes a member: the key from before can then no longer write. */
let currentChain: typeof CHAIN = CHAIN;

let f: LocalDbFixture;
let keys: ArchiveKeyRepository;
let outbox: OutboxRepository;
let flushers: OutboxFlusher[] = [];

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  currentChain = CHAIN;
  f = await makeLocalDb();
  keys = new ArchiveKeyRepository(f.db as never);
  outbox = new OutboxRepository(f.db as never, ME);
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', 'archive')`,
    )
    .run(GROUP, ME);
  // A key from before Carol's removal: held, so the next send mints the era's key.
  const raw = key(11);
  await f.db.runInTransaction(tx =>
    keys.save(
      {
        conversation_id: GROUP,
        key_id: toBase64(archiveKeyId(raw)),
        sealed_key: toBase64(raw),
        created_at: "2026-10-31T09:00:00.000Z",
        group_state_hash: toBase64(hash(0)),
      },
      tx,
    ),
  );
});
afterEach(async () => {
  for (const flusher of flushers) await flusher.stop();
  flushers = [];
  await f.close();
  jest.restoreAllMocks();
});

// ── The crypto: real adapter, chain and pairwise sealing stood in for ───────

function realCrypto() {
  const config = {
    selfUserId: ME,
    selfDeviceId: "me-phone",
    ownRoster: { find: async () => null },
    cryptoModelFor: async () => "archive",
    archiveKeys: keys,
    rooms: { getParentGroupId: async () => null },
    archiveMessagesExist: async () => true,
    accountSigningSecretKey: async () => identity.secretKey.slice(),
    openKeyBytes: (sealed: string) => fromBase64(sealed),
    sealKeyBytes: (k: Uint8Array) => toBase64(k),
    freshBytes: (n: number) => nacl.randomBytes(n),
    direct: { sealForSelf: async (text: string) => `anc3:${text}` },
    db: f.db,
  };
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const internals = crypto as unknown as Record<string, unknown>;
  internals.chainFor = async () => currentChain;
  internals.memberTrustOutcome = async () => ({ kind: "behind" });
  return crypto;
}

/** The own-copy seal the tap makes and the seal path opens, scripted as in queued-send. */
const direct = {
  async sealForSelf(text: string, preview?: unknown, keysIn?: unknown) {
    const body = JSON.stringify({ text, linkPreview: preview, attachmentKeys: keysIn });
    return `self:${Buffer.from(body).toString("base64")}`;
  },
  async openOwn(sealed: string) {
    return JSON.parse(Buffer.from(sealed.slice("self:".length), "base64").toString());
  },
  async openAttachmentKey(sealed: string) {
    return `raw-${sealed}`;
  },
};

const groupCrypto = () => realCrypto();

// ── The tap and the flusher ─────────────────────────────────────────────────

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  outbox,
  attachmentRepo: new AttachmentRepository(f.db as never),
});

let crypto: GroupMessageCryptoAdapter;
beforeEach(() => {
  crypto = groupCrypto();
});

const SENT_AT = "2026-10-31T11:44:00.000Z";
const tap = (messageId: string) =>
  sendTextMessage(
    {
      conversationId: GROUP,
      conversationType: "GROUP",
      userId: ME,
      text: `text of ${messageId}`,
      messageId,
      sentAt: SENT_AT,
      versionId: Buffer.from(messageId).toString("hex").padEnd(32, "0"),
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: direct as never,
      groupCrypto: crypto as never,
      ...repos(),
    },
  );

/** What the scripted server and the scripted member sealing do, per test. */
interface World {
  /** The answer to a `message.create`, by message id; default: lands. */
  createAnswer: (messageId: string) => unknown;
  /** The answer to a `message.edit`; default: lands. */
  editAnswer: () => unknown;
  /** Members whose hand-over is not reachable yet. */
  unreachable: Set<string>;
}
const lands = { server_seq: 5, created_seq: 5, server_timestamp: 1 };
const refusedForGood = () =>
  new RpcError({ code: "TIER_GATE", message: "refused for good", retryable: false });
const transient = () =>
  new RpcError({ code: "SERVER_ERROR", message: "gateway fault", retryable: true });

function startFlusher(world: World, maxAttempts = 8) {
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const prepared: string[] = [];
  const discarded: string[] = [];
  const { deps, emitted } = makeDeps(makeOutbox([]), async () => ({}));
  let calls = 0;
  const live = {
    ...deps,
    outbox,
    db: f.db,
    messageRepo: new MessageRepository(f.db as never),
    rpc: {
      ...deps.rpc,
      invoke: async (op: string, payload: Record<string, unknown>) => {
        calls += 1;
        sent.push({ op, payload: { ...payload } });
        if (op === "message.edit") {
          const answer = world.editAnswer();
          if (answer instanceof Error) throw answer;
          return answer;
        }
        if (op !== "message.create") return {};
        const answer = world.createAnswer(String(payload.message_id));
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    sentCallCount: () => calls,
    sealQueuedSend: (input: never) =>
      sealQueuedSend(input, {
        db: f.db,
        outbox,
        messageRepo: new MessageRepository(f.db as never),
        directCrypto: direct as never,
        groupCrypto: crypto,
        addressedDevices: new MessageAddressedDeviceRepository(f.db as never),
      }),
    // The sealing of the members' envelopes is archive-key-handover's own
    // subject: here it is told apart only by whether it ran at all, and by who it
    // reached. A member who is not reachable yet is left to a row of its own.
    prepareArchiveHandOver: async (
      input: { conversationId: string; request: { user_ids: string[]; minted_key_id?: string } },
      store: (
        tx: unknown,
        sealed: Record<string, unknown>,
        remainder: Record<string, unknown> | null,
      ) => Promise<void>,
    ): Promise<ArchiveHandOverPrepared> => {
      prepared.push(`${input.request.user_ids.join("+")}:${input.request.minted_key_id}`);
      const reached = input.request.user_ids.filter(id => !world.unreachable.has(id));
      if (reached.length === 0) return { kind: "wait", reason: "unreachable" };
      const left = input.request.user_ids.filter(id => world.unreachable.has(id));
      const wire = {
        conversation_id: input.conversationId,
        key_id: input.request.minted_key_id as string,
        entries: reached.map(id => ({
          recipient_device_id: `${id}-phone`,
          share_id: `share-${id}`,
          sealed_share: "sealed",
        })),
      };
      await f.db.runInTransaction(tx =>
        store(
          tx,
          sealedArchiveHandOver({ ...input.request, user_ids: reached } as never, wire) as never,
          left.length === 0 ? null : { ...input.request, user_ids: left },
        ),
      );
      return { kind: "send", wire };
    },
    discardUnsentArchiveKey: ({
      conversationId,
      keyId,
    }: {
      conversationId: string;
      keyId: string;
    }) => {
      discarded.push(keyId);
      return f.db.runInTransaction(async tx => {
        await keys.discardUnsent(conversationId, keyId, tx as never);
      });
    },
  };
  const flusher = OutboxFlusher.create(live as never, {
    backoffMs: [NEVER_RETRY_MS],
    kickDebounceMs: 1,
    maxAttempts,
  });
  flushers.push(flusher);
  return { flusher, sent, prepared, discarded, emitted, started: flusher.start() };
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 4000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};
const quiet = async () => {
  // A few passes' worth of macrotasks: long enough for a wrongly released row
  // to have been sent, short enough to keep the file fast.
  for (let i = 0; i < 400; i++) await new Promise(r => setImmediate(r));
};

type Row = {
  outbox_id: string;
  op: string;
  status: string;
  attempts: number;
  terminal: number;
  failed_reason: string | null;
  next_attempt_at: string | null;
  parent_outbox_id: string | null;
  payload: string;
};
const createRow = (messageId: string) =>
  f.raw
    .prepare(`SELECT * FROM outbox WHERE op = 'message.create' AND idempotency_key = ?`)
    .get(messageId) as Row | undefined;
const handOvers = (parent?: string) =>
  (
    f.raw
      .prepare(`SELECT * FROM outbox WHERE op = '${ARCHIVE_HANDOVER_OP}' ORDER BY rowid`)
      .all() as Row[]
  ).filter(r => parent === undefined || r.parent_outbox_id === parent);
/** Rows exist and every one is closed: `every` on none is not a settled hand-over. */
const allHandOversClosed = () =>
  handOvers().length > 0 && handOvers().every(r => r.status === "FAILED");
const ownersOf = (row: Row) => readArchiveHandOver(JSON.parse(row.payload)).request.user_ids;
const mintedKeyOf = (row: Row) =>
  readArchiveHandOver(JSON.parse(row.payload)).request.minted_key_id;
const messageRow = (id: string) =>
  f.raw
    .prepare(
      `SELECT client_status AS s, client_failed_reason AS r FROM messages WHERE message_id = ?`,
    )
    .get(id) as { s: string; r: string | null };
const heldKeys = async () => (await keys.listForConversation(GROUP)).map(k => k.key_id);
const isSealed = (messageId: string) =>
  (JSON.parse(createRow(messageId)!.payload) as Record<string, unknown>).seal === undefined;
const failedEvents = (emitted: Array<{ topic: string; payload?: unknown }>) =>
  emitted
    .filter(e => e.topic === "outbox_op_failed")
    .map(e => e.payload as { op: string; code: string; exhausted: boolean });

const world = (over: Partial<World> = {}): World => ({
  createAnswer: () => lands,
  editAnswer: () => lands,
  unreachable: new Set(),
  ...over,
});

// ── The rows ────────────────────────────────────────────────────────────────

describe("the rows of a minted key are the message's children", () => {
  it("ONE row, naming every member of the head and the minted key, behind the message's own job", async () => {
    await tap("m-1");
    // The network is down: the message is sealed (the key is minted and its rows
    // queued, in that one transaction) and then waits.
    const w = world({ createAnswer: () => transient() });
    const run = startFlusher(w);
    await run.started;
    await settle(() => createRow("m-1")!.attempts === 1);

    const parent = createRow("m-1")!;
    const rows = handOvers();
    // MUTATION: one row per member again (the loop over users back in
    // `queueArchiveHandOverRows`) — two rows, two sealings, two RPCs.
    expect(rows).toHaveLength(1);
    expect([...ownersOf(rows[0])].sort()).toEqual([BOB, ME].sort());
    const minted = mintedKeyOf(rows[0])!;
    expect(rows[0].parent_outbox_id).toBe(parent.outbox_id);
    expect(rows[0]).toMatchObject({ status: "PENDING", attempts: 0 });
    // The key is on this device, bound; and none of it has been sealed or sent.
    expect(await heldKeys()).toContain(minted);
    expect((await keys.findBinding(GROUP))?.key_id).toBe(minted);
    expect(run.prepared).toEqual([]);
    expect(run.sent.map(s => s.op)).toEqual(["message.create"]);
  });

  it("the outbox spells the hand-over op and the key's place in the payload as the use case writes them", () => {
    // OutboxRepository holds them as strings (a repository imports no use case).
    expect(HANDOVER_OP_SQL).toBe(ARCHIVE_HANDOVER_OP);
    expect(MINTED_KEY_PATH_SQL).toBe(`$.${HANDOVER_KEY}.minted_key_id`);
  });
});

describe("a message refused for good hands over nothing", () => {
  it("closes each row PARENT_FAILED, seals nothing, sends nothing, and takes the key back", async () => {
    await tap("m-1");
    const run = startFlusher(world({ createAnswer: () => refusedForGood() }));
    await run.started;
    // Closed, and said: the refusal is said after its row's settle commits (a settle is its own
    // transaction: `outbox_settled`), and this file's raw connection sees the
    // row's write before that commit.
    await settle(
      () =>
        allHandOversClosed() && failedEvents(run.emitted).some(e => e.op === ARCHIVE_HANDOVER_OP),
    );

    const rows = handOvers();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.terminal).toBe(1);
      expect(row.failed_reason).toBe(`PARENT_FAILED: ${createRow("m-1")!.outbox_id}`);
    }
    // The message says what happened to it.
    expect(messageRow("m-1").s).toBe("FAILED");
    // Said as the terminal failures of rows are, once per row, as a refusal of
    // the parent and not as an exhausted retry.
    const said = failedEvents(run.emitted).filter(e => e.op === ARCHIVE_HANDOVER_OP);
    expect(said).toHaveLength(1);
    for (const e of said) expect(e).toMatchObject({ code: "PARENT_FAILED", exhausted: false });
    // NO KEY LEFT THE DEVICE: nothing was sealed to a member, nothing sent.
    // MUTATION: the hand-over rows are enqueued without `parent_outbox_id` —
    // they are sent whatever became of the message.
    expect(run.prepared).toEqual([]);
    expect(run.sent.map(s => s.op)).toEqual(["message.create"]);
    // And the key is gone from this device with its binding: it sealed nothing
    // that was sent. MUTATION: `takeBackMintedKeyOfClosedHandOver` removed.
    expect(await heldKeys()).toHaveLength(1);
    expect(await keys.findBinding(GROUP)).toBeNull();
  });

  it("the NEXT message mints a key of its own and hands THAT over — it does not adopt the refused one", async () => {
    await tap("m-1");
    const run = startFlusher(
      world({ createAnswer: id => (id === "m-1" ? refusedForGood() : lands) }),
    );
    await run.started;
    await settle(allHandOversClosed);
    const refusedKey = mintedKeyOf(handOvers()[0])!;

    await tap("m-2");
    run.flusher.kick();
    await settle(() => messageRow("m-2").s === "SENT");
    // The second message minted a second key, queued behind ITS job; the
    // refused message's rows stay closed.
    const own = handOvers(createRow("m-2")!.outbox_id);
    expect(own).toHaveLength(1);
    expect([...ownersOf(own[0])].sort()).toEqual([BOB, ME].sort());
    const secondKey = mintedKeyOf(own[0])!;
    expect(secondKey).not.toBe(refusedKey);
    // MUTATION: the key is not taken back — m-2 writes under the refused key
    // as "the group's current one", queues no rows, and the group cannot open it.
    await settle(() => handOvers(createRow("m-2")!.outbox_id).every(r => r.status === "SYNCED"));
    expect(run.sent.filter(s => s.op === ARCHIVE_HANDOVER_OP)).toHaveLength(1);
    expect(run.prepared.map(p => p.split(":")[1])).toEqual([secondKey]);
    expect(await heldKeys()).toContain(secondKey);
    expect(await heldKeys()).not.toContain(refusedKey);
  });

  it("an EDIT that minted a key is the same: refused, its rows close and its key is taken back", async () => {
    await tap("m-1");
    const run = startFlusher(world({ editAnswer: () => refusedForGood() }));
    await run.started;
    await settle(() => messageRow("m-1").s === "SENT");
    await settle(() => handOvers().length === 1 && handOvers().every(r => r.status === "SYNCED"));
    const first = mintedKeyOf(handOvers()[0])!;

    // Bob is removed: the key m-1 was written under can no longer write, so the
    // edit of m-1 mints the next era's — when the outbox seals it.
    currentChain = {
      ...CHAIN,
      head: hash(2),
      hashes: [hash(0), hash(1), hash(2)],
      membersAt: [...CHAIN.membersAt, [member(ME)]],
      members: [member(ME)],
    };
    const shownBefore = f.raw
      .prepare(`SELECT encrypted_content AS c, version_id AS v FROM messages WHERE message_id = ?`)
      .get("m-1") as { c: string; v: string };
    await editMessage(
      { messageId: "m-1", newText: "edited", userId: ME, conversationType: "GROUP" },
      {
        db: f.db,
        directCrypto: direct as never,
        groupCrypto: crypto as never,
        messageRepo: repos().messageRepo,
        outbox,
        now: () => new Date("2026-10-31T11:50:00.000Z"),
      },
    );
    const edit = f.raw.prepare(`SELECT * FROM outbox WHERE op = 'message.edit'`).get() as Row;
    // Sealed at its tap (a public group's edit with nothing ahead of it): minted there, its
    // hand-over queued as its child in the seal's own transaction.
    expect(JSON.parse(edit.payload).seal).toBeUndefined();
    expect(JSON.parse(edit.payload).encrypted_content).toEqual(expect.any(String));
    expect(handOvers(edit.outbox_id)).toHaveLength(1);

    run.flusher.kick();
    // Sent, refused: the row closes and the key goes back.
    await settle(
      () =>
        handOvers(edit.outbox_id).length === 1 &&
        handOvers(edit.outbox_id).every(r => r.status === "FAILED"),
    );
    const second = mintedKeyOf(handOvers(edit.outbox_id)[0])!;
    expect(second).not.toBe(first);
    expect(handOvers(edit.outbox_id)[0].failed_reason).toBe(`PARENT_FAILED: ${edit.outbox_id}`);
    expect(run.prepared.filter(p => p.endsWith(`:${second}`))).toHaveLength(0);
    expect(run.discarded).toEqual([second]);
    expect(await heldKeys()).not.toContain(second);
    expect(await keys.findBinding(GROUP)).toBeNull();
    // The refused edit put the server's version back, named.
    expect(
      f.raw
        .prepare(
          `SELECT encrypted_content AS c, version_id AS v, edit_state AS s FROM messages WHERE message_id = ?`,
        )
        .get("m-1"),
    ).toEqual({ c: shownBefore.c, v: shownBefore.v, s: "FAILED" });
  });

  it("a job that is GONE closes the rows PARENT_MISSING and takes the key back too", async () => {
    await tap("m-1");
    const first = startFlusher(world({ createAnswer: () => transient() }));
    await first.started;
    await settle(() => createRow("m-1")!.attempts === 1);
    await first.flusher.stop();
    // The message's job removed (a wipe) with its children left behind.
    f.raw.prepare(`DELETE FROM outbox WHERE op = 'message.create'`).run();

    const second = startFlusher(world());
    await second.started;
    await settle(allHandOversClosed);
    for (const row of handOvers()) {
      expect(row.terminal).toBe(1);
      expect(row.failed_reason).toMatch(/^PARENT_MISSING/);
    }
    expect(second.prepared).toEqual([]);
    expect(await keys.findBinding(GROUP)).toBeNull();
  });

  it("an admission's hand-over closed with its parent takes no key back: that key is the group's, not minted", async () => {
    // A hand-over owed for an ADMISSION names no minted key: nothing is taken back.
    const held = (await heldKeys())[0];
    const parent = await f.db.runInTransaction(
      async tx =>
        (
          await outbox.enqueue(tx, {
            op: "participant.add",
            idempotency_key: "add-bob",
            conversation_id: GROUP,
            payload: { conversation_id: GROUP },
          })
        ).outbox_id,
    );
    await f.db.runInTransaction(tx =>
      queueArchiveHandOverRows(
        tx,
        { conversations: [GROUP], userIds: [BOB], parentOutboxId: parent, groupId: GROUP },
        outbox,
      ),
    );
    await outbox.markFailed(parent, "rejected:TIER_GATE");
    const run = startFlusher(world());
    await run.started;
    await settle(allHandOversClosed);
    expect(handOvers()[0].failed_reason).toMatch(/^PARENT_FAILED/);
    // MUTATION: the flusher asks whatever the row names.
    expect(run.discarded).toHaveLength(0);
    expect(await heldKeys()).toEqual([held]);
  });

  /** A row of the retired device-admission shape, as an earlier build queued it. */
  const retiredRow = (keyId: string, parentOutboxId?: string) =>
    f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: ARCHIVE_HANDOVER_OP,
        idempotency_key: `handover:${GROUP}:${keyId}:${parentOutboxId ?? "none"}`,
        conversation_id: GROUP,
        ...(parentOutboxId ? { parent_outbox_id: parentOutboxId } : {}),
        payload: {
          conversation_id: GROUP,
          [HANDOVER_KEY]: {
            user_ids: [ME],
            key_id: keyId,
            device_ids: ["new-phone"],
            devices_listed_at: 2,
          },
        },
      }),
    );

  it("a retired device admission's row closed with its refused link takes no key back", async () => {
    // Its row NAMES the key (`key_id`) — the group's, never minted for it.
    const held = (await heldKeys())[0];
    const link = await f.db.runInTransaction(
      async tx =>
        (
          await outbox.enqueue(tx, {
            op: "device.approve",
            idempotency_key: "approve-new-phone",
            payload: { device_id: "new-phone" },
          })
        ).outbox_id,
    );
    await retiredRow(held, link);
    await outbox.markFailed(link, "rejected:DEVICE_LIMIT");
    const run = startFlusher(world());
    await run.started;
    await settle(allHandOversClosed);
    expect(handOvers()[0].failed_reason).toMatch(/^PARENT_FAILED/);
    // MUTATION: the flusher discards the key a row names (`key_id` read as `minted_key_id`) —
    // a refused approval deletes the group's key from the approver.
    expect(run.discarded).toHaveLength(0);
    expect(await heldKeys()).toEqual([held]);
  });

  it("a retired device admission's row still queued is closed by name: nothing sealed or sent", async () => {
    const held = (await heldKeys())[0];
    await retiredRow(held);
    const run = startFlusher(world());
    await run.started;
    await settle(allHandOversClosed);
    // MUTATION: thrown as a plain failure — the row is retried until it runs out of attempts.
    expect(handOvers()[0]).toMatchObject({ status: "FAILED" });
    expect(handOvers()[0].failed_reason).toMatch(new RegExp(`^${HANDOVER_UNREADABLE}`));
    expect(run.prepared).toEqual([]);
    expect(run.discarded).toHaveLength(0);
    expect(await heldKeys()).toEqual([held]);
  });
});

describe("a message PARKED with its key waits for the boot, and its hand-over with it", () => {
  it("the rows wait untouched, the key stays bound, a later message is held parked and takes no key of its own; the boot sends all in order", async () => {
    await tap("m-1");
    const first = startFlusher(world({ createAnswer: () => transient() }), 2);
    await first.started;
    await settle(() => createRow("m-1")!.attempts === 1);
    // A second message is written while the first is still backing off.
    await tap("m-2");
    // The retry of m-1 is its last: it runs out of attempts and is parked.
    f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE op = 'message.create'`).run();
    first.flusher.kick();
    await settle(() => createRow("m-1")!.status === "FAILED");
    expect(createRow("m-1")).toMatchObject({ status: "FAILED", terminal: 0 });

    const minted = mintedKeyOf(handOvers()[0])!;
    // MUTATION: a parked parent cascades its children (the isParkedRow branch removed).
    first.flusher.kick();
    await quiet();
    for (const row of handOvers()) {
      expect(row).toMatchObject({
        status: "PENDING",
        terminal: 0,
        attempts: 0,
        failed_reason: null,
      });
    }
    expect(first.prepared).toEqual([]);
    expect(messageRow("m-1").s).toBe("PARKED");
    expect(await keys.findBinding(GROUP)).toMatchObject({ key_id: minted });

    // m-2 was not sealed — under the bound key it would carry no hand-over of
    // its own — and is drawn parked with the job it waits for, not as a clock.
    // MUTATION: `messageIdsWaitingOn` does not name it.
    expect(isSealed("m-2")).toBe(false);
    expect(first.sent.map(s => s.op)).toEqual(["message.create", "message.create"]);
    expect(messageRow("m-2").s).toBe("PARKED");
    // Nothing the drain could wait for.
    expect(await outbox.countDueOrInflight()).toBe(0);
    await first.flusher.stop();

    // THE BOOT: the parked message is revived; it lands; its rows go; the second
    // message is sealed under the SAME key and adds none.
    await outbox.rehydrateInflightOnBoot();
    const second = startFlusher(world());
    await second.started;
    await settle(() => messageRow("m-2").s === "SENT");
    await settle(() => handOvers().length === 1 && handOvers().every(r => r.status === "SYNCED"));
    expect(second.prepared).toHaveLength(1);
    expect(second.prepared[0].endsWith(`:${minted}`)).toBe(true);
    const order = second.sent.map(s => s.op);
    expect(order.indexOf("message.create")).toBeLessThan(order.indexOf(ARCHIVE_HANDOVER_OP));
    expect((await heldKeys()).length).toBe(2);
    expect(await heldKeys()).toContain(minted);
  });
});

describe("a later message does not seal under a key whose job has not landed", () => {
  it("is held while the minting message backs off; the minting message refused, it mints and hands over its own", async () => {
    await tap("m-1");
    // m-1: a transient fault, then (on the retry) refused for good.
    let answers = 0;
    const run = startFlusher(
      world({
        createAnswer: id => {
          if (id !== "m-1") return lands;
          answers += 1;
          return answers === 1 ? transient() : refusedForGood();
        },
      }),
    );
    await run.started;
    await settle(() => createRow("m-1")!.attempts === 1);
    const refusedKey = mintedKeyOf(handOvers()[0])!;

    await tap("m-2");
    run.flusher.kick();
    await quiet();
    // MUTATION: `AWAITS_MINTED_KEY` dropped from the selector — m-2 seals under
    // the key m-1 minted, adds no rows, and is lost with m-1's refusal.
    expect(isSealed("m-2")).toBe(false);
    expect(messageRow("m-2").s).toBe("PENDING");
    expect(await outbox.countDueOrInflight()).toBe(0);
    expect(await keys.findBinding(GROUP)).toMatchObject({ key_id: refusedKey });

    // The retry of m-1 is answered no.
    f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE op = 'message.create'`).run();
    run.flusher.kick();
    await settle(() => messageRow("m-2").s === "SENT");
    expect(messageRow("m-1").s).toBe("FAILED");
    expect(messageRow("m-1").r).toBe("rejected:TIER_GATE");
    const own = handOvers(createRow("m-2")!.outbox_id);
    expect(own).toHaveLength(1);
    expect(mintedKeyOf(own[0])).not.toBe(refusedKey);
    expect(await heldKeys()).not.toContain(refusedKey);
    // None of the refused message's rows was sent.
    expect(run.prepared.every(p => !p.endsWith(`:${refusedKey}`))).toBe(true);
  });

  it("an EDIT is held the same: it does not seal under a key whose minting message backs off", async () => {
    await tap("m-0");
    const run = startFlusher(world({ createAnswer: id => (id === "m-1" ? transient() : lands) }));
    await run.started;
    await settle(() => messageRow("m-0").s === "SENT");
    await settle(() => handOvers().length === 1 && handOvers().every(r => r.status === "SYNCED"));

    // Bob is removed: m-1 mints the next era's key, and its send backs off.
    currentChain = {
      ...CHAIN,
      head: hash(2),
      hashes: [hash(0), hash(1), hash(2)],
      membersAt: [...CHAIN.membersAt, [member(ME)]],
      members: [member(ME)],
    };
    await tap("m-1");
    run.flusher.kick();
    await settle(() => createRow("m-1")!.attempts === 1);
    const minted = mintedKeyOf(handOvers(createRow("m-1")!.outbox_id)[0])!;
    expect(await keys.findBinding(GROUP)).toMatchObject({ key_id: minted });

    await editMessage(
      { messageId: "m-0", newText: "edited", userId: ME, conversationType: "GROUP" },
      {
        db: f.db,
        directCrypto: direct as never,
        groupCrypto: crypto as never,
        messageRepo: repos().messageRepo,
        outbox,
        now: () => new Date("2026-10-31T11:50:00.000Z"),
      },
    );
    run.flusher.kick();
    await quiet();
    const edit = f.raw.prepare(`SELECT * FROM outbox WHERE op = 'message.edit'`).get() as Row;
    // MUTATION: an edit left out of `AWAITS_MINTED_KEY` — it seals under the key
    // m-1 minted, and is shut to the group if m-1 is refused.
    expect(JSON.parse(edit.payload).seal).toMatchObject({ kind: "group" });
    expect(run.sent.filter(s => s.op === "message.edit")).toHaveLength(0);
  });

  it("the minting message landing releases it, and it adds no rows (the key stands on the first message's)", async () => {
    await tap("m-1");
    let answers = 0;
    const run = startFlusher(
      world({
        createAnswer: id => {
          if (id !== "m-1") return lands;
          answers += 1;
          return answers === 1 ? transient() : lands;
        },
      }),
    );
    await run.started;
    await settle(() => createRow("m-1")!.attempts === 1);
    await tap("m-2");
    run.flusher.kick();
    await quiet();
    expect(isSealed("m-2")).toBe(false);

    f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE op = 'message.create'`).run();
    run.flusher.kick();
    await settle(() => messageRow("m-2").s === "SENT");
    await settle(() => handOvers().length === 1 && handOvers().every(r => r.status === "SYNCED"));
    expect(handOvers().every(r => r.parent_outbox_id === createRow("m-1")!.outbox_id)).toBe(true);
  });

  it("once the minting message has landed, a member who cannot be reached is a row of its own and holds nobody else back", async () => {
    await tap("m-1");
    const run = startFlusher(world({ unreachable: new Set([BOB]) }));
    await run.started;
    await settle(() => messageRow("m-1").s === "SENT");
    // The row went to the member it could reach, in the same sealing that queued
    // Bob's row; Bob's row has been tried and is backing off.
    await settle(() => handOvers().length === 2 && handOvers().some(r => r.status === "SYNCED"));
    await settle(() => handOvers().find(r => ownersOf(r).includes(BOB))?.next_attempt_at != null);
    const first = handOvers().find(r => r.status === "SYNCED")!;
    const bob = handOvers().find(r => r.outbox_id !== first.outbox_id)!;
    expect(ownersOf(first)).toEqual([ME]);
    expect(ownersOf(bob)).toEqual([BOB]);
    // The same key and the same parent: the row is the same hand-over, left over.
    expect(mintedKeyOf(bob)).toBe(mintedKeyOf(first));
    expect(bob.parent_outbox_id).toBe(first.parent_outbox_id);
    expect(bob.status).toBe("PENDING");

    // The next message is not held for Bob's row.
    // MUTATION: the `p.status = 'SYNCED'` exclusion dropped from the condition.
    await tap("m-2");
    run.flusher.kick();
    await settle(() => messageRow("m-2").s === "SENT");
    expect(handOvers()).toHaveLength(2);
  });
});
