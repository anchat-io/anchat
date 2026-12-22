/**
 * Fakes for driving the real SyncEngine.
 *
 * `makeDb` models COMMIT/ROLLBACK honestly: writes made inside
 * `runInTransaction` are staged and only become visible if the callback
 * resolves. A fake that applied writes immediately would make the "cursor
 * advances only after a committed apply" test pass no matter what the engine
 * does — the exact way a test can look green while protecting nothing.
 *
 * THE EMITTER IS THE REAL ONE, and the db forwards to it.
 *
 * It used to be a fake with `runCoalesced: fn => fn()` — no batching at all —
 * and `makeDb` pushed tx emits into its own array instead of handing them to
 * the emitter the way LocalDb does. Between them, the emit blackout was
 * INVISIBLE to this suite: the whole point of that bug is that a coalescing
 * batch swallows the emit, and neither fake could swallow anything.
 *
 * That is the third time a fake here turned out weaker than the code it stood
 * in for (the others: SyncState's MAX guard, and emit-after-commit). Where a
 * real implementation loads under Jest and has no I/O, use it.
 */
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import type { WireEvent } from "@/infrastructure/sync/types";

/** In-memory sync-state store with transactional visibility. */
export function makeSyncState(initial: Record<string, number> = {}) {
  const committed = new Map<string, number>(Object.entries(initial));
  return {
    committed,
    getLastSeq: async (topic: string) => committed.get(topic) ?? 0,
    getLastSeqFresh: async (topic: string) => committed.get(topic) ?? 0,
    // `tx` is the staging buffer handed out by makeDb. When absent the write is
    // outside a transaction and lands immediately, matching the real repo.
    setLastSeq: async (topic: string, seq: number, tx?: { stage(fn: () => void): void }) => {
      if (tx) tx.stage(() => committed.set(topic, seq));
      else committed.set(topic, seq);
    },
    listAllTopics: async () =>
      [...committed].map(([topic, last_seq]) => ({
        topic,
        last_seq,
        last_synced_at: null,
      })),
    resetTopic: async (topic: string) => void committed.delete(topic),
  };
}

export type FakeSyncState = ReturnType<typeof makeSyncState>;

/**
 * DB whose transactions actually roll back, and whose committed emits reach the
 * emitter — the two things LocalDb does that matter to the SyncEngine.
 *
 * Staged mutations apply only once the callback resolves; a throw discards them
 * and propagates. Queued emits go to `emitter.emitMany` after commit, exactly
 * as LocalDb.runInTransaction does, so a coalescing batch can swallow them.
 */
export function makeDb(emitter: ChangeEmitter) {
  return {
    runInTransaction: async <T>(
      fn: (tx: unknown) => Promise<T>,
      opts?: { origin?: string },
    ): Promise<T> => {
      const staged: (() => void)[] = [];
      const queued: { topic: string; payload?: unknown }[] = [];
      const tx = {
        stage: (op: () => void) => staged.push(op),
        execute: async () => {},
        get: async () => null,
        getAll: async () => [],
        // Real Tx.emit fires AFTER commit — so does this one.
        emit: (topic: string, payload?: unknown) => queued.push({ topic, payload }),
      };
      const result = await fn(tx); // a throw here skips everything below
      for (const op of staged) op();
      // With the transaction's origin, as LocalDb hands it: a sync batch holds the
      // sync's own applies only.
      emitter.emitMany(queued as never, opts?.origin ?? null);
      return result;
    },
  };
}

/**
 * The REAL ChangeEmitter plus a recorder of what actually reached a listener.
 *
 * `delivered` holds only topics that were dispatched — a topic swallowed by an
 * open coalescing batch is absent until the batch flushes, which is what makes
 * the blackout observable.
 */
export function makeEmitter(topicsToWatch: string[] = []) {
  const emitter = new ChangeEmitter();
  const delivered: { topic: string; at: number }[] = [];
  const start = Date.now();
  for (const topic of topicsToWatch) {
    emitter.on(topic, () => delivered.push({ topic, at: Date.now() - start }));
  }
  return {
    emitter,
    delivered,
    watch: (t: string) => emitter.on(t, () => delivered.push({ topic: t, at: Date.now() - start })),
  };
}

/**
 * RPC whose `subscribe` hands back the wire-event callback, so a test can push
 * a frame the way the WebSocket would.
 */
export function makeRpc(
  deltas: (topic: string, since: number) => Promise<unknown> = async () => ({
    events: [],
    latest_seq: 0,
    has_more: false,
  }),
) {
  const listeners = new Map<string, (event: WireEvent) => void>();
  const invoked: { op: string; payload: unknown }[] = [];
  const unbridgedHandlers = new Set<(topics: string[]) => void>();
  const heldHandlers = new Set<(code: string) => void>();
  const rpc = {
    listeners,
    invoked,
    /** How many times the engine asked for the held subscriptions again. */
    retakes: 0,
    /** Answer a subscribe for the DEVICE, not its topics, now. */
    hold(code: string) {
      for (const h of heldHandlers) h(code);
    },
    onSubscriptionHeld(handler: (code: string) => void) {
      heldHandlers.add(handler);
      return () => heldHandlers.delete(handler);
    },
    retakeHeldSubscriptions() {
      rpc.retakes++;
    },
    /**
     * Which subscriptions the router refuses, decided when the subscribe frame
     * is served — answered a moment later, as the socket would.
     */
    refuseWhen: (_topic: string): boolean => false,
    /** Answer a subscribe as not bridged, now. */
    unbridge(topics: string[]) {
      for (const h of unbridgedHandlers) h(topics);
    },
    onSubscriptionRefused(handler: (topics: string[]) => void) {
      unbridgedHandlers.add(handler);
      return () => unbridgedHandlers.delete(handler);
    },
    /** Push a frame to a subscribed topic, as the socket would. */
    deliver(topic: string, event: WireEvent) {
      listeners.get(topic)?.(event);
    },
    invoke: async (op: string, payload: Record<string, unknown>) => {
      invoked.push({ op, payload });
      if (op === "sync.deltas") {
        return deltas(payload.topic as string, payload.since_seq as number);
      }
      return {};
    },
    subscribe: (topic: string, cb: (event: WireEvent) => void) => {
      listeners.set(topic, cb);
      if (rpc.refuseWhen(topic)) {
        setTimeout(() => {
          if (listeners.get(topic) === cb) rpc.unbridge([topic]);
        }, 0);
      }
      return () => listeners.delete(topic);
    },
    onStateChange: () => () => {},
    getConnectionState: () => "connected",
  };
  return rpc;
}

export type FakeRpc = ReturnType<typeof makeRpc>;
