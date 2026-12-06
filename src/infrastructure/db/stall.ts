/**
 * A database step that did not settle.
 *
 * Seen on the Pixel after a Metro hot reload: a native statement from the old JS
 * context never answered, the write connection's turn it held was never given
 * back, and every later transaction waited on the lane forever. The sync that
 * was waiting held its topic's `syncInFlight`, every later wake folded into
 * `syncRerun` behind it, and the feed stayed at 310 while the wires said 316
 * until the app was restarted. Nothing was ever reported, because nothing ever
 * failed — a step that never settles is neither a result nor an error.
 *
 * So a step that does not settle within a stated bound IS an error, and a named
 * one. Two facts, two names:
 *
 *   - `db.lane_stalled`: a turn on the WRITE connection's lane was held past
 *     the bound (a transaction, or one statement). The holder's caller and every
 *     caller queued behind it are failed; the lane goes on.
 *   - `db.read_stalled`: a read on the separate READ connection did not answer
 *     within the bound. It holds no lane, so nobody queues behind it, but the
 *     caller (and every caller that joined the same in-flight read) waits.
 *   - `db.open_stalled`: a step of taking over a connection at open —
 *     asking it whether a transaction is open, rolling one back, marking it —
 *     did not answer. A connection a reload handed to a new JS context is the
 *     one place a native call can be unanswered before the lane even exists, and
 *     a bootstrap that waits on it would wait for ever, unnamed.
 */

/**
 * The longest a turn on the write connection may be held, and the longest a read
 * on the read connection may take: ONE constant for both.
 *
 * Why this number, from facts and not a guess:
 *   - `busy_timeout` is 5 s (`WRITE_CONNECTION_PRAGMAS` and the read handle's
 *     pragma): the longest SQLite itself will wait for another connection's
 *     lock before it answers SQLITE_BUSY. A statement still unanswered after six
 *     times that is not waiting for a lock — it is not coming back.
 *   - 30 s is the RPC default deadline (`WsRpcClient` `defaultTimeoutMs`): the
 *     longest any request a transaction was opened to apply is allowed to take,
 *     so the lane never outlasts the request that fed it.
 *   - A turn is one transaction or one statement. The largest transaction this
 *     app opens is a sync page (at most `DELTA_PAGE_LIMIT` events) or a
 *     migration (at most 99 statements); neither is expected to take seconds. A
 *     turn that does is a defect to be NAMED here, not hidden by a longer bound.
 *
 * It is counted in time the JS context RAN, not wall-clock time: see
 * `STALL_TICK_MS`.
 */
export const LANE_TURN_BOUND_MS = 30_000;

/** What a caller asked the database for — the "statement kind" a stall report names. */
export type StatementKind =
  | "transaction"
  | "execute"
  | "get_fresh"
  | "get_all_fresh"
  | "get"
  | "get_all"
  | "checkpoint"
  | "exec_ddl"
  | "open_claim";

/** One caller a stall report names. */
export interface StalledCaller {
  statement: StatementKind;
  /** The head of its SQL, or null for a transaction (it has no single statement). */
  sql: string | null;
  /** The first frames of the caller's stack that are not LocalDb's own. */
  from: string[] | null;
}

type StallCode = "db.lane_stalled" | "db.read_stalled" | "db.open_stalled";

/**
 * Which side of the stall this error is on:
 *   - `holder`: the caller whose turn did not settle (abandoned by the lane);
 *   - `waiter`: a caller queued behind it, failed so that it does not wait on a
 *     turn that is not ending;
 *   - `read`: a read that did not answer;
 *   - `open`: a step of taking over a connection at open that did not answer.
 */
type StallRole = "holder" | "waiter" | "read" | "open";

interface StallDetails {
  code: StallCode;
  role: StallRole;
  /** This caller's own statement kind. */
  statement: StatementKind;
  sql: string | null;
  /** The kind of the turn that was held (equal to `statement` for the holder). */
  heldBy: StatementKind;
  /** How many callers were queued behind the held turn when it was declared stalled. */
  waiters: number;
  /** The held turn was a transaction — so a waiter was waiting on an OPEN transaction. */
  heldTransactionOpen: boolean;
  boundMs: number;
  /** The callers that waited, for the holder's message and log. */
  waitedCallers: StalledCaller[];
}

function describe(c: { statement: StatementKind; sql: string | null }): string {
  return c.sql === null ? c.statement : `${c.statement} "${c.sql}"`;
}

export class LocalDbStalledError extends Error {
  readonly code: StallCode;
  readonly role: StallRole;
  readonly statement: StatementKind;
  readonly sql: string | null;
  readonly heldBy: StatementKind;
  readonly waiters: number;
  readonly heldTransactionOpen: boolean;
  readonly boundMs: number;
  readonly waitedCallers: StalledCaller[];

  constructor(d: StallDetails) {
    super(LocalDbStalledError.messageOf(d));
    this.name = "LocalDbStalledError";
    this.code = d.code;
    this.role = d.role;
    this.statement = d.statement;
    this.sql = d.sql;
    this.heldBy = d.heldBy;
    this.waiters = d.waiters;
    this.heldTransactionOpen = d.heldTransactionOpen;
    this.boundMs = d.boundMs;
    this.waitedCallers = d.waitedCallers;
  }

  private static messageOf(d: StallDetails): string {
    const own = describe(d);
    if (d.role === "open") {
      return `[LocalDb] db.open_stalled: ${own} did not answer within ${d.boundMs}ms of running time while taking over the connection`;
    }
    if (d.role === "read") {
      return `[LocalDb] db.read_stalled: ${own} did not answer within ${d.boundMs}ms of running time on the read connection`;
    }
    if (d.role === "holder") {
      const queued =
        d.waiters === 0
          ? "no caller was waiting behind it"
          : `${d.waiters} caller(s) were waiting behind it: ${d.waitedCallers
              .map(describe)
              .join("; ")}`;
      return (
        `[LocalDb] db.lane_stalled: a ${own} held the write connection for ${d.boundMs}ms of running time ` +
        `without settling and was abandoned; ${queued}`
      );
    }
    return (
      `[LocalDb] db.lane_stalled: ${own} gave up waiting for the write connection — ` +
      `a ${d.heldBy} had held it for ${d.boundMs}ms of running time` +
      (d.heldTransactionOpen
        ? ` and this caller waited on that OPEN transaction (a statement issued from inside a ` +
          `transaction callback waits on its own transaction: use tx.*)`
        : ``)
    );
  }
}

/** Whether an error is a database step that did not settle. */
export function isDbStall(err: unknown): err is LocalDbStalledError {
  return err instanceof LocalDbStalledError;
}

/**
 * How often a stall watchdog looks at the clock while it is armed.
 *
 * The bound is counted in time this JS context RAN, not wall-clock time.
 * iOS suspends the app a few seconds after it goes to the background (the outbox
 * drain hands its background time back as soon as it is done), and React Native's
 * timers are wall-clock dates: a watchdog armed just before the suspension fires
 * the moment the app resumes, and the read it guards answers a millisecond later.
 * Seen on an iPhone: the conversation list and the people list were
 * declared `db.read_stalled` at the resume and settled 91 s after they were issued,
 * one millisecond apart — 91 s of a phone in a pocket, not of a database.
 *
 * So the watchdog ticks: each tick that arrives on time counts as running time.
 * A tick that arrives more than one tick late proves the context did not run for
 * the lateness (suspended, or the JS thread frozen): nothing the context waits on
 * could have been answered TO it then, so that span is not counted against the
 * statement. It is counted apart (`paused_ms`), because "the database was slow"
 * and "the app was not running" are two facts.
 */
export const STALL_TICK_MS = 1_000;

/** What a watchdog measured, for the stall report. All three in milliseconds. */
export interface StallClock {
  /** Time the context ran while the step was in flight: what the bound is held to. */
  running_ms: number;
  /** Time the context was proven not to be running (late ticks), not counted. */
  paused_ms: number;
  /** Wall-clock time since the watchdog was armed. */
  wall_ms: number;
}

export interface StallWatch {
  /** Stop the watchdog; a no-op once it fired or was disarmed. */
  disarm(): void;
}

/**
 * Arm a watchdog that calls `onStall` once `boundMs` of RUNNING time has passed
 * (see `STALL_TICK_MS`). One timer at a time, never more than a tick long, so a
 * step that settles in milliseconds costs one `setTimeout` and one `clearTimeout`,
 * as a plain timer did.
 */
export function armStallWatch(boundMs: number, onStall: (clock: StallClock) => void): StallWatch {
  const armedAt = Date.now();
  let lastSeen = armedAt;
  let running = 0;
  let paused = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = () => {
    const delay = Math.min(STALL_TICK_MS, boundMs - running);
    timer = setTimeout(() => tick(delay), delay);
  };
  const tick = (delay: number) => {
    timer = null;
    const now = Date.now();
    const elapsed = now - lastSeen;
    lastSeen = now;
    const late = elapsed - delay;
    if (late > STALL_TICK_MS) {
      running += delay;
      paused += late;
    } else {
      // On time: the elapsed span ran. Never less than the delay asked for, so a
      // clock that did not move (it cannot on a device) still ends the bound.
      running += Math.max(elapsed, delay);
    }
    if (running >= boundMs) {
      onStall({ running_ms: running, paused_ms: paused, wall_ms: now - armedAt });
      return;
    }
    schedule();
  };

  schedule();
  return {
    disarm() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
