/**
 * ChangeEmitter — tiny per-topic event bus over the local DB.
 *
 * Used by repositories (emit on writes) and by UI hooks (subscribe + re-query
 * on change). Replaces the need for TanStack Query / Zustand for the read-side
 * cache invalidation pattern.
 *
 * Topics use the convention "<entity>_changed[:<scope>]"
 *   e.g. "messages_changed:<conversationId>", "outbox_changed", "blocked_changed:<userId>"
 *
 */

import type { ChangePayload } from "./types";

/**
 * Said after an outbox row of this account settles (ST-1): the header's waiting
 * count reads again on it. Defined here because the emitter must know it: a settle is not a
 * change the sync applied, so it never counts toward "Updating…" (`countBufferedChanges`) — a reconnect that drains twenty queued writes is no catch-up.
 */
export const OUTBOX_SETTLED_TOPIC = "outbox_settled";

/**
 * The origin of the sync's own apply transactions (`TxOptions.origin`, SyncEngine's `SYNC_TX`):
 * what a SYNC batch buffers (`beginBatch("sync")`). Defined here because the emitter must know
 * it, as it knows `OUTBOX_SETTLED_TOPIC`.
 */
export const SYNC_APPLY_ORIGIN = "sync";

/**
 * Which emits a coalescing batch buffers.
 *
 *   - `all`: every emit (the snapshot backfill: a whole-device replay at a re-login, under a
 *     cover, whose writers are many and not all the sync's).
 *   - `sync`: only the emits of the sync's own apply transactions (origin `SYNC_APPLY_ORIGIN`).
 *     A sync pass holds its batch across other topics' network round trips (a message
 *     must not be drawn before the key and sender pages of the same pass land), and for that
 *     whole time it held every OTHER writer's emits too: a held group
 *     message the mailbox opened did not reach the open chat until the pass ended, and an
 *     accept queued in the outbox did not wake the flusher (`outbox_changed`) until the pass
 *     ended or the 30 s idle tick came. What another writer committed is not the pass's to hold:
 *     its dependencies were judged when it was written (a group message the mailbox opens has
 *     its key), and its listeners act on it now.
 */
export type BatchScope = "all" | "sync";

/** Topics a batch buffers but never counts toward the "Updating…" threshold. */
const NOT_SYNC_CHANGES: ReadonlySet<string> = new Set([OUTBOX_SETTLED_TOPIC]);

/**
 * `origin`: the transaction's (`TxOptions.origin`) whose commit told the change, or null (an emit
 * outside a transaction, or a coalesced flush, which stands for every origin). A listener that
 * treats the mailbox's changes apart reads it (`MAILBOX_ORIGIN`).
 */
export type ChangeHandler<P = ChangePayload> = (
  payload: P | undefined,
  origin?: string | null,
) => void;

export class ChangeEmitter {
  private listeners = new Map<string, Set<ChangeHandler>>();

  // ── Replay coalescing ─────────────────────────────
  // During a large catch-up (fullSync on reconnect/foreground, initial/gap
  // backfill) the apply layer commits many transactions, each firing tx.emit →
  // emitMany. Dispatched individually, the UI re-queries per commit and "flashes
  // through" historical state: a profile/background/settings row LWW-replaying,
  // the chat list rebuilding conversation-by-conversation. We coalesce — while a
  // batch is open, emits are BUFFERED as a DISTINCT-topic set and flushed ONCE
  // when the outermost batch closes.
  //
  // Payloads are intentionally dropped on coalesce. A collapsed flush means
  // "these topics changed, re-read FINAL state" — exactly the payload-less
  // full-re-query path every hook already implements as its drift safety net
  // (the rule: "Incremental list updates"). So the coalesced result is
  // byte-identical to dispatching every intermediate emit, minus the intermediate
  // renders. This is NOT a second source of truth: the DB still holds every write
  // (each apply committed normally); only the render NOTIFICATIONS collapse.
  //
  // Ref-counted so nested wraps (fullSync's outer batch subsuming each
  // syncTopic's inner batch) collapse to a single final flush.
  private batchDepth = 0;
  // The open SYNC batches (`beginBatch("sync")`): they buffer the sync's own applies only.
  private syncBatchDepth = 0;
  private batchedTopics: Set<string> | null = null;
  // Topics that are COMMANDS, not render invalidations: their handler acts on the
  // payload (which group's admins' topic to follow, whose requests to read), so a
  // coalesced, payload-less flush cannot stand for them. They dispatch after the
  // commit with their payload even inside a batch (a snapshot
  // that registered an admins' topic handed its handler `undefined`).
  private readonly commands = new Set<string>();
  // Whether the "Updating…" signal has been emitted for the currently-open
  // outermost batch. See countBufferedChanges below.
  private replaySignalled = false;
  // The "Updating…" indicator (useConnectionStatusLabel) is raised only
  // once a catch-up buffers a meaningful VOLUME of changes — a genuine "you were
  // behind" pull (new device, long absence, big backlog) — NOT a routine
  // foreground/reconnect that applies a handful of deltas (it used to flash on the
  // FIRST buffered topic). Count buffered changes in the outermost batch; signal
  // only once the cumulative count crosses replayUpdatingThreshold.
  private bufferedChangeCount = 0;
  private readonly replayUpdatingThreshold = 20;

  /**
   * Declare a topic a command: never coalesced, always dispatched with its
   * payload (see `commands`). Render-invalidation topics must not be declared.
   */
  declareCommand(topic: string): void {
    this.commands.add(topic);
  }

  /**
   * Open a coalescing batch. Emits buffer (distinct topics) until the matching endBatch with the
   * same scope; a `sync` batch buffers only the sync's own applies (see `BatchScope`).
   */
  beginBatch(scope: BatchScope = "all"): void {
    const opening = this.batchDepth + this.syncBatchDepth === 0;
    if (scope === "sync") this.syncBatchDepth++;
    else this.batchDepth++;
    if (opening) {
      if (!this.batchedTopics) this.batchedTopics = new Set<string>();
      this.bufferedChangeCount = 0;
    }
    // The "Updating…" indicator (see
    // useConnectionStatusLabel) is NOT raised here. Opening a batch means a sync
    // CYCLE started, not that anything is being applied — fullSync opens one on
    // every foreground, then spends >300ms doing ~40 topic round-trips even when
    // every one returns zero events. The signal now fires from
    // countBufferedChanges() only once ≥ replayUpdatingThreshold changes have
    // actually been buffered, so a routine foreground/reconnect (a handful of
    // deltas) stays silent and only a genuine large catch-up surfaces "Updating…".
  }

  /**
   * Count `n` buffered changes within the current batch and raise the "Updating…"
   * signal once the cumulative count crosses replayUpdatingThreshold — i.e. a
   * genuine large catch-up (new device / long absence / big backlog), not a
   * routine foreground/reconnect applying a few deltas. Idempotent per
   * batch; balanced by endBatch. Called from emit()/emitMany() on the buffering
   * path.
   */
  private countBufferedChanges(n: number): void {
    if (this.replaySignalled) return;
    this.bufferedChangeCount += n;
    if (this.bufferedChangeCount >= this.replayUpdatingThreshold) {
      this.replaySignalled = true;
      // emitImmediate so the control signal is not itself swallowed by the batch.
      this.emitImmediate("sync_replay_active", { active: true });
    }
  }

  /** Close a coalescing batch. On the outermost close, flush each buffered topic once (payload-less). */
  endBatch(scope: BatchScope = "all"): void {
    if (scope === "sync") {
      if (this.syncBatchDepth === 0) return;
      this.syncBatchDepth--;
    } else {
      if (this.batchDepth === 0) return;
      this.batchDepth--;
    }
    if (this.batchDepth + this.syncBatchDepth > 0) return;
    const topics = this.batchedTopics;
    this.batchedTopics = null;
    // Depth is 0 now → these dispatch normally (a single payload-less final flush
    // per distinct topic, which drives each hook's full-re-query safety net).
    if (topics && topics.size > 0) {
      this.emitMany(Array.from(topics, topic => ({ topic })));
    }
    // Balance the begin signal ONLY if one was raised — i.e. at least one change
    // was applied. A poll that found nothing never raised it, so it never hides a
    // signal it never showed. AFTER the final flush so the indicator clears once
    // the settled state is dispatched.
    if (this.replaySignalled) {
      this.replaySignalled = false;
      this.emitImmediate("sync_replay_active", { active: false });
    }
    this.bufferedChangeCount = 0;
  }

  /**
   * Run `fn` with emits coalesced. Guarantees the batch closes even on throw, so
   * a failed catch-up never strands the buffer (the UI would otherwise freeze on
   * pre-sync state). Nesting is safe — inner runs share the outer's single flush.
   */
  async runCoalesced<T>(fn: () => Promise<T>): Promise<T> {
    this.beginBatch();
    try {
      return await fn();
    } finally {
      this.endBatch();
    }
  }

  /**
   * Subscribe to a topic.
   * Returns an unsubscribe function — call it from React effect cleanup.
   *
   * Multiple handlers per topic are fine; each receives every emit.
   */
  on<P = ChangePayload>(topic: string, handler: ChangeHandler<P>): () => void {
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set<ChangeHandler>();
      this.listeners.set(topic, set);
    }
    set.add(handler as ChangeHandler);

    return () => {
      const current = this.listeners.get(topic);
      if (!current) return;
      current.delete(handler as ChangeHandler);
      if (current.size === 0) {
        this.listeners.delete(topic);
      }
    };
  }

  /**
   * Emit on a topic. Handlers are dispatched on a microtask so the caller
   * doesn't pay the handler cost in their critical path.
   *
   * Errors thrown by individual handlers are isolated — they don't prevent
   * other handlers from running, and they don't propagate to the emitter.
   */
  /**
   * Whether an open batch takes an emit of this origin: every emit while an `all` batch is open,
   * only the sync's own applies while only `sync` batches are.
   */
  private buffers(origin: string | null | undefined): boolean {
    return this.batchDepth > 0 || (this.syncBatchDepth > 0 && origin === SYNC_APPLY_ORIGIN);
  }

  emit<P = ChangePayload>(topic: string, payload?: P, origin?: string | null): void {
    // Coalescing batch open (and it takes this origin) → buffer the topic (payload
    // dropped by design) and return; it flushes once when the outermost batch closes.
    if (this.buffers(origin) && !this.commands.has(topic)) {
      if (!NOT_SYNC_CHANGES.has(topic)) this.countBufferedChanges(1);
      this.batchedTopics!.add(topic);
      return;
    }
    const set = this.listeners.get(topic);
    if (!set || set.size === 0) return;

    // Snapshot handlers so unsubscribe-during-dispatch doesn't break iteration
    const handlers = Array.from(set);
    queueMicrotask(() => {
      for (const handler of handlers) {
        try {
          handler(payload as ChangePayload | undefined, origin ?? null);
        } catch (err) {
          // Isolate handler errors; surface to console so they're not silent
          // eslint-disable-next-line no-console
          console.error(`[ChangeEmitter] handler for "${topic}" threw`, err);
        }
      }
    });
  }

  /**
   * Dispatch NOW, even inside an open coalescing batch. For CONTROL / lifecycle
   * signals a waiter blocks on (e.g. "initial_backfill_seeded", which the boot
   * fullSync awaits before pulling) — these must never be deferred to the batch
   * flush or the waiter deadlocks until the batch closes. Render-invalidation
   * emits ("*_changed") must use emit()/emitMany() so they DO coalesce.
   */
  emitImmediate<P = ChangePayload>(topic: string, payload?: P): void {
    const set = this.listeners.get(topic);
    if (!set || set.size === 0) return;
    const handlers = Array.from(set);
    queueMicrotask(() => {
      for (const handler of handlers) {
        try {
          handler(payload as ChangePayload | undefined);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error(`[ChangeEmitter] immediate handler for "${topic}" threw`, err);
        }
      }
    });
  }

  /**
   * Bulk emit — used by Tx commit to dispatch all queued events in order
   * on a single microtask. `origin` is the transaction's (`TxOptions.origin`):
   * a `sync` batch buffers only `SYNC_APPLY_ORIGIN`.
   */
  emitMany(
    events: ReadonlyArray<{ topic: string; payload?: ChangePayload }>,
    origin?: string | null,
  ): void {
    if (events.length === 0) return;
    // Coalescing batch open (and it takes this origin) → buffer the distinct topics
    // (payloads dropped) and return; they flush once when the outermost batch closes.
    // This is the path tx-commit emits take during a catch-up (LocalDb.runInTransaction
    // → emitMany).
    if (this.buffers(origin)) {
      // Commands go out now, with their payloads; the rest is buffered.
      const now = events.filter(ev => this.commands.has(ev.topic));
      const later = events.filter(ev => !this.commands.has(ev.topic));
      const counted = later.filter(ev => !NOT_SYNC_CHANGES.has(ev.topic)).length;
      if (counted > 0) this.countBufferedChanges(counted);
      for (const ev of later) this.batchedTopics!.add(ev.topic);
      if (now.length === 0) return;
      events = now;
    }
    // Snapshot per-topic handlers up front; queue one microtask
    const dispatch: Array<{ handlers: ChangeHandler[]; topic: string; payload?: ChangePayload }> =
      [];
    for (const ev of events) {
      const set = this.listeners.get(ev.topic);
      if (!set || set.size === 0) continue;
      dispatch.push({ handlers: Array.from(set), topic: ev.topic, payload: ev.payload });
    }
    if (dispatch.length === 0) return;
    queueMicrotask(() => {
      for (const item of dispatch) {
        for (const handler of item.handlers) {
          try {
            handler(item.payload, origin ?? null);
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(`[ChangeEmitter] handler for "${item.topic}" threw`, err);
          }
        }
      }
    });
  }

  /**
   * Number of subscribers to a topic — for tests and debug only.
   */
  listenerCount(topic: string): number {
    return this.listeners.get(topic)?.size ?? 0;
  }

  /**
   * Test helper: drop all subscribers. Not for production use.
   */
  reset(): void {
    this.listeners.clear();
  }
}

/** Module-level singleton — shared across the app. */
export const changeEmitter = new ChangeEmitter();
