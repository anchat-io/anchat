/**
 * ResilientRpcClient — a thin decorator over the real RpcClient (Ws/Http) that
 * applies a per-op {@link CircuitBreaker}. This is the single place that gives
 * BOTH the outbox (background writes) and interactive reads backpressure against
 * a degraded gateway:
 *
 * - When an op has tripped the breaker, `invoke` fails fast with a *retryable*
 *   SERVICE_UNAVAILABLE instead of piling onto the single-threaded rpc-router
 *   reactor (which a cold-WASM invoke can wedge for ~15s).
 *   • Outbox: gets a retryable error → schedules a backed-off retry, so it stops
 *     hammering and frees the pipe for interactive reads.
 *   • Interactive: gets an immediate error → the screen shows "couldn't load,
 *     retry" instead of spinning to the 30s timeout.
 *
 * Everything else (subscribe, connection state, lifecycle) delegates untouched.
 *
 * Business rejections never trip the breaker (see CircuitBreaker.recordFailure),
 * so VALIDATION_FAILED / TIER_GATE / etc. pass straight through.
 */

import { CircuitBreaker, type CircuitPass } from "./CircuitBreaker";
import {
  CircuitOpenError,
  RPC_QUEUE_WAIT_MS,
  RPC_ROUND_TRIP_MS,
  RequestNeverSentError,
  RpcError,
  type ConnectionState,
  type InvokeOptions,
  type LivenessHint,
  type RpcClient,
  type WireEvent,
} from "./types";

export class ResilientRpcClient implements RpcClient {
  private sentCalls = 0;

  constructor(
    private readonly inner: RpcClient,
    private readonly breaker: CircuitBreaker = new CircuitBreaker(),
  ) {}

  /**
   * Calls that were SENT from this device, settled any way but "never sent"
   * (answered, refused, timed out, lost with their socket), since the process
   * started. The outbox reads it around a row's attempt. Global: any
   * call settling meanwhile counts, which can spend an attempt that was free
   * and never the reverse.
   */
  sentCallCount(): number {
    return this.sentCalls;
  }

  async invoke<TIn = Record<string, unknown>, TOut = Record<string, unknown>>(
    op: string,
    payload: TIn,
    opts: InvokeOptions = {},
  ): Promise<TOut> {
    let pass: CircuitPass | null = null;
    if (!opts.bypassCircuit) {
      // Bounded by the call's own bound: the wait for a socket, then the round trip.
      pass = this.breaker.admit(op, RPC_QUEUE_WAIT_MS + (opts.timeoutMs ?? RPC_ROUND_TRIP_MS));
      if (pass === null) {
        const secs = Math.ceil(this.breaker.retryAfterMs(op) / 1000);
        // The outbox DEFERS this without consuming an attempt (`spentNothing`),
        // so a long cold spell can't exhaust maxAttempts and drop the write.
        throw new CircuitOpenError(
          secs > 0
            ? `circuit open for '${op}' — cooling down (~${secs}s) after repeated transient failures`
            : `circuit half-open for '${op}' — one probe is in the air`,
        );
      }
    }
    let neverSent = false;
    try {
      const result = await this.inner.invoke<TIn, TOut>(op, payload, opts);
      this.breaker.recordSuccess(op);
      return result;
    } catch (err) {
      neverSent = err instanceof RequestNeverSentError;
      // A throw that is no RPC answer records nothing: the slot is freed below and the state
      // left as it was.
      if (err instanceof RpcError) this.breaker.recordFailure(op, err.code, pass ?? undefined);
      throw err;
    } finally {
      if (pass) this.breaker.release(pass);
      if (!neverSent) this.sentCalls++;
    }
  }

  // NOTE: no client-initiated forceReconnect on RPC timeouts. The WsRpcClient's
  // own ping/pong heartbeat reconnects genuinely dead sockets; a timeout-driven
  // reconnect here just churns when the cause is server-wide degradation (cold
  // WASM / flaky gateway DNS), where reconnecting can't help and only re-cools
  // the reactor. The circuit breaker provides the backpressure instead.

  /** Force-clear an op's breaker — for an explicit user retry. */
  resetCircuit(op: string): void {
    this.breaker.reset(op);
  }

  subscribe(topic: string, handler: (event: WireEvent) => void): () => void {
    return this.inner.subscribe(topic, handler);
  }

  getConnectionState(): ConnectionState {
    return this.inner.getConnectionState();
  }

  onSubscriptionRefused(handler: (topics: string[]) => void): () => void {
    return this.inner.onSubscriptionRefused?.(handler) ?? (() => {});
  }

  onSubscriptionHeld(handler: (code: string) => void): () => void {
    return this.inner.onSubscriptionHeld?.(handler) ?? (() => {});
  }

  retakeHeldSubscriptions(): void {
    this.inner.retakeHeldSubscriptions?.();
  }

  onStateChange(handler: (state: ConnectionState) => void): () => void {
    return this.inner.onStateChange(handler);
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  stop(): Promise<void> {
    return this.inner.stop();
  }

  forceReconnect(): void {
    this.inner.forceReconnect?.();
  }

  checkLiveness(hint: LivenessHint): void {
    this.inner.checkLiveness?.(hint);
  }

  proveAlive(hint: LivenessHint, maxWaitMs: number): Promise<boolean> {
    return this.inner.proveAlive(hint, maxWaitMs);
  }

  markDeviceRemoved(): void {
    this.inner.markDeviceRemoved();
  }
}
