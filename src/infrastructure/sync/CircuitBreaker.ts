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
 * and lets ONE probe through (`admit`): every other call of the op keeps failing
 * fast until that probe settles. A success closes it, a trip code opens it
 * again, and an outcome that says nothing of the server (an interruption, a
 * request that never left, a throw that is no RPC answer) frees the slot and
 * leaves the circuit half-open. It let every caller through once the cooldown
 * had passed: with a function that hangs, every lane holding a row of that op
 * sent a probe at once, each for the whole round trip, every cooldown.
 *
 * The slot is given back by the caller in a `finally` (`release`); a probe that
 * outlives its own bound stops counting, said as an ERROR, so a lost settle
 * cannot shut an op for good and is seen, never hidden.
 *
 * Every caller of the op shares this, not only the outbox: an interactive call
 * made while a probe is in the air fails fast too.
 *
 * It trips ONLY on transient infra codes, never on business rejections
 * (VALIDATION_FAILED, TIER_GATE, …) — those are expected and should pass
 * through untouched.
 *
 * Pure, in-memory, per-instance. Uses `Date.now()` (real wall-clock — this runs
 * in the app, not a workflow sandbox).
 */

import { logger } from "@/infrastructure/logger";
import { INTERRUPTED } from "./suspension";

/**
 * Codes that say nothing of the op's server, either way: a call the app's suspension cut off,
 * and a request that never left or was lost with its socket (`RequestNeverSentError` carries
 * the same code). The streak and a half-open circuit are left as they were.
 */
const SAYS_NOTHING_CODES = new Set<string>([INTERRUPTED, "NOT_CONNECTED"]);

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
  /** The probe in the air while half-open, or null. */
  probe: { id: number; startedAt: number; boundMs: number } | null;
}

/**
 * What `admit` hands a call it lets through; given back with `release` in the caller's
 * `finally`. `probe` names the half-open probe this call is, or null for a call of a closed
 * circuit.
 */
export interface CircuitPass {
  readonly op: string;
  readonly probe: number | null;
}

export class CircuitBreaker {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly state = new Map<string, OpState>();
  private probes = 0;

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

  /**
   * Let a call of `op` through, or refuse it (null): refused while the circuit is open, and
   * while it is half-open with a probe in the air. A probe older than `boundMs` (the call's own
   * bound: its queue wait and its round trip) stops counting and is said as an ERROR: its
   * settle was lost, which is a bug, and the op must not stay shut for it.
   * MUTATION: no bound — one lost settle shuts the op until the app restarts.
   */
  admit(op: string, boundMs: number): CircuitPass | null {
    const s = this.state.get(op);
    if (!s || s.openUntil === 0) return { op, probe: null };
    const now = this.now();
    if (now < s.openUntil) return null;
    if (s.probe) {
      const ageMs = now - s.probe.startedAt;
      // MUTATION: every caller let through half-open — a hung op gets a probe per caller.
      if (ageMs <= s.probe.boundMs) return null;
      logger.error("rpc.circuit_probe_outlived", undefined, {
        op,
        age_ms: ageMs,
        bound_ms: s.probe.boundMs,
      });
      s.probe = null;
    }
    const id = ++this.probes;
    s.probe = { id, startedAt: now, boundMs };
    return { op, probe: id };
  }

  /** Give back what `admit` let through: the probe slot, if this call still holds it. */
  release(pass: CircuitPass): void {
    if (pass.probe === null) return;
    const s = this.state.get(pass.op);
    if (s?.probe?.id === pass.probe) s.probe = null;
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
    // A call the app's suspension cut off, or one that never left, says nothing of the op's
    // server, either way: the streak and a half-open circuit are left as they were (the probe
    // slot is given back by `release`).
    // MUTATION: read as a business code — a suspension resets the streak of real timeouts.
    // MUTATION: NOT_CONNECTED read as a business code — a lost socket closes a half-open circuit.
    if (SAYS_NOTHING_CODES.has(code)) return;
    if (!TRIP_CODES.has(code)) {
      this.state.delete(op);
      return;
    }
    const s = this.state.get(op) ?? { failures: 0, openUntil: 0, probe: null };
    s.failures += 1;
    if (s.failures >= this.threshold) {
      s.openUntil = this.now() + this.cooldownMs;
      // Open again: the probe, if this was it, is over.
      s.probe = null;
    }
    this.state.set(op, s);
  }

  /** Force-clear an op's state (e.g. an explicit user-driven retry). */
  reset(op: string): void {
    this.state.delete(op);
  }
}
