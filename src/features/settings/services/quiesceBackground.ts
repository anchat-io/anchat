/**
 * End the stack's background work before an erase closes its database.
 *
 * `infra.quiesce()` never rejects by construction, but the erase paths do not
 * lean on that: this is the one place they call it, in a `try` of its own, so
 * that the wipe after it is not in the same one. A quiesce that failed (or was
 * broken by a later change) is reported — in development builds only, like
 * every line of an erase — and the wipe still runs: an erase that
 * stops half-way strands more than one that goes on.
 */

import { teardownLog } from "@/infrastructure/logger/teardownLog";
import {
  QUIESCE_BUDGET_MS,
  settleWithin,
  type SettleOutcome,
} from "@/infrastructure/infraLifetime";

export async function quiesceBackground(
  infra: { quiesce: () => Promise<void> },
  event: string,
): Promise<void> {
  try {
    await infra.quiesce();
  } catch (err) {
    teardownLog.warn(event, { err: err instanceof Error ? err.message : String(err) });
  }
}

/** The three writers an erase stops before it touches the database. */
interface StoppableWriters {
  rpc: { stop: () => Promise<unknown> };
  outboxFlusher: { stop: () => Promise<unknown> };
  syncEngine: { stop: () => Promise<unknown> };
}

/**
 * Stop the rpc, the outbox flusher and the sync engine ahead of the wipe, and
 * wait for them under ONE budget (the same one `closeStack` and
 * `quiesceStack` give their stops).
 *
 * The flusher's stop awaits the flush still running and the engine's awaits the
 * apply work still running; either can sit on a stalled native or file call
 * for good, and a logout that waits for it never ends. A stop still running at
 * the budget is NAMED (`infra.teardown_outlived`) and left behind, a stop that
 * rejects is named by `settleWithin` too (`infra.teardown_step_failed`); the
 * wipe goes on either way. Every stop has already flipped its own "stopped" flag
 * by the time it first awaits, so what is left behind cannot start new work.
 *
 * The rpc is started FIRST and its stop runs to its first await before the next
 * is begun: it rejects every pending request at once, which is what lets the
 * other two drain in milliseconds instead of waiting out a slow gateway.
 */
export function stopWriters(infra: StoppableWriters): Promise<SettleOutcome> {
  return settleWithin(QUIESCE_BUDGET_MS, {
    rpc: (async () => infra.rpc.stop())(),
    "outbox flusher": (async () => infra.outboxFlusher.stop())(),
    "sync engine": (async () => infra.syncEngine.stop())(),
  });
}
