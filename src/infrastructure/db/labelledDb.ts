/**
 * A database handle whose transactions carry `origin` when their caller named none: what makes a
 * start-up writer's turns on the write connection readable by name (`db.lane_burst`,
 * `db.lane_summary`, `db.tx_held`) instead of "unlabelled". Everything else is forwarded as it
 * is; a transaction that names its own origin keeps it.
 *
 * Every label given here is in `BACKGROUND_ORIGINS` (LocalDb): no person waits on these writers,
 * and a label is the second argument of every change handler, so a new one must never equal the
 * mailbox's or the sync's (`local-db-write-lane.test.ts` holds both).
 */
import type { Tx, TxOptions } from "./types";

/** The writers labelled at a start. */
export type StartupWriterOrigin =
  "records" | "doors" | "profiles" | "glog" | "retries" | "prekeys" | "tokens";

export const STARTUP_WRITER_ORIGINS: readonly StartupWriterOrigin[] = [
  "records",
  "doors",
  "profiles",
  "glog",
  "retries",
  "prekeys",
  "tokens",
];

interface Transacts {
  runInTransaction<R>(fn: (tx: Tx) => Promise<R>, opts?: TxOptions): Promise<R>;
}

export function labelledDb<T extends Transacts>(db: T, origin: StartupWriterOrigin): T {
  const runInTransaction = <R>(fn: (tx: Tx) => Promise<R>, opts?: TxOptions): Promise<R> =>
    db.runInTransaction(fn, { ...opts, origin: opts?.origin ?? origin });
  // Each method bound once, while it is the same function: a read of the handle's methods
  // allocates nothing.
  const bound = new Map<PropertyKey, { of: unknown; fn: unknown }>();
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "runInTransaction") return runInTransaction;
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const held = bound.get(prop);
      // MUTATION: bound on every access — every statement through the handle allocates a closure.
      if (held && held.of === value) return held.fn;
      const fn: unknown = value.bind(target);
      bound.set(prop, { of: value, fn });
      return fn;
    },
  });
}

/**
 * Development builds only: `db` with its turns on the write connection counted into `into` (its
 * fresh reads and its transactions), everything else forwarded as it is. What a background writer's
 * pass asked of the connection is then said by count in its own log line.
 */
export function countingTurns<T extends Transacts>(
  db: T,
  into: { fresh: number; transactions: number },
): T {
  return new Proxy(db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "runInTransaction") {
        return (...args: unknown[]) => {
          into.transactions++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      if (prop === "getFresh" || prop === "getAllFresh") {
        return (...args: unknown[]) => {
          into.fresh++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}
