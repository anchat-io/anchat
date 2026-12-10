/**
 * A group edit refused as stale leaves the server's value on the phone, even
 * when the newer edit reached the phone first.
 *
 * The run: the Pixel renames the group offline to 'G' (base 63). Online, its
 * row goes INFLIGHT; the other phone's rename at seq 64 arrives on the feed
 * first, is written, and the Pixel's own pending 'G' is laid back over it
 * (`reapplyPendingUpdates`: this device's word, still on its way). The server
 * then refuses 'G' `stale_write` — and the same seq-64 event, delivered again
 * on the conversation topic, lost the row's compare (`>`): equal. The Pixel
 * showed 'G', PENDING, for good. `convergeStaleWriteThrough` assumed the newer
 * event comes after the refusal; here it came before.
 *
 * The end state, held here: an event at the row's own seq is applied again (it
 * is the server's state at that seq, and a still-pending edit is laid back over
 * it), and the refusal hands the group back as the server holds it, stamped
 * with the conversation topic's tip (conversation-update `staleRestore`,
 * executed in conversation-update-sql.test.ts).
 *
 * The REAL flusher, outbox, sync engine, `conversation.updated` apply handler
 * and conversation repository over SQLite; only the transport is scripted.
 * Mutation-checked: the compare back to `>` (the race, the refused duplicate),
 * and the restore dropped or stamped with the refusal's own seq (the later
 * edit of another field).
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeRpc } from "../helpers/sync";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { applyConversationUpserted } from "@/infrastructure/sync/applyHandlers/conversations";
import {
  convergeStaleWriteThrough,
  type StaleWriteRefusal,
} from "@/infrastructure/sync/outboxVersion";
import { RpcError } from "@/infrastructure/sync/types";

const ME = "pixel-admin";
const CONV = "g1";
const CONV_TOPIC = `conversation/${CONV}`;
const FEED = `user/${ME}/feed`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 1_500) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let conversations: ConversationRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  conversations = new ConversationRepository(f.db as never);
  // The group as both phones last read it: renamed at 63.
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, description, created_by,
                                  created_at, updated_at, server_seq, client_status)
       VALUES (?, 'GROUP', 'N63', 'D0', 'owner', '', '', 63, 'SYNCED')`,
    )
    .run(CONV);
  f.raw
    .prepare(`INSERT INTO local_sync_state (topic, last_seq, last_synced_at) VALUES (?, 63, '')`)
    .run(CONV_TOPIC);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

/** The server's row at `seq`, as `conversation.updated` carries it on every topic. */
const groupAt = (seq: number, name: string, description = "D0") => ({
  conversation_id: CONV,
  conversation_type: "GROUP" as const,
  name,
  description,
  created_by: "owner",
  updated_at: "2026-11-01T14:33:33.000Z",
  deleted_at: null,
  status: "ACTIVE" as const,
  server_seq: seq,
});
const updated = (topic: string, seq: number, data: Record<string, unknown>) => ({
  event_id: `${topic}:${seq}`,
  topic,
  seq,
  type: "conversation.updated",
  data,
  server_timestamp: 0,
});

/**
 * The server's topics, as the phone reads them: each a list of events, served
 * from the cursor the engine asks with.
 */
function engineOver(log: Record<string, ReturnType<typeof updated>[]>) {
  const engine = new SyncEngine({
    rpc: makeRpc(async (topic, since) => {
      const events = (log[topic] ?? []).filter(e => e.seq > since);
      return {
        events,
        latest_seq: Math.max(0, ...(log[topic] ?? []).map(e => e.seq)),
        has_more: false,
      };
    }),
    db: f.db,
    syncState: new SyncStateRepository(f.db as never),
    emitter: { emit: () => {}, emitImmediate: () => {}, on: () => () => {} },
    deviceId: async () => "pixel",
  } as never);
  engine.registerHandler(
    "conversation.updated",
    applyConversationUpserted({ conversationRepo: conversations, selfUserId: () => ME } as never),
  );
  return engine;
}

/** The Pixel's rename, as the use case makes it: the row, then its outbox row. */
const rename = (name: string) =>
  f.db.runInTransaction(async tx => {
    await conversations.updateLocal(CONV, { name }, tx);
    return outbox.enqueue(tx, {
      op: "conversation.update",
      idempotency_key: `rename-${name}`,
      conversation_id: CONV,
      payload: {
        conversation_id: CONV,
        changes: { name },
        updated_at: "2026-11-01T14:33:32.000Z",
      },
    });
  });

const row = () =>
  f.raw
    .prepare(
      `SELECT name, description, server_seq, client_status FROM conversations WHERE conversation_id = ?`,
    )
    .get(CONV) as { name: string; description: string; server_seq: number; client_status: string };
const statusOf = (id: string) =>
  (f.raw.prepare(`SELECT status FROM outbox WHERE outbox_id = ?`).get(id) as { status: string })
    .status;

/**
 * The flusher, whose one send waits until `answer` is called with what the
 * server says; a stale refusal converges through `engine`, as the composition
 * root wires it.
 */
function startFlusher(engine: SyncEngine) {
  let answer: (refusal: Record<string, unknown>) => void = () => {};
  const sent: Record<string, unknown>[] = [];
  let converged = false;
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
      convergeStaleWrite: async (r: StaleWriteRefusal) => {
        await convergeStaleWriteThrough(engine)(r);
        converged = true;
      },
      rpc: {
        invoke: async (_op: string, payload: Record<string, unknown>) => {
          sent.push(payload);
          const details = await new Promise<Record<string, unknown>>(r => (answer = r));
          throw new RpcError({
            code: "CONFLICT",
            message: "stale_write",
            retryable: false,
            details,
          });
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return {
    started: flusher.start(),
    sent,
    refuse: (details: Record<string, unknown>) => answer(details),
    converged: () => converged,
  };
}

/** The server's refusal of the Pixel's rename, as conversation-update builds it. */
const staleRefusal = (serverSeq: number, restore: Record<string, unknown> | null) => ({
  reason: "stale_write",
  topic: CONV_TOPIC,
  base_seq: 63,
  server_seq: serverSeq,
  restore: restore && { type: "conversation.updated", data: restore },
});

it("the race: the other phone's rename applied while the Pixel's was in flight, then refused — the Pixel shows the server's name", async () => {
  const other = groupAt(64, "Other");
  const engine = engineOver({
    [FEED]: [updated(FEED, 1, other)],
    [CONV_TOPIC]: [updated(CONV_TOPIC, 64, other)],
  });
  const { outbox_id } = await rename("G");
  const pixel = startFlusher(engine);
  await pixel.started;
  // In flight means on the wire: the claim's write shows before its commit, and the send after.
  await until(() => statusOf(outbox_id) === "INFLIGHT" && pixel.sent.length > 0);
  expect(pixel.sent[0]).toMatchObject({ base_seq: 63, changes: { name: "G" } });

  // 14:33:33 — the other phone's rename reaches the Pixel's feed first; its
  // own rename is still in flight, so it is laid back over it.
  await engine.syncTopic(FEED);
  expect(row()).toMatchObject({ name: "G", server_seq: 64, client_status: "PENDING" });

  // 14:33:34 — refused, with the group as the server holds it (at the tip, 64);
  // the converge then reads the conversation topic, which delivers 64 again.
  pixel.refuse(staleRefusal(64, groupAt(64, "Other")));
  await until(() => pixel.converged());

  // MUTATION: the compare back to `>` — both the restore and the re-delivery
  // are at the seq the row stands at, and 'G' stays, PENDING, for good.
  expect(statusOf(outbox_id)).toBe("FAILED");
  expect(row()).toEqual({
    name: "Other",
    description: "D0",
    server_seq: 64,
    client_status: "SYNCED",
  });
});

it("a later edit of another field the Pixel already holds under its pending name: the restore, at the tip, still brings the name back", async () => {
  const renamed = groupAt(64, "Other");
  const described = groupAt(65, "Other", "D65");
  // Both reached the Pixel on the conversation topic while its rename was in
  // flight: the converge's read of it finds nothing new.
  const engine = engineOver({
    [CONV_TOPIC]: [updated(CONV_TOPIC, 64, renamed), updated(CONV_TOPIC, 65, described)],
  });
  const { outbox_id } = await rename("G");
  const pixel = startFlusher(engine);
  await pixel.started;
  await until(() => statusOf(outbox_id) === "INFLIGHT");
  await engine.syncTopic(CONV_TOPIC);
  expect(row()).toMatchObject({ name: "G", description: "D65", server_seq: 65 });

  // The name was last decided at 64 (the refusal's server_seq); the group the
  // server hands back is stamped with its topic's tip, 65.
  pixel.refuse(staleRefusal(64, groupAt(65, "Other", "D65")));
  await until(() => pixel.converged());

  // MUTATION: the restore dropped, or stamped with the refusal's 64 — it loses
  // to the row's 65, nothing on the topic is new, and 'G' stays.
  expect(row()).toEqual({
    name: "Other",
    description: "D65",
    server_seq: 65,
    client_status: "SYNCED",
  });
});

it("a duplicate delivery at the row's seq while the edit is still on its way keeps the edit", async () => {
  await rename("G");
  const event = (tx: Parameters<Parameters<typeof f.db.runInTransaction>[0]>[0]) =>
    conversations.upsertFromSync(groupAt(64, "Other"), tx);
  await f.db.runInTransaction(event);
  expect(row()).toMatchObject({ name: "G", server_seq: 64, client_status: "PENDING" });

  // The same event, on the other topic.
  await f.db.runInTransaction(event);

  // MUTATION: an equal seq applied without the pending edit laid back — the
  // name jumps back to the other phone's while 'G' is still being sent.
  expect(row()).toEqual({
    name: "G",
    description: "D0",
    server_seq: 64,
    client_status: "PENDING",
  });
});

it("a duplicate delivery at the row's seq after the edit was refused brings the server's value back", async () => {
  const { outbox_id } = await rename("G");
  const event = (tx: Parameters<Parameters<typeof f.db.runInTransaction>[0]>[0]) =>
    conversations.upsertFromSync(groupAt(64, "Other"), tx);
  await f.db.runInTransaction(event);
  expect(row()).toMatchObject({ name: "G", server_seq: 64 });
  // Refused with nothing to restore (a refusal built before the restore, say).
  f.raw
    .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE outbox_id = ?`)
    .run(outbox_id);

  await f.db.runInTransaction(event);

  // MUTATION: the compare back to `>` — the duplicate is skipped, 'G' stays.
  expect(row()).toEqual({
    name: "Other",
    description: "D0",
    server_seq: 64,
    client_status: "SYNCED",
  });
});
