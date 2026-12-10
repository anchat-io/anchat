/**
 * A directory record the server already holds as new: any device of the
 * account publishes, and directory-publish refuses a record not newer than the held one with
 * `DIRECTORY_RECORD_STALE` (final). That is an expected outcome, not a failure: the flusher closes
 * the row as refused, says it in the log by name, and tells no compensation handler.
 *
 * Real SQLite, the real repository and flusher; the server is a scripted answer.
 */
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
});

async function sendRefused(answer: () => Promise<unknown>) {
  await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "directory.publish",
      idempotency_key: "directory_publish_1",
      payload: { record: { form: "code", blob: "b", tag: "t", door_min: 1 } },
    }),
  );
  const failed: unknown[] = [];
  f.emitter.on("outbox_op_failed", (p?: unknown) => failed.push(p));
  const base = makeDeps(makeOutbox([]), async () => ({})).deps;
  flusher = OutboxFlusher.create(
    {
      ...base,
      outbox,
      db: f.db,
      emitter: f.emitter,
      sentCallCount: () => 0,
      rpc: {
        invoke: async () => answer(),
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  const row = () =>
    f.raw.prepare(`SELECT status, terminal FROM outbox WHERE op = 'directory.publish'`).get() as {
      status: string;
      terminal: number;
    };
  // Until the refusal is settled: past PENDING and past INFLIGHT. A fixed pause after
  // PENDING was a race under a loaded run (the settle landed after it).
  for (let i = 0; i < 600 && ["PENDING", "INFLIGHT"].includes(row().status); i++)
    await new Promise(r => setTimeout(r, 5));
  return { failed, row: row() };
}

it("a record refused stale is closed as refused, named in the log, and tells no compensation handler", async () => {
  const info = jest.spyOn(logger, "info");
  const { failed, row } = await sendRefused(async () => {
    throw new RpcError({
      code: "DIRECTORY_RECORD_STALE",
      message: "stale",
      retryable: false,
      details: { reason: "directory_record_stale" },
    });
  });
  expect(row).toEqual({ status: "FAILED", terminal: 1 });
  // The row is settled, then the refusal is named in the log: wait for the log as well,
  // never assume it was written with the row (a loaded run saw it a beat later).
  const named = () => info.mock.calls.some(c => c[0] === "directory.publish_stale");
  for (let i = 0; i < 600 && !named(); i++) await new Promise(r => setTimeout(r, 5));
  // MUTATION (no branch for it): the generic refusal path tells `outbox_op_failed`, read as a
  // failure of the user's write, for what is another device's newer record.
  expect(failed).toEqual([]);
  expect(named()).toBe(true);
  info.mockRestore();
});
