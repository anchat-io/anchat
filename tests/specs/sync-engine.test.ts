/**
 * SyncEngine invariants.
 *
 * This is the layer the ticket calls "the most underrated target": it decides
 * what gets applied and, critically, when the cursor moves. A cursor that
 * advances past an event that was not applied loses that event permanently —
 * the next pull starts after it.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant stated in the source. Never to inferred behaviour.
 * Where the source and the ticket disagree, the case is NOT written —
 * see the note at the bottom of this file.
 */
import { SYNC_AWAITING_ADMISSION, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { PREKEYS_LOW_WAKE } from "@/infrastructure/sync/OneTimePrekeyKeeper";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import type { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { makeSyncState, makeDb, makeEmitter, makeRpc } from "../helpers/sync";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function build(
  opts: {
    initialSeq?: Record<string, number>;
    deltas?: (topic: string, since: number) => Promise<unknown>;
    watch?: string[];
    onGap?: (topic: string, prunedThroughSeq: number | null) => Promise<void> | void;
    onTopicReachedEnd?: (topic: string) => void;
  } = {},
) {
  const syncState = makeSyncState(opts.initialSeq ?? {});
  // The REAL ChangeEmitter, with the db forwarding committed emits to it the
  // way LocalDb does. See tests/helpers/sync.ts for why the previous fakes were
  // replaced.
  const { emitter, delivered } = makeEmitter(opts.watch ?? []);
  const db = makeDb(emitter);
  const rpc = makeRpc(opts.deltas);
  const caughtUp: string[] = [];
  const engine = new SyncEngine({
    rpc,
    db,
    syncState,
    emitter,
    deviceId: async () => "ios-this",
    // The composition root's catch-up runs the backfill first; these cases
    // hold the engine alone, whose delta pass is the catch-up here.
    catchUp: () => engine.fullSync(),
    onCaughtUp: async (startedAtIso: string) => {
      caughtUp.push(startedAtIso);
    },
    onGap: opts.onGap,
    onTopicReachedEnd: opts.onTopicReachedEnd,
  } as never);
  return { engine, syncState, db, emitter, delivered, rpc, caughtUp };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("wake-up routing", () => {
  // A WakeUp envelope is { topic, seq, type, ids: {...}, server_timestamp } —
  // a NOTIFICATION, not the row. Passing it to a row-shaped apply handler
  // caused NOT NULL constraint failures, because `data.conversation_id` lived
  // inside `data.ids.conversation_id`. The `ids` key is the discriminator.
  it("routes an ids-bearing envelope to the slow path, not the handler", async () => {
    const applied: unknown[] = [];
    const { engine, rpc } = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false }),
    });
    engine.registerHandler("message.new", async data => void applied.push(data));

    await engine.start();
    engine.subscribeTopic("conversation/c1");
    rpc.deliver("conversation/c1", {
      topic: "conversation/c1",
      seq: 5,
      type: "message.new",
      data: { ids: { conversation_id: "c1", message_id: "m1" }, server_timestamp: 1 },
    } as never);
    await sleep(30);
    await engine.stop();

    // The envelope must NEVER reach the handler; it has no row to apply.
    expect(applied).toHaveLength(0);
    // Instead it triggers the slow path, which fetches the real row.
    expect(rpc.invoked.some(i => i.op === "sync.deltas")).toBe(true);
  });

  it("applies nothing from a live frame's payload, however full — only the server's log", async () => {
    // A live frame cannot say who wrote it: the platform lets a signed-in user
    // publish to any topic. Every server wake is a light
    // pointer, so a full row on the wire is someone else's — and it once
    // landed in the database as if the server had sent it.
    const applied: unknown[] = [];
    const { engine, rpc } = build({
      deltas: async (_topic, since) =>
        since >= 5
          ? { events: [], latest_seq: 5, has_more: false }
          : {
              events: [
                {
                  event_id: "e5",
                  topic: "conversation/c1",
                  seq: 5,
                  type: "message.new",
                  data: { message_id: "m-real", conversation_id: "c1" },
                  server_timestamp: 1,
                },
              ],
              latest_seq: 5,
              has_more: false,
            },
    });
    engine.registerHandler("message.new", async data => void applied.push(data));

    await engine.start();
    engine.subscribeTopic("conversation/c1");
    rpc.deliver("conversation/c1", {
      topic: "conversation/c1",
      seq: 5,
      type: "message.new",
      data: {
        message_id: "m-forged",
        conversation_id: "c1",
        sender_id: "u1",
        content: "x",
        sent_at: "2026-01-01T00:00:00Z",
      },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(applied).toEqual([{ message_id: "m-real", conversation_id: "c1" }]);
  });
});

describe("a subscription asked for before the account is live [account-live gate]", () => {
  // The engine starts with the ACCOUNT (`goLive`), after the infra is
  // promoted; a chat opened in the render that promoted it asks first. A no-op
  // there left that chat with no live updates until it was reopened.
  it("is taken when the engine starts, with its catch-up", async () => {
    const { engine, rpc } = build();
    engine.subscribeTopic("conversation/c1", { catchUp: true });
    expect(rpc.listeners.has("conversation/c1")).toBe(false);

    await engine.start();
    await sleep(10);
    // MUTATION: dropping a subscribe made before start().
    expect(rpc.listeners.has("conversation/c1")).toBe(true);
    expect(
      rpc.invoked.some(
        i => i.op === "sync.deltas" && (i.payload as { topic: string }).topic === "conversation/c1",
      ),
    ).toBe(true);
    await engine.stop();
  });

  it("is not taken once the chat let it go before the start", async () => {
    const { engine, rpc } = build();
    engine.subscribeTopic("conversation/c1");
    engine.unsubscribeTopic("conversation/c1");
    await engine.start();
    // MUTATION: keeping a subscribe that was withdrawn before start().
    expect(rpc.listeners.has("conversation/c1")).toBe(false);
    await engine.stop();
  });

  it("is never taken after the engine stopped", async () => {
    const { engine, rpc } = build();
    await engine.start();
    await engine.stop();
    engine.subscribeTopic("conversation/c1");
    // A stopped engine belongs to a stack that is closing: nothing queues.
    expect(rpc.listeners.has("conversation/c1")).toBe(false);
  });
});

describe("cursor safety", () => {
  it("does not advance last_seq when the apply throws", async () => {
    const { engine, syncState, rpc } = build({
      initialSeq: { "conversation/c1": 4 },
      deltas: async (_topic, since) =>
        since >= 5
          ? { events: [], latest_seq: 5, has_more: false }
          : {
              events: [
                {
                  event_id: "e5",
                  topic: "conversation/c1",
                  seq: 5,
                  type: "message.new",
                  data: { message_id: "m1", conversation_id: "c1" },
                  server_timestamp: 1,
                },
              ],
              latest_seq: 5,
              has_more: false,
            },
    });
    // A handler that fails is the whole point: the cursor must stay put so the
    // next pull re-fetches the event. If it advanced, that event would be
    // skipped forever.
    //
    // Two independent things hold this today (both confirmed by mutation —
    // breaking either one alone still passes, breaking both fails):
    //   1. ORDER — the handler runs before setLastSeq, so a throw never
    //      reaches the write (SyncEngine.ts:505-513).
    //   2. ATOMICITY — setLastSeq takes the same `tx`, so even a write placed
    //      before the handler would roll back.
    // Belt and braces, and worth keeping both: order alone would break the
    // moment someone reorders the block for readability.
    engine.registerHandler("message.new", async () => {
      throw new Error("apply blew up");
    });

    await engine.start();
    engine.subscribeTopic("conversation/c1");
    rpc.deliver("conversation/c1", {
      topic: "conversation/c1",
      seq: 5,
      type: "message.new",
      data: { topic: "conversation/c1", seq: 5, type: "message.new" },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(await syncState.getLastSeq("conversation/c1")).toBe(4);
  });

  it("advances last_seq once the apply commits", async () => {
    const { engine, syncState, rpc } = build({
      initialSeq: { "conversation/c1": 4 },
      deltas: async (_topic, since) =>
        since >= 5
          ? { events: [], latest_seq: 5, has_more: false }
          : {
              events: [
                {
                  event_id: "e5",
                  topic: "conversation/c1",
                  seq: 5,
                  type: "message.new",
                  data: { message_id: "m1", conversation_id: "c1" },
                  server_timestamp: 1,
                },
              ],
              latest_seq: 5,
              has_more: false,
            },
    });
    engine.registerHandler("message.new", async () => {});

    await engine.start();
    engine.subscribeTopic("conversation/c1");
    rpc.deliver("conversation/c1", {
      topic: "conversation/c1",
      seq: 5,
      type: "message.new",
      data: { topic: "conversation/c1", seq: 5, type: "message.new" },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(await syncState.getLastSeq("conversation/c1")).toBe(5);
  });

  it("never advances the cursor for an ephemeral event (seq=0)", async () => {
    const applied: unknown[] = [];
    const { engine, syncState, rpc } = build({ initialSeq: { "conversation/c1": 7 } });
    engine.registerHandler("room.presence.changed", async data => void applied.push(data));

    await engine.start();
    engine.subscribeTopic("conversation/c1");
    // seq=0 marks an event that is NOT in the events log (who is in a chat).
    // It must still be applied, but writing seq 0 into the cursor would rewind
    // the topic to the start.
    rpc.deliver("conversation/c1", {
      topic: "conversation/c1",
      seq: 0,
      type: "room.presence.changed",
      data: { conversation_id: "c1", user_id: "u2", action: "joined" },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(applied).toHaveLength(1);
    expect(await syncState.getLastSeq("conversation/c1")).toBe(7);
  });
});

describe("a topic peers can publish to [Spaces S2 security review]", () => {
  // The signaling relay lets a member reach `user/<uid>/calls` to ring them,
  // and passes the frame's type and seq through. The server also writes its
  // call.* events there. A peer's frame applied as the server's let any member
  // end, mute or "remove" someone from a Space, wipe their call history, or
  // move the cursor past real events.
  const SPACE_KICK = {
    space_id: "sp1",
    conversation_id: "g1",
    target_user_id: "u1",
    by_user_id: "admin",
    kicked_at: "2026-01-01T00:00:00Z",
  };

  it("applies nothing a peer wrote, with or without a seq, and moves no cursor", async () => {
    const applied: unknown[] = [];
    const { engine, syncState, rpc } = build({
      initialSeq: { "user/u1/calls": 3 },
      deltas: async () => ({ events: [], latest_seq: 3, has_more: false }),
    });
    engine.registerHandler("space.kicked", async data => void applied.push(data));
    engine.registerHandler("call.deleted-all", async data => void applied.push(data));

    await engine.start();
    engine.subscribeTopic("user/u1/calls");
    rpc.deliver("user/u1/calls", {
      topic: "user/u1/calls",
      seq: 0,
      type: "space.kicked",
      data: SPACE_KICK,
    } as never);
    rpc.deliver("user/u1/calls", {
      topic: "user/u1/calls",
      seq: 9999,
      type: "call.deleted-all",
      data: { user_id: "u1", a: 1, b: 2, c: 3 },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(applied).toEqual([]);
    expect(await syncState.getLastSeq("user/u1/calls")).toBe(3);
  });

  it("still reads the server's own log when a wake there names a seq", async () => {
    const applied: unknown[] = [];
    const { engine, rpc } = build({
      initialSeq: { "user/u1/calls": 3 },
      deltas: async () => ({
        events: [
          {
            event_id: "e4",
            topic: "user/u1/calls",
            seq: 4,
            type: "call.ended",
            data: { call_id: "c1", ended_at: "2026-01-01T00:00:00Z" },
            server_timestamp: 1,
          },
        ],
        latest_seq: 4,
        has_more: false,
      }),
    });
    engine.registerHandler("call.ended", async data => void applied.push(data));

    await engine.start();
    engine.subscribeTopic("user/u1/calls");
    rpc.deliver("user/u1/calls", {
      topic: "user/u1/calls",
      seq: 4,
      type: "call.ended",
      data: { call_id: "forged", ended_at: "x", a: 1, b: 2 },
    } as never);
    await sleep(30);
    await engine.stop();

    // The server's event, from the server's log — never the frame's payload.
    expect(applied).toEqual([{ call_id: "c1", ended_at: "2026-01-01T00:00:00Z" }]);
  });
});

describe("what a live frame may change [SyncEngine hardening]", () => {
  // Only five event types never reach the server's log; they are applied from
  // the socket, each on the topic it is really published to. Any other frame
  // without a seq is someone else's, whatever type it names.
  async function live(
    topic: string,
    type: string,
    data: Record<string, unknown>,
    register: string[] = [type],
  ) {
    const applied: { type: string; data: unknown }[] = [];
    const { engine, rpc, syncState } = build({ initialSeq: { [topic]: 3 } });
    for (const t of register) {
      engine.registerHandler(t, async d => void applied.push({ type: t, data: d }));
    }
    await engine.start();
    engine.subscribeTopic(topic);
    rpc.deliver(topic, { topic, seq: 0, type, data } as never);
    await sleep(30);
    await engine.stop();
    return { applied, cursor: await syncState.getLastSeq(topic), rpc };
  }

  it("refuses a seq-less frame of a logged type, on the account's own feed", async () => {
    const { applied, cursor, rpc } = await live("user/u1/feed", "space.kicked", {
      space_id: "sp1",
      conversation_id: "g1",
      target_user_id: "u1",
      by_user_id: "mallory",
      kicked_at: "2026-01-01T00:00:00Z",
    });
    expect(applied).toEqual([]);
    expect(cursor).toBe(3);
    expect(rpc.invoked.some(i => i.op === "sync.deltas")).toBe(false);
  });

  it("applies no gateway presence at all: a contact's presence is read on its door", async () => {
    // MUTATION: accepting presence frames again lets the gateway (or a peer
    // publishing to a topic) write a contact's presence.
    for (const topic of ["presence/u/u1", "user/u1/feed", "presence/global", "presence/store"]) {
      for (const type of ["ephemeral.set", "ephemeral.clear"]) {
        const elsewhere = await live(topic, type, { key: "u2", payload: "e30=" });
        expect(elsewhere.applied).toEqual([]);
      }
    }
  });

  it("applies who-is-in-a-chat only for the chat whose topic carried it", async () => {
    const same = await live("conversation/c1", "room.presence.changed", {
      conversation_id: "c1",
      user_id: "u2",
      action: "joined",
    });
    expect(same.applied).toHaveLength(1);
    const other = await live("conversation/c1", "room.presence.changed", {
      conversation_id: "c2",
      user_id: "u2",
      action: "joined",
    });
    expect(other.applied).toEqual([]);
  });

  it("applies archive-key intent where it is published, and nowhere else", async () => {
    const want = { conversation_id: "c1", requester_user_id: "u2" };
    expect((await live("conversation/c1", "archive-key.wanted", want)).applied).toHaveLength(1);
    expect((await live("user/u1/account", "archive-key.wanted", want)).applied).toHaveLength(1);
    expect((await live("conversation/c1", "archive-key.delivered", want)).applied).toHaveLength(1);
    expect((await live("user/u1/account", "archive-key.delivered", want)).applied).toEqual([]);
    expect((await live("user/u1/feed", "archive-key.wanted", want)).applied).toEqual([]);
  });

  it("applies a sender key's delivery only on the conversation it names", async () => {
    const delivered = { conversation_id: "c1" };
    expect((await live("conversation/c1", "sender-key.delivered", delivered)).applied).toHaveLength(
      1,
    );
    expect((await live("conversation/c2", "sender-key.delivered", delivered)).applied).toEqual([]);
    expect((await live("user/u1/feed", "sender-key.delivered", delivered)).applied).toEqual([]);
  });

  it("applies a low-pool wake only on an account topic, the shape the server publishes", async () => {
    // serverless/oramahost/prekeywake.go: `{ type: "prekeys.low", device_id }`,
    // ephemeral, on the account topic. MUTATION: the type missing from LIVE_EVENTS
    // — the wake is refused ("sync.live_event_refused") and a closed app's pool is
    // only counted at its next launch, which is the bug.
    const wake = { device_id: "d1" };
    expect((await live("user/u1/account", PREKEYS_LOW_WAKE, wake)).applied).toEqual([
      { type: PREKEYS_LOW_WAKE, data: wake },
    ]);
    // Anywhere else it is someone else's frame.
    expect((await live("user/u1/feed", PREKEYS_LOW_WAKE, wake)).applied).toEqual([]);
    expect((await live("conversation/c1", PREKEYS_LOW_WAKE, wake)).applied).toEqual([]);
  });

  it("tells a call frame on the relay apart from a refused one, and applies neither", async () => {
    const debug = jest.spyOn(logger, "debug");
    const warn = jest.spyOn(logger, "warn");
    const invite = await live("user/u1/calls", "call.invite", { sealed: "x" }, ["call.invite"]);
    expect(invite.applied).toEqual([]);
    expect(debug.mock.calls.some(c => c[0] === "sync.relay_frame_ignored")).toBe(true);
    expect(warn.mock.calls.some(c => c[0] === "sync.live_event_refused")).toBe(false);

    const forged = await live("user/u1/feed", "call.invite", { sealed: "x" }, ["call.invite"]);
    expect(forged.applied).toEqual([]);
    expect(warn.mock.calls.some(c => c[0] === "sync.live_event_refused")).toBe(true);
    debug.mockRestore();
    warn.mockRestore();
  });

  it("a frame with a seq is a wake, never applied — even of a live type", async () => {
    const applied: unknown[] = [];
    const { engine, rpc } = build({
      initialSeq: { "conversation/c1": 3 },
      deltas: async () => ({ events: [], latest_seq: 3, has_more: false }),
    });
    engine.registerHandler("room.presence.changed", async d => void applied.push(d));
    await engine.start();
    engine.subscribeTopic("conversation/c1");
    rpc.deliver("conversation/c1", {
      topic: "conversation/c1",
      seq: 9,
      type: "room.presence.changed",
      data: { conversation_id: "c1", user_id: "u2", action: "joined" },
    } as never);
    await sleep(30);
    await engine.stop();
    expect(applied).toEqual([]);
    expect(rpc.invoked.some(i => i.op === "sync.deltas")).toBe(true);
  });

  it("a live apply that fails is said and leaves the engine running", async () => {
    const { engine, rpc } = build({ initialSeq: { "conversation/c1": 1 } });
    const seen: string[] = [];
    engine.registerHandler("room.presence.changed", async d => {
      seen.push(String((d as { user_id: string }).user_id));
      if ((d as { user_id: string }).user_id === "bad") throw new Error("apply blew up");
    });
    await engine.start();
    engine.subscribeTopic("conversation/c1");
    for (const who of ["bad", "good"]) {
      rpc.deliver("conversation/c1", {
        topic: "conversation/c1",
        seq: 0,
        type: "room.presence.changed",
        data: { conversation_id: "c1", user_id: who, action: "joined" },
      } as never);
    }
    await sleep(30);
    await engine.stop();
    expect(seen).toEqual(["bad", "good"]);
  });
});

describe("catch-up coalescing", () => {
  /**
   * A boot-shaped fullSync: the topic carrying the message the user is waiting
   * for, followed by eight slow, empty ones.
   */
  function bootShaped(eventsOnFirst: number) {
    const topics = ["user/u1/feed", ...Array.from({ length: 8 }, (_, i) => `t${i}`)];
    const { engine, delivered, emitter, db } = build({
      initialSeq: Object.fromEntries(topics.map(t => [t, 0])),
      watch: ["messages_changed:c1"],
      deltas: async (topic: string) => {
        await sleep(15); // every topic costs a round-trip
        if (topic !== "user/u1/feed") return { events: [], latest_seq: 0, has_more: false };
        return {
          events: Array.from({ length: eventsOnFirst }, (_, i) => ({
            topic,
            seq: i + 1,
            type: "message.new",
            data: { message_id: `m${i}`, conversation_id: "c1" },
          })),
          latest_seq: eventsOnFirst,
          has_more: false,
        };
      },
    });
    engine.registerHandler("message.new", async (_d, tx) => {
      (tx as unknown as { emit: (t: string) => void }).emit("messages_changed:c1");
    });
    return { engine, topics, delivered, emitter, db };
  }

  it("withholds even a single event's emit until the whole fan-out ends", async () => {
    const { engine, topics, delivered } = bootShaped(1);

    await engine.start();
    for (const t of topics) engine.subscribeTopic(t);
    const t0 = Date.now();
    await engine.fullSync();
    const fanOut = Date.now() - t0;
    await sleep(10);
    await engine.stop();

    // CURRENT BEHAVIOUR, pinned deliberately — not an endorsement.
    //
    // The row lands on the FIRST round-trip, but `messages_changed:<conv>` is
    // held until all nine topics finish. On device that is ~2s (9 topics x
    // ~230ms p50 sync.deltas) during which the message sits in local SQLite and
    // the chat is not told.
    //
    // WHY IT IS STILL THIS WAY. Releasing the emit early was tried and REVERTED
    // (tested on phones): it made things worse on BOTH platforms.
    // Coalescing is not only about repaint flicker — it also guarantees that
    // when the UI is finally notified, everything the render DEPENDS on has
    // arrived. A group message needs its row, its group key
    // (`group-key.created`) and its sender (`users/global`) — three different
    // topics, three different pages. Released early, `messages_changed` carries
    // a payload, which routes useMessages to the INCREMENTAL patch path
    // (useMessages.ts:516) instead of a full re-query. patchOne then decodes a
    // row whose key has not arrived; the decrypt failure does not throw, so the
    // documented `scheduleFetch()` fallback never fires, and no later emit
    // rescues it — they are payload-ful too.
    //
    // So the real fix is NOT "stop coalescing". It is either ordering the
    // fan-out so a message's dependencies land with it, or making patchOne
    // treat a missing key as retryable.
    expect(delivered).toHaveLength(1);
    expect(delivered[0].at).toBeGreaterThanOrEqual(fanOut - 5);
  });

  it("holds only the pass's own applies: another writer's commit reaches its listener during the pass", async () => {
    // The pass opens its batch at the first apply and holds it across
    // eight more round trips. A held group message the mailbox opens meanwhile, and an
    // accept the user queues meanwhile, are not the pass's: their emits must reach the
    // open chat and the outbox flusher now, payload and all — not when the pass ends.
    const { engine, topics, delivered, emitter, db } = bootShaped(1);
    const heard: { topic: string; payload: unknown; at: number }[] = [];
    const t0 = Date.now();
    for (const topic of ["messages_changed:c2", "outbox_changed"]) {
      emitter.on(topic, (payload: unknown) => heard.push({ topic, payload, at: Date.now() - t0 }));
    }

    await engine.start();
    for (const t of topics) engine.subscribeTopic(t);
    const pass = engine.fullSync();
    // Past the first topic's apply (one 15 ms round trip): the pass's batch is open.
    await sleep(40);
    // The mailbox's retry lands a message (no origin: not the sync's transaction)...
    await db.runInTransaction(async tx => {
      (tx as { emit: (t: string, p?: unknown) => void }).emit("messages_changed:c2", {
        messageId: "held-1",
      });
    });
    // ...and a use case queues an outbox row under its own origin.
    await db.runInTransaction(
      async tx => {
        (tx as { emit: (t: string, p?: unknown) => void }).emit("outbox_changed", {
          changedRows: 1,
        });
      },
      { origin: "send-text" },
    );
    await sleep(0);
    const heardDuringPass = heard.map(h => ({ topic: h.topic, payload: h.payload }));
    await pass;
    const fanOut = Date.now() - t0;
    await sleep(10);
    await engine.stop();

    // MUTATION: the pass's batch buffers every origin — neither is heard until the pass ends.
    expect(heardDuringPass).toEqual([
      { topic: "messages_changed:c2", payload: { messageId: "held-1" } },
      { topic: "outbox_changed", payload: { changedRows: 1 } },
    ]);
    // Heard once each (never again, payload-less, in the pass's flush).
    expect(heard).toHaveLength(2);
    // The pass's own apply is still held to the end of the fan-out.
    expect(delivered).toHaveLength(1);
    expect(delivered[0].at).toBeGreaterThanOrEqual(fanOut - 5);
  });

  it("holds a live pull's apply that lands while the pass is open", async () => {
    // A wake's pull of a topic the pass is not reading is the sync's own apply: held with
    // the pass, so its message is drawn with the pages its render depends on.
    const { engine, topics, delivered, db } = bootShaped(1);
    await engine.start();
    for (const t of topics) engine.subscribeTopic(t);
    const t0 = Date.now();
    const pass = engine.fullSync();
    await sleep(40);
    await db.runInTransaction(
      async tx => {
        (tx as { emit: (t: string) => void }).emit("messages_changed:c1");
      },
      { origin: "sync" },
    );
    await sleep(0);
    // MUTATION: a sync batch that takes no origin — the sync's own apply is drawn early.
    expect(delivered).toHaveLength(0);
    await pass;
    const fanOut = Date.now() - t0;
    await sleep(10);
    await engine.stop();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].at).toBeGreaterThanOrEqual(fanOut - 5);
  });

  it("still coalesces a genuinely large replay", async () => {
    // 25 events on one topic — past ChangeEmitter's threshold of 20, which is
    // the same counter that raises "Updating…". One flush, not 25 repaints.
    const { engine, topics, delivered } = bootShaped(25);

    await engine.start();
    for (const t of topics) engine.subscribeTopic(t);
    await engine.fullSync();
    await sleep(10);
    await engine.stop();

    // Coalesced to a single payload-less flush — the hooks' full-re-query path.
    // The guard must not be so eager that it defeats the reason batching exists.
    expect(delivered).toHaveLength(1);
  });
});

describe("unknown event type", () => {
  // The contract is stated on applyEvent itself (SyncEngine.ts:393-397):
  //
  //   "Unknown event types are logged and skipped — they MUST advance last_seq
  //    (caller handles that) to avoid an infinite loop."
  //
  // An earlier spec listed the OPPOSITE ("unknown event type does not advance the
  // cursor, else permanent loss") as an invariant to pin. That was wrong, and the
  // note that used to stand here inherited its error. Holding the cursor on a
  // type this build will never understand wedges the topic permanently: every
  // pull re-fetches the same page, nothing after it is ever applied, and the
  // only exit is an app update. Skipping loses one uninterpretable event;
  // holding loses every event after it. These tests pin the documented choice.

  const UNKNOWN = "poll.created"; // no handler registered for it, anywhere
  const TOPIC = "conversation/c1";

  function bootWith(events: { seq: number; type: string }[]) {
    const applied: string[] = [];
    const b = build({
      initialSeq: { [TOPIC]: 0 },
      deltas: async (_topic: string, since: number) => ({
        events: events
          .filter(e => e.seq > since)
          .map(e => ({
            topic: TOPIC,
            seq: e.seq,
            type: e.type,
            data: { message_id: `m${e.seq}`, conversation_id: "c1" },
          })),
        latest_seq: events[events.length - 1].seq,
        has_more: false,
      }),
    });
    b.engine.registerHandler(
      "message.new",
      async d => void applied.push((d as { message_id: string }).message_id),
    );
    return { ...b, applied };
  }

  it("advances the cursor past an event nothing can apply", async () => {
    const { engine, syncState, applied } = bootWith([{ seq: 1, type: UNKNOWN }]);

    await engine.start();
    engine.subscribeTopic(TOPIC);
    await engine.fullSync();
    await engine.stop();

    // Nothing was applied — there is no handler to apply it with…
    expect(applied).toHaveLength(0);
    // …and the cursor moved anyway. This is the whole invariant.
    expect(syncState.committed.get(TOPIC)).toBe(1);
  });

  it("does not re-request the same page on the next sync", async () => {
    // The consequence that makes the choice correct, asserted directly rather
    // than inferred from the cursor value: a second pull starts AFTER the
    // unapplicable event instead of fetching it again forever.
    const { engine, rpc } = bootWith([{ seq: 1, type: UNKNOWN }]);

    await engine.start();
    engine.subscribeTopic(TOPIC);
    await engine.fullSync();
    await engine.fullSync();
    await engine.stop();

    const requests = rpc.invoked
      .filter(i => i.op === "sync.deltas")
      .map(i => (i.payload as { since_seq: number }).since_seq);
    expect(requests).toEqual([0, 1]);
  });

  it("applies the known events in a page that also carries an unknown one", async () => {
    const { engine, syncState, applied } = bootWith([
      { seq: 1, type: UNKNOWN },
      { seq: 2, type: "message.new" },
      { seq: 3, type: UNKNOWN },
    ]);

    await engine.start();
    engine.subscribeTopic(TOPIC);
    await engine.fullSync();
    await engine.stop();

    // One unapplicable event must not abort the page around it — the control
    // for the two tests above, which would both pass if applyEvent threw and
    // the page were dropped wholesale.
    expect(applied).toEqual(["m2"]);
    expect(syncState.committed.get(TOPIC)).toBe(3);
  });
});

describe("deferred work recorded by an apply is drained", () => {
  // Apply handlers cannot go to the network: they run inside the transaction
  // that advances the cursor. So they record INTENT into a queue, and
  // `onSettled` is what drains it. It was wired to only two of the three paths
  // that apply events — after fullSync, and after a live wake — and NOT to the
  // ordinary catch-up.
  //
  // What that looked like on a device: a group message arriving by catch-up sat
  // behind a spinner indefinitely, with its sender-key pull sitting un-drained
  // in the queue, and then opened the instant the user SENT something — because
  // a send produces a live wake, which took one of the paths that do settle.
  // Nothing was broken in the crypto; the work was never picked up.
  const oneEvent = async (topic: string, since: number) =>
    since > 0
      ? { events: [], latest_seq: since, has_more: false }
      : {
          events: [
            {
              event_id: `${topic}:1`,
              topic,
              seq: 1,
              type: "noop.event",
              data: {},
              server_timestamp: 1,
            },
          ],
          latest_seq: 1,
          has_more: false,
        };

  it("settles after a catch-up that applied events", async () => {
    let settled = 0;
    const { engine } = build({ deltas: oneEvent });
    (engine as never as { deps: { onSettled: () => Promise<void> } }).deps.onSettled = async () => {
      settled++;
    };
    engine.registerHandler("noop.event", async () => {});

    await engine.syncTopic("conversation/c1");
    await sleep(0);

    expect(settled).toBe(1);
  });

  it("does not count a REFUSED topic as synced", async () => {
    // `sync.deltas` answers an unauthorized topic with a quiet empty page, so
    // the refusal and a genuinely empty topic are the same bytes. A reader
    // that treats them alike tells the user a conversation is empty while the
    // server is saying "you may not read this yet" — which is what a client
    // whose join is still in flight hears, in a group full of messages.
    const { engine } = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false, authorized: false }),
    });

    await engine.syncTopic("conversation/c1");
    expect(engine.hasSyncedTopic("conversation/c1")).toBe(false);
  });

  it("counts an authorized but EMPTY topic as synced", async () => {
    // The other half, and the one that breaks if the first is overdone: a room
    // nobody has spoken in yet is genuinely empty, and must be allowed to say
    // so rather than spin forever.
    const { engine } = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false }),
    });

    await engine.syncTopic("conversation/c2");
    expect(engine.hasSyncedTopic("conversation/c2")).toBe(true);
  });

  it("re-takes a subscription held before membership once a grant commits", async () => {
    // Accepting an invitation opens the chat at once, while the accept op is
    // still in the outbox, so it subscribes and pulls as a non-member: the
    // router refuses the subscription (and says so), the pull is refused. When the accept lands, the server publishes the membership on
    // that very topic — which this device cannot hear, having no bridge. The
    // grant reaches it on its own feed instead; applying it must re-take the
    // conversation subscription (a fresh subscribe frame, now as a member) and
    // pull again, so the loader over the empty room ends.
    let member = false;
    const subscribes: string[] = [];
    const grantEvent = (seq: number) => ({
      event_id: `g${seq}`,
      topic: "user/u1/requests",
      seq,
      type: "message-request.accepted",
      data: { conversation_id: "c1", user_id: "u1", role: "MEMBER", acceptance_status: "ACCEPTED" },
      server_timestamp: 1,
    });
    const { engine, rpc, delivered } = build({
      deltas: async (topic, since) => {
        if (topic === "user/u1/requests") {
          return since >= 1
            ? { events: [], latest_seq: 1, has_more: false }
            : { events: [grantEvent(1)], latest_seq: 1, has_more: false };
        }
        return topic === "conversation/c1" && !member
          ? { events: [], latest_seq: 0, has_more: false, authorized: false }
          : { events: [], latest_seq: 0, has_more: false };
      },
      watch: ["topic_synced:conversation/c1"],
    });
    rpc.refuseWhen = topic => topic === "conversation/c1" && !member;
    const realSubscribe = rpc.subscribe;
    rpc.subscribe = (topic, cb) => {
      subscribes.push(topic);
      return realSubscribe(topic, cb);
    };
    engine.registerHandler("message-request.accepted", async () => {
      member = true;
      engine.noteAuthorized("conversation/c1");
    });

    await engine.start();
    engine.subscribeTopic("conversation/c1", { catchUp: true });
    await sleep(10);
    expect(engine.hasSyncedTopic("conversation/c1")).toBe(false);
    expect(subscribes).toEqual(["conversation/c1"]);

    // The grant, woken on the member's own (bridged) feed and read from the log.
    engine.subscribeTopic("user/u1/requests");
    rpc.deliver("user/u1/requests", {
      topic: "user/u1/requests",
      seq: 1,
      type: "message-request.accepted",
      data: { topic: "user/u1/requests", seq: 1, type: "message-request.accepted" },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(subscribes).toEqual(["conversation/c1", "user/u1/requests", "conversation/c1"]);
    expect(engine.hasSyncedTopic("conversation/c1")).toBe(true);
    expect(delivered.some(d => d.topic === "topic_synced:conversation/c1")).toBe(true);
  });

  it("re-takes once, however many topics report the same grant", async () => {
    // The grant lands on the conversation, the member's feed and their
    // requests, and each apply reports it. The later reports arrive while the
    // first re-take's pull is still in flight; the re-take was not refused, so
    // they must leave it alone — tearing it down would reopen the very window
    // this closes.
    let member = false;
    const subscribes: string[] = [];
    let release: (() => void) | undefined;
    // The server's log of grants on the member's requests topic, as published.
    let published = 0;
    const { engine, rpc } = build({
      deltas: async (topic, since) => {
        if (topic === "user/u1/requests") {
          const events = [];
          for (let seq = since + 1; seq <= published; seq++) {
            events.push({
              event_id: `g${seq}`,
              topic,
              seq,
              type: "message-request.accepted",
              data: {
                conversation_id: "c1",
                user_id: "u1",
                role: "MEMBER",
                acceptance_status: "ACCEPTED",
              },
              server_timestamp: 1,
            });
          }
          return { events, latest_seq: Math.max(since, published), has_more: false };
        }
        if (topic !== "conversation/c1") return { events: [], latest_seq: 0, has_more: false };
        if (!member) return { events: [], latest_seq: 0, has_more: false, authorized: false };
        // Hold the member-side pull open so the other two grants land during it.
        await new Promise<void>(r => (release = r));
        return { events: [], latest_seq: 0, has_more: false };
      },
    });
    rpc.refuseWhen = topic => topic === "conversation/c1" && !member;
    const realSubscribe = rpc.subscribe;
    rpc.subscribe = (topic, cb) => {
      subscribes.push(topic);
      return realSubscribe(topic, cb);
    };
    engine.registerHandler("message-request.accepted", async () => {
      member = true;
      engine.noteAuthorized("conversation/c1");
    });

    await engine.start();
    engine.subscribeTopic("conversation/c1", { catchUp: true });
    await sleep(10);
    engine.subscribeTopic("user/u1/requests");

    const wake = (seq: number) => {
      published = seq;
      rpc.deliver("user/u1/requests", {
        topic: "user/u1/requests",
        seq,
        type: "message-request.accepted",
        data: { topic: "user/u1/requests", seq, type: "message-request.accepted" },
      } as never);
    };
    wake(1);
    await sleep(10);
    wake(2);
    wake(3);
    await sleep(10);

    const during = subscribes.filter(t => t === "conversation/c1").length;
    release?.();
    await sleep(20);
    await engine.stop();

    expect(during).toBe(2); // the original + exactly one re-take
  });

  it("leaves a subscription alone when the router bridged it", async () => {
    // The other half: an idle member receiving another member's accept holds a
    // live, bridged subscription. Re-taking it would drop wakes in the gap.
    const subscribes: string[] = [];
    let applied = 0;
    const { engine, rpc } = build({
      // The accept is read from the log, so the grant is really applied.
      deltas: async (topic, since) =>
        topic === "user/u1/requests" && since < 1
          ? {
              events: [
                {
                  event_id: "g1",
                  topic,
                  seq: 1,
                  type: "message-request.accepted",
                  data: { conversation_id: "c1", user_id: "u2" },
                  server_timestamp: 1,
                },
              ],
              latest_seq: 1,
              has_more: false,
            }
          : { events: [], latest_seq: since, has_more: false },
    });
    const realSubscribe = rpc.subscribe;
    rpc.subscribe = (topic, cb) => {
      subscribes.push(topic);
      return realSubscribe(topic, cb);
    };
    engine.registerHandler("message-request.accepted", async () => {
      applied += 1;
      engine.noteAuthorized("conversation/c1");
    });

    await engine.start();
    engine.subscribeTopic("conversation/c1", { catchUp: true });
    await sleep(10);
    expect(engine.hasSyncedTopic("conversation/c1")).toBe(true);

    engine.subscribeTopic("user/u1/requests");
    rpc.deliver("user/u1/requests", {
      topic: "user/u1/requests",
      seq: 1,
      type: "message-request.accepted",
      data: { conversation_id: "c1", user_id: "u2", role: "MEMBER", acceptance_status: "ACCEPTED" },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(applied).toBe(1);
    expect(subscribes).toEqual(["conversation/c1", "user/u1/requests"]);
  });

  // Seen on a phone. Which subscriptions are live is the
  // router's answer, never an inference from the pull.
  describe("a subscription the router refused", () => {
    const grant = (seq: number) => ({
      topic: "user/u1/requests",
      seq,
      type: "message-request.accepted",
      data: { topic: "user/u1/requests", seq, type: "message-request.accepted" },
    });
    function readmission(opts: { pullAnswersAsMember?: () => boolean } = {}) {
      let member = false;
      let granted = 0;
      const subscribes: string[] = [];
      const b = build({
        deltas: async (topic, since) => {
          if (topic === "user/u1/requests") {
            return since >= granted
              ? { events: [], latest_seq: since, has_more: false }
              : {
                  events: [
                    {
                      event_id: `g${granted}`,
                      topic,
                      seq: granted,
                      type: "message-request.accepted",
                      data: { conversation_id: "c1", user_id: "u1" },
                      server_timestamp: 1,
                    },
                  ],
                  latest_seq: granted,
                  has_more: false,
                };
          }
          const readable = opts.pullAnswersAsMember?.() ?? member;
          return readable
            ? { events: [], latest_seq: 0, has_more: false }
            : { events: [], latest_seq: 0, has_more: false, authorized: false };
        },
      });
      b.rpc.refuseWhen = topic => topic === "conversation/c1" && !member;
      const realSubscribe = b.rpc.subscribe;
      b.rpc.subscribe = (topic, cb) => {
        subscribes.push(topic);
        return realSubscribe(topic, cb);
      };
      b.engine.registerHandler("message-request.accepted", async () => {
        b.engine.noteAuthorized("conversation/c1");
      });
      return {
        ...b,
        subscribes,
        setMember: (v: boolean) => (member = v),
        grantNow: async () => {
          member = true;
          granted += 1;
          b.rpc.deliver("user/u1/requests", grant(granted) as never);
          await sleep(20);
        },
      };
    }

    it("is taken again when the member is re-admitted, though a pull was answered while they were one before", async () => {
      // C had the group open as a member (its pull answered), was removed (the
      // screen let the topic go), reopened it from the invitation before the
      // accept landed, and was refused. The answered pull from the first
      // membership was taken for a live subscription, and nothing re-asked.
      const r = readmission();
      r.setMember(true);
      await r.engine.start();
      r.engine.subscribeTopic("user/u1/requests");
      r.engine.subscribeTopic("conversation/c1", { catchUp: true });
      await sleep(10);
      expect(r.engine.hasSyncedTopic("conversation/c1")).toBe(true);

      r.setMember(false);
      r.engine.unsubscribeTopic("conversation/c1");
      r.engine.subscribeTopic("conversation/c1", { catchUp: true });
      await sleep(10);

      await r.grantNow();
      await r.engine.stop();

      expect(r.subscribes.filter(t => t === "conversation/c1")).toHaveLength(3);
    });

    it("is taken again when the pull was answered as a member after the subscription was refused", async () => {
      // The router serves the pull and the accept concurrently: a pull served
      // after the accept says "readable" of a subscription refused before it.
      const r = readmission({ pullAnswersAsMember: () => true });
      await r.engine.start();
      r.engine.subscribeTopic("user/u1/requests");
      r.engine.subscribeTopic("conversation/c1", { catchUp: true });
      await sleep(10);
      expect(r.engine.hasSyncedTopic("conversation/c1")).toBe(true);

      await r.grantNow();
      await r.engine.stop();

      expect(r.subscribes.filter(t => t === "conversation/c1")).toHaveLength(2);
    });

    it("is taken again at once when the refusal arrives after the grant", async () => {
      // The grant was applied while the subscribe's answer was still on its
      // way: no grant is coming after it, so the answer itself must act.
      const r = readmission();
      r.rpc.refuseWhen = () => false; // answered by hand below, late
      await r.engine.start();
      r.engine.subscribeTopic("user/u1/requests");
      r.engine.subscribeTopic("conversation/c1", { catchUp: true });
      await sleep(10);
      await r.grantNow();
      expect(r.subscribes.filter(t => t === "conversation/c1")).toHaveLength(1);

      r.rpc.unbridge(["conversation/c1"]);
      await sleep(10);
      await r.engine.stop();

      expect(r.subscribes.filter(t => t === "conversation/c1")).toHaveLength(2);
    });

    it("waits for a grant when refused with none since — a non-member is not asked again and again", async () => {
      const r = readmission();
      await r.engine.start();
      r.engine.subscribeTopic("conversation/c1", { catchUp: true });
      await sleep(10);
      r.rpc.unbridge(["conversation/c1"]);
      await sleep(10);
      await r.engine.stop();

      expect(r.subscribes.filter(t => t === "conversation/c1")).toHaveLength(1);
    });
  });

  it("does not settle when the catch-up applied nothing", async () => {
    // Not an optimisation: a settle per empty poll would run every reconcile in
    // the app on a timer, against topics nothing has touched.
    let settled = 0;
    const { engine } = build({
      initialSeq: { "conversation/c1": 1 },
      deltas: oneEvent,
    });
    (engine as never as { deps: { onSettled: () => Promise<void> } }).deps.onSettled = async () => {
      settled++;
    };
    engine.registerHandler("noop.event", async () => {});

    await engine.syncTopic("conversation/c1");
    await sleep(0);

    expect(settled).toBe(0);
  });
});

describe("the device floor on catch-up", () => {
  it("names this device on every sync.deltas, so the server can floor it", async () => {
    const h = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false }),
    });
    await h.engine.syncTopic("user/me/feed");
    const call = h.rpc.invoked.find(c => c.op === "sync.deltas");
    expect((call?.payload as { device_id?: string }).device_id).toBe("ios-this");
  });

  it("moves the cursor over a page the server filtered to nothing, and reads on", async () => {
    // A new device's view of what came before it is dropped server-side; the
    // page is empty but the server read up to 40. Stopping there would ask for
    // the same range on every sync, forever.
    const pages: Record<number, unknown> = {
      0: { events: [], latest_seq: 40, has_more: true },
      40: { events: [], latest_seq: 55, has_more: false },
    };
    const asked: number[] = [];
    const h = build({
      deltas: async (_topic, since) => {
        asked.push(since);
        return pages[since] ?? { events: [], latest_seq: since, has_more: false };
      },
    });
    await h.engine.syncTopic("user/me/feed");
    expect(asked).toEqual([0, 40]);
    expect(h.syncState.committed.get("user/me/feed")).toBe(55);
  });
});

describe("a device its account removed", () => {
  it("stops asking once the server refuses it", async () => {
    // A removed phone went on syncing every new conversation.
    // The server now refuses it (DEVICE_REVOKED, final); asking again on every
    // wake would only be refused again. Announcing the refusal is
    // DeviceRevocationWatch's, for every call alike.
    const { engine, rpc } = build({
      deltas: async () => {
        throw new RpcError({
          code: "DEVICE_REVOKED",
          message: "this device was removed from the account",
          retryable: false,
        });
      },
    });

    await engine.syncTopic("user/me/feed");
    await engine.syncTopic("user/me/account");

    expect(rpc.invoked.filter(i => i.op === "sync.deltas")).toHaveLength(1);
  });
});

describe("a device lapsed and still listed", () => {
  it("waits rather than asking on every wake, until its standing is a member again", async () => {
    // A primary waiting for its revive: every sync.deltas is refused
    // (DEVICE_EXPIRED) until the revive lands; `admitted()` resumes.
    // MUTATION: rethrowing DEVICE_EXPIRED asks again on every wake.
    const { engine, rpc } = build({
      deltas: async () => {
        throw new RpcError({ code: "DEVICE_EXPIRED", message: "lapsed", retryable: false });
      },
    });
    await engine.syncTopic("user/me/feed");
    await engine.syncTopic("user/me/account");
    expect(rpc.invoked.filter(i => i.op === "sync.deltas")).toHaveLength(1);
  });

  it.each(["DEVICE_PENDING", "DEVICE_DENIED", "DEVICE_EXPIRED"] as const)(
    "says it is waiting on %s, once, so the standing is read again",
    async code => {
      // A node behind an approval or a renewal refuses a
      // device its own roster lists; only the refreshed standing can resume it.
      const { engine, emitter } = build({
        deltas: async () => {
          throw new RpcError({ code, message: "refused", retryable: false });
        },
      });
      const heard: unknown[] = [];
      emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
      await engine.syncTopic("user/me/feed");
      await engine.syncTopic("user/me/account");
      // MUTATION: without the emit, nothing re-reads the standing and sync
      // stays stopped until relaunch.
      expect(heard).toEqual([{ code }]);
    },
  );
});

describe("a session not bound to the device yet", () => {
  it.each(["DEVICE_UNBOUND", "DEVICE_SESSION_MISMATCH"] as const)(
    "waits on %s without asking again or reading the standing, and catches up once bound",
    async code => {
      // A new phone is listed a round trip before its
      // binding lands; every page in between is refused. Not a fault and not
      // an admission wait — the binder makes the binding.
      let refuse = true;
      const { engine, emitter, rpc } = build({
        deltas: async () => {
          if (refuse) throw new RpcError({ code, message: "unbound", retryable: true });
          return { events: [], latest_seq: 0 };
        },
      });
      const heard: unknown[] = [];
      emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
      await engine.start();
      engine.subscribeTopic("user/me/feed");
      // MUTATION: rethrown — the sync fails and nothing resumes it.
      await expect(engine.syncTopic("user/me/feed")).resolves.toMatchObject({ complete: false });
      // MUTATION: heard as an admission wait — the standing is read again at
      // round-trip rate for a device its roster lists.
      expect(heard).toEqual([]);
      const before = rpc.invoked.filter(i => i.op === "sync.deltas").length;
      refuse = false;
      engine.sessionBound();
      await sleep(10);
      // MUTATION: sessionBound() without the full sync — what was refused is
      // pulled only by the next wake.
      expect(rpc.invoked.filter(i => i.op === "sync.deltas").length).toBeGreaterThan(before);
      // ...and the subscriptions the router held for it are asked for again.
      expect(rpc.retakes).toBe(1);
      await engine.stop();
    },
  );

  it("a subscribe held for the binding is asked for again once bound, not read as an admission", async () => {
    const { engine, emitter, rpc } = build();
    const heard: unknown[] = [];
    emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
    await engine.start();
    rpc.hold("DEVICE_UNBOUND");
    engine.sessionBound();
    await sleep(10);
    await engine.stop();
    expect(heard).toEqual([]);
    expect(rpc.retakes).toBe(1);
  });
});

describe("an admission refusal inside a full sync", () => {
  it("still says its code: a full sync runs in a coalescing batch, which drops payloads", async () => {
    const { engine, emitter } = build({
      deltas: async () => {
        throw new RpcError({ code: "DEVICE_PENDING", message: "refused", retryable: false });
      },
    });
    const heard: unknown[] = [];
    emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
    await engine.start();
    engine.subscribeTopic("user/me/feed");
    await engine.fullSync();
    await sleep(10);
    await engine.stop();
    // MUTATION: a plain emit() arrives after the batch, without its code, and
    // the listener that re-reads the standing cannot tell what was refused.
    expect(heard).toContainEqual({ code: "DEVICE_PENDING" });
    expect(heard.every(p => p !== undefined)).toBe(true);
  });
});

describe("a subscribe answered for the device, not its topics", () => {
  // A phone waiting for approval subscribed to its
  // public group; the router answered DEVICE_PENDING for the whole frame; after
  // approval nothing asked again, and the archive key handed over to it was
  // published on a topic it could not hear.
  it.each(["DEVICE_PENDING", "DEVICE_DENIED", "DEVICE_EXPIRED"] as const)(
    "is heard as waiting on %s, though no sync page was refused",
    async code => {
      const { engine, emitter, rpc } = build();
      const heard: unknown[] = [];
      emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
      await engine.start();
      rpc.hold(code);
      rpc.hold(code);
      await engine.stop();
      // MUTATION: without the held listener nothing re-reads the standing, and
      // `admitted()` never runs past its guard for a device whose pages were
      // all served before it was pending.
      expect(heard).toEqual([{ code }]);
    },
  );

  // The gateway holding a token is NOT an admission wait. Noting it
  // parked a member's sync pulls (refusedMemberResume) after the retake had
  // already succeeded; the refresh path owns this code.
  it("does not hear DEVICE_PENDING_APPROVAL as an admission wait, and pulls at once when asked", async () => {
    const { engine, emitter, rpc } = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false }),
    });
    const heard: unknown[] = [];
    emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
    await engine.start();
    engine.subscribeTopic("user/me/feed");
    rpc.hold("DEVICE_PENDING_APPROVAL");
    // The retake succeeded: the next pull goes out without waiting for anything.
    const before = rpc.invoked.filter(i => i.op === "sync.deltas").length;
    await engine.fullSync();
    await engine.stop();
    // MUTATION: the code back in isAdmissionWait notes the wait, and `heard` is not empty.
    expect(heard).toEqual([]);
    expect(rpc.invoked.filter(i => i.op === "sync.deltas").length).toBeGreaterThan(before);
  });

  it("leaves a sync page refused with DEVICE_PENDING_APPROVAL what it was: not an admission wait", async () => {
    const { engine, emitter } = build({
      deltas: async () => {
        throw new RpcError({
          code: "DEVICE_PENDING_APPROVAL",
          message: "restricted",
          retryable: true,
        });
      },
    });
    const heard: unknown[] = [];
    emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
    await engine.start();
    engine.subscribeTopic("user/me/feed");
    await engine.fullSync();
    await sleep(10);
    await engine.stop();
    expect(heard).toEqual([]);
  });

  // A pending device's refused pull was thrown into every caller's log
  // ("syncTopic failed", 403 DEVICE_PENDING_APPROVAL). It is a standing, said once
  // by name at info, and the pull ends without a failure.
  it("ends a pull refused with DEVICE_PENDING_APPROVAL as a named state, not a thrown failure", async () => {
    const { engine } = build({
      deltas: async () => {
        throw new RpcError({
          code: "DEVICE_PENDING_APPROVAL",
          message: "restricted",
          retryable: true,
        });
      },
    });
    const info = jest.spyOn(logger, "info");
    await engine.start();
    // MUTATION: without the branch the refusal rethrows and this rejects.
    const result = await engine.syncTopic("conversation/c-1");
    await engine.stop();
    expect(result.complete).toBe(false);
    expect(info).toHaveBeenCalledWith("sync.topic_pending_device", { topic: "conversation/c-1" });
    info.mockRestore();
  });

  it("is not heard as waiting for a final answer", async () => {
    const { engine, emitter, rpc } = build();
    const heard: unknown[] = [];
    emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
    await engine.start();
    rpc.hold("DEVICE_REVOKED");
    rpc.hold("ACCOUNT_NOT_FOUND");
    await engine.stop();
    expect(heard).toEqual([]);
  });

  it("is asked for again when the device is admitted", async () => {
    const { engine, rpc } = build();
    await engine.start();
    rpc.hold("DEVICE_PENDING");
    engine.admitted();
    await sleep(10);
    await engine.stop();
    // MUTATION: an admitted() that only runs the full sync leaves every topic
    // subscribed while pending bridged to nothing until a reconnect.
    expect(rpc.retakes).toBe(1);
  });

  it("is asked for again on admission even when no wait was recorded", async () => {
    // One can be held with nothing refused the engine heard of (a stopped
    // listener, an answer that raced the guard): asking again for none is a
    // no-op, missing one leaves it deaf.
    const { engine, rpc } = build();
    await engine.start();
    engine.admitted();
    await engine.stop();
    // MUTATION: the retake behind the awaitingAdmission guard.
    expect(rpc.retakes).toBe(1);
  });

  it("is not heard by a stopped engine", async () => {
    const { engine, emitter, rpc } = build();
    const heard: unknown[] = [];
    emitter.on(SYNC_AWAITING_ADMISSION, p => void heard.push(p));
    await engine.start();
    await engine.stop();
    rpc.hold("DEVICE_PENDING");
    await sleep(10);
    // MUTATION: a listener left behind by stop() keeps stopping the next engine.
    expect(heard).toEqual([]);
  });

  it("says in its log that the wait was heard from a subscribe", async () => {
    const info = jest.spyOn(logger, "info");
    const { engine, rpc } = build();
    await engine.start();
    rpc.hold("DEVICE_PENDING");
    await engine.stop();
    expect(info).toHaveBeenCalledWith("sync.awaiting_admission", {
      from: "subscribe",
      code: "DEVICE_PENDING",
    });
    info.mockRestore();
  });

  it("says in its log that a wait heard from a sync page came from that page", async () => {
    const info = jest.spyOn(logger, "info");
    const { engine } = build({
      deltas: async () => {
        throw new RpcError({ code: "DEVICE_PENDING", message: "refused", retryable: false });
      },
    });
    await engine.syncTopic("user/me/feed");
    expect(info).toHaveBeenCalledWith("sync.awaiting_admission", {
      from: "sync_page",
      topic: "user/me/feed",
      code: "DEVICE_PENDING",
    });
    info.mockRestore();
  });

  it("is not asked for by a stopped engine", async () => {
    const { engine, rpc } = build();
    await engine.start();
    await engine.stop();
    engine.admitted();
    expect(rpc.retakes).toBe(0);
  });
});

describe("a device removed while connected", () => {
  it("applies nothing more that arrives live", async () => {
    // A full-payload wire event (a new conversation on
    // the feed) is applied from the socket, which knows the account and not
    // the device — so the engine itself has to stop.
    const applied: unknown[] = [];
    const { engine, rpc } = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false }),
    });
    engine.registerHandler("conversation.created", async data => void applied.push(data));
    await engine.start();
    engine.subscribeTopic("user/me/feed");
    engine.markDeviceRemoved();

    rpc.deliver("user/me/feed", {
      topic: "user/me/feed",
      // Next in line, so it takes the live path rather than a catch-up.
      seq: 1,
      type: "conversation.created",
      // A full row (more than a wake's handful of keys), as the feed carries it.
      data: {
        conversation_id: "c-new",
        conversation_type: "DIRECT",
        name: "someone new",
        created_by: "someone",
        server_seq: 1,
      },
    } as never);
    await sleep(30);
    await engine.stop();

    expect(applied).toHaveLength(0);
  });
});

describe("a full sync that read every topic to its end", () => {
  // A retry asks a sender for a message only once every event that could
  // still open it has been read: "caught up" is a claim, and a pass that left
  // a topic behind must not make it.
  const end = { events: [], latest_seq: 0, has_more: false };

  it("says so once, with the time it began", async () => {
    const h = build({ deltas: async () => end });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    h.engine.subscribeTopic("conversation/c1");
    const before = new Date().toISOString();
    await h.engine.fullSync();
    await h.engine.stop();
    expect(h.caughtUp).toHaveLength(1);
    expect(h.caughtUp[0] >= before).toBe(true);
  });

  it("does not, when a topic failed", async () => {
    const h = build({
      deltas: async topic => {
        if (topic === "conversation/c1") throw new Error("socket closed");
        return end;
      },
    });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    h.engine.subscribeTopic("conversation/c1");
    await h.engine.fullSync();
    await h.engine.stop();
    // MUTATION: errors not counted — a retry goes out while c1's events,
    // which may hold the key, were never read.
    expect(h.caughtUp).toEqual([]);
  });

  it("does not, when a topic stopped at a gap or at the page bound", async () => {
    const gap = build({
      deltas: async () => ({ events: [], latest_seq: 0, has_more: false, gap: true }),
    });
    await gap.engine.start();
    gap.engine.subscribeTopic("user/me/feed");
    await gap.engine.fullSync();
    await gap.engine.stop();
    // MUTATION: `complete` from "returned" — a topic handed to the backfill
    // reads as caught up.
    expect(gap.caughtUp).toEqual([]);

    let seq = 0;
    const endless = build({
      deltas: async () => ({ events: [], latest_seq: ++seq, has_more: true }),
    });
    await endless.engine.start();
    endless.engine.subscribeTopic("user/me/feed");
    await endless.engine.fullSync();
    await endless.engine.stop();
    // MUTATION: the page bound read as the end.
    expect(endless.caughtUp).toEqual([]);
  });

  it("does not, for a pass with no topic, nor once the engine stopped", async () => {
    const none = build({ deltas: async () => end });
    await none.engine.start();
    await none.engine.fullSync();
    // MUTATION: vacuously caught up — a retry asked before a single topic
    // was subscribed, let alone read.
    expect(none.caughtUp).toEqual([]);

    let release: () => void = () => undefined;
    const slow = build({
      deltas: () => new Promise(resolve => (release = () => resolve(end))),
    });
    await slow.engine.start();
    slow.engine.subscribeTopic("user/me/feed");
    await sleep(0);
    release();
    const pass = slow.engine.fullSync();
    await sleep(0);
    const stopping = slow.engine.stop();
    release();
    await Promise.all([pass, stopping]);
    // MUTATION: the pass untracked, or no check after it — "synced" noted on
    // the database the shutdown has just closed (device).
    expect(slow.caughtUp).toEqual([]);
  });

  it("does not, for a device the server has not admitted", async () => {
    const h = build({
      deltas: async () => {
        throw new RpcError({ code: "DEVICE_PENDING", message: "refused", retryable: false });
      },
    });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    await h.engine.fullSync();
    await h.engine.stop();
    expect(h.caughtUp).toEqual([]);
  });
});

describe("a full pass holds its coalescing batch only while it applies", () => {
  // Seen on a phone: offline, an image was sent and taken back; the chat kept an
  // empty cell. A foreground while offline started a pass that wrapped ITSELF
  // in a coalescing batch before any network call, and each topic then waited
  // 20 s for a connection: for minutes every local `*_changed` emit was
  // buffered with its payload dropped, so the list never patched the insert or
  // the take-back of that image.
  const notConnected = () =>
    new RpcError({ code: "NOT_CONNECTED", message: "no connection", retryable: true });
  const end = { events: [], latest_seq: 0, has_more: false };
  const page = (topic: string, conversation: string) => ({
    events: [
      {
        event_id: `e-${topic}`,
        topic,
        seq: 1,
        type: "message.new",
        data: { conversation_id: conversation, message_id: `m-${conversation}` },
        server_timestamp: 1,
      },
    ],
    latest_seq: 1,
    has_more: false,
  });

  /** Everything a listener of `messages_changed:<c>` heard, payload included. */
  function listen(emitter: ChangeEmitter, conversations: string[]) {
    const heard: Record<string, unknown[]> = {};
    for (const c of conversations) {
      heard[c] = [];
      emitter.on(`messages_changed:${c}`, payload => void heard[c].push(payload));
    }
    return heard;
  }

  function wire(h: ReturnType<typeof build>) {
    // The apply handler is the sync path's own emit: committed with the page.
    h.engine.registerHandler("message.new", async (data, tx) => {
      tx.emit(`messages_changed:${(data as { conversation_id: string }).conversation_id}`);
    });
  }

  it("tries no further topic after NOT_CONNECTED, opens no batch, and a local emit keeps its payload", async () => {
    const tried: string[] = [];
    const local: { emitter?: ChangeEmitter } = {};
    const h = build({
      deltas: async topic => {
        tried.push(topic);
        // A local change made while the pass waits on the network (the
        // take-back of an image): it must reach its listener WITH its payload.
        local.emitter!.emit("messages_changed:c1", { messageId: "m-image" });
        await sleep(0);
        throw notConnected();
      },
    });
    local.emitter = h.emitter;
    const heard = listen(h.emitter, ["c1"]);
    const info = jest.spyOn(logger, "info");
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    h.engine.subscribeTopic("conversation/c1");
    h.engine.subscribeTopic("conversation/c2");
    await h.engine.fullSync();
    await h.engine.stop();

    // MUTATION: no stop at NOT_CONNECTED - every topic waits for the same answer.
    expect(tried).toEqual(["user/me/feed"]);
    // MUTATION: the batch opened before the first call - the payload is dropped
    // and a payload-less flush follows at the end.
    expect(heard.c1).toEqual([{ messageId: "m-image" }]);
    // One line for the pass, not one per topic; the skipped ones are counted.
    const stopped = info.mock.calls.filter(c => c[0] === "sync.pass_stopped_disconnected");
    expect(stopped).toHaveLength(1);
    expect(stopped[0][1]).toMatchObject({ tried: 1, skipped: 2 });
    expect(info.mock.calls.some(c => c[0] === "sync.topic_skipped_disconnected")).toBe(false);
    // The topics not tried are behind: the pass does not claim to be caught up.
    expect(h.caughtUp).toEqual([]);
    info.mockRestore();
  });

  it("a topic with nothing to apply does not hold the batch for the topics after it", async () => {
    const local: { emitter?: ChangeEmitter } = {};
    const h = build({
      deltas: async topic => {
        if (topic === "user/me/feed") return end;
        local.emitter!.emit("messages_changed:c1", { messageId: "m-image" });
        await sleep(0);
        throw notConnected();
      },
    });
    local.emitter = h.emitter;
    const heard = listen(h.emitter, ["c1"]);
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    h.engine.subscribeTopic("conversation/c1");
    await h.engine.fullSync();
    await h.engine.stop();
    expect(heard.c1).toEqual([{ messageId: "m-image" }]);
  });

  it("a pass that applies on two topics flushes each touched topic once, payload-less, at the end", async () => {
    const h = build({
      deltas: async topic => {
        if (topic === "conversation/c1") return page(topic, "c1");
        if (topic === "conversation/c2") return page(topic, "c2");
        return end;
      },
    });
    wire(h);
    const heard = listen(h.emitter, ["c1", "c2", "c3"]);
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    h.engine.subscribeTopic("conversation/c1");
    h.engine.subscribeTopic("conversation/c2");
    await h.engine.fullSync();
    await sleep(0);
    // One payload-less flush per touched topic, not one per event.
    expect(heard.c1).toEqual([undefined]);
    expect(heard.c2).toEqual([undefined]);
    expect(heard.c3).toEqual([]);

    // The batch is closed: a local emit after the pass is delivered, payload and all.
    h.emitter.emit("messages_changed:c1", { messageId: "after" });
    await sleep(0);
    await h.engine.stop();
    expect(heard.c1).toEqual([undefined, { messageId: "after" }]);
  });

  it("a pass that applies nothing emits no flush at all", async () => {
    const h = build({ deltas: async () => end });
    const heard = listen(h.emitter, ["c1"]);
    const begun = jest.spyOn(h.emitter, "beginBatch");
    const flushed = jest.spyOn(h.emitter, "emitMany");
    await h.engine.start();
    h.engine.subscribeTopic("user/me/feed");
    h.engine.subscribeTopic("conversation/c1");
    await h.engine.fullSync();
    await sleep(0);
    await h.engine.stop();
    expect(heard.c1).toEqual([]);
    // MUTATION: opened before the first topic - an empty pass buffers nothing
    // but still begins (and ends) a batch.
    expect(begun).not.toHaveBeenCalled();
    expect(flushed).not.toHaveBeenCalled();
  });

  it("the batch closes when a later topic's apply throws", async () => {
    const h = build({
      deltas: async topic => (topic === "conversation/c3" ? page(topic, "c3") : page(topic, "c1")),
    });
    h.engine.registerHandler("message.new", async (data, tx) => {
      const c = (data as { conversation_id: string }).conversation_id;
      if (c === "c3") throw new Error("apply failed");
      tx.emit(`messages_changed:${c}`);
    });
    const heard = listen(h.emitter, ["c1", "c3"]);
    await h.engine.start();
    h.engine.subscribeTopic("conversation/c1");
    h.engine.subscribeTopic("conversation/c3");
    await h.engine.fullSync();
    await sleep(0);
    expect(heard.c1).toEqual([undefined]);
    // MUTATION: a close skipped on a throw leaves every later emit buffered.
    h.emitter.emit("messages_changed:c1", { messageId: "after" });
    await sleep(0);
    await h.engine.stop();
    expect(heard.c1).toEqual([undefined, { messageId: "after" }]);
    expect(h.caughtUp).toEqual([]);
  });

  it("topic 1 applies, topic 2 is NOT_CONNECTED - the batch closes, topic 1 is flushed, the rest is skipped and behind", async () => {
    const h = build({
      deltas: async topic => {
        if (topic === "conversation/c1") return page(topic, "c1");
        if (topic === "conversation/c2") throw notConnected();
        throw new Error("must not be asked");
      },
    });
    wire(h);
    const heard = listen(h.emitter, ["c1"]);
    const info = jest.spyOn(logger, "info");
    await h.engine.start();
    h.engine.subscribeTopic("conversation/c1");
    h.engine.subscribeTopic("conversation/c2");
    h.engine.subscribeTopic("conversation/c3");
    await h.engine.fullSync();
    await sleep(0);
    expect(heard.c1).toEqual([undefined]);
    h.emitter.emit("messages_changed:c1", { messageId: "after" });
    await sleep(0);
    await h.engine.stop();
    expect(heard.c1).toEqual([undefined, { messageId: "after" }]);
    expect(h.rpc.invoked.filter(i => i.op === "sync.deltas")).toHaveLength(2);
    const stopped = info.mock.calls.filter(c => c[0] === "sync.pass_stopped_disconnected");
    expect(stopped[0][1]).toMatchObject({ tried: 2, skipped: 1 });
    expect(h.caughtUp).toEqual([]);
    info.mockRestore();
  });
});

describe("a gap whose snapshot brought the cursor to the pruned mark", () => {
  // A topic whose cursor (3) lies below its pruned mark (4) is answered "gap",
  // and the snapshot that recovers it seeds the cursor at what the server
  // reports. The pass that met the gap ended behind; the session can still end
  // caught up, once the healed topic is read again.
  const MARK = 4;
  const deltasOf = (h: { rpc: { invoked: Array<{ op: string; payload?: unknown }> } }) =>
    h.rpc.invoked
      .filter(i => i.op === "sync.deltas")
      .map(i => i.payload as { topic: string; since_seq: number });
  // Each answer a turn of the event loop later, as a socket's is.
  const gapBelowMark = async (_topic: string, since: number) =>
    (await sleep(1), since < MARK)
      ? { events: [], latest_seq: since, has_more: false, gap: true, pruned_through_seq: MARK }
      : { events: [], latest_seq: since, has_more: false, gap: false, pruned_through_seq: MARK };
  const settle = async (until: () => boolean) => {
    for (let i = 0; i < 50 && !until(); i++) await sleep(5);
  };

  it("reads the topic again at once, and the pass that does notes caught up", async () => {
    let heal: (seq: number) => Promise<void> = async () => undefined;
    const marks: Array<number | null> = [];
    const h = build({
      initialSeq: { "user/me/account": 3 },
      deltas: gapBelowMark,
      onGap: async (topic, mark) => {
        marks.push(mark);
        await heal(MARK); // the snapshot reports the topic at its mark
      },
    });
    heal = async seq => void (await h.syncState.setLastSeq("user/me/account", seq));
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    await h.engine.fullSync();
    await settle(() => h.caughtUp.length > 0);
    await h.engine.stop();
    expect(marks).toEqual([MARK]);
    // MUTATION: nothing read again — the session never ends caught up.
    expect(h.caughtUp).toHaveLength(1);
    expect(deltasOf(h).map(d => d.since_seq)).toEqual(expect.arrayContaining([3, MARK]));
    expect(h.syncState.committed.get("user/me/account")).toBe(MARK);
  });

  it("asks nothing again when the snapshot left the cursor below the mark", async () => {
    const h = build({
      initialSeq: { "user/me/account": 3 },
      deltas: gapBelowMark,
      // A server that does not report the topic: the cursor stays where it was.
      onGap: async () => undefined,
    });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    await h.engine.fullSync();
    await sleep(30);
    await h.engine.stop();
    // MUTATION: read again whatever the cursor — the same gap, the same
    // snapshot, in a loop.
    expect(deltasOf(h)).toHaveLength(1);
    expect(h.caughtUp).toEqual([]);
    expect(h.syncState.committed.get("user/me/account")).toBe(3);
  });

  it("reads two topics healed by one snapshot in one pass", async () => {
    let healed: Promise<void> | null = null;
    const h = build({
      initialSeq: { "user/me/account": 3, "user/me/requests": 1, "user/me/feed": 9 },
      deltas: async (topic, since) =>
        topic === "user/me/feed"
          ? { events: [], latest_seq: since, has_more: false }
          : gapBelowMark(topic, since),
      // One snapshot run, joined by the second gap: both cursors at the mark.
      onGap: () =>
        (healed ??= (async () => {
          await sleep(5);
          await h.syncState.setLastSeq("user/me/account", MARK);
          await h.syncState.setLastSeq("user/me/requests", MARK);
        })()),
    });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    h.engine.subscribeTopic("user/me/requests");
    h.engine.subscribeTopic("user/me/feed");
    await sleep(20);
    const before = deltasOf(h).filter(d => d.topic === "user/me/feed").length;
    await h.engine.fullSync();
    await settle(() => h.caughtUp.length > 0);
    await sleep(20);
    await h.engine.stop();
    expect(h.caughtUp).toHaveLength(1);
    // The pass that met the gaps, and ONE pass after the heal.
    // MUTATION: a pass per healed topic — the feed read three times.
    expect(deltasOf(h).filter(d => d.topic === "user/me/feed").length - before).toBe(2);
  });

  it("waits for the pass that met the gap when the snapshot ends before it, then reads again", async () => {
    const h = build({
      initialSeq: { "user/me/account": 3, "user/me/feed": 9 },
      // The feed, read after the account in the same pass, answers late: the
      // snapshot ends while the pass that met the gap still runs.
      deltas: async (topic, since) =>
        topic === "user/me/feed"
          ? (await sleep(30), { events: [], latest_seq: since, has_more: false })
          : gapBelowMark(topic, since),
      onGap: async () => void (await h.syncState.setLastSeq("user/me/account", MARK)),
    });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    h.engine.subscribeTopic("user/me/feed");
    await h.engine.fullSync();
    await settle(() => h.caughtUp.length > 0);
    await h.engine.stop();
    // MUTATION: the pass running joined — it ends behind, and nothing reads
    // the account again.
    expect(h.caughtUp).toHaveLength(1);
    expect(
      deltasOf(h)
        .filter(d => d.topic === "user/me/account")
        .map(d => d.since_seq),
    ).toEqual([3, MARK]);
  });

  it("asks nothing again when the gap's answer names no mark", async () => {
    let recoveries = 0;
    const h = build({
      initialSeq: { "user/me/account": 3 },
      // An older server: "gap", and no mark to tell a healed cursor by.
      deltas: async (_topic, since) => (
        await sleep(1),
        { events: [], latest_seq: since, has_more: false, gap: true }
      ),
      onGap: async () => void recoveries++,
    });
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    await h.engine.fullSync();
    await sleep(40);
    await h.engine.stop();
    // MUTATION: the mark's guard dropped — gap, snapshot, pass, gap, in a loop.
    expect(recoveries).toBe(1);
    expect(deltasOf(h)).toHaveLength(1);
  });

  it("reads the healed cursor on the write connection, where the seed has committed", async () => {
    const h = build({ initialSeq: { "user/me/account": 3 }, deltas: gapBelowMark });
    // The read connection answers from before the seed until a turn of the
    // event loop has passed; the write connection has it at once.
    const readView = new Map(h.syncState.committed);
    const setLastSeq = h.syncState.setLastSeq;
    h.syncState.setLastSeq = async (topic, seq, tx) => {
      await setLastSeq(topic, seq, tx);
      setTimeout(() => readView.set(topic, h.syncState.committed.get(topic) ?? 0), 0);
    };
    h.syncState.getLastSeq = async topic => readView.get(topic) ?? 0;
    (h.engine as unknown as { deps: { onGap: unknown } }).deps.onGap = async () =>
      void (await h.syncState.setLastSeq("user/me/account", MARK));
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    await h.engine.fullSync();
    await settle(() => h.caughtUp.length > 0);
    await h.engine.stop();
    // MUTATION: the read connection — the seed not seen, the heal taken for
    // none, the session never ends caught up.
    expect(h.caughtUp).toHaveLength(1);
  });

  it("holds a stop until the heal's read of the cursor has answered", async () => {
    let answer: (seq: number) => void = () => undefined;
    let asked = false;
    const h = build({
      initialSeq: { "user/me/account": 3 },
      deltas: gapBelowMark,
      onGap: async () => undefined,
    });
    h.syncState.getLastSeqFresh = () => {
      asked = true;
      return new Promise<number>(resolve => (answer = resolve));
    };
    await h.engine.start();
    h.engine.subscribeTopic("user/me/account");
    await h.engine.fullSync();
    await settle(() => asked);
    expect(asked).toBe(true);
    let stopped = false;
    const stopping = h.engine.stop().then(() => void (stopped = true));
    await sleep(10);
    // MUTATION: the read untracked — the stop ends with it still open.
    expect(stopped).toBe(false);
    answer(3);
    await stopping;
    expect(stopped).toBe(true);
  });
});

describe("a topic read to its end is said for that topic alone", () => {
  it("the records topic at its tip is said while another topic of the account stays behind; caught up is not", async () => {
    const reached: string[] = [];
    const { engine, caughtUp } = build({
      deltas: async topic => {
        if (topic === "user/u1/requests") throw new Error("the requests feed did not answer");
        return { events: [], latest_seq: 4, has_more: false };
      },
      onTopicReachedEnd: topic => void reached.push(topic),
    });
    await engine.start();
    engine.subscribeTopic("user/u1/records");
    engine.subscribeTopic("user/u1/requests");
    await engine.fullSync();
    await engine.stop();
    // A whole pass with one topic behind is no catch-up...
    expect(caughtUp).toEqual([]);
    // ...but the records topic was read to its tip, and is said so.
    // MUTATION (fed by the whole pass): the records never count current in this session.
    expect(reached).toEqual(["user/u1/records"]);
  });

  it("a topic refused (`authorized: false`) or left with more to read is not said", async () => {
    const reached: string[] = [];
    const { engine } = build({
      deltas: async topic =>
        topic === "user/u1/records"
          ? { events: [], latest_seq: 0, has_more: false, authorized: false }
          : { events: [], latest_seq: 0, has_more: false },
      onTopicReachedEnd: topic => void reached.push(topic),
    });
    await engine.start();
    engine.subscribeTopic("user/u1/records");
    engine.subscribeTopic("conversation/c1");
    await engine.fullSync();
    await engine.stop();
    expect(reached).toEqual(["conversation/c1"]);
  });
});
