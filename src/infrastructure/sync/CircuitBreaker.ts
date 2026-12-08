/**
 * CircuitBreaker — per-op backpressure for the RPC layer.
 *
 * The rpc-router is a single-threaded TinyGo reactor: a slow `function_invoke`
 * (e.g. a cold-WASM fetch that hangs ~15s) blocks EVERY other
 * RPC on the connection (head-of-line blocking). Without backpressure, the
 * outbox retrying such an op turns into a self-DoS that starves interactive
 * reads (search-groups times out at 30s).
 *
 * The breaker is the industry-standard answer (Hystrix-style): after N
 * consecutive transient-infra failures for an op, it "opens" — calls fail fast
 * for a cooldown instead of piling onto the wedged pipe — then "half-opens"
 * (lets one probe through) and "closes" on the first success.
 *
 * It trips ONLY on transient infra codes, never on business rejections
 * (VALIDATION_FAILED, TIER_GATE, …) — those are expected and should pass
 * through untouched.
 *
 * Pure, in-memory, per-instance. Uses `Date.now()` (real wall-clock — this runs
 * in the app, not a workflow sandbox).
 */

import { INTERRUPTED } from "./suspension";

/**
 * Codes that count toward tripping the breaker: a slow/failed gateway-or-node
 * condition where retrying immediately would keep the pipe wedged. Mirrors
 * `isTransientRpcCode` minus the codes that are connection-wide (handled by the
 * transport's own reconnect) rather than per-op.
 */
const TRIP_CODES = new Set<string>([
  "INVOKE_FAILED",
  "TIMEOUT",
  "SERVER_ERROR",
  "SERVICE_UNAVAILABLE",
  "STORAGE_ERROR",
]);

interface CircuitBreakerOptions {
  /** Consecutive trip-code failures before the circuit opens. Default 3. */
  failureThreshold?: number;
  /** How long the circuit stays open (fail-fast) before half-opening. Default 30s. */
  cooldownMs?: number;
  /** Injectable clock for tests. Defaults to Date.now. */
  now?: () => number;
}

interface OpState {
  failures: number;
  openUntil: number;
}

export class CircuitBreaker {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly state = new Map<string, OpState>();

  constructor(opts: CircuitBreakerOptions = {}) {
    this.threshold = opts.failureThreshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Whether a call for `op` may proceed. False only while the circuit is OPEN
   * (cooldown not yet elapsed). Once the cooldown passes the circuit is
   * half-open: this returns true so a single probe can attempt to close it.
   */
  canPass(op: string): boolean {
    const s = this.state.get(op);
    if (!s) return true;
    return this.now() >= s.openUntil;
  }

  /** Inverse of {@link canPass} — true while failing fast. */
  isOpen(op: string): boolean {
    return !this.canPass(op);
  }

  /** Seconds until the circuit half-opens (0 if not open) — for messaging/telemetry. */
  retryAfterMs(op: string): number {
    const s = this.state.get(op);
    if (!s) return 0;
    return Math.max(0, s.openUntil - this.now());
  }

  /** A success closes the circuit and clears the failure streak. */
  recordSuccess(op: string): void {
    this.state.delete(op);
  }

  /**
   * Record an outcome failure. Trip-code failures accumulate and open the
   * circuit at the threshold; any non-trip (business) code resets the streak so
   * a normal rejection never wedges the breaker.
   */
  recordFailure(op: string, code: string): void {
    // A call the app's suspension cut off says nothing of the op's server, either way:
    // the streak and a half-open circuit are left as they were.
    // MUTATION: read as a business code — a suspension resets the streak of real timeouts.
    if (code === INTERRUPTED) return;
    if (!TRIP_CODES.has(code)) {
      this.state.delete(op);
      return;
    }
    const s = this.state.get(op) ?? { failures: 0, openUntil: 0 };
    s.failures += 1;
    if (s.failures >= this.threshold) {
      s.openUntil = this.now() + this.cooldownMs;
    }
    this.state.set(op, s);
  }

  /** Force-clear an op's state (e.g. an explicit user-driven retry). */
  reset(op: string): void {
    this.state.delete(op);
  }
}
