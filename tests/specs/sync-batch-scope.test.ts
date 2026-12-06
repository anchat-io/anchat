/**
 * A sync batch holds the sync's own applies, and nothing else.
 *
 * The sync pass holds its coalescing batch from its first apply to its end, across
 * every later topic's round trip (a message is drawn only once the pages its
 * render depends on have landed). The batch was the emitter's one global buffer, so it
 * held every OTHER writer's emits for that whole time too: a private group's message the
 * mailbox opened when its key landed was committed and not drawn (no `messages_changed`
 * reached the open chat until the user sent something), and an accept queued in the
 * outbox did not wake the flusher (`outbox_changed`) until the pass ended or its 30 s idle
 * tick came (`glog.accept_queued` → `glog.accept_landed`, 26 s).
 *
 * The snapshot backfill keeps a batch that holds everything (`all`): a whole-device
 * replay, under the restore cover.
 */
import { ChangeEmitter, SYNC_APPLY_ORIGIN } from "@/infrastructure/db/changeEmitter";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const flush = () => new Promise<void>(r => setTimeout(r, 0));

function heard(e: ChangeEmitter, topics: string[]) {
  const got: { topic: string; payload: unknown }[] = [];
  for (const topic of topics) e.on(topic, (payload: unknown) => got.push({ topic, payload }));
  return got;
}

describe("ChangeEmitter batch scopes", () => {
  it("a sync batch buffers the sync's applies and dispatches every other origin at once", async () => {
    const e = new ChangeEmitter();
    const got = heard(e, ["messages_changed:c1", "messages_changed:c2", "outbox_changed"]);
    e.beginBatch("sync");
    e.emitMany([{ topic: "messages_changed:c1", payload: { messageId: "s" } }], SYNC_APPLY_ORIGIN);
    e.emitMany([{ topic: "messages_changed:c2", payload: { messageId: "held" } }], null);
    e.emit("outbox_changed", { changedRows: 1 }, "send-text");
    await flush();
    // MUTATION: `buffers` ignores the scope — the held message and the outbox kick wait.
    expect(got).toEqual([
      { topic: "messages_changed:c2", payload: { messageId: "held" } },
      { topic: "outbox_changed", payload: { changedRows: 1 } },
    ]);
    e.endBatch("sync");
    await flush();
    // The sync's own apply, flushed once, payload-less (the hooks' full re-query).
    expect(got[2]).toEqual({ topic: "messages_changed:c1", payload: undefined });
    expect(got).toHaveLength(3);
  });

  it("an all batch still buffers every origin", async () => {
    const e = new ChangeEmitter();
    const got = heard(e, ["messages_changed:c2"]);
    await e.runCoalesced(async () => {
      e.emitMany([{ topic: "messages_changed:c2", payload: { messageId: "x" } }], null);
      await flush();
      expect(got).toEqual([]);
    });
    await flush();
    expect(got).toEqual([{ topic: "messages_changed:c2", payload: undefined }]);
  });

  it("nested scopes flush once, when the last of either closes", async () => {
    const e = new ChangeEmitter();
    const got = heard(e, ["a", "b"]);
    e.beginBatch("sync");
    e.beginBatch();
    e.emit("a", undefined, null);
    e.endBatch("sync");
    await flush();
    // The all batch is still open: nothing goes.
    expect(got).toEqual([]);
    e.emit("b", undefined, SYNC_APPLY_ORIGIN);
    e.endBatch();
    await flush();
    expect(got.map(g => g.topic).sort()).toEqual(["a", "b"]);
    // Closed: an emit is dispatched with its payload.
    e.emit("a", { n: 1 });
    await flush();
    expect(got[2]).toEqual({ topic: "a", payload: { n: 1 } });
  });

  it("an end of a scope that is not open closes nothing", async () => {
    const e = new ChangeEmitter();
    const got = heard(e, ["a"]);
    e.beginBatch("sync");
    // MUTATION: one depth for both scopes — this closes the sync batch.
    e.endBatch();
    e.emit("a", undefined, SYNC_APPLY_ORIGIN);
    await flush();
    expect(got).toEqual([]);
    e.endBatch("sync");
    await flush();
    expect(got).toHaveLength(1);
  });
});

describe("LocalDb hands a transaction's origin to the emitter", () => {
  let fx: LocalDbFixture;
  beforeEach(async () => {
    fx = await makeLocalDb();
  });
  afterEach(async () => {
    await fx.close();
  });

  it("a sync batch holds a sync transaction's emits, not another's", async () => {
    const got = heard(fx.emitter, ["messages_changed:sync", "messages_changed:mailbox"]);
    fx.emitter.beginBatch("sync");
    await fx.db.runInTransaction(
      async tx => tx.emit("messages_changed:sync", { messageId: "s" }),
      { origin: SYNC_APPLY_ORIGIN },
    );
    await fx.db.runInTransaction(async tx =>
      tx.emit("messages_changed:mailbox", { messageId: "m" }),
    );
    await flush();
    // MUTATION: LocalDb drops the origin — the sync's own apply is drawn inside its pass.
    expect(got).toEqual([{ topic: "messages_changed:mailbox", payload: { messageId: "m" } }]);
    fx.emitter.endBatch("sync");
    await flush();
    expect(got[1]).toEqual({ topic: "messages_changed:sync", payload: undefined });
  });
});
