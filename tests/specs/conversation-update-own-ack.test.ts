/**
 * An own group edit's ack never moves the row's applied version (found while versioning conversation.update).
 *
 * `markUpdateSynced` raised the local conversation row's `server_seq` to the
 * seq the server gave THIS device's edit. A change another admin committed
 * just below that seq, not yet applied here, then lost the row's
 * last-writer-wins compare — and so did the own echo that carries it in its
 * full row, equal to the raised seq. The device showed the group's old name
 * for good while every other member showed the new one.
 *
 * The end state: the row's `server_seq` is only what this device applied from
 * the server; the edit's own echo moves it. What the raise was guarding — a
 * second quick own edit still in the outbox when the first's echo arrives —
 * is kept by laying the still-pending edit back over the synced row
 * (`ConversationRepository.upsertFromSync`).
 *
 * The REAL flusher, outbox and conversation repository over SQLite; only the
 * transport is scripted. Mutation-checked: the ack written back again, and the
 * pending edit not laid back.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";

const ME = "admin-b";
const CONV = "g1";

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
      `INSERT INTO conversations (conversation_id, conversation_type, name, description, created_by,
                                  created_at, updated_at, server_seq, client_status)
       VALUES (?, 'GROUP', 'N0', 'D0', 'owner', '', '', 40, 'SYNCED')`,
    )
    .run(CONV);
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

/** This device's edit, as the use case makes it: the row, then its outbox row. */
const edit = (changes: { name?: string; description?: string }, key: string) =>
  f.db.runInTransaction(async tx => {
    await conversations.updateLocal(CONV, changes, tx);
    return outbox.enqueue(tx, {
      op: "conversation.update",
      idempotency_key: key,
      conversation_id: CONV,
      payload: { conversation_id: CONV, changes, updated_at: "2026-10-31T10:00:00.000Z" },
    });
  });

/** The server's full row at `seq`, as conversation.updated carries it. */
const event = (seq: number, name: string, description: string) =>
  f.db.runInTransaction(tx =>
    conversations.upsertFromSync(
      {
        conversation_id: CONV,
        conversation_type: "GROUP",
        name,
        description,
        created_by: "owner",
        updated_at: "2026-10-31T10:00:00.000Z",
        server_seq: seq,
      },
      tx,
    ),
  );

const row = () =>
  f.raw
    .prepare(
      `SELECT name, description, server_seq, client_status FROM conversations WHERE conversation_id = ?`,
    )
    .get(CONV) as { name: string; description: string; server_seq: number; client_status: string };
const statusOf = (id: string) =>
  (f.raw.prepare(`SELECT status FROM outbox WHERE outbox_id = ?`).get(id) as { status: string })
    .status;

function startFlusher(invoke: (op: string, payload: Record<string, unknown>) => Promise<unknown>) {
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
      rpc: {
        invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

it("another admin's change committed below this device's own acked edit lands, and the own echo after it", async () => {
  // B changes the description; the server orders it at 46. A's rename had
  // committed at 45, and B has not applied it yet.
  const { outbox_id } = await edit({ description: "D-B" }, "edit-b");
  await startFlusher(async () => ({ ok: true, server_seq: 46 }));
  await until(() => statusOf(outbox_id) === "SYNCED");

  // MUTATION: the ack written back (markUpdateSynced) — the row reads 46, and
  // both events below lose to it: the group keeps the name N0 here alone.
  expect(row().server_seq).toBe(40);

  await event(45, "N-A", "D0");
  expect(row()).toMatchObject({ name: "N-A", server_seq: 45 });

  await event(46, "N-A", "D-B");
  expect(row()).toEqual({
    name: "N-A",
    description: "D-B",
    server_seq: 46,
    client_status: "SYNCED",
  });
});

it("a second quick own edit, still on its way, survives the first one's echo", async () => {
  const first = await edit({ name: "one" }, "edit-1");
  const second = await edit({ name: "two" }, "edit-2");
  let releaseSecond: (v: unknown) => void = () => {};
  await startFlusher(async (_op, payload) => {
    if ((payload.changes as { name: string }).name === "one") return { ok: true, server_seq: 41 };
    return new Promise(r => (releaseSecond = r));
  });
  await until(
    () => statusOf(first.outbox_id) === "SYNCED" && statusOf(second.outbox_id) === "INFLIGHT",
  );

  // The first edit's echo: the server's row as of 41, applied version and all.
  await event(41, "one", "D0");

  // MUTATION: the pending edit not laid back — the name goes back to "one"
  // until the second edit's echo, the "second change reverts" race.
  expect(row()).toMatchObject({ name: "two", server_seq: 41, client_status: "PENDING" });

  releaseSecond({ ok: true, server_seq: 42 });
  await until(() => statusOf(second.outbox_id) === "SYNCED");
  await event(42, "two", "D0");
  expect(row()).toEqual({
    name: "two",
    description: "D0",
    server_seq: 42,
    client_status: "SYNCED",
  });
});

it("an edit the server refused is not laid back: the server's value stands", async () => {
  const { outbox_id } = await edit({ name: "refused" }, "edit-r");
  f.raw
    .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE outbox_id = ?`)
    .run(outbox_id);

  await event(41, "N-A", "D0");

  // MUTATION: a refused edit laid back — the device shows a name the server
  // never took.
  expect(row()).toMatchObject({ name: "N-A", client_status: "SYNCED" });
});

it("an edit parked to be sent again at boot is still this device's word, and is laid back", async () => {
  const { outbox_id } = await edit({ name: "parked" }, "edit-p");
  f.raw
    .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 0 WHERE outbox_id = ?`)
    .run(outbox_id);

  await event(41, "N-A", "D0");

  expect(row()).toMatchObject({ name: "parked", server_seq: 41, client_status: "PENDING" });
});
