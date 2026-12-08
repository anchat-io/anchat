/**
 * WsRpcClient — single persistent WebSocket carrying multiplexed RPC + PubSub.
 *
 * Frame catalogue (subset implemented here):
 *   client → server:
 *     { kind: "rpc",         id, op, payload, idempotency_key?, timeout_ms? }
 *     { kind: "subscribe",   id, topics: [...] }
 *     { kind: "unsubscribe", id, topics: [...] }
 *     { kind: "ping" }
 *   (`resume` is no longer sent: catch-up is `sync.deltas` — see onOpen.)
 *   server → client:
 *     { kind: "rpc_result",       id, ok: true, result }
 *     { kind: "rpc_error",        id, ok: false, error }
 *     { kind: "event",            topic, seq, type, data, server_timestamp }
 *     { kind: "resume_complete" | "resume_truncated", ... }   (legacy: an older router's
 *       answer to a resume this client no longer sends; ignored)
 *     { kind: "pong" }
 *     { kind: "subscriptions_ended", topics, reasons }   (bridges the router tore down)
 *     { kind: "disconnect_warning", reason, in_ms }
 *
 * The app's one RPC transport, behind the shared RpcClient interface.
 */

import { logger } from "@/infrastructure/logger";
import { generateUUID } from "@/shared/uuid";
import { DEVICE_PENDING_APPROVAL } from "@/auth/devicePendingApproval";
import { RestrictedHolds } from "@/infrastructure/sync/restrictedHolds";
import {
  ConnectionEndedForRemovalError,
  RPC_QUEUE_WAIT_MS,
  RPC_ROUND_TRIP_MS,
  RpcError,
  isHeldSubscribeRefusal,
  isTransientRpcCode,
  RequestNeverSentError,
  WS_CLOSE,
  isGatewayPolicyRefusal,
  type GatewayPolicyRefusal,
  type ConnectionState,
  type InvokeOptions,
  type LivenessHint,
  type RpcClient,
  type RpcErrorCode,
  type RpcErrorInfo,
  type WireEvent,
} from "./types";
import { INTERRUPTED, deadlineHeldBySuspension } from "./suspension";
import { wakeMark } from "@/infrastructure/notify/wakeMark";

/**
 * Flatten an "event" frame into the WireEvent shape SyncEngine expects.
 *
 * Orama publishers wrap a WakeUp payload in
 *   {kind:"event", topic, data: {topic, seq, type, ids, server_timestamp}}
 * (see serverless/oramahost/rpc.go wsEventEnvelope + WrapWake). The client's
 * WireEvent contract is FLAT — { kind, topic, seq, type, data, server_timestamp }
 * — so reading `frame.seq` directly returns undefined for every wake. That
 * collapses `seq > localSeq` to `false` in SyncEngine.handleWireEvent → no
 * sync.deltas → message lost (manifested as "real-time doesn't work";
 * the message-push handler once had the same envelope pattern on a different
 * code path).
 *
 * Prefers top-level fields when present so the helper stays correct if the
 * gateway ever inlines seq/type at the envelope root.
 */
export function unwrapEventFrame(frame: Record<string, unknown>): WireEvent {
  const inner = (frame.data as Record<string, unknown> | undefined) ?? {};
  return {
    kind: "event",
    topic: (frame.topic as string) ?? (inner.topic as string) ?? "",
    seq: (frame.seq as number) ?? (inner.seq as number) ?? 0,
    // Gateway-synthetic ephemeral control events carry an
    // `_orama` discriminator ("ephemeral.set"/"ephemeral.clear") instead of
    // a `type` field — use it as the WireEvent type so the SyncEngine
    // routes them to the registered ephemeral apply handlers. seq stays 0
    // (no events-log entry — applied live, SyncEngine LIVE_EVENTS).
    type:
      (frame.type as string) ??
      (inner.type as string) ??
      (typeof inner._orama === "string" ? (inner._orama as string) : ""),
    data: inner,
    server_timestamp:
      (frame.server_timestamp as number) ?? (inner.server_timestamp as number) ?? Date.now(),
  };
}

export interface WsRpcClientOptions {
  /** WebSocket URL — typically `${gatewayUrl}/v1/functions/rpc-router/ws`. */
  url: string;
  /** Returns the bearer token, called per-(re)connect so refreshes pick up. */
  getAuthToken: () => Promise<string | null>;
  /** Optional WebSocket constructor override for testing. */
  WebSocketImpl?: typeof WebSocket;
  /** Default per-call timeout. */
  defaultTimeoutMs?: number;
  /** Keepalive ping interval (ms). */
  pingIntervalMs?: number;
  /** Pong wait window (ms) before treating as dead. */
  pongTimeoutMs?: number;
  /** Reconnect backoff caps. */
  reconnectMaxMs?: number;
  /** Max RPCs queued during disconnect before failing TIMEOUT. */
  maxQueuedRpcs?: number;
  /**
   * Max time (ms) a frame may sit in the disconnected queue waiting for the
   * socket to open before it is rejected with NOT_CONNECTED. This is a SEPARATE
   * budget from the per-call round-trip timeout: the round-trip timer is armed
   * only when the frame is actually written to the socket, so a slow connect no
   * longer burns the round-trip budget. NOT_CONNECTED is retryable, so
   * the outbox re-tries; an interactive caller gets a truthful error instead of
   * a spurious TIMEOUT.
   */
  queueTimeoutMs?: number;
  /**
   * This device's key-set id, or null before it has one. Stated on every frame
   * so the router can refuse a device its account removed — every call and
   * subscription, not only the few functions that ask themselves. Read at each (re)connect, and again while it is still null.
   */
  deviceId?: () => Promise<string | null>;
  /**
   * The running build and its platform, stated on every frame: the
   * router refuses a build below the namespace's minimum with
   * APP_UPDATE_REQUIRED. Self-reported — the attestation proves the build is
   * genuine, and a genuine old build reports its own number.
   */
  appBuild?: { build: string; platform: string };
  /**
   * The namespace's attestation policy refused this session's socket:
   * a 4403 close carrying the policy's code, or the 403 of its upgrade. The
   * socket waits for a different token; the listener attests (REQUIRED) or
   * says why nothing is sent.
   */
  onPolicyRefused?: (code: GatewayPolicyRefusal) => void;
  /**
   * Ask the gateway why it refused a socket that never opened, with that
   * socket's token: the policy's code, `DEVICE_REVOKED` (the token's device
   * was revoked), or null when it named neither. The platform's
   * WebSocket hands over no status or body.
   */
  upgradeRefusal?: (token: string) => Promise<string | null>;
}

interface PendingRpc {
  id: string;
  /** Op name + timestamp captured for joint-repro diagnostics:
   *  every RPC carries an id that the gateway logs to function_invocations.
   *  When we see a slow round-trip on the client, we log the id + op +
   *  duration so the orama team can grep the exact same id server-side
   *  and tell us where the latency lives. */
  op: string;
  sentAt: number;
  /** The round-trip budget, once the frame is written (`armRoundTrip`). */
  timeoutMs?: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  /**
   * The active timeout timer. While the frame waits in the disconnected queue
   * this is the QUEUE-WAIT bound (rejects NOT_CONNECTED); once the frame is
   * written to the socket it is swapped for the per-call ROUND-TRIP bound
   * (rejects TIMEOUT). Optional only for the microtask between pending.set and
   * the immediately-following arm call — always set before any await/response.
   */
  timer?: ReturnType<typeof setTimeout>;
}

/** Catastrophic-latency warn (>=5s) — kept stable because orama greps the
 *  `rpc.slow` event + request_id to correlate against function_invocations
 *  (the "29s gap" mystery). Do not rename the event or raise this. */
const SLOW_RPC_THRESHOLD_MS = 5000;

/** Interactive latency target. AnChat aims for best-in-class responsiveness:
 *  send→sent, sync, and ephemeral ops should all complete under ~1s. Anything
 *  between this and SLOW is logged at info as `rpc.over_target` so the 1-5s
 *  band — invisible to the 5s alarm — is measurable. Self-cleaning: once the
 *  realtime path is genuinely <1s, these logs go silent. */
const RPC_TARGET_MS = 1000;

/** Emit a rolling p50/p95/max summary (`rpc.timing`) every N samples per op.
 *  This is the real latency SLO signal — outliers alone don't tell you whether
 *  the median user action feels instant. */
const RPC_STATS_WINDOW = 20;

interface QueuedFrame {
  /** Frame to re-send once reconnected. */
  frame: Record<string, unknown>;
}

const DEFAULTS: Required<
  Pick<
    WsRpcClientOptions,
    | "defaultTimeoutMs"
    | "pingIntervalMs"
    | "pongTimeoutMs"
    | "reconnectMaxMs"
    | "maxQueuedRpcs"
    | "queueTimeoutMs"
  >
> = {
  // Matches the HTTP transport budget (30s) and the documented devnet rqlite
  // write-commit window (5-10s, occasionally up to 15s — see
  // the open platform issues "Architectural debt"). Heavy writes like
  // message.create / conversation.create-direct legitimately need this much on
  // devnet; the prior 15s cliff caused the outbox to retry calls the server
  // had already committed, surfacing as "stuck sending" in the UI.
  defaultTimeoutMs: RPC_ROUND_TRIP_MS,
  pingIntervalMs: 30_000,
  // rpc-router runs ws_frame single-threaded (TinyGo, no goroutines), so a
  // long-running function_invoke (heavy sync.deltas batch, multi-MB attachment
  // meta) blocks pong emission. 5s was too aggressive — spurious close=4000
  // churn on iPhone during bootstrap. 10s covers typical bootstrap fan-in.
  pongTimeoutMs: 10_000,
  reconnectMaxMs: 30_000,
  maxQueuedRpcs: 100,
  // Generous enough to cover a slow cold connect / reconnect backoff (so a
  // frame queued during connect WAITS for the socket rather than failing), but
  // bounded so a genuinely dead socket rejects (retryable) instead of hanging
  // the caller forever.
  queueTimeoutMs: RPC_QUEUE_WAIT_MS,
};

/**
 * `proveAlive`: how much of the caller's bound a socket gets to answer before
 * it is replaced. Half — the other half is the replacement's connect, and a
 * proof that spent the whole bound listening could never be followed by one.
 */
const PROOF_SILENCE_FRACTION = 0.5;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];

/**
 * At most one refresh-and-reconnect for AUTH_REQUIRED per this window. A
 * function that keeps answering AUTH_REQUIRED for some other reason must not
 * turn every call into a reconnect.
 */
const AUTH_RECONNECT_FLOOR_MS = 30_000;

/**
 * The most topics one subscribe frame names: the router's bound
 * (`maxTopicsPerSubscribe`, rpc-router). A larger set goes in
 * several frames.
 */
export const SUBSCRIBE_FRAME_TOPICS = 200;

export class WsRpcClient implements RpcClient {
  private ws: WebSocket | null = null;
  private state: ConnectionState = "disconnected";
  private stateHandlers = new Set<(s: ConnectionState) => void>();

  private pending = new Map<string, PendingRpc>();

  /** Rolling per-op duration samples for the p50/p95 `rpc.timing` summary. */
  private rpcSamples = new Map<string, number[]>();
  private subscriptions = new Map<string, Set<(event: WireEvent) => void>>();
  /**
   * Subscribe frames sent on the current socket and not yet answered. The
   * answer names the topics the router did NOT bridge; without
   * this the reply was dropped as an unknown id, which is how a refused
   * subscription came to pass for a live one. Each is kept with its topics:
   * the router can answer a frame for the DEVICE rather than for its topics
   * (`DEVICE_PENDING` and its kin), and that answer names none of them.
   */
  private subscribeFrames = new Map<string, string[]>();
  private refusedHandlers = new Set<(topics: string[]) => void>();
  /**
   * Topics whose subscribe the router answered for the device or the account,
   * not for the topics: a device waiting for approval, lapsed, denied
   * or removed. NOT a refusal of the topic and NOT a fault to retry: nothing
   * here can change the answer, only the device's standing can — so they wait
   * for `retakeHeldSubscriptions`, which the sync engine calls once the
   * account serves this device again. Dropped, a phone approved a moment
   * later stayed deaf on every topic it had subscribed while it waited, and
   * the archive key handed over to it was published where it could not hear.
   */
  private heldSubscribes = new Set<string>();
  private restrictedHolds = new RestrictedHolds();
  private heldHandlers = new Set<(code: string) => void>();
  /**
   * Topics whose subscribe could not be done (a membership read or a bridge
   * that failed), with how many times in a row. NOT a refusal: the caller may
   * well read them, and no grant is coming to make anyone ask again — so they
   * are asked again here, on a backoff, until bridged or let go.
   */
  private failedSubscribes = new Map<string, number>();
  private subscribeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private queued: QueuedFrame[] = [];
  /** See `WsRpcClientOptions.deviceId`. */
  private deviceIdForFrames: string | null = null;
  private deviceIdReading = false;

  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongDeadline: ReturnType<typeof setTimeout> | null = null;
  /** Frames received, ever. Any frame after a ping proves the socket alive. */
  private inbound = 0;
  /** Woken by every inbound frame: the proofs waiting on one (`proveAlive`). */
  private readonly inboundWaiters = new Set<(from: unknown) => void>();
  /** The proof in flight; concurrent `proveAlive` callers share it. */
  private proof: Promise<boolean> | null = null;
  /** When the armed `pongDeadline` fires. */
  private probeDueAt = 0;
  private stopping = false;
  /**
   * This device was removed from its account (`markDeviceRemoved`).
   * Final for this client: no reconnect is scheduled, none is forced, and no
   * socket is opened again. Kept apart from `stopping` — a stop is the app
   * shutting the client down; this is the account refusing the device.
   */
  private deviceRemoved = false;
  /**
   * Bumped by `stop()` and `forceReconnect()`. `openConnection` awaits a token
   * and a device id before it constructs the socket; an attempt whose number is
   * no longer current was superseded during those awaits and must not open one.
   * Without it a `stop()` landing mid-connect was followed by a socket opened
   * AFTER the stop, on the previous session's JWT, pinging forever.
   */
  private connectAttempt = 0;
  private lastAuthReconnectAt = 0;
  /** The token the current socket was opened with. */
  private socketToken: string | null = null;
  /** The last socket that opened: one closed without opening was refused, or never reached. */
  private openedSocket: WebSocket | null = null;
  /** The last token whose refused upgrade the gateway answered about (`upgradeRefusal`). */
  private probedToken: string | null = null;
  /** The token a renewal handed out while a refused upgrade was asked about, or null. */
  private lastRefreshedJwt: string | null = null;
  /** The last socket was closed as revoked (4403): reconnect when the session
   *  manager hands out a different token, and not before. */
  private awaitingNewSession: { revoked: string | null } | null = null;
  /**
   * The gateway closed the last socket as a removed device's (4410).
   * No socket is opened while this stands: every one would be refused at its
   * upgrade (403), and the loop of refusals hides the one question that is
   * open — whether the session manager's forced refresh is answered
   * DEVICE_REVOKED, which erases the device. Only a different token (the
   * gateway was wrong, or the refresh minted one) ends it. Apart from
   * `deviceRemoved`: that is OUR verified roster saying so, this is the
   * gateway's word, which the close reason does not prove.
   */
  private closedAsDeviceRevoked: { token: string | null } | null = null;

  // Mid-session auth.refresh control frame state.
  private jwtManagerUnsub: (() => void) | null = null;
  private pendingAuthRefresh: {
    timer: ReturnType<typeof setTimeout>;
    resolve: (ok: boolean) => void;
  } | null = null;

  private readonly opts: WsRpcClientOptions & typeof DEFAULTS;
  private readonly WSImpl: typeof WebSocket;

  constructor(opts: WsRpcClientOptions) {
    this.opts = { ...DEFAULTS, ...opts };
    this.WSImpl = opts.WebSocketImpl ?? (globalThis.WebSocket as typeof WebSocket);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    this.stopping = false;
    // A new start is a new try: the gateway's 4410 of an earlier run is asked again.
    this.closedAsDeviceRevoked = null;
    // Subscribe to JwtSessionManager refresh events (gateway now
    // supports in-place auth.refresh on the open WS; we send a control frame
    // instead of letting the WS close+reconnect on JWT exp).
    try {
      const { getJwtSessionManager } = await import("@/infrastructure/auth");
      const manager = getJwtSessionManager();
      const handler = (...args: unknown[]): void => {
        const payload = args[0] as { jwt?: string } | undefined;
        if (payload?.jwt) this.handleJwtRefreshed(payload.jwt);
      };
      manager.on("refresh_succeeded", handler);
      this.jwtManagerUnsub = () => manager.off("refresh_succeeded", handler);
    } catch (err) {
      logger.warn("ws.jwt_manager_subscribe_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    // Local-first contract: bootstrap MUST complete instantly even when
    // offline so the UI can render from local SQLite. openConnection can
    // take up to ~30s on a cold boot with no network (its inline
    // requestRefresh hits the SDK's HTTP /v1/auth/refresh and that path
    // blocks until the SDK's HTTP timeout fires). Awaiting that path here
    // turns "open the app offline" into a 30-second blank LoadingOverlay.
    //
    // Fire-and-forget instead. invoke() already queues frames sent while
    // disconnected and flushes them on handleOpen() re-registration, and
    // subscribe() accumulates topics in the local Set + re-registers on
    // every (re)open. So callers can issue RPCs / subscribes the moment
    // start() returns; nothing is dropped while the connection lifecycle
    // runs in the background. Connection state is observable via
    // getConnectionState() / onStateChange() for UI banners.
    void this.openConnection();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connectAttempt++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongDeadline) clearTimeout(this.pongDeadline);
    if (this.subscribeRetryTimer) clearTimeout(this.subscribeRetryTimer);
    this.subscribeRetryTimer = null;
    this.failedSubscribes.clear();
    this.heldSubscribes.clear();
    this.restrictedHolds.forget();
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.pongDeadline = null;

    if (this.jwtManagerUnsub) {
      this.jwtManagerUnsub();
      this.jwtManagerUnsub = null;
    }
    if (this.pendingAuthRefresh) {
      clearTimeout(this.pendingAuthRefresh.timer);
      this.pendingAuthRefresh.resolve(false);
      this.pendingAuthRefresh = null;
    }

    // Fail in-flight RPCs. One still waiting in the queue was never written
    // anywhere; one already sent may have been run, so it says only
    // that the client stopped.
    const unsent = new Set(this.queued.map(q => q.frame.id as string | undefined));
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(
        unsent.has(id)
          ? new RequestNeverSentError("WsRpcClient stopped", false, "stopped")
          : new RpcError({
              code: "NOT_CONNECTED",
              message: "WsRpcClient stopped",
              retryable: false,
            }),
      );
    }
    this.pending.clear();
    // Told "never sent" above, so never sent: a later start() must not flush
    // frames whose callers were already answered.
    this.queued = [];

    if (this.ws) {
      try {
        this.ws.close(1000, "client_stop");
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setState("disconnected");
  }

  /**
   * This device was removed from its account: the connection ends
   * here and is not reopened. Every reconnect attempt would be refused with a
   * 401 (the session of a removed device is revoked at the gateway), and each
   * refusal only asked the session manager for another sign-in the gateway
   * answers with DEVICE_REVOKED. The state is `revoked`, a fact of its own —
   * not `disconnected` (a socket that is down) nor `reconnecting` (one that
   * is trying). Calls in flight or queued fail at once with DEVICE_REVOKED,
   * not retryable.
   */
  markDeviceRemoved(): void {
    if (this.deviceRemoved || this.stopping) return;
    this.deviceRemoved = true;
    // An attempt under way (a token or device id being read) must not open a socket.
    this.connectAttempt++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongDeadline) clearTimeout(this.pongDeadline);
    if (this.subscribeRetryTimer) clearTimeout(this.subscribeRetryTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.pongDeadline = null;
    this.subscribeRetryTimer = null;
    this.awaitingNewSession = null;
    this.closedAsDeviceRevoked = null;
    this.queued = [];
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ConnectionEndedForRemovalError());
    }
    this.pending.clear();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(WS_CLOSE.NORMAL, "device_removed");
      } catch {
        // already closed
      }
    }
    logger.warn("ws.device_removed_stop");
    this.setState("revoked");
  }

  getConnectionState(): ConnectionState {
    return this.state;
  }

  onStateChange(handler: (state: ConnectionState) => void): () => void {
    this.stateHandlers.add(handler);
    return () => {
      this.stateHandlers.delete(handler);
    };
  }

  // ---------------------------------------------------------------------------
  // Public RPC API
  // ---------------------------------------------------------------------------

  async invoke<TIn = Record<string, unknown>, TOut = Record<string, unknown>>(
    op: string,
    payload: TIn,
    opts: InvokeOptions = {},
  ): Promise<TOut> {
    // Stopping fast-fail: once `stop()` has run we know the WS is gone, all
    // existing pending RPCs were rejected, and no reconnect will happen.
    // A late invoke() (caller raced the stop) would otherwise sit in
    // `this.queued` until the 30s default timeout fires — that's exactly
    // what kept logout drains at 30s on a pending sync.deltas. Bail
    // synchronously instead so the upstream awaited stop drains resolve
    // immediately.
    if (this.stopping) {
      return Promise.reject(new RequestNeverSentError("WsRpcClient stopped", false, "stopped"));
    }
    if (this.deviceRemoved) return Promise.reject(new ConnectionEndedForRemovalError());
    const id = generateUUID();
    const timeoutMs = opts.timeoutMs ?? this.opts.defaultTimeoutMs;
    const sentAt = Date.now();

    return new Promise<TOut>((resolve, reject) => {
      this.pending.set(id, {
        id,
        op,
        sentAt,
        resolve: resolve as (v: unknown) => void,
        reject,
        // `timer` is armed synchronously below by armRoundTrip / armQueueWait —
        // before this executor returns, so no response can race an unset timer.
      });

      const frame = {
        kind: "rpc",
        id,
        op,
        payload,
        idempotency_key: opts.idempotencyKey,
        timeout_ms: timeoutMs,
      };

      if (this.canSend()) {
        // Write immediately. send() may still defensively re-queue if the socket
        // raced closed between canSend() and the write — arm the queue-wait bound
        // in that case, the round-trip bound otherwise.
        if (this.send(frame)) {
          this.armRoundTrip(id, op, timeoutMs);
        } else {
          this.armQueueWait(id, op);
        }
      } else {
        // Queue until reconnected; cap to avoid unbounded growth.
        if (this.queued.length >= this.opts.maxQueuedRpcs) {
          this.pending.delete(id);
          reject(
            new RequestNeverSentError("RPC queue full while disconnected", true, "queue_full"),
          );
          return;
        }
        this.queued.push({ frame });
        // Arm ONLY the queue-wait bound now. The per-call round-trip budget is
        // armed by flushQueued() when the frame is actually written to the
        // socket, so a slow connect no longer burns the round-trip time.
        this.armQueueWait(id, op);
      }
    });
  }

  /**
   * Arm the per-call ROUND-TRIP timeout for a pending RPC that has just been
   * written to the socket. Clears any prior (queue-wait) timer and re-stamps
   * sentAt so the slow-RPC diagnostics measure the server round-trip, not the
   * queue wait.
   */
  private armRoundTrip(id: string, op: string, timeoutMs: number): void {
    const p = this.pending.get(id);
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    const sentAt = Date.now();
    p.sentAt = sentAt;
    p.timeoutMs = timeoutMs;
    p.timer = setTimeout(() => {
      this.pending.delete(id);
      // A timer that fired far past its due time was held back by the app being
      // suspended (`suspension.ts`): INTERRUPTED, not the server's TIMEOUT.
      const spent = Date.now() - sentAt;
      const suspended = deadlineHeldBySuspension(sentAt, timeoutMs, sentAt + spent);
      // Include id so the orama team can grep this exact request in
      // function_invocations + journal for joint repro.
      p.reject(
        new RpcError({
          code: suspended ? INTERRUPTED : "TIMEOUT",
          message: suspended
            ? `RPC '${op}' timed out after ${spent}ms (budget ${timeoutMs}ms): interrupted, the app was suspended (request_id=${id})`
            : `RPC '${op}' timed out after ${timeoutMs}ms (request_id=${id})`,
          retryable: true,
        }),
      );
    }, timeoutMs);
  }

  /**
   * Arm the QUEUE-WAIT bound for a pending RPC parked in the disconnected queue.
   * If the socket never opens in time the RPC rejects with NOT_CONNECTED (a
   * truthful, retryable code — the server never saw it) instead of a spurious
   * TIMEOUT, and the dead frame is dropped from the queue.
   */
  private armQueueWait(id: string, op: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      this.pending.delete(id);
      this.queued = this.queued.filter(q => (q.frame.id as string | undefined) !== id);
      p.reject(
        new RequestNeverSentError(
          `RPC '${op}' not sent — no connection after ${this.opts.queueTimeoutMs}ms (request_id=${id})`,
          true,
          "offline",
        ),
      );
    }, this.opts.queueTimeoutMs);
  }

  subscribe(topic: string, handler: (event: WireEvent) => void): () => void {
    let set = this.subscriptions.get(topic);
    if (!set) {
      set = new Set();
      this.subscriptions.set(topic, set);
    }
    set.add(handler);

    // First handler for this topic → send subscribe frame
    if (set.size === 1 && this.canSend()) {
      this.sendSubscribe([topic]);
    }

    return () => {
      const current = this.subscriptions.get(topic);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.subscriptions.delete(topic);
        this.failedSubscribes.delete(topic);
        this.heldSubscribes.delete(topic);
        this.restrictedHolds.settled(topic);
        if (this.canSend()) {
          this.send({ kind: "unsubscribe", id: generateUUID(), topics: [topic] });
        }
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Connection management
  // ---------------------------------------------------------------------------

  private async openConnection(): Promise<void> {
    // THE choke point of every socket opened (start, a reconnect timer, a
    // forced reconnect, a renewed session): a removed device opens none. Every
    // other path to a reconnect is closed upstream — the close handler returns
    // for a removed device, and an in-flight attempt is superseded — so nothing
    // after `markDeviceRemoved` reaches `scheduleReconnect` to need a guard there.
    // The same for a socket the gateway closed as a removed device's (4410): any
    // other path to a reconnect (a timer armed before it, a foreground hint, a
    // liveness probe) ends here too, and only a different token lifts it.
    if (this.stopping || this.deviceRemoved || this.closedAsDeviceRevoked) return;
    if (this.ws) return; // already open or opening
    const attempt = this.connectAttempt;
    const superseded = (): boolean => this.stopping || attempt !== this.connectAttempt;

    this.setState(this.reconnectAttempts === 0 ? "connecting" : "reconnecting");
    logger.info("ws.connecting", {
      // Strip query string before logging — the JWT is appended at connect
      // time, and would leak into the in-memory log ring buffer +
      // the telemetry host once telemetry is on.
      url: this.opts.url.split("?")[0],
      attempt: this.reconnectAttempts,
    });

    let token = await this.opts.getAuthToken();
    if (superseded()) return;
    if (!token) {
      // Token absent — could be cold-boot race, OR the previous JWT just
      // expired (gateway closes the WS with code 1001 when that happens,
      // and `getAuthToken` filters expired tokens to null). Request a
      // refresh inline before backing off. Without this, the reconnect
      // loop spams `connect_no_token` until something else (a 401 RPC)
      // happens to fire requestRefresh.
      logger.warn("ws.connect_no_token", { attempt: this.reconnectAttempts });
      try {
        const { getJwtSessionManager } = await import("@/infrastructure/auth");
        await getJwtSessionManager().requestRefresh();
        token = await this.opts.getAuthToken();
      } catch (err) {
        logger.warn("ws.refresh_failed_during_connect", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
      if (superseded()) return;
      if (!token) {
        // The inline refresh ran but STILL produced no token. This
        // attempt aborts and the next reconnect re-fails on the same missing
        // credential — including after a cold start — until the refresh_token
        // TTL rolls over (~30-40 min), the stuck-Reconnecting signature. Was a
        // silent scheduleReconnect; log it so the wedged-credential loop (and
        // its attempt count) is observable in a plain log tail.
        logger.warn("ws.connect_no_token_after_refresh", {
          attempt: this.reconnectAttempts,
        });
        this.scheduleReconnect();
        return;
      }
      logger.info("ws.token_refreshed_for_reconnect", {
        attempt: this.reconnectAttempts,
      });
    }

    // Pass JWT via `?jwt=` query param — browser/RN WS constructors don't allow
    // custom headers, and the orama gateway upgrade auth keys on this exact name.
    const url = `${this.opts.url}${this.opts.url.includes("?") ? "&" : "?"}jwt=${encodeURIComponent(token)}`;
    // Before the socket opens, so no frame of this connection leaves without
    // it: a removed phone's queued writes are exactly the frames that go
    // first, and a frame naming no device is one the router cannot refuse.
    if (this.opts.deviceId) {
      try {
        this.deviceIdForFrames = await this.opts.deviceId();
      } catch (err) {
        if (superseded()) return;
        logger.error("ws.device_id_read_failed", err);
        this.scheduleReconnect();
        return;
      }
      if (superseded()) return;
    }
    let ws: WebSocket;
    try {
      ws = new this.WSImpl(url);
    } catch (err) {
      logger.error("ws.constructor_threw", err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.socketToken = token;

    ws.onopen = () => this.handleOpen(ws);
    ws.onmessage = ev => this.handleMessage(ev, ws);
    ws.onerror = ev => {
      // RN WebSocket onerror payload is minimal (often just `{ message }`).
      // The close handler follows with the actual close code, which is more
      // diagnostic — log both so a silent handshake failure can't hide.
      const errMsg =
        ev && typeof ev === "object" && "message" in ev
          ? String((ev as { message: unknown }).message)
          : "unknown";
      logger.warn("ws.error", { message: errMsg });
    };
    ws.onclose = ev => this.handleClose(ev, ws);
  }

  private async handleOpen(socket: WebSocket): Promise<void> {
    // Socket-identity guard, the twin of handleClose's. An open event can still
    // arrive from a socket this client already closed — by `stop()` or by
    // `forceReconnect()` — when it was in flight before the close. Acting on it
    // would start a ping loop and flush the queue for a socket that is gone,
    // and after a `stop()` that loop is never cleared.
    if (socket !== this.ws) {
      logger.info("ws.open_stale_ignored", { stopping: this.stopping });
      try {
        socket.close(1000, "stale_open");
      } catch {
        // ignore
      }
      return;
    }
    this.reconnectAttempts = 0;
    this.openedSocket = socket;
    // Open, so the gateway took this socket's token: nothing waits on a new one.
    this.awaitingNewSession = null;
    this.setState("connected");
    // The wake's timeline (`wakeMark`).
    wakeMark("socket_connected");
    logger.info("ws.connected", {
      subscriptions: this.subscriptions.size,
      queued: this.queued.length,
    });

    // Re-register every active subscription on every (re)open. This handles
    // BOTH:
    //   1. The cold-start race: CompositionRoot calls subscribeTopic before
    //      WS finishes its handshake, so `subscribe()`'s inline `send` is
    //      gated by `canSend()` and the subscribe frame never leaves. Local
    //      handlers exist but the server never registers the subscription
    //      for libp2p fan-out — every live wake silently passes by, even
    //      though sync.deltas (one-shot RPCs) still work. Was the root cause
    //      of "receiver chat-list goes dead until manually opening the chat".
    //   2. Reconnect: the server may have dropped the subscription state
    //      when the connection closed; sending an explicit `subscribe` is
    //      idempotent and unambiguous. Missed events are caught up by the
    //      SyncEngine's `sync.deltas`, not by a frame here.
    // Answers to the previous socket's subscribes will not come on this one,
    // and the batch below asks again for every topic, a failed one included.
    this.subscribeFrames.clear();
    this.failedSubscribes.clear();
    this.heldSubscribes.clear();
    this.restrictedHolds.forget();
    if (this.subscribeRetryTimer) clearTimeout(this.subscribeRetryTimer);
    this.subscribeRetryTimer = null;
    if (this.subscriptions.size > 0) {
      const topics = Array.from(this.subscriptions.keys());
      this.sendSubscribe(topics);
      // NO `resume` frame. Catch-up after a (re)connect is `sync.deltas`, run by
      // the SyncEngine — the one path that applies the join and device floors.
      // The router's resume replayed the events log with neither, and a new
      // device's cursors are 0: it was handed the private history of every
      // group it had joined. The router now acknowledges a
      // resume without replaying, for any client that still sends one.
    }

    // Start ping loop
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.sendPing(), this.opts.pingIntervalMs);

    // Drain queued frames
    this.flushQueued();
  }

  private handleClose(ev: CloseEvent, socket?: WebSocket): void {
    // Socket-identity guard. A rapid forceReconnect (now reachable from the
    // user-tappable "Reconnecting…" status) closes the current socket, nulls
    // `this.ws`, and synchronously opens a NEW socket — all before the OLD
    // socket's onclose fires asynchronously. Without this guard, the stale
    // onclose would clear the ping timer of, and null out, the live new socket
    // (`this.ws`), then scheduleReconnect() would spawn a third orphan — the
    // exact "connected but no subscriptions registered → chat goes dead"
    // failure class. If the closing socket is no longer the current one, the
    // close is from a replaced socket: log it and ignore.
    if (socket && this.ws && socket !== this.ws) {
      logger.info("ws.closed_stale_ignored", {
        code: ev?.code ?? null,
        reason: ev?.reason ?? null,
      });
      return;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongDeadline) {
      clearTimeout(this.pongDeadline);
      this.pongDeadline = null;
    }
    this.ws = null;

    // Log close code + reason BEFORE the stopping bail so a deliberate stop
    // is still observable. The close code is the single most diagnostic
    // signal when the handshake fails (e.g. 1006 = abnormal closure, no
    // handshake response → gateway unreachable; 4xxx = gateway-defined,
    // typically auth or unsupported function).
    logger.info("ws.closed", {
      code: ev?.code ?? null,
      reason: ev?.reason ?? null,
      was_clean: ev?.wasClean ?? null,
      stopping: this.stopping,
    });

    if (this.stopping) {
      this.setState("disconnected");
      return;
    }
    // A removed device's socket closing is the close `markDeviceRemoved` asked
    // for. Returning here, before the code-specific branches below, is what
    // keeps a late 4401 or 4403 from asking the session manager for a renewal
    // the gateway answers with DEVICE_REVOKED.
    if (this.deviceRemoved) return;

    // Frames still QUEUED wait for the reconnect and go out on the new socket.
    // Frames already WRITTEN to this one cannot be answered on any other: they
    // are rejected now, retryable, instead of sitting out their round-trip
    // budget and reporting a TIMEOUT that never happened.
    this.rejectAnswersLostWithSocket();

    if (ev?.code === WS_CLOSE.DEVICE_REVOKED) {
      this.closedByDeviceRevocation(ev.reason);
      return;
    }
    if (ev?.code === WS_CLOSE.EXPIRED && this.reconnectForAuth("ws.close.expired")) return;
    if (ev?.code === WS_CLOSE.REVOKED) {
      if (isGatewayPolicyRefusal(ev.reason)) {
        this.refusedByPolicy(ev.reason);
        return;
      }
      this.reconnectOnNewSession();
      return;
    }
    // A socket that never opened may have been refused at its upgrade: an
    // HTTP 403 whose code the platform's WebSocket does not hand over. Asked
    // from the gateway, the same way, until it answers once for this token —
    // a question that got no answer (offline) is not one answered.
    const token = this.socketToken;
    if (
      socket !== undefined &&
      socket !== this.openedSocket &&
      token !== null &&
      token !== this.probedToken &&
      this.opts.upgradeRefusal
    ) {
      const attempt = this.connectAttempt;
      // Set only by a renewal that lands while the gateway is asked.
      this.lastRefreshedJwt = null;
      void this.opts.upgradeRefusal(token).then(
        code => {
          // Superseded (a stop, a forced reconnect): the answer is not acted
          // on, so the token is not counted as asked about.
          if (this.stopping || attempt !== this.connectAttempt) return;
          this.probedToken = token;
          // A renewal landed while the gateway was asked — it found no socket
          // to hand itself to. The refused token is the old one: open on the new.
          if (this.lastRefreshedJwt !== null && this.lastRefreshedJwt !== token) {
            this.forceReconnect();
            return;
          }
          // The token's device was revoked: the same fact as a 4410 close —
          // no reconnect on this token, one forced refresh, whose answer the judge settles.
          if (code === "DEVICE_REVOKED") this.closedByDeviceRevocation("upgrade refused");
          else if (isGatewayPolicyRefusal(code)) this.refusedByPolicy(code);
          else this.scheduleReconnect();
        },
        err => {
          logger.warn("ws.upgrade_refusal_unread", {
            error: err instanceof Error ? err.message : String(err),
          });
          if (!this.stopping && attempt === this.connectAttempt) this.scheduleReconnect();
        },
      );
      return;
    }
    // WS_CLOSE.UNAVAILABLE, a network drop, everything else: the same
    // credential is good, after the usual backoff.
    this.scheduleReconnect();
  }

  /**
   * The namespace's attestation policy refused this socket's token (a 4403
   * close, or the 403 of its upgrade). No renewal is asked for here: none
   * admits a build or a device the policy refuses, and an attestation owed is
   * the listener's to make. The socket waits for a different token — the
   * attested one, or the next scheduled renewal.
   */
  private refusedByPolicy(code: GatewayPolicyRefusal): void {
    logger.warn("ws.session_refused_by_policy", { code });
    if (!this.opts.onPolicyRefused) {
      // Nobody to attest: a renewal attests by need (JwtSessionManager).
      this.reconnectOnNewSession();
      return;
    }
    this.awaitingNewSession = { revoked: this.socketToken };
    this.setState("disconnected");
    this.opts.onPolicyRefused(code);
  }

  /**
   * The gateway revoked what the closed socket carried (4403). Reconnecting on
   * the same token is refused again, so the socket waits: the session manager
   * renews (or, refused, ends the session), and the different token it hands
   * out reopens it (`handleJwtRefreshed`).
   */
  private reconnectOnNewSession(): void {
    this.awaitingNewSession = { revoked: this.socketToken };
    this.setState("disconnected");
    logger.warn("ws.session_revoked");
    this.requestForcedRefresh();
  }

  /**
   * The gateway cut this device as a removed one (4410). Not a drop
   * and not a session to renew: the socket stays down, no reconnect is
   * scheduled, and the session manager is asked for a refresh at once. The
   * gateway answers a removed device's refresh DEVICE_REVOKED, which is where
   * the device erases itself (`eraseRemovedDevice`). This layer does
   * not erase and does not take the close reason as proof — the same
   * suspicion the roster review settles when it lands first.
   */
  private closedByDeviceRevocation(reason: string | undefined): void {
    this.closedAsDeviceRevoked = { token: this.socketToken };
    this.setState("disconnected");
    logger.warn("ws.device_revoked_close", { reason: reason ?? null });
    this.requestForcedRefresh();
  }

  /** Ask the session manager to renew now; a refusal it cannot answer is said by name. */
  private requestForcedRefresh(): void {
    void (async () => {
      try {
        const { getJwtSessionManager } = await import("@/infrastructure/auth");
        await getJwtSessionManager().requestRefresh();
      } catch (err) {
        logger.warn("ws.revoked_refresh_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }

  private scheduleReconnect(): void {
    if (this.stopping) return;
    if (this.reconnectTimer) return;

    const idx = Math.min(this.reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1);
    const base = RECONNECT_BACKOFF_MS[idx];
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    const delay = Math.min(this.opts.reconnectMaxMs, Math.max(0, Math.round(base + jitter)));

    this.setState("reconnecting");
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openConnection();
    }, delay);
  }

  /** Refresh the session, then reconnect — at most once per floor window.
   *  False when the window had already been used. */
  private reconnectForAuth(op: string): boolean {
    const now = Date.now();
    if (now - this.lastAuthReconnectAt < AUTH_RECONNECT_FLOOR_MS) return false;
    this.lastAuthReconnectAt = now;
    logger.warn("ws.auth_required_reconnect", { op });
    void (async () => {
      try {
        const { getJwtSessionManager } = await import("@/infrastructure/auth");
        await getJwtSessionManager().requestRefresh();
      } catch (err) {
        // The reconnect still runs: `openConnection` asks for a token again
        // and says so if there is none.
        logger.warn("ws.auth_refresh_failed", {
          op,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (!this.stopping) this.forceReconnect();
    })();
    return true;
  }

  /** Force an immediate reconnect attempt (e.g. from foreground transition). */
  forceReconnect(): void {
    this.connectAttempt++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(4000, "force_reconnect");
      } catch {
        // ignore
      }
      this.ws = null;
      this.rejectAnswersLostWithSocket();
    }
    this.reconnectAttempts = 0;
    void this.openConnection();
  }

  /**
   * The RPCs already written to a socket that is gone — closed by this client
   * (`forceReconnect`) or by the server or the network (`handleClose`). Their
   * answers can only come back on that socket, so none will: without this each
   * would sit out its full round-trip budget and then report a TIMEOUT that
   * never happened. Rejected now, retryable — the outbox resends under the same
   * idempotency key, so one the server did run is not run twice. `answerLost`
   * separates them from a frame that never left the queue: the server may have
   * seen these. Frames still queued are kept for the new socket.
   */
  private rejectAnswersLostWithSocket(): void {
    const queued = new Set(this.queued.map(q => q.frame.id as string | undefined));
    for (const [id, p] of this.pending) {
      if (queued.has(id)) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      // A socket that closed at the return from a suspension that outlasted the call's
      // budget: the deadline passed while the app was suspended (`suspension.ts`), and
      // the close only won the race with the overdue timer. INTERRUPTED, as the timer says.
      // MUTATION: always NOT_CONNECTED — whichever fires first decides what a suspension is.
      const suspended =
        p.timeoutMs !== undefined && deadlineHeldBySuspension(p.sentAt, p.timeoutMs);
      p.reject(
        new RpcError({
          code: suspended ? INTERRUPTED : "NOT_CONNECTED",
          message: suspended
            ? `RPC '${p.op}' lost its answer — the socket it was sent on closed after its budget of ${p.timeoutMs}ms passed: interrupted, the app was suspended (request_id=${id})`
            : `RPC '${p.op}' lost its answer — the socket it was sent on closed (request_id=${id})`,
          retryable: true,
          details: { answerLost: true },
        }),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Frame I/O
  // ---------------------------------------------------------------------------

  private canSend(): boolean {
    return !!this.ws && this.ws.readyState === 1; /* OPEN */
  }

  /** @returns true if the frame was written to the socket, false if it was
   *  (defensively) re-queued instead. */
  /**
   * Called with the topics a subscribe was REFUSED — the caller may not read
   * them yet. Only topics still subscribed here are reported. A subscribe that
   * failed is not reported: it is asked again here (`retryFailedSubscribes`).
   */
  onSubscriptionRefused(handler: (topics: string[]) => void): () => void {
    this.refusedHandlers.add(handler);
    return () => this.refusedHandlers.delete(handler);
  }

  /**
   * Ask again, on a backoff, for the held topics whose subscribe failed. One
   * timer for all of them; the delay follows the topic that has failed most
   * often in a row, doubling from 1 s to 30 s.
   */
  private retryFailedSubscribes(topics: string[], code: string): void {
    const held = topics.filter(t => this.subscriptions.has(t));
    if (held.length === 0) return;
    for (const topic of held) {
      this.heldSubscribes.delete(topic);
      this.failedSubscribes.set(topic, (this.failedSubscribes.get(topic) ?? 0) + 1);
    }
    const worst = Math.max(...held.map(t => this.failedSubscribes.get(t) ?? 1));
    const delayMs = Math.min(1_000 * 2 ** (worst - 1), 30_000);
    logger.warn("ws.subscribe_failed", { code, topics: held, retry_in_ms: delayMs });
    if (this.subscribeRetryTimer) return;
    this.subscribeRetryTimer = setTimeout(() => {
      this.subscribeRetryTimer = null;
      const again = Array.from(this.failedSubscribes.keys()).filter(t => this.subscriptions.has(t));
      // Not connected: the reconnect's batch asks for every topic anyway.
      if (again.length > 0 && this.canSend()) this.sendSubscribe(again);
    }, delayMs);
  }

  private sendSubscribe(topics: string[]): void {
    // In frames of at most SUBSCRIBE_FRAME_TOPICS: the router refuses a larger
    // one whole, and a reconnect sends every topic at once.
    for (let at = 0; at < topics.length; at += SUBSCRIBE_FRAME_TOPICS) {
      const frameTopics = topics.slice(at, at + SUBSCRIBE_FRAME_TOPICS);
      const id = generateUUID();
      this.subscribeFrames.set(id, frameTopics);
      this.send({ kind: "subscribe", id, topics: frameTopics });
    }
  }

  /**
   * The router tore down bridges this socket held, because the account may no
   * longer hear them (`subscriptions_ended`): a membership, a
   * role or a relationship ended. Each is a refusal, by name, so the topic is
   * taken again once it may be read — as a refused subscribe is.
   */
  private handleSubscriptionsEnded(frame: Record<string, unknown>): void {
    const topics = Array.isArray(frame.topics)
      ? frame.topics.filter((t): t is string => typeof t === "string")
      : [];
    logger.info("ws.subscriptions_ended", { topics, reasons: frame.reasons });
    this.reportRefused(topics);
  }

  /**
   * Called with the code when a subscribe was answered for this device or its
   * account rather than for its topics, and those topics are now held (see
   * `heldSubscribes`). The listener decides whether the standing is worth
   * reading again; the topics wait for `retakeHeldSubscriptions` either way.
   */
  onSubscriptionHeld(handler: (code: string) => void): () => void {
    this.heldHandlers.add(handler);
    return () => this.heldHandlers.delete(handler);
  }

  /**
   * Ask again for every held topic, once the account serves this device again
   * (`SyncEngine.admitted`). Not connected: the reconnect's batch asks for
   * every topic anyway, and a reconnect clears the held set.
   */
  retakeHeldSubscriptions(): void {
    // Only topics still subscribed are held: letting one go drops its hold.
    const again = Array.from(this.heldSubscribes);
    this.heldSubscribes.clear();
    this.restrictedHolds.forget();
    if (again.length === 0) return;
    logger.info("ws.subscribe_held_retaken", { topics: again, connected: this.canSend() });
    if (this.canSend()) this.sendSubscribe(again);
  }

  private noteRestrictedHold(topics: string[]): void {
    const refused = this.restrictedHolds.hold(topics);
    if (refused.length === 0) return;
    // The token is the new one and the gateway still holds the device
    // restricted: only the standing can change that answer.
    logger.info("session.restricted_retake_refused", { topics: refused });
  }

  /** The in-place token swap was acknowledged: ask for what the old token could not have. */
  private retakeRestrictedHolds(): void {
    const again = this.restrictedHolds.take(
      t => this.heldSubscribes.has(t) && this.subscriptions.has(t),
    );
    if (again.length === 0) return;
    for (const topic of again) this.heldSubscribes.delete(topic);
    logger.info("ws.subscribe_held_retaken", {
      topics: again,
      connected: true,
      after: "token_swap",
    });
    this.sendSubscribe(again);
  }

  private holdSubscribes(topics: string[], code: string): void {
    const held = topics.filter(t => this.subscriptions.has(t));
    if (held.length === 0) return;
    for (const topic of held) {
      // An answer, not a fault: no longer one to ask again on a backoff.
      this.failedSubscribes.delete(topic);
      this.heldSubscribes.add(topic);
    }
    logger.info("ws.subscribe_held", { code, topics: held });
    if (code === DEVICE_PENDING_APPROVAL) this.noteRestrictedHold(held);
    for (const handler of this.heldHandlers) {
      try {
        handler(code);
      } catch (err) {
        logger.error("ws.held_handler_threw", { error: String(err) });
      }
    }
  }

  private reportRefused(topics: string[]): void {
    // An answer, not a fault: no longer one to ask again on a backoff.
    for (const topic of topics) {
      this.failedSubscribes.delete(topic);
      this.heldSubscribes.delete(topic);
    }
    const held = topics.filter(t => this.subscriptions.has(t));
    if (held.length === 0) return;
    for (const handler of this.refusedHandlers) {
      try {
        handler(held);
      } catch (err) {
        logger.error("ws.refused_handler_threw", { error: String(err) });
      }
    }
  }

  private send(frame: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== 1) {
      // Caller should have checked canSend(); push to queue as defensive fallback
      this.queued.push({ frame });
      return false;
    }
    // Still none — a device provisioning on this very connection. Read again
    // for the frames after this one; this one goes as an unprovisioned
    // install's, which is what it is.
    if (this.deviceIdForFrames === null && this.opts.deviceId && !this.deviceIdReading) {
      this.deviceIdReading = true;
      void this.opts
        .deviceId()
        .then(
          id => {
            this.deviceIdForFrames = id;
          },
          err => logger.error("ws.device_id_read_failed", err),
        )
        .finally(() => {
          this.deviceIdReading = false;
        });
    }
    const build = this.opts.appBuild
      ? { app_build: this.opts.appBuild.build, app_platform: this.opts.appBuild.platform }
      : {};
    const stated =
      this.deviceIdForFrames !== null
        ? { ...frame, ...build, device_id: this.deviceIdForFrames }
        : { ...frame, ...build };
    try {
      this.ws.send(JSON.stringify(stated));
      return true;
    } catch {
      // If send fails, queue + trigger reconnect
      this.queued.push({ frame });
      this.scheduleReconnect();
      return false;
    }
  }

  private flushQueued(): void {
    if (!this.canSend()) return;
    const drained = this.queued.splice(0, this.queued.length);
    for (const item of drained) {
      // Re-check per item: a mid-drain socket drop must not send into a dead
      // socket. Re-queue and keep the frame's existing queue-wait bound.
      if (!this.canSend()) {
        this.queued.push(item);
        continue;
      }
      const written = this.send(item.frame);
      // Now that the frame is actually on the wire, swap its queue-wait bound
      // for the per-call round-trip budget. Only for RPC frames still
      // pending; control frames (subscribe/resume/ping) have no pending entry.
      const id = item.frame.id as string | undefined;
      if (written && id) {
        const p = this.pending.get(id);
        if (p) {
          const timeoutMs =
            (item.frame.timeout_ms as number | undefined) ?? this.opts.defaultTimeoutMs;
          this.armRoundTrip(id, p.op, timeoutMs);
        }
      }
    }
  }

  private handleMessage(ev: MessageEvent, from: unknown): void {
    this.inbound++;
    for (const wake of [...this.inboundWaiters]) wake(from);
    let frame: Record<string, unknown>;
    try {
      frame =
        typeof ev.data === "string" ? JSON.parse(ev.data) : (ev.data as Record<string, unknown>);
    } catch {
      // eslint-disable-next-line no-console
      console.warn("[WsRpcClient] dropping malformed frame");
      return;
    }

    // The auth.refresh control frame ack — recognised by the `__orama_ack` key
    // outside the regular kind discriminator.
    if (typeof frame.__orama_ack === "string") {
      this.handleOramaAck(frame);
      return;
    }

    // Gateway-synthetic ephemeral control event arriving as a TOP-LEVEL
    // frame (no `kind`): {"_orama":"ephemeral.set|clear","topic","key",...}. Normalize into the same WireEvent shape as the
    // wrapped path in unwrapEventFrame — ONE downstream handler either way;
    // this branch only absorbs the wire-shape ambiguity (gateway-internal
    // publishes vs function publishes may or may not self-wrap in
    // {kind:"event"}). ANSWERED on a phone: the gateway sends the
    // TOP-LEVEL shape (this branch fired continuously; the per-frame
    // frame_shape debug log that established it was removed as pure noise —
    // presence heartbeats made it >90% of the Metro scrollback).
    if (typeof frame._orama === "string" && (frame._orama as string).startsWith("ephemeral.")) {
      this.handleEvent({
        kind: "event",
        topic: (frame.topic as string) ?? "",
        seq: 0,
        type: frame._orama as string,
        data: frame,
        server_timestamp: Date.now(),
      });
      return;
    }

    const kind = frame.kind as string | undefined;
    switch (kind) {
      case "rpc_result":
        this.handleRpcResult(frame);
        return;
      case "rpc_error":
        this.handleRpcError(frame);
        return;
      case "event":
        this.handleEvent(unwrapEventFrame(frame));
        return;
      case "pong":
        this.handlePong();
        return;
      case "subscriptions_ended":
        this.handleSubscriptionsEnded(frame);
        return;
      case "resume_complete":
      case "resume_truncated":
      case "disconnect_warning":
        // Currently informational; emitter / debug surface could consume later
        return;
      default: {
        // Surface the actual frame shape: a bare "unknown frame kind:
        // undefined" hid an invite-drop (frames arriving in a
        // shape this switch doesn't know — e.g. a gateway roll changing the
        // delivery format — were silently discarded at 3s retransmit cadence
        // while the callee's deferred answer starved). Payload bodies on the
        // signaling path are E2E-encrypted, so a truncated preview is safe.
        let preview: string;
        try {
          preview = JSON.stringify(frame).slice(0, 300);
        } catch {
          preview = String(frame);
        }
        // eslint-disable-next-line no-console
        console.warn(
          `[WsRpcClient] unknown frame kind: ${kind} keys=${Object.keys(frame).join(",")} frame=${preview}`,
        );
      }
    }
  }

  /**
   * Mid-session JWT refresh on the open WS.
   *
   * When JwtSessionManager rotates the JWT (tier-1 refresh_token or tier-2
   * SIWE), we send `{__orama:"auth.refresh", jwt:<new>}` on the existing WS.
   * Gateway swaps the session's auth context atomically and the WS stays
   * open — no close+reconnect, no 5-10s message gap.
   *
   * If the WS is not connected we skip silently: the next reconnect uses
   * the new JWT via the `?jwt=` query param, which is the legacy path.
   * On ack `ok:false` or timeout we log a warning and let the next gateway
   * close (e.g. on the soon-arriving JWT exp) trigger a normal reconnect.
   */
  private handleJwtRefreshed(newJwt: string): void {
    this.lastRefreshedJwt = newJwt;
    if (this.closedAsDeviceRevoked) {
      if (newJwt === this.closedAsDeviceRevoked.token || this.stopping) return;
      logger.warn("ws.device_revoked_close_lifted", {});
      this.closedAsDeviceRevoked = null;
      this.forceReconnect();
      return;
    }
    if (this.awaitingNewSession) {
      if (newJwt === this.awaitingNewSession.revoked || this.stopping) return;
      this.awaitingNewSession = null;
      this.forceReconnect();
      return;
    }
    if (!this.canSend()) return; // WS not connected; reconnect path will pick up new JWT
    if (this.pendingAuthRefresh) {
      // Previous control frame still awaiting ack. Cancel it; the newer
      // JWT supersedes the older one (only the latest matters).
      clearTimeout(this.pendingAuthRefresh.timer);
      this.pendingAuthRefresh.resolve(false);
      this.pendingAuthRefresh = null;
    }
    const timer = setTimeout(() => {
      if (this.pendingAuthRefresh) {
        this.pendingAuthRefresh = null;
        logger.warn("ws.auth_refresh_timeout");
      }
    }, 5_000);
    this.pendingAuthRefresh = {
      timer,
      resolve: (ok: boolean) => {
        if (ok) {
          logger.info("ws.auth_refresh_ok");
          this.retakeRestrictedHolds();
        }
      },
    };
    try {
      this.send({ __orama: "auth.refresh", jwt: newJwt });
    } catch (err) {
      clearTimeout(timer);
      this.pendingAuthRefresh = null;
      logger.warn("ws.auth_refresh_send_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleOramaAck(frame: Record<string, unknown>): void {
    if (frame.__orama_ack !== "auth.refresh") {
      // Unknown control ack type. Ignore but record.
      logger.warn("ws.orama_ack_unknown", {
        type: String(frame.__orama_ack ?? "?"),
      });
      return;
    }
    const ok = frame.ok === true;
    if (!this.pendingAuthRefresh) {
      // Ack for a refresh we no longer track (timed out / superseded).
      logger.warn("ws.auth_refresh_ack_stale", { ok });
      return;
    }
    clearTimeout(this.pendingAuthRefresh.timer);
    const cb = this.pendingAuthRefresh.resolve;
    this.pendingAuthRefresh = null;
    cb(ok);
    if (!ok) {
      logger.warn("ws.auth_refresh_rejected", {
        error: typeof frame.error === "string" ? frame.error : "unknown",
      });
    }
  }

  private handleRpcResult(frame: Record<string, unknown>): void {
    const id = frame.id as string;
    if (this.subscribeFrames.delete(id)) {
      // Answered per topic: none of them waits on the device any more.
      const result = (frame.result ?? {}) as { subscribed?: unknown; refused?: unknown };
      for (const topic of topicList(result.subscribed)) {
        this.failedSubscribes.delete(topic);
        this.heldSubscribes.delete(topic);
        this.restrictedHolds.settled(topic);
      }
      this.reportRefused(topicList(result.refused));
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    this.logIfSlow(pending, "ok");
    pending.resolve(frame.result ?? frame);
  }

  private handleRpcError(frame: Record<string, unknown>): void {
    const id = frame.id as string;
    const frameTopics = this.subscribeFrames.get(id);
    if (frameTopics) {
      this.subscribeFrames.delete(id);
      const error = (frame.error ?? {}) as {
        code?: unknown;
        retryable?: unknown;
        details?: unknown;
      };
      const code = String(error.code ?? "");
      const details = (error.details ?? {}) as {
        subscribed?: unknown;
        refused?: unknown;
        failed?: unknown;
      };
      if (
        !Array.isArray(details.subscribed) &&
        !Array.isArray(details.refused) &&
        !Array.isArray(details.failed)
      ) {
        // Answered for the frame, not its topics — before any of them was
        // looked at (the router's device and account checks). It applies to
        // every topic the frame carried.
        // Retryable decided as every RpcError decides it: the gateway can leave
        // the field out, and a fault held waits for an admission
        // that never comes.
        const retryable =
          typeof error.retryable === "boolean" ? error.retryable : isTransientRpcCode(code);
        // A session not bound to this device, or the gateway's restricted
        // one, is answered the same until the standing changes: held on the
        // first refusal, never asked again on a backoff.
        if (retryable && !isHeldSubscribeRefusal(code))
          this.retryFailedSubscribes(frameTopics, code);
        else this.holdSubscribes(frameTopics, code);
        return;
      }
      // Partly done at most, and the two halves that were not are different
      // facts: refused waits for this caller to become a reader; failed is
      // asked again, because the caller may well be one already.
      for (const topic of topicList(details.subscribed)) {
        this.failedSubscribes.delete(topic);
        this.heldSubscribes.delete(topic);
        this.restrictedHolds.settled(topic);
      }
      this.reportRefused(topicList(details.refused));
      this.retryFailedSubscribes(topicList(details.failed), code);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);

    const errInfo = (frame.error as RpcErrorInfo | undefined) ?? {
      code: "UNKNOWN" as RpcErrorCode,
      message: "rpc error",
      retryable: false,
    };
    const err = new RpcError(errInfo);
    this.logIfSlow(pending, `err:${err.code}`);

    // AUTH_REQUIRED: refresh the session and open a new socket on it. This
    // used to PAUSE the client until a resume() that nothing ever called — so
    // one AUTH_REQUIRED froze every later call for the rest of the session
    // ("not sent — no connection"), which is how a device whose account was
    // vanished elsewhere came to sit unable to connect (seen on a
    // phone). The new socket settles it either way: an expired session
    // gets a fresh token, and a wallet with no account behind it is told so by
    // name (ACCOUNT_NOT_FOUND) before any function runs.
    if (err.code === "AUTH_REQUIRED") {
      this.reconnectForAuth(pending.op);
    }

    pending.reject(err);
  }

  /**
   * Structured warn for RPCs that exceed the slow-threshold. The log line
   * carries everything the orama team needs to grep server-side
   * (function_invocations, journal) for a single round-trip:
   *
   *   op=<name> request_id=<uuid> duration_ms=<N> outcome=<ok|err:CODE>
   *
   * When you see one of these, copy the request_id into a report to the
   * gateway's operators and they can correlate
   * server-side timing within ~5 minutes. Without this we'd be back to
   * "client says slow / server says fast" black-box without a tying
   * thread to follow.
   */
  private logIfSlow(pending: PendingRpc, outcome: string): void {
    const duration = Date.now() - pending.sentAt;

    // Per-call latency log. >=5s → warn `rpc.slow` (orama-correlatable, stable
    // contract). 1-5s → info `rpc.over_target` (the band the 5s alarm misses;
    // silent once everything is <1s).
    if (duration >= SLOW_RPC_THRESHOLD_MS) {
      logger.warn("rpc.slow", {
        op: pending.op,
        request_id: pending.id,
        duration_ms: duration,
        outcome,
      });
    } else if (duration >= RPC_TARGET_MS) {
      logger.info("rpc.over_target", {
        op: pending.op,
        request_id: pending.id,
        duration_ms: duration,
        target_ms: RPC_TARGET_MS,
        outcome,
      });
    }

    // Rolling p50/p95/max per op — the latency SLO signal.
    const samples = this.rpcSamples.get(pending.op) ?? [];
    samples.push(duration);
    if (samples.length >= RPC_STATS_WINDOW) {
      const sorted = [...samples].sort((a, b) => a - b);
      const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
      logger.info("rpc.timing", {
        op: pending.op,
        n: sorted.length,
        p50_ms: pct(0.5),
        p95_ms: pct(0.95),
        max_ms: sorted[sorted.length - 1],
      });
      this.rpcSamples.set(pending.op, []);
    } else {
      this.rpcSamples.set(pending.op, samples);
    }
  }

  private handleEvent(event: WireEvent): void {
    const handlers = this.subscriptions.get(event.topic);
    if (!handlers || handlers.size === 0) return;
    for (const h of Array.from(handlers)) {
      try {
        h(event);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[WsRpcClient] subscriber for "${event.topic}" threw`, err);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Keepalive
  // ---------------------------------------------------------------------------

  private sendPing(): void {
    // The periodic keepalive. rpc-router is single-threaded (TinyGo, no
    // goroutines): a slow function_invoke holds the pong back on a healthy
    // socket, so with RPCs in flight the window is their round-trip budget,
    // not the pong window. It used to be no window at all — the watchdog was
    // skipped whenever an RPC was in flight. A call keeps RPCs in flight
    // continuously (every ICE candidate, every media toggle is one), so a
    // socket the network had killed mid-call was never found dead: each frame
    // waited out its own timeout, the recovery with them, and the call stuck
    // in "reconnecting" until the app was killed.
    this.probe(this.keepaliveWindowMs(), "keepalive");
  }

  private keepaliveWindowMs(): number {
    return this.pending.size > 0
      ? Math.max(this.opts.pongTimeoutMs, this.opts.defaultTimeoutMs)
      : this.opts.pongTimeoutMs;
  }

  /** See `RpcClient.checkLiveness` and `LivenessHint`. */
  checkLiveness(hint: LivenessHint): void {
    if (this.stopping) return;
    if (this.canSend()) {
      this.probe(hint === "foreground" ? this.keepaliveWindowMs() : this.opts.pongTimeoutMs, hint);
      return;
    }
    // Waiting out a reconnect backoff: the hint that the network changed is
    // the reason to stop waiting. A connect already under way is left alone.
    if (this.reconnectTimer) this.forceReconnect();
  }

  /** See `RpcClient.proveAlive`. One proof in flight; concurrent callers share it. */
  proveAlive(hint: LivenessHint, maxWaitMs: number): Promise<boolean> {
    if (this.stopping || this.deviceRemoved || this.state === "revoked") {
      return Promise.resolve(false);
    }
    if (!this.proof) {
      this.proof = this.runProof(hint, maxWaitMs).finally(() => {
        this.proof = null;
      });
    }
    return this.proof;
  }

  /**
   * The verdict, on its own schedule inside `maxWaitMs`: ping the socket and
   * give it `PROOF_SILENCE_FRACTION` of the bound to send ANY frame; on silence
   * replace it ourselves and wait for the new one to connect until the bound.
   * The probe's own window (the pong timeout, 10 s by default, nothing overrides
   * it) is longer than any bound a caller can afford, so it cannot judge here.
   * Only the current socket's frames count: one from a socket already replaced
   * says nothing about the one in use.
   */
  private runProof(hint: LivenessHint, maxWaitMs: number): Promise<boolean> {
    return new Promise(resolve => {
      let socket: unknown = this.ws;
      const couldSend = this.canSend();
      let silence: ReturnType<typeof setTimeout> | null = null;
      const finish = (alive: boolean): void => {
        if (silence) clearTimeout(silence);
        clearTimeout(bound);
        this.inboundWaiters.delete(onFrame);
        offState();
        resolve(alive);
      };
      const onFrame = (from: unknown): void => {
        if (from === socket) finish(true);
      };
      const bound = setTimeout(() => finish(false), maxWaitMs);
      const offState = this.onStateChange(state => {
        if (this.stopping || this.deviceRemoved || state === "revoked") return finish(false);
        if (state === "connected" && (this.ws !== socket || !couldSend)) finish(true);
      });
      if (!couldSend) {
        // Waiting out a backoff or a connect: the hint is the reason to stop.
        this.checkLiveness(hint);
        return;
      }
      this.inboundWaiters.add(onFrame);
      this.send({ kind: "ping" });
      silence = setTimeout(() => {
        silence = null;
        socket = null; // the silent socket's frames prove nothing from here
        logger.warn("ws.liveness_failed", { reason: hint, window_ms: maxWaitMs / 2 });
        this.forceReconnect();
      }, maxWaitMs * PROOF_SILENCE_FRACTION);
    });
  }

  /**
   * Ping, and reconnect unless SOMETHING arrives on this socket within
   * `windowMs` — the pong, or any other frame. A result or an event is as
   * much proof of a live socket as a pong is, and it is what a busy router
   * sends while the pong waits behind it.
   */
  private probe(windowMs: number, reason: "keepalive" | LivenessHint): void {
    if (!this.canSend()) return;
    this.send({ kind: "ping" });
    const dueAt = Date.now() + windowMs;
    // A probe already due sooner stands: it started earlier, so anything this
    // one would count, it counts too. Replacing it pushed the verdict out —
    // with a window as long as the ping interval, forever.
    if (this.pongDeadline && this.probeDueAt <= dueAt) return;
    if (this.pongDeadline) clearTimeout(this.pongDeadline);
    const socket = this.ws;
    const seen = this.inbound;
    this.probeDueAt = dueAt;
    this.pongDeadline = setTimeout(() => {
      this.pongDeadline = null;
      // Replaced meanwhile: nothing to judge.
      if (this.ws !== socket) return;
      if (this.inbound > seen) return;
      logger.warn("ws.liveness_failed", {
        reason,
        window_ms: windowMs,
        pending: this.pending.size,
      });
      this.forceReconnect();
    }, windowMs);
  }

  private handlePong(): void {
    if (this.pongDeadline) {
      clearTimeout(this.pongDeadline);
      this.pongDeadline = null;
    }
  }

  // ---------------------------------------------------------------------------
  // State emit
  // ---------------------------------------------------------------------------

  private setState(next: ConnectionState): void {
    // `revoked` is terminal: the account's refusal is not undone by a
    // stop, a late close or a renewed session, so no later transition reads
    // otherwise.
    if (this.state === "revoked") return;
    if (this.state === next) return;
    this.state = next;
    for (const h of this.stateHandlers) {
      try {
        h(next);
      } catch {
        // isolate
      }
    }
  }
}

/** The topic names in a router answer's list; anything else is not a topic. */
function topicList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : [];
}
