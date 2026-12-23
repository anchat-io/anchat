/**
 * SyncEngine — pull deltas + apply to local DB.
 *
 * Mirror image of OutboxFlusher: this side handles INBOUND. PubSub wake-up
 * events trigger a sync.deltas RPC; the resulting events are applied via
 * registered apply* handlers (one per event type), each writing to local DB
 * inside a single transaction.
 *
 */

import type { ChangeEmitter, LocalDb, Tx } from "@/infrastructure/db";
import type { ISyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "./failureLog";
import { DEVICE_PENDING_APPROVAL } from "@/auth/devicePendingApproval";
import { isDbStall } from "@/infrastructure/db/stall";
import { SYNC_APPLY_ORIGIN } from "@/infrastructure/db/changeEmitter";
import { PREKEYS_LOW_WAKE } from "@/infrastructure/sync/OneTimePrekeyKeeper";
import {
  isAdmissionWait,
  isSessionBindingRefusal,
  RPC_QUEUE_WAIT_MS,
  RPC_ROUND_TRIP_MS,
  RpcError,
  type RpcClient,
  type WireEvent,
} from "./types";

/**
 * Apply handler signature.
 *
 * `event` carries the canonical envelope (topic, seq, type, server_timestamp).
 *
 * Two distinct seqs — do NOT conflate them:
 *
 *  - `event.seq` is the PER-TOPIC cursor seq (the `seq` column on the server's
 *    `events` table for the DELIVERING topic). The SyncEngine advances
 *    `local_sync_state` for `event.topic` by this value. It differs across
 *    topics for the same entity (a message fans out to conversation/<id> AND
 *    each user/<uid>/feed, each with its own counter).
 *
 *  - the ENTITY's stored `server_seq` must be its CANONICAL home-topic seq,
 *    stable regardless of which topic delivered it. Read it from
 *    `data.server_seq` (the server stamps it in the write's own commit:
 *    every copy carries the home topic's seq), falling back to
 *    `event.seq` for single-topic and pre-stamp legacy events. The
 *    `canonicalSeq()` helper in applyHandlers/messages.ts encapsulates this.
 *
 * Writing `event.seq` into a multi-topic entity's `server_seq` was the
 * cross-topic LWW contamination bug (a feed-delivered message stored the feed
 * seq, and the LWW guard then silently rejected later edits/deletes).
 */
export type ApplyHandler = (
  data: Record<string, unknown>,
  tx: Tx,
  event: SyncEvent,
) => Promise<void>;

/**
 * The sync's applies, named on the write lane for `db.lane_waited`, and the only
 * emits a sync batch holds (`SYNC_APPLY_ORIGIN`, `BatchScope`).
 */
const SYNC_TX = { origin: SYNC_APPLY_ORIGIN } as const;

interface SyncDeltasResult {
  events: SyncEvent[];
  latest_seq: number;
  has_more: boolean;
  /**
   * FALSE when the server refused this topic — and absent when it did not.
   *
   * `sync.deltas` answers an unauthorized topic with a quiet empty page rather
   * than an error, so that a stale subscription surviving a permission change
   * does not noisy-fail. Without this field the refusal and a genuinely empty
   * topic are the same bytes, and a caller cannot tell which fact it holds.
   *
   * Absent on older gateways → treated as authorized, which is the behaviour
   * that existed before the field.
   */
  authorized?: boolean;
  /**
   * True when the client's since_seq is BELOW what the 7-day
   * prune removed (judged against `event_seq.pruned_through`, so a
   * seq hole — a seq allocated with no event — is not a gap). Events between
   * the cursor and the pruned mark are gone; advancing on this partial stream
   * would silently lose them, so the client re-runs a snapshot backfill instead
   * (the standard gap-too-large / full-resync fallback). A gap check that
   * could not run is not `gap: false`: the server answers a retryable error
   * and this call throws. Absent on older gateways → treated as false (no regression).
   */
  gap?: boolean;
  /**
   * The highest seq the prune removed from this topic. `gap` is judged against
   * it for a cursor above 0; for a fresh cursor it is still read and reported, because it says where a page that starts from nothing really
   * starts. `0` when nothing was ever pruned; `null` (or absent) when it was not
   * read — then a page from 0 proves nothing about what lies below it.
   */
  pruned_through_seq?: number | null;
}

/**
 * The interval of a topic's seqs that one applied page proves complete on this
 * device, or null when it proves nothing.
 *
 * A page from cursor `since` holds every event in (since, latest] the server
 * keeps for this device, so everything those events created is here. From a
 * fresh cursor it holds them from what the prune left: (pruned, latest]. When
 * nothing below the page was ever pruned, the page reaches the topic's start,
 * and the interval says so with `from = 0`. A page that skipped an event this
 * build has no handler for proves nothing: the event might have been a message.
 */
export function pageCoverage(
  since: number,
  latest: number,
  prunedThrough: number | null | undefined,
  skipped: number,
): { from: number; to: number } | null {
  if (skipped > 0) return null;
  let below: number;
  if (since > 0) below = since;
  else if (typeof prunedThrough === "number") below = prunedThrough;
  else return null;
  if (latest <= below) return null;
  return { from: below === 0 ? 0 : below + 1, to: latest };
}

export interface SyncEvent {
  event_id: string;
  topic: string;
  seq: number;
  type: string;
  data: Record<string, unknown>;
  server_timestamp: number;
  /**
   * Set by SyncEngine at dispatch time (NOT present on the wire): the tip seq of
   * the batch/page this event was applied in, and whether more pages follow. Lets
   * an apply handler tell a TERMINAL event (`seq === topic_tip_seq &&
   * !topic_has_more`) from one SUPERSEDED by newer events on the same topic.
   * Required by applyConversationDeleted to ignore a stale, non-tip GROUP
   * `conversation.deleted` replayed during a full catch-up.
   */
  topic_tip_seq?: number;
  topic_has_more?: boolean;
}

interface SyncEngineDeps {
  rpc: RpcClient;
  db: LocalDb;
  syncState: ISyncStateRepository;
  emitter: ChangeEmitter;
  /**
   * Called AFTER a sync batch has settled — the whole `fullSync()` loop
   * completed, or a live wake was applied + committed. This is where deferred
   * side-effects run on FINAL state: the apply handlers only record
   * intent (e.g. KeyReconcileQueue) during the pure fold; the reconcile that
   * emits network writes runs here, once every event in the batch (including
   * cross-topic leaves) has landed. Must be self-guarded + idempotent — it can
   * fire on batches that recorded no intent (then it is a cheap no-op).
   */
  onSettled?: () => Promise<void>;
  /**
   * Called when a topic's sync.deltas reports a gap (cursor
   * behind the 7d retention window), with the pruned mark the answer named.
   * The wiring re-runs a snapshot backfill,
   * which re-seeds every topic cursor to its current MAX (the watermark) and
   * refreshes state — recovering the pruned events. Must be idempotent +
   * self-deduping (a foreground fullSync can report gap on several topics).
   * Answers the recovery, settled when it has ended (never rejecting), or
   * nothing when there is none to wait for: a recovery that brought the topic's
   * cursor to the mark is followed by one more full pass (`passAfterHeal`).
   */
  onGap?: (topic: string, prunedThroughSeq: number | null) => Promise<void> | void;
  /**
   * The catch-up a device runs when it learns it may read again (`admitted()`,
   * `sessionBound()`): the account's initial backfill first when it is not
   * complete, then `fullSync()`. The engine knows nothing of the
   * backfill; a bare `fullSync()` there would pull every topic from 0 under a
   * snapshot that has not been read, and replay a week of events as new.
   */
  catchUp: () => Promise<void>;
  /**
   * A `fullSync` that brought EVERY subscribed topic to its end — no topic
   * skipped or failed — begun at `startedAtIso`. What a retry waits for: an event still on its way could open what it would ask for.
   * Never called for a pass that left a topic behind.
   */
  onCaughtUp: (startedAtIso: string) => Promise<void>;
  /**
   * `topic` was read to its end in this stack (a pass's or a wake's pull answered with nothing
   * left, and not refused), whatever the other topics did. A reader whose fact is about one topic
   * judges it here, never on `onCaughtUp`: one topic stuck behind would hold it for the session.
   */
  onTopicReachedEnd?: (topic: string) => void;
  /**
   * A page of `topic` applied, in the transaction that applied it, with the
   * interval of seqs it proves complete (`pageCoverage`). Where a conversation
   * topic's page claims the message range it covers: the live sync is
   * a writer of message rows, and owes the range what every writer owes.
   */
  onPageCovered?: (topic: string, covered: { from: number; to: number }, tx: Tx) => Promise<void>;
  /**
   * This device's roster id, or "" before it has provisioned one. Sent with
   * every `sync.deltas`, which drops the message events of a private
   * conversation written before the device existed — the floor
   * `sync.backfill` and `messages.history` already apply.
   */
  deviceId: () => Promise<string>;
}

const DELTA_PAGE_LIMIT = 100;

/**
 * The deadline a `sync.deltas` request carries — the client's own round-trip
 * budget, passed explicitly so the bound below is stated here, not inherited
 * from a default somewhere else.
 */
const SYNC_DELTAS_DEADLINE_MS = RPC_ROUND_TRIP_MS;

/**
 * How long a topic's sync waits for its `sync.deltas` answer before it lets the
 * topic go: the longest the client itself lets that request live — at
 * most `RPC_QUEUE_WAIT_MS` for a socket, then `SYNC_DELTAS_DEADLINE_MS` for the
 * answer. The client rejects a request at that point (`NOT_CONNECTED`,
 * `TIMEOUT`); a request still pending after both has lost its timer, and the sync
 * holding the topic for it would hold it for ever. The step is not given a
 * deadline of its own — it is given the one the request already has.
 */
export const SYNC_DELTAS_STALL_MS = RPC_QUEUE_WAIT_MS + SYNC_DELTAS_DEADLINE_MS;

/**
 * A step of a topic's sync that did not settle (`sync.step_stalled`). The
 * database's own steps fail as `LocalDbStalledError` (`db.lane_stalled`,
 * `db.read_stalled`); this is the same fact for the one step the engine awaits
 * that is not the database.
 */
export class SyncStepStalledError extends Error {
  readonly code = "sync.step_stalled";
  constructor(
    readonly topic: string,
    readonly step: string,
    readonly boundMs: number,
  ) {
    super(
      `[SyncEngine] sync.step_stalled: ${step} for ${topic} did not settle within ${boundMs}ms; ` +
        `the topic was released`,
    );
    this.name = "SyncStepStalledError";
  }
}

/** Whether a failed sync ended because a step never settled — and which. */
function stallOf(err: unknown): { code: string; step: string } | null {
  if (err instanceof SyncStepStalledError) return { code: err.code, step: err.step };
  if (isDbStall(err)) return { code: err.code, step: `${err.role}:${err.statement}` };
  return null;
}

// A single sync.deltas page carrying at least this many events is a CATCH-UP
// replay, not a live 1-2 event pull. We coalesce the change-emits for such a
// page so the UI jumps straight to final state instead
// of flashing through history. Below the threshold the emits dispatch normally,
// so a live message keeps its scoped payload → incremental patch path. fullSync
// wraps its whole loop in a coalescing batch regardless, so cross-topic catch-up
// (many small topics) also collapses; this per-topic gate covers a STANDALONE
// syncTopic (catch-up subscribe / slow-path wake pulling a large backlog).
const REPLAY_COALESCE_THRESHOLD = 20;

/**
 * The emitter topic announcing that a delta pull for `topic` has completed.
 *
 * Named here beside the engine that fires it, so a reader cannot drift from
 * the writer by rebuilding the string.
 */
export function topicSyncedEvent(topic: string): string {
  return `topic_synced:${topic}`;
}

/**
 * The only events this device takes from the socket itself rather than from
 * the server's log: the ones the server never writes to the log, by type, each
 * on the topic it is really published to (serverless presence-update,
 * archivekey-want, archivekey-distribute, and the gateway's presence state).
 *
 * Everything else that arrives live is only a hint to read the log. A live
 * frame cannot say who wrote it — the signaling relay lets members reach some
 * topics, and the platform lets a signed-in user publish to any — so a frame applied as the server's let a member forge a removal,
 * a wiped call history, a message. The log is written by the server alone.
 * A type missing from this table is never applied live, whatever its seq.
 *
 * What this cannot stop until the platform does: the topic checked is
 * the one written in the frame, and the frame's writer is unknown, so these
 * five can still be forged — presence, "who is in this chat", and archive-key
 * intent, whose worst is a burst of reconcile calls or one dropped session and
 * a fresh handshake (floored by the crypto layer's reset cooldown). None of
 * them can write, overwrite or delete a stored row.
 */
const LIVE_EVENTS: Readonly<
  Record<string, (topic: string, data: Record<string, unknown>) => boolean>
> = {
  // No gateway presence: a contact's presence is read on its door
  // (`door.presence`), and nothing on this socket carries it.
  // Who is in a chat right now — only for the chat whose topic carried it.
  "room.presence.changed": (topic, data) =>
    typeof data.conversation_id === "string" && topic === `conversation/${data.conversation_id}`,
  // Archive-key intent: asks for a reconcile, changes nothing by itself. A want
  // for a room is also published on its parent group and on the asker's
  // account topic.
  "archive-key.wanted": topic =>
    topic.startsWith("conversation/") || /^user\/[^/]+\/account$/.test(topic),
  "archive-key.delivered": topic => topic.startsWith("conversation/"),
  // A sender key reached the server: asks for a reconcile, changes nothing by
  // itself. Only on the conversation it names.
  "sender-key.delivered": (topic, data) =>
    typeof data.conversation_id === "string" && topic === `conversation/${data.conversation_id}`,
  // Mail reached the server for a device of this account: asks for
  // a fetch, changes nothing by itself. Only on an account topic.
  "device-mail.new": topic => /^user\/[^/]+\/account$/.test(topic),
  // A fetch left one of this account's devices' one-time prekey pools below its
  // low-water mark: asks that device for a look at its pool, changes
  // nothing by itself — forged, it costs one `prekeys.count`, answered at most
  // once at a time (OneTimePrekeyKeeper).
  [PREKEYS_LOW_WAKE]: topic => /^user\/[^/]+\/account$/.test(topic),
};

/**
 * Topics members reach through the signaling relay (serverless/signaling-relay):
 * another user's calls topic, to ring them, and a call's own topic. Their
 * seq-less frames are sealed call signaling for CallSignaling — expected, and
 * not this engine's — so refusing one is not news, unlike a refused frame
 * anywhere else.
 */
function isRelayTopic(topic: string): boolean {
  return /^user\/[^/]+\/calls$/.test(topic) || topic.startsWith("call/");
}

/** Whether a live frame may be applied as it is (see LIVE_EVENTS). */
export function isLiveEvent(type: string, topic: string, data: Record<string, unknown>): boolean {
  const allowed = LIVE_EVENTS[type];
  return allowed !== undefined && allowed(topic, data);
}

/** Emitted when sync starts waiting on an admission refusal; payload `{ code }`. */
export const SYNC_AWAITING_ADMISSION = "sync_awaiting_admission";

/**
 * The coalescing batch of ONE full pass, opened by the first topic that has a
 * page of events to apply and closed once when the pass ends, on every path
 * (a throw included). Ref-counted on the emitter, so a topic's own batch for a
 * large catch-up nests inside it. A pass that applies nothing never opens it,
 * and so never emits a flush.
 *
 * A SYNC batch: it holds the pass's own applies (a message is drawn
 * only once the pages its render depends on have landed), never what another
 * writer commits while the pass waits on the network (a
 * held group message the mailbox opened, an accept queued in the outbox).
 */
class FullPassBatch {
  private opened = false;

  constructor(private readonly emitter: Pick<ChangeEmitter, "beginBatch" | "endBatch">) {}

  open(): void {
    if (this.opened) return;
    this.emitter.beginBatch("sync");
    this.opened = true;
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.emitter.endBatch("sync");
  }
}

export class SyncEngine {
  private running = false;
  private subscribed = new Map<string, () => void>(); // topic -> unsubscribe
  /**
   * Asked for before the engine started — a chat opened in the render that
   * promoted the infra, before the account went live (`goLive`). Taken the
   * moment `start()` runs. "Not started yet" and "stopped" are two facts: a
   * subscribe after `stop()` is still a no-op, one before `start()` is kept.
   */
  private requestedBeforeStart = new Map<string, { catchUp?: boolean }>();
  private stopped = false;
  private applyHandlers = new Map<string, ApplyHandler>();
  private syncInFlight = new Set<string>(); // topics currently mid-sync
  /** The server refused this device as removed from its account — see `syncTopic`. */
  private removed = false;
  /**
   * This device is waiting to be admitted to its account: the server
   * serves it nothing but its admission calls (`DEVICE_PENDING`/`DEVICE_DENIED`).
   * Unlike a removal it ends — `admitted()` clears it and catches up.
   */
  private awaitingAdmission = false;
  /**
   * This device is listed and its session not bound to it yet: the router takes nothing from it but the binding
   * (`DEVICE_UNBOUND`, `DEVICE_SESSION_MISMATCH`). The binder is told by
   * every refusal (`DeviceRevocationWatch`); `sessionBound()` clears this and
   * catches up.
   */
  private awaitingSession = false;
  // Coalescer rerun flag: when a wake for a topic arrives
  // while a syncTopic for that SAME topic is already in flight, we can't just
  // drop it — the event that triggered the second wake may have committed
  // server-side AFTER the in-flight sync.deltas query ran, so it wouldn't be in
  // that response and would never be pulled. We instead mark the topic here and
  // re-run syncTopic once the in-flight one finishes. Without this, two events
  // on one topic within a single sync round-trip (e.g. invite-only toggle +
  // server-generated stealth-code rotate landing ~ms apart) lose the second one
  // until an unrelated later sync (manual refresh / reconnect) pulls it.
  private syncRerun = new Set<string>(); // topics whose sync was requested mid-flight
  // Every full pass (or catch-up asked for one) running, with its start number,
  // and how many have started: a topic healed before a pass started is read to
  // its end by that pass.
  private fullPasses = new Map<Promise<void>, number>();
  private fullPassesStarted = 0;
  // Tracks every in-flight `syncTopic` / `handleWireEvent` promise so
  // `stop()` can await them. Pre-fix the engine treated `stop()` as a
  // fire-and-forget flag flip — fan-out from `subscribeTopic({catchUp:true})`
  // and `handleWireEvent` left dangling Promises that finished AFTER stop()
  // returned, raced the subsequent `db.close()` in `CompositionRoot.shutdown`,
  // and produced the silent native crash on logout. Tracking + awaiting them
  // here makes "engine stopped" a true post-condition.
  private pendingWork = new Set<Promise<unknown>>();
  private offRefused: (() => void) | null = null;
  private offHeld: (() => void) | null = null;

  /** Topics with no events log whose wakes go elsewhere (`routeWakes`). */
  private readonly routedWakes = new Map<string, (event: WireEvent) => void>();

  constructor(private readonly deps: SyncEngineDeps) {}

  /**
   * Register an apply handler for a sync event type.
   * Called once at app boot for each event type the engine should know about.
   */
  registerHandler(eventType: string, handler: ApplyHandler): void {
    this.applyHandlers.set(eventType, handler);
  }

  /**
   * Hand the wakes of a topic that has NO events log to `onWake`, and never
   * read it with `sync.deltas`: the mailbox topic
   * (`user/<uid>/mailbox`) says a deposit arrived, and what arrived is read with
   * `mailbox.pull`, by its own cursor. Asked of the events log, it would be
   * refused, and a refusal is not "nothing there". A routed topic is subscribed
   * like any other and left out of every pass.
   */
  routeWakes(topic: string, onWake: (event: WireEvent) => void): void {
    this.routedWakes.set(topic, onWake);
  }

  /** Start the engine — call after auth ready. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.offRefused =
      this.deps.rpc.onSubscriptionRefused?.(topics => this.noteRefused(topics)) ?? null;
    // A subscribe answered for this device is the same news as a sync page
    // answered for it, and must be heard the same way: on its own it can be
    // the only refusal there is.
    this.offHeld =
      this.deps.rpc.onSubscriptionHeld?.(code => {
        if (isAdmissionWait(code)) this.noteAwaitingAdmission(code, { from: "subscribe" });
        else if (isSessionBindingRefusal(code))
          this.noteAwaitingSession(code, { from: "subscribe" });
      }) ?? null;
    const queued = Array.from(this.requestedBeforeStart);
    this.requestedBeforeStart.clear();
    for (const [topic, opts] of queued) this.subscribeTopic(topic, opts);
  }

  /** Stop and unsubscribe from all topics. */
  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    this.requestedBeforeStart.clear();
    for (const off of this.subscribed.values()) {
      try {
        off();
      } catch {
        // isolate
      }
    }
    this.subscribed.clear();
    this.syncRerun.clear();
    this.grantedPending.clear();
    this.offRefused?.();
    this.offRefused = null;
    this.offHeld?.();
    this.offHeld = null;
    this.refused.clear();
    this.subscribedAt.clear();
    this.grantedAt.clear();
    // Drain in-flight work. `running=false` above prevents NEW syncTopic /
    // wire-event handlers from being kicked off, but anything already in
    // flight (a sync.deltas RPC that returned mid-stop, a tx mid-apply) must
    // settle BEFORE callers think the engine is stopped — otherwise the
    // subsequent shutdown of the RPC client / DB races against pending
    // queries and crashes natively. Promise.allSettled because we don't care
    // about individual failures; we only need the pending set to drain.
    if (this.pendingWork.size > 0) {
      await Promise.allSettled(Array.from(this.pendingWork));
    }
  }

  /**
   * This device was removed from its account — learned from our own roster
   * rather than from a refused sync, which only happens when a page has
   * something to serve. Final for this engine: a removed device id is never
   * registered again, and a restore starts a new install with a new engine.
   */
  markDeviceRemoved(): void {
    this.removed = true;
  }

  /**
   * This session has just been bound to this device (DeviceSessionBinder):
   * take the subscriptions the router held for it, and pull what it refused
   * it before.
   */
  sessionBound(): void {
    if (!this.running) return;
    this.deps.rpc.retakeHeldSubscriptions?.();
    if (!this.awaitingSession) return;
    this.awaitingSession = false;
    logger.info("sync.session_bound");
    void this.track(this.deps.catchUp());
  }

  /**
   * This device has just been listed by its account's roster: pull
   * everything the server refused it while it waited.
   */
  admitted(): void {
    if (!this.running) return;
    // The subscriptions the router answered for this device while it was not
    // served, before the guard below: one can be held without any sync page
    // having been refused. The catch-up is the fullSync's.
    this.deps.rpc.retakeHeldSubscriptions?.();
    if (!this.awaitingAdmission) return;
    this.awaitingAdmission = false;
    logger.info("sync.device_admitted");
    void this.track(this.deps.catchUp());
  }

  /**
   * Not yet — or for now not — a device the account serves: waiting for an
   * approval, or lapsed and listed, waiting for its revive. Heard from a refused sync page or a held subscribe, and the
   * log says which. Asking on every wake would only be refused again;
   * `admitted()` resumes when the standing is "member".
   */
  private noteAwaitingAdmission(
    code: string,
    heard: { from: "sync_page"; topic: string } | { from: "subscribe" },
  ): void {
    if (this.awaitingAdmission) return;
    this.awaitingAdmission = true;
    logger.info("sync.awaiting_admission", { ...heard, code });
    // Said, so the standing is read again: a node behind an approval or a
    // renewal can refuse a device its own roster already lists, and nothing else would resume it. Immediate: a fullSync runs
    // inside a coalescing batch, which keeps a topic and drops its payload
    // (`ChangeEmitter.emit`).
    this.deps.emitter.emitImmediate(SYNC_AWAITING_ADMISSION, { code });
  }

  /**
   * Refused until this session is bound to this device. Not a fault and not
   * an admission wait: the binding is a round trip away, made by the binder,
   * which every refusal reaches on its own. `sessionBound()` resumes.
   */
  private noteAwaitingSession(
    code: string,
    heard: { from: "sync_page"; topic: string } | { from: "subscribe" },
  ): void {
    if (this.awaitingSession) return;
    this.awaitingSession = true;
    logger.info("sync.awaiting_session_binding", { ...heard, code });
  }

  /** Internal: track a promise so `stop()` can await it. */
  private track<T>(p: Promise<T>): Promise<T> {
    this.pendingWork.add(p);
    p.finally(() => this.pendingWork.delete(p)).catch(() => undefined);
    return p;
  }

  /**
   * Subscribe to a topic. The handler triggers a `sync.deltas` pull when an
   * event arrives with seq > our local last_seq.
   *
   * Pass `catchUp: true` to immediately fire a `syncTopic` for any backlog
   * that landed BEFORE the subscription opened. Use this for DYNAMIC subs
   * (e.g. `conversation/{id}` when a chat opens for the first time after
   * accepting a request) — without catch-up the wire bridge only delivers
   * future wake-ups, never the original message body.
   *
   * Do NOT pass `catchUp` for boot-time idle topics (user/{uid}/*) — those are already covered by `fullSync()` in
   * CompositionRoot. Doubling the sync.deltas at the same time floods
   * the gateway and times out the redundant calls.
   */
  subscribeTopic(topic: string, opts: { catchUp?: boolean } = {}): void {
    if (!this.running) {
      if (!this.stopped) this.requestedBeforeStart.set(topic, opts);
      return;
    }
    if (this.subscribed.has(topic)) return;

    const off = this.deps.rpc.subscribe(topic, event => {
      // Track the wire-event handler so `stop()` awaits its full lifetime,
      // not just the inner `syncTopic` it triggers. Otherwise a wire event
      // that arrives concurrently with stop() leaves a live apply (presence,
      // which writes to the DB) racing the subsequent infra shutdown.
      //
      // A failed pull is said here, by name. It used to leave this chain as an
      // unhandled rejection, which is how a sync that stalled was
      // invisible: the topic was stuck and nothing on the log said why. A
      // socket that closed under the pull is a WARN with its code, a stall or
      // anything else an ERROR (failureLog.ts): the next wake pulls again.
      void this.track(this.handleWireEvent(event)).catch(err => {
        logStepFailure("sync.wire_failed", err, { topic: event.topic, seq: event.seq });
      });
    });
    this.subscribed.set(topic, off);
    this.subscribedAt.set(topic, ++this.clock);
    this.refused.delete(topic);

    if (opts.catchUp) {
      void this.track(this.syncTopic(topic)).catch(err => {
        console.warn(`[SyncEngine] subscribeTopic(${topic}) catch-up failed:`, err);
      });
    }
  }

  /** Stop receiving wake-ups for a topic. */
  unsubscribeTopic(topic: string): void {
    this.requestedBeforeStart.delete(topic);
    const off = this.subscribed.get(topic);
    if (off) {
      try {
        off();
      } catch {
        // isolate
      }
      this.subscribed.delete(topic);
      // Nobody holds this topic any more: opening it again asks afresh.
      this.refused.delete(topic);
      this.pullRefused.delete(topic);
      this.subscribedAt.delete(topic);
      this.grantedAt.delete(topic);
    }
  }

  /**
   * Topics this engine has completed at least one delta pull for.
   *
   * Not a cache and not a cursor: it answers "have we heard back about this
   * topic", which is the only honest basis for telling a user a conversation
   * is empty. Cleared with the engine, because a new engine has heard nothing.
   */
  private readonly syncedTopics = new Set<string>();

  /** Whether a delta pull for this topic has completed in this session. */
  hasSyncedTopic(topic: string): boolean {
    return this.syncedTopics.has(topic);
  }

  /**
   * Topics an apply handler has reported as newly readable, waiting for the
   * transaction that reported them to commit.
   *
   * A subscription taken BEFORE membership is refused by the router: it does
   * not bridge a topic the caller may not read. Accepting an invitation opens
   * the chat at once, while the `message-request.accept` op is still in the
   * outbox, so the screen subscribes as a NON-member and is refused. When the
   * accept lands, the server publishes on that very topic, and this client is
   * the one device that cannot hear it.
   *
   * The event that grants membership arrives on the member's own feed, which
   * IS bridged. The handler that applies it records the grant here; after its
   * transaction commits the engine re-takes a subscription the router refused
   * — a fresh subscribe frame, now as a member — and pulls the topic again.
   */
  private readonly grantedPending = new Set<string>();

  /**
   * Subscriptions the router REFUSED — the caller could not read
   * the topic when the subscribe was served — and not taken again since. One
   * that merely failed is not here: the transport asks for it again itself.
   *
   * THE ROUTER'S ANSWER, NOT AN INFERENCE FROM THE PULL. This used to be read
   * off the pull: "a pull for this topic has been answered" stood for "its
   * subscription is live". They are different facts, and they came apart on a
   * device: a member re-admitted to a group had pulled it while a member
   * before, the mark outlived their removal, and the grant of their new
   * membership found the topic "answered" and left a refused subscription in
   * place — a key handed over to them was published on a topic they could not
   * hear, until they opened the chat afresh. The pull
   * and the subscribe are also served concurrently, so a pull answered after
   * the accept said "live" of a subscription refused before it.
   */
  private readonly refused = new Set<string>();

  /**
   * Topics whose LAST pull the server answered `authorized: false` and that
   * have not been read since. A different fact from `refused`, and they come
   * apart: the subscribe and the pull of one open are served concurrently, so
   * the pull can be answered before the membership commits and the subscribe
   * after it — a live subscription over a topic that was never read, which no
   * wake will ever bring back (a new room has nothing to say until someone
   * speaks in it). A grant for such a topic pulls it again.
   */
  private readonly pullRefused = new Set<string>();

  /**
   * When each held subscription was taken, and when a grant for its topic was
   * last applied — on one counter, so the two can be ordered. A refusal that
   * arrives AFTER a grant was applied answers a subscription taken before it:
   * the membership is known now, and the subscription is taken again at once
   * rather than waiting for a grant that has already come.
   */
  private readonly subscribedAt = new Map<string, number>();
  private readonly grantedAt = new Map<string, number>();
  private clock = 0;

  /**
   * Record that the caller was just made a reader of `topic`. Pure: safe to
   * call from inside an apply transaction. Acted on after that transaction
   * commits, by `drainGranted`.
   */
  noteAuthorized(topic: string): void {
    this.grantedPending.add(topic);
  }

  /**
   * Act on every grant recorded by `noteAuthorized` since the last drain: a
   * subscription to that topic the router refused is taken again. One the
   * router bridged is left alone — taking it again would drop wakes in the gap
   * — and so are the grant's other reports, from the other topics it arrives
   * on, once the first has taken it again.
   */
  private drainGranted(): void {
    if (this.grantedPending.size === 0) return;
    const topics = Array.from(this.grantedPending);
    this.grantedPending.clear();
    for (const topic of topics) {
      if (!this.subscribed.has(topic)) continue;
      this.grantedAt.set(topic, ++this.clock);
      if (this.refused.has(topic)) this.retakeSubscription(topic);
      else if (this.pullRefused.has(topic)) {
        // The subscription is live; only the read was refused. Ask for it
        // again without dropping the subscription (that would open a gap).
        void this.track(this.syncTopic(topic)).catch(err => {
          logger.warn("sync.granted_pull_failed", { topic, error: String(err) });
        });
      }
    }
  }

  /** Whether the router refused this topic's subscription and it was not taken again since. */
  isRefused(topic: string): boolean {
    return this.refused.has(topic);
  }

  /** The router refused these subscriptions. */
  private noteRefused(topics: string[]): void {
    for (const topic of topics) {
      if (!this.subscribed.has(topic)) continue;
      const grantedAt = this.grantedAt.get(topic);
      const subscribedAt = this.subscribedAt.get(topic);
      const grantedSince =
        grantedAt !== undefined && subscribedAt !== undefined && grantedAt > subscribedAt;
      logger.info("sync.subscription_refused", { topic, granted_since: grantedSince });
      if (grantedSince) this.retakeSubscription(topic);
      else this.refused.add(topic);
    }
  }

  /** Re-subscribe + re-pull a topic whose subscription the router refused. */
  private retakeSubscription(topic: string): void {
    if (!this.running) return;
    const off = this.subscribed.get(topic);
    if (!off) return;
    logger.info("sync.subscription_retaken", { topic });
    try {
      off();
    } catch {
      // isolate — the new subscribe below supersedes it regardless
    }
    this.subscribed.delete(topic);
    this.refused.delete(topic);
    // The pull this starts replaces the refused one; a grant reported again
    // while it is in flight must not queue yet another behind it.
    this.pullRefused.delete(topic);
    this.subscribeTopic(topic, { catchUp: true });
  }

  /**
   * Read this topic NOW, ahead of the catch-up work a connect queues
   * (a Space push tap wants the account feed before the owed
   * queue and the device mail).
   *
   * Topics are independent here: `syncInFlight` is per topic, there is no lane
   * across topics, and every pull is a multiplexed request on the one socket.
   * So priority is not a queue to jump but a pull started first and run
   * alongside whatever is in flight, never behind it. The pass that follows
   * (`runFullSync`) meets this topic in flight and folds into one more round
   * (`syncRerun`) instead of pulling it twice at once.
   */
  prioritizeTopic(topic: string): ReturnType<SyncEngine["syncTopic"]> {
    logger.info("sync.topic_prioritized", { topic, in_flight: this.syncInFlight.has(topic) });
    return this.track(this.syncTopic(topic));
  }

  /**
   * Pull deltas for a single topic, applying all events in order.
   *
   * `complete` — this call read the topic to its end. Not the same fact as
   * "it returned": a sync already in flight, a gap handed to the backfill, the
   * page bound, a device not admitted yet all return without having read to
   * the end, and a retry must not take any of them for "caught up".
   * A topic the server refused us (`authorized: false`) is complete: there is
   * nothing on it this device may read, and taking it for "behind" would let
   * one stale subscription hold every retry back forever.
   */
  async syncTopic(
    topic: string,
    pass?: FullPassBatch,
  ): Promise<{ applied: number; latest_seq: number; complete: boolean }> {
    // A device its account removed is served nothing (DEVICE_REVOKED): asking
    // again on every wake would only be refused again.
    if (this.removed || this.awaitingAdmission) {
      return {
        applied: 0,
        latest_seq: await this.deps.syncState.getLastSeq(topic),
        complete: false,
      };
    }
    // A routed topic has no events log either (the mailbox): its wakes
    // are read by their own reader, never as deltas.
    if (this.routedWakes.has(topic)) {
      return {
        applied: 0,
        latest_seq: await this.deps.syncState.getLastSeq(topic),
        complete: true,
      };
    }
    if (this.syncInFlight.has(topic)) {
      // A sync for this topic is already running. Don't drop this request —
      // the event behind it may commit server-side after the in-flight
      // sync.deltas query, so it wouldn't be in that response. Mark for a
      // rerun once the in-flight sync finishes (see syncRerun field).
      this.syncRerun.add(topic);
      return {
        applied: 0,
        latest_seq: await this.deps.syncState.getLastSeq(topic),
        complete: false,
      };
    }
    this.syncInFlight.add(topic);

    let totalApplied = 0;
    let reachedEnd = false;
    let refused = false;
    let latestSeq = 0;
    // Opened lazily when a page proves to be a large catch-up; closed in finally.
    // Kept separate from the fullSync outer batch via ref-counting on the emitter.
    let coalescing = false;
    try {
      // INSIDE the try: the topic is held from the line above, and this read can
      // fail or stall like any other step. Outside it, one failure here kept the
      // topic "in flight" for the life of the engine.
      latestSeq = await this.deps.syncState.getLastSeq(topic);
      // Loop until has_more = false (in case server returns paginated catch-up)
      // Bounded to avoid runaway in pathological cases
      for (let page = 0; page < 50; page++) {
        const since = latestSeq;
        logger.debug("sync.deltas.request", { topic, since });
        let result: SyncDeltasResult;
        try {
          const deviceId = await this.deps.deviceId();
          result = await this.boundedStep(
            topic,
            "sync.deltas",
            SYNC_DELTAS_STALL_MS,
            this.deps.rpc.invoke<
              { topic: string; since_seq: number; limit: number; device_id: string },
              SyncDeltasResult
            >(
              "sync.deltas",
              {
                topic,
                since_seq: since,
                limit: DELTA_PAGE_LIMIT,
                device_id: deviceId,
              },
              { timeoutMs: SYNC_DELTAS_DEADLINE_MS },
            ),
          );
        } catch (err) {
          if (err instanceof RpcError && isAdmissionWait(err.code)) {
            this.noteAwaitingAdmission(err.code, { from: "sync_page", topic });
            return { applied: totalApplied, latest_seq: latestSeq, complete: false };
          }
          if (err instanceof RpcError && isSessionBindingRefusal(err.code)) {
            this.noteAwaitingSession(err.code, { from: "sync_page", topic });
            return { applied: totalApplied, latest_seq: latestSeq, complete: false };
          }
          // The gateway's restricted session of a device the namespace has yet to
          // admit (policy `function`, 403): the answer is for the device's
          // standing, not for the topic, and asking again meets it until the
          // session is refreshed. A state, named, not a failure that rethrows
          // into every caller's log. No flag is held: for a device AnChat has
          // admitted the refresh ends it with no signal to this engine, so the
          // next wake or catch-up must be free to ask.
          if (err instanceof RpcError && err.code === DEVICE_PENDING_APPROVAL) {
            logger.info("sync.topic_pending_device", { topic });
            return { applied: totalApplied, latest_seq: latestSeq, complete: false };
          }
          if (!(err instanceof RpcError) || err.code !== "DEVICE_REVOKED") throw err;
          // The account removed this device. Final: stop asking.
          // Announcing it is not this engine's job: every call's refusal is
          // heard in one place (`DeviceRevocationWatch`), which has the
          // composition root review our own roster.
          if (!this.removed) {
            this.removed = true;
            logger.warn("sync.device_removed", { topic });
          }
          return { applied: totalApplied, latest_seq: latestSeq, complete: false };
        }

        if (result.authorized === false) refused = true;

        // Cursor is behind the 7d retention window — events
        // between `since` and the pruned mark were removed. Applying
        // this partial stream and advancing last_seq would silently skip them.
        // Trigger a snapshot re-backfill (re-seeds cursors to current MAX) and
        // stop advancing this topic here; the backfill refreshes state.
        if (result.gap) {
          logger.warn("sync.gap_detected", {
            topic,
            since,
            pruned_through_seq: result.pruned_through_seq ?? null,
          });
          const recovery = this.deps.onGap?.(topic, result.pruned_through_seq ?? null);
          // An answer that names no mark (an older server) is never read
          // again: there is nothing to tell a healed cursor by.
          // MUTATION: the guard dropped — gap, snapshot, pass, gap, in a loop.
          if (recovery && typeof result.pruned_through_seq === "number") {
            // Not tracked: the recovery is the wiring's job, and a stop must not
            // wait for a snapshot. The pass it may start is tracked.
            void this.readAgainIfHealed(topic, result.pruned_through_seq, recovery).catch(err =>
              logger.error("sync.gap_heal_pass_failed", err, { topic }),
            );
          }
          break;
        }

        if (result.events.length === 0) {
          // NOTHING FOR THIS DEVICE is not NOTHING NEW. The server drops a new
          // device's view of what came before it (the device floor) and still
          // reports how far it read; a page that was all such rows must move
          // the cursor, or the same range is asked for on every sync, forever.
          if (result.latest_seq > since) {
            const covered = pageCoverage(since, result.latest_seq, result.pruned_through_seq, 0);
            await this.deps.db.runInTransaction(async tx => {
              if (covered && this.deps.onPageCovered) {
                await this.deps.onPageCovered(topic, covered, tx);
              }
              await this.deps.syncState.setLastSeq(topic, result.latest_seq, tx);
            }, SYNC_TX);
            latestSeq = result.latest_seq;
            if (result.has_more) continue;
          }
          reachedEnd = !result.has_more;
          break;
        }

        // A full pass coalesces from here, not before: this page
        // is the first thing the pass has to APPLY. A batch held open while a
        // pass waits on the network swallowed every local change's payload
        // for as long as the wait lasted.
        pass?.open();

        // Coalesce a large catch-up so the UI lands on final state instead of
        // flashing through history. Opened once, on the first
        // large page; a small live pull stays un-batched (scoped payload → the
        // incremental patch path). Under fullSync this simply increments the
        // already-open outer batch (ref-counted); closed in the finally below.
        if (!coalescing && result.events.length >= REPLAY_COALESCE_THRESHOLD) {
          this.deps.emitter.beginBatch("sync");
          coalescing = true;
        }

        const types = result.events.map(e => e.type).join(",");
        console.log(
          `[SyncEngine] applying ${result.events.length} event(s) on ${topic} (seq ${since} → ${result.latest_seq}, types=${types})`,
        );

        // What the page proves is claimed FIRST, in its transaction: each row
        // it applies then lands inside the claim, one read to record it rather
        // than a merge per row. An event no handler can apply is
        // known before anything is applied.
        const unapplicable = result.events.filter(e => !this.applyHandlers.has(e.type)).length;
        const covered = pageCoverage(
          since,
          result.latest_seq,
          result.pruned_through_seq,
          unapplicable,
        );
        await this.deps.db.runInTransaction(async tx => {
          if (covered && this.deps.onPageCovered) {
            await this.deps.onPageCovered(topic, covered, tx);
          }
          for (const event of result.events) {
            await this.applyEvent(event, tx, {
              tipSeq: result.latest_seq,
              hasMore: result.has_more,
            });
            totalApplied++;
          }
          await this.deps.syncState.setLastSeq(topic, result.latest_seq, tx);
        }, SYNC_TX);
        // Committed: a membership granted by an event in this page is now fact.
        this.drainGranted();

        latestSeq = result.latest_seq;
        if (!result.has_more) {
          reachedEnd = true;
          break;
        }
      }
    } catch (err) {
      // A step that never settled. The topic is released by the `finally`
      // below, the error is the sync's own (callers log it by name), and the
      // next wake re-runs the sync from the cursor. The wakes folded into
      // `syncRerun` while this one was held asked for a pull this sync did not
      // make: they are dropped with it, and said, so that "nothing was applied"
      // and "the sync was released" are not the same silence.
      const stall = stallOf(err);
      if (stall) {
        logger.warn("sync.topic_released_after_stall", {
          topic,
          code: stall.code,
          step: stall.step,
          folded_wakes_dropped: this.syncRerun.delete(topic),
          applied_before_stall: totalApplied,
        });
      }
      throw err;
    } finally {
      this.syncInFlight.delete(topic);
      // Flush the coalesced catch-up (one final re-query per touched topic). Under
      // fullSync this decrements to the outer batch, which flushes when it closes.
      if (coalescing) this.deps.emitter.endBatch("sync");
    }

    // A wake for this topic arrived while we were mid-sync — re-pull once now
    // (since the just-advanced last_seq) so an event that committed during the
    // window isn't stranded until the next unrelated sync. Cleared before the
    // recursive call so a fresh wake during the rerun re-arms it; converges
    // when no new wake lands during a full pass.
    if (this.syncRerun.has(topic)) {
      this.syncRerun.delete(topic);
      if (this.running) {
        const rerun = await this.syncTopic(topic, pass);
        return {
          applied: totalApplied + rerun.applied,
          latest_seq: rerun.latest_seq,
          complete: rerun.complete,
        };
      }
    }

    // "I ASKED AND WAS ANSWERED" IS THE FACT, not "the answer contained
    // something". They differ for exactly one case, and it is the one that
    // matters: a conversation with no events yet. A reader that waits for the
    // CURSOR to move waits forever on a genuinely empty topic — so a freshly
    // created room, which has nothing to say until someone speaks in it, would
    // show a loader with no end. Recorded here, where a completed pull is
    // known, rather than inferred from its contents.
    // NOT when the server refused us. `sync.deltas` answers an unauthorized
    // topic with a quiet empty page — deliberately, so a stale subscription
    // does not noisy-fail — and "you may not read this" then looks exactly
    // like "there is nothing to read". A client whose join is still in flight
    // would take the refusal as proof the conversation is empty and say so to
    // the user, in a group full of messages.
    if (refused) {
      this.pullRefused.add(topic);
    } else {
      this.pullRefused.delete(topic);
      this.syncedTopics.add(topic);
      // The pass's own signal, held with its applies: "answered" never reaches a
      // chat before the rows the answer applied.
      this.deps.emitter.emit(topicSyncedEvent(topic), undefined, SYNC_APPLY_ORIGIN);
    }

    // EVERY APPLY PATH THAT CAN RECORD INTENT MUST ALSO SETTLE.
    //
    // Apply handlers record deferred work into queues — a group-key reconcile,
    // a sender-key pull — because they run inside the transaction that advances
    // the cursor and cannot go to the network from there. `onSettled` is what
    // drains those queues, and it was called from only TWO of the three paths
    // that apply events: after `fullSync`, and after a live wake. This one, the
    // ordinary catch-up, recorded intent and never drained it.
    //
    // The result looked like a crypto failure and was not: a message arriving
    // by catch-up sat behind a spinner indefinitely, then opened the moment the
    // user SENT something — because a send produces a live wake, which took one
    // of the two paths that do settle. The queue was full the whole time.
    //
    // Fired after the loop, so every event in this pass has committed. Not
    // awaited, for the same reason the wake path does not await it: a reconcile
    // that goes to the network must not hold up sync throughput. No-op when
    // nothing was queued.
    if (totalApplied > 0 && this.deps.onSettled) {
      void this.track(
        this.deps.onSettled().catch(err => {
          // eslint-disable-next-line no-console
          console.warn("[SyncEngine] onSettled (post-catch-up) failed:", err);
        }),
      );
    }

    // MUTATION: not said — the account records count current only once every topic is.
    if (reachedEnd && !refused && this.running) this.deps.onTopicReachedEnd?.(topic);

    return { applied: totalApplied, latest_seq: latestSeq, complete: reachedEnd };
  }

  /**
   * After a gap's recovery: when it brought `topic`'s cursor to the pruned mark
   * the gap named, the topic can be read again and the session can end caught
   * up, so one more full pass runs now instead of at the next reconnect (the
   * pass that met the gap ended behind). When the cursor did not reach the mark
   * (a snapshot that did not report the topic, or a failed one), nothing runs
   * again: the next sync meets the same gap, and reading it again now would
   * only ask for the same snapshot in a loop.
   */
  private async readAgainIfHealed(
    topic: string,
    prunedThroughSeq: number,
    recovery: Promise<void>,
  ): Promise<void> {
    await recovery;
    const passesBefore = this.fullPassesStarted;
    if (!this.running) return;
    // Fresh, on the write connection: the snapshot's seed committed a moment
    // ago, and a read on the read connection can answer from before it. Tracked:
    // a stop waits for it rather than closing the database under it.
    // MUTATION: the read connection — a heal seen as none, the session ends behind;
    // or untracked — a stop lands inside the read.
    const cursor = await this.track(this.deps.syncState.getLastSeqFresh(topic));
    // MUTATION: read again whatever the cursor — an old server's snapshot
    // reports the gap again, and asks for itself again, in a loop.
    if (cursor < prunedThroughSeq) {
      logger.info("sync.gap_not_healed", { topic, cursor, pruned_through_seq: prunedThroughSeq });
      return;
    }
    logger.info("sync.gap_healed", { topic, cursor, pruned_through_seq: prunedThroughSeq });
    await this.passAfterHeal(passesBefore);
  }

  /**
   * One full pass after a heal, through the catch-up like every other trigger:
   * a pass started after the heal reads the healed topic too and is joined; one
   * started before it met the gap, or may have, and cannot end caught up, so it
   * is waited for and a new one runs. Several topics healed by one snapshot
   * share one pass.
   */
  private async passAfterHeal(passesBefore: number): Promise<void> {
    // MUTATION: any pass running joined — the one that met the gap ends behind,
    // and nothing reads the healed topic again.
    for (;;) {
      const running = [...this.fullPasses];
      const after = running.find(([, n]) => n > passesBefore);
      if (after) return after[0];
      if (running.length === 0) break;
      await Promise.all(running.map(([pass]) => pass));
    }
    if (!this.running) return;
    return this.notePass(this.track(this.deps.catchUp()));
  }

  /** `pass` among the passes running, numbered in the order they started. */
  private notePass(pass: Promise<void>): Promise<void> {
    this.fullPasses.set(pass, ++this.fullPassesStarted);
    const done = () => void this.fullPasses.delete(pass);
    pass.then(done, done);
    return pass;
  }

  /**
   * Hold one step of a topic's sync to its bound: the step's answer,
   * or `SyncStepStalledError` when `boundMs` passes first. The step is not
   * cancelled — an RPC cannot be — so when it does answer late the log says so,
   * and a late rejection is not left unhandled.
   */
  private boundedStep<T>(
    topic: string,
    step: string,
    boundMs: number,
    work: Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const startedAt = Date.now();
      let stalled = false;
      const timer = setTimeout(() => {
        stalled = true;
        const err = new SyncStepStalledError(topic, step, boundMs);
        logger.error("sync.step_stalled", err, { topic, step, bound_ms: boundMs });
        reject(err);
      }, boundMs);
      const late = (outcome: "settled" | "rejected", err: unknown) =>
        logger.warn("sync.step_settled_after_stall", {
          topic,
          step,
          outcome,
          after_ms: Date.now() - startedAt,
          error: err === null ? null : String(err),
        });
      work.then(
        value => {
          clearTimeout(timer);
          if (stalled) late("settled", null);
          else resolve(value);
        },
        err => {
          clearTimeout(timer);
          if (stalled) late("rejected", err);
          else reject(err);
        },
      );
    });
  }

  /**
   * Sync every subscribed topic. Called on reconnect / manual refresh.
   *
   * Sequential rather than `Promise.all`: the LocalDb mutex would serialize
   * concurrent transactions anyway (so Promise.all wouldn't actually
   * parallelise the apply phase), and the explicit for-loop keeps error
   * isolation predictable. RPC parallelism is cheap to give up — the
   * network round-trip dominates and tx phases are sub-millisecond.
   * WS-push will obviate fullSync for steady state.
   */
  fullSync(): Promise<void> {
    // Tracked like every other piece of work: `stop()` waits for it, so
    // nothing it does afterwards reaches a database the shutdown has closed
    // (found on a phone: an account switched mid-pass noted
    // "synced" on a closed LocalDb).
    return this.notePass(this.track(this.runFullSync()));
  }

  private async runFullSync(): Promise<void> {
    const startedAtIso = new Date().toISOString();
    const topics = Array.from(this.subscribed.keys()).filter(t => !this.routedWakes.has(t));
    let behind = 0;
    // Coalesce what the pass APPLIES into one final flush. This is THE reconnect / foreground / boot replay path: N topics
    // dispatched back-to-back make the chat list, profile, backgrounds and
    // settings flash through history, so the UI stays on pre-sync state and
    // jumps once to the settled result.
    //
    // The batch is opened by the first topic that has events to apply, never
    // before. It used to wrap the whole pass, so a pass waiting on
    // a dead connection (20 s per topic) held it open for minutes, and every
    // local change made meanwhile reached its listeners as a buffered,
    // payload-less topic or not at all until the flush: an image taken back
    // offline stayed on screen as an empty cell. A pass that applies nothing
    // opens nothing and flushes nothing.
    const pass = new FullPassBatch(this.deps.emitter);
    try {
      for (let i = 0; i < topics.length; i++) {
        const topic = topics[i];
        // Per-topic try/catch is required: one topic's apply failure (SQL
        // schema mismatch, etc.) must NOT skip every later topic. last_seq
        // stays un-advanced on failure → re-fetched on the next fullSync; peers
        // progress. The Promise.all version had this isolation for free;
        // sequential needs the explicit guard.
        try {
          if (!(await this.track(this.syncTopic(topic, pass))).complete) behind++;
        } catch (err) {
          behind++;
          // NOT_CONNECTED is the answer for EVERY topic: they share the one
          // connection, and each would wait the full 20 s for the same reply.
          // It is also EXPECTED, not alert-worthy (logout / app reload / iOS
          // suspension / airplane mode), so it goes to structured info rather
          // than `console.warn`, which lit up the RN LogBox on every
          // background→foreground transition. The topics not tried are behind;
          // the next reconnect starts a new pass (CompositionRoot's reconnect
          // handler calls fullSync).
          if (err instanceof RpcError && err.code === "NOT_CONNECTED") {
            const tried = i + 1;
            const skipped = topics.length - tried;
            behind += skipped;
            logger.info("sync.pass_stopped_disconnected", {
              tried,
              skipped,
              reason: err.message,
            });
            break;
          }
          // eslint-disable-next-line no-console
          console.warn(`[SyncEngine] syncTopic(${topic}) failed:`, err);
        }
      }
    } finally {
      pass.close();
    }
    // Stopped meanwhile: the pass read nothing to its end that a closing
    // stack may act on.
    if (!this.running) return;
    // Caught up is a claim about every subscribed topic — and a pass with no
    // topic (before the first subscription) read nothing, so it claims
    // nothing.
    if (behind === 0 && topics.length > 0) {
      try {
        await this.deps.onCaughtUp(startedAtIso);
      } catch (err) {
        // The local write of the fact failed: a retry waits for the next
        // complete pass, which notes it again.
        logger.error("sync.caught_up_note_failed", err);
      }
    }
    // Batch settled: every subscribed topic has been pulled + applied, so final
    // membership (incl. cross-topic `participant.removed-self`) is now in the
    // local DB. Run deferred, state-dependent side-effects here.
    if (this.deps.onSettled) {
      try {
        await this.deps.onSettled();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("[SyncEngine] onSettled (post-fullSync) failed:", err);
      }
    }
  }

  /**
   * Apply a single sync event via its registered handler. Unknown event types
   * are logged and skipped — they MUST advance last_seq (caller handles that)
   * to avoid an infinite loop.
   */
  private async applyEvent(
    event: SyncEvent,
    tx: Tx,
    batch?: { tipSeq: number; hasMore: boolean },
  ): Promise<void> {
    const handler = this.applyHandlers.get(event.type);
    if (!handler) {
      // Skipping LOSES this event, and that is the deliberate trade (see the
      // JSDoc above): the caller advances last_seq for the page regardless.
      // Holding the cursor instead would wedge the topic permanently — every
      // pull re-fetches the same page, nothing after it is ever applied, and a
      // client on an older build has no exit but an app update. One
      // uninterpretable event is cheaper than every event after it.
      //
      // Pinned in tests/specs/sync-engine.test.ts. Restated here
      // because a reader scanning this branch does not see the JSDoc.
      // eslint-disable-next-line no-console
      console.warn(`[SyncEngine] no handler for event type "${event.type}", skipping`);
      return;
    }
    // Stamp the batch tip so a handler can tell a TERMINAL event from a
    // superseded one on the same topic (see SyncEvent.topic_tip_seq).
    if (batch) {
      event.topic_tip_seq = batch.tipSeq;
      event.topic_has_more = batch.hasMore;
    }
    await handler(event.data, tx, event);
  }

  /**
   * A frame from the socket. Two kinds, told apart by the seq:
   *
   *   - seq > 0: a wake for an event in the server's log. Never applied from
   *     the frame — its type, payload and seq are whatever the publisher put
   *     there. If it says the topic moved past what this device has, the log
   *     is read (`syncTopic`), and only what the server wrote is applied.
   *     (Every server wake is a light pointer anyway: the full row goes to the
   *     log, never on the wire, so nothing is slower for this.)
   *
   *   - seq 0: an event the server does not log (presence, archive-key
   *     intent). Applied from the frame only if its type is one of
   *     LIVE_EVENTS, on that type's topic; anything else is refused, said, and
   *     moves nothing.
   */
  private async handleWireEvent(event: WireEvent): Promise<void> {
    // A removed device applies nothing more — not even what arrives live.
    if (this.removed) return;

    const routed = this.routedWakes.get(event.topic);
    if (routed) {
      routed(event);
      return;
    }

    if (event.seq > 0) {
      const localSeq = await this.deps.syncState.getLastSeq(event.topic);
      const ahead = event.seq > localSeq;
      logger.debug("sync.wire", {
        topic: event.topic,
        seq: event.seq,
        local_seq: localSeq,
        ahead,
      });
      if (ahead) await this.track(this.syncTopic(event.topic));
      return;
    }

    const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<
      string,
      unknown
    >;
    if (!isLiveEvent(event.type, event.topic, data)) {
      if (isRelayTopic(event.topic)) {
        // A call frame (an invite re-sent every few seconds while it rings):
        // CallSignaling's, not ours. Two different facts, two different lines.
        logger.debug("sync.relay_frame_ignored", { topic: event.topic, type: event.type });
        return;
      }
      // Said, not silent: either a frame nobody should have written, or a
      // live event added on the server without its line in LIVE_EVENTS.
      logger.warn("sync.live_event_refused", { topic: event.topic, type: event.type });
      return;
    }
    const handler = this.applyHandlers.get(event.type);
    if (!handler) {
      logger.warn("sync.live_event_unhandled", { topic: event.topic, type: event.type });
      return;
    }
    const liveEvent: SyncEvent = {
      event_id: `${event.topic}:live`,
      topic: event.topic,
      seq: 0,
      type: event.type,
      data,
      server_timestamp: event.server_timestamp ?? Date.now(),
    };
    // Not in any log, so no cursor moves — and nothing to read it again from:
    // a failed apply is said, and the next live event of its kind replaces it.
    try {
      await this.deps.db.runInTransaction(tx => handler(data, tx, liveEvent), SYNC_TX);
    } catch (err) {
      logStepFailure("sync.live_event_failed", err, { topic: event.topic, type: event.type });
      return;
    }
    this.drainGranted();
    // A live event can record deferred intent (an archive-key reconcile).
    // Tracked so stop() awaits it; not awaited here.
    if (this.deps.onSettled) {
      void this.track(
        this.deps.onSettled().catch(err => {
          logger.warn("sync.on_settled_failed", { after: "live", error: String(err) });
        }),
      );
    }
  }

  /**
   * A value the server sent back with a write it refused as stale (`details.restore`): the value as it stands, at its version,
   * applied through the handler of `type` exactly as that event would be —
   * its own last-writer-wins on `seq` included, so a value this device has
   * since applied a newer version of changes nothing. Never moves a cursor:
   * nothing was read from the topic's log. A type with no handler is a
   * refusal this build cannot converge from, and is said, not skipped.
   */
  async applyRestored(
    topic: string,
    type: string,
    data: Record<string, unknown>,
    seq: number,
  ): Promise<void> {
    const handler = this.applyHandlers.get(type);
    if (!handler) throw new Error(`SyncEngine.applyRestored: no handler for ${type}`);
    await this.deps.db.runInTransaction(
      tx =>
        handler(data, tx, {
          event_id: `restore:${topic}:${seq}`,
          topic,
          seq,
          type,
          data,
          server_timestamp: Date.now(),
        }),
      SYNC_TX,
    );
  }

  /**
   * Whether this engine follows `topic` live. A feed notice reads
   * it: a conversation followed brings its own bodies.
   */
  isSubscribed(topic: string): boolean {
    return this.subscribed.has(topic);
  }
  hasHandler(eventType: string): boolean {
    return this.applyHandlers.has(eventType);
  }
}
