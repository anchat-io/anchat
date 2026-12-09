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
import { INTERRUPTED, deadlineHeldBySuspension } from "./suspension";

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
  /** Injectable timers for tests (the probe's bound). Default setTimeout / clearTimeout. */
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (t: unknown) => void };
}

interface OpState {
  failures: number;
  openUntil: number;
  /** The probe in the air while half-open, and the timer of its bound; or null. */
  probe: { id: number; timer: unknown } | null;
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
  private readonly timers: NonNullable<CircuitBreakerOptions["timers"]>;
  private readonly state = new Map<string, OpState>();
  private probes = 0;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.threshold = opts.failureThreshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.now = opts.now ?? (() => Date.now());
    this.timers = opts.timers ?? {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: t => clearTimeout(t as ReturnType<typeof setTimeout>),
    };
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
   * while it is half-open with a probe in the air. A probe that outlives `boundMs` (the call's
   * own bound: its queue wait and its round trip) stops counting and is said as an ERROR: its
   * settle was lost, which is a bug, and the op must not stay shut for it.
   */
  admit(op: string, boundMs: number): CircuitPass | null {
    const s = this.state.get(op);
    if (!s || s.openUntil === 0) return { op, probe: null };
    const now = this.now();
    if (now < s.openUntil) return null;
    // MUTATION: every caller let through half-open — a hung op gets a probe per caller.
    if (s.probe) return null;
    const id = ++this.probes;
    s.probe = { id, timer: this.armProbeBound(op, id, boundMs, now) };
    return { op, probe: id };
  }

  /**
   * The probe's bound, counted in time the app RAN. A timer, not a read of the wall clock at
   * the next admit: no timer fires while the OS holds the app suspended, and one that fires
   * `SUSPENSION_GAP_MS` or more past its due time was held back by the suspension
   * (`deadlineHeldBySuspension`, the same fact the RPC client reads for its own deadline).
   * Such a fire starts the bound again, and the probe's own call, cut off by the same
   * suspension, comes back `INTERRUPTED` and frees the slot itself. Read off the wall clock,
   * the first admit on waking found the probe "outlived", said it as an ERROR and let a
   * second probe through beside it.
   * MUTATION: no bound — one lost settle shuts the op until the app restarts.
   * MUTATION: a late fire read as outlived — every wake with a probe in the air is an ERROR.
   */
  private armProbeBound(op: string, id: number, boundMs: number, armedAt: number): unknown {
    return this.timers.set(() => {
      const s = this.state.get(op);
      if (s?.probe?.id !== id) return;
      const now = this.now();
      if (deadlineHeldBySuspension(armedAt, boundMs, now)) {
        s.probe.timer = this.armProbeBound(op, id, boundMs, now);
        return;
      }
      logger.error("rpc.circuit_probe_outlived", undefined, {
        op,
        age_ms: now - armedAt,
        bound_ms: boundMs,
      });
      s.probe = null;
    }, boundMs);
  }

  /** The probe slot freed, if `probe` still holds it. */
  private freeProbe(s: OpState | undefined, probe: number | null): void {
    if (probe === null || !s?.probe || s.probe.id !== probe) return;
    this.timers.clear(s.probe.timer);
    s.probe = null;
  }

  /** Give back what `admit` let through: the probe slot, if this call still holds it. */
  release(pass: CircuitPass): void {
    this.freeProbe(this.state.get(pass.op), pass.probe);
  }

  /** Seconds until the circuit half-opens (0 if not open) — for messaging/telemetry. */
  retryAfterMs(op: string): number {
    const s = this.state.get(op);
    if (!s) return 0;
    return Math.max(0, s.openUntil - this.now());
  }

  /** A success closes the circuit and clears the failure streak. */
  recordSuccess(op: string): void {
    const s = this.state.get(op);
    if (s?.probe) this.timers.clear(s.probe.timer);
    this.state.delete(op);
  }

  /**
   * Record an outcome failure. Trip-code failures accumulate and open the
   * circuit at the threshold; any non-trip (business) code resets the streak so
   * a normal rejection never wedges the breaker.
   */
  recordFailure(op: string, code: string, pass?: CircuitPass): void {
    // A call the app's suspension cut off, or one that never left, says nothing of the op's
    // server, either way: the streak and a half-open circuit are left as they were (the probe
    // slot is given back by `release`).
    // MUTATION: read as a business code — a suspension resets the streak of real timeouts.
    // MUTATION: NOT_CONNECTED read as a business code — a lost socket closes a half-open circuit.
    if (SAYS_NOTHING_CODES.has(code)) return;
    if (!TRIP_CODES.has(code)) {
      this.recordSuccess(op);
      return;
    }
    const s = this.state.get(op) ?? { failures: 0, openUntil: 0, probe: null };
    s.failures += 1;
    if (s.failures >= this.threshold) {
      s.openUntil = this.now() + this.cooldownMs;
      // Open again: the probe, if this call was it, is over. A call admitted before the circuit
      // opened (or one that bypasses it) frees no slot that is not its own.
      // MUTATION: freed whoever failed — the probe in the air loses its slot and a second
      //   probe goes beside it.
      this.freeProbe(s, pass?.probe ?? null);
    }
    this.state.set(op, s);
  }

  /** Force-clear an op's state (e.g. an explicit user-driven retry). */
  reset(op: string): void {
    this.recordSuccess(op);
  }
}
