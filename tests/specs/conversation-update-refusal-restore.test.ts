/**
 * A group edit the server refused for a fact of its own puts the server's value
 * back on the phone.
 *
 * The run: the owner sets the group's link to a slug another group holds. The
 * edit is written to the local row at once (local-first), the server answers
 * CONFLICT `slug_taken` — for good, never sent again — and nothing else would
 * bring the old link back: the phone would show a link the server never took.
 * The refusal hands the group back as the server holds it (conversation-update
 * `refusedWithGroup`, executed in tests/specs/conversation-update-sql.test.ts
 * for the commit's refusals); the flusher lays it over the row once the edit is
 * marked refused, so the still-pending edits of other columns stay laid over it
 * and the refused one is not among them (`reapplyPendingUpdates`).
 *
 * The REAL flusher, outbox, sync engine, `conversation.updated` apply handler
 * and conversation repository over SQLite; only the transport is scripted.
 * Mutation-checked: `restoreFromRefusal` dropped (the refused link stays), and
 * called before the row is marked refused (the refused link is laid back over
 * its own restore).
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
  refusalRestoreOf,
  restoreRefusedThrough,
  type RefusalRestore,
} from "@/infrastructure/sync/outboxVersion";
import { RpcError } from "@/infrastructure/sync/types";

const ME = "owner";
const CONV = "g1";
const CONV_TOPIC = `conversation/${CONV}`;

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
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, description, slug, is_public, created_by,
                                  created_at, updated_at, server_seq, client_status)
       VALUES (?, 'GROUP', 'Name', 'D0', 'old-link', 1, ?, '', '', 63, 'SYNCED')`,
    )
    .run(CONV, ME);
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

/** The group as the server holds it, at the topic's tip: the old link. */
const serverGroup = (over: Record<string, unknown> = {}) => ({
  conversation_id: CONV,
  conversation_type: "GROUP" as const,
  name: "Name",
  description: "D0",
  slug: "old-link",
  is_public: 1,
  created_by: ME,
  updated_at: "2026-11-04T10:00:00.000Z",
  deleted_at: null,
  status: "ACTIVE" as const,
  server_seq: 64,
  ...over,
});

function engine() {
  const e = new SyncEngine({
    rpc: makeRpc(async () => ({ events: [], latest_seq: 63, has_more: false })),
    db: f.db,
    syncState: new SyncStateRepository(f.db as never),
    emitter: { emit: () => {}, emitImmediate: () => {}, on: () => () => {} },
    deviceId: async () => "phone",
  } as never);
  e.registerHandler(
    "conversation.updated",
    applyConversationUpserted({ conversationRepo: conversations, selfUserId: () => ME } as never),
  );
  return e;
}

/** An edit as the use case makes it: the row, then its outbox row. */
const edit = (key: string, changes: Record<string, unknown>) =>
  f.db.runInTransaction(async tx => {
    await conversations.updateLocal(CONV, changes as never, tx);
    return outbox.enqueue(tx, {
      op: "conversation.update",
      idempotency_key: key,
      conversation_id: CONV,
      payload: { conversation_id: CONV, changes, updated_at: "2026-11-04T10:00:01.000Z" },
    });
  });

const row = () =>
  f.raw
    .prepare(
      `SELECT name, slug, server_seq, client_status FROM conversations WHERE conversation_id = ?`,
    )
    .get(CONV) as { name: string; slug: string; server_seq: number; client_status: string };
const outboxRow = (id: string) =>
  f.raw.prepare(`SELECT status, terminal FROM outbox WHERE outbox_id = ?`).get(id) as {
    status: string;
    terminal: number;
  };

/**
 * The flusher: the FIRST send is refused with `refusal`; a later one is
 * answered with a retryable failure (it waits for its backoff), so what the row shows after the
 * first refusal is what a refusal leaves, not a second one's. `restored`
 * counts the restores laid.
 */
function startFlusher(refusal: () => { code: string; message: string; details: unknown }) {
  const e = engine();
  const state = { restored: 0, sent: 0 };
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
      restoreRefused: async (r: RefusalRestore) => {
        await restoreRefusedThrough(e)(r);
        state.restored++;
      },
      rpc: {
        invoke: async () => {
          state.sent++;
          if (state.sent > 1) {
            throw new RpcError({ code: "SERVER_ERROR", message: "down", retryable: true } as never);
          }
          const r = refusal();
          throw new RpcError({
            code: r.code,
            message: r.message,
            retryable: false,
            details: r.details,
          } as never);
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return { started: flusher.start(), state };
}

const slugTaken = (restore: Record<string, unknown> | null) => ({
  code: "CONFLICT",
  message: "slug_taken",
  details: {
    reason: "slug_taken",
    ...(restore && {
      topic: CONV_TOPIC,
      server_seq: 64,
      restore: { type: "conversation.updated", data: restore },
    }),
  },
});

it("a taken link: refused for good, the old link is back on the row, synced", async () => {
  const { outbox_id } = await edit("slug-1", { slug: "taken" });
  expect(row()).toMatchObject({ slug: "taken", client_status: "PENDING" });

  const { started, state } = startFlusher(() => slugTaken(serverGroup()));
  await started;
  await until(() => state.restored === 1);

  // MUTATION: restoreFromRefusal dropped — the refused link stays, PENDING.
  expect(outboxRow(outbox_id)).toEqual({ status: "FAILED", terminal: 1 });
  expect(row()).toEqual({
    name: "Name",
    slug: "old-link",
    server_seq: 64,
    client_status: "SYNCED",
  });
  expect(state.sent).toBe(1);
});

it("the restore does not take back this device's other pending edit, and not the refused one", async () => {
  // A second edit, of another column, waiting behind the first (the outbox's order is
  // per key; distinct columns are distinct decisions here).
  const first = await edit("slug-1", { slug: "taken" });
  await edit("name-1", { name: "Mine" });

  const { started, state } = startFlusher(() => slugTaken(serverGroup()));
  await started;
  await until(() => state.restored >= 1);

  // The slug is the server's; the pending rename is laid back over the restore.
  // MUTATION: the restore applied before the row is marked refused — the
  // refused slug is laid back over its own restore.
  expect(outboxRow(first.outbox_id).terminal).toBe(1);
  expect(row()).toMatchObject({ slug: "old-link", name: "Mine" });
});

it("a refusal that carries no group (the caller is outside it) changes nothing on the row", async () => {
  await edit("slug-1", { slug: "taken" });
  const { started, state } = startFlusher(() => slugTaken(null));
  await started;
  await until(() => state.sent === 1);
  await sleep(50);

  expect(state.restored).toBe(0);
  expect(row().slug).toBe("taken");
});

describe("refusalRestoreOf", () => {
  it("reads the restore a refusal carries, and null when it carries none", () => {
    expect(refusalRestoreOf({ reason: "slug_taken" })).toBeNull();
    expect(refusalRestoreOf(undefined)).toBeNull();
    expect(
      refusalRestoreOf({
        reason: "slug_taken",
        topic: CONV_TOPIC,
        server_seq: 64,
        restore: { type: "conversation.updated", data: { name: "x" } },
      }),
    ).toEqual({
      topic: CONV_TOPIC,
      serverSeq: 64,
      type: "conversation.updated",
      data: { name: "x" },
    });
  });

  it("a restore that does not say where or what is a server bug, said by throwing", () => {
    expect(() =>
      refusalRestoreOf({ restore: { type: "conversation.updated", data: {} } }),
    ).toThrow();
    expect(() =>
      refusalRestoreOf({ topic: CONV_TOPIC, server_seq: 1, restore: { type: "x" } }),
    ).toThrow();
  });
});
