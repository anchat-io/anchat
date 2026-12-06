/**
 * What the infra does when this device's own roster says it can no longer act
 * (CompositionRoot `quiesceIfRemoved`).
 *
 * Two different things, on two different clocks:
 *   - the QUIESCE (membership off, sync, outbox and ntfy stopped) happens once
 *     per session, for whichever stop is read first;
 *   - the CONNECTION is ended for a REMOVED device, whenever that is read —
 *     including after an earlier read of `lapsed` or `displaced` already spent
 *     the quiesce. A device first read as lapsed and later read as removed has
 *     been refused by its account, and its socket must stop retrying then.
 */

import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import {
  QUIESCE_BUDGET_MS,
  quiesceStack,
  type SettleOutcome,
} from "@/infrastructure/infraLifetime";

interface QuiesceOnStopDeps {
  /** The signed-in account's user id, or null. */
  userId: () => string | null;
  /** The device's own roster verdict, read fresh. */
  stop: (userId: string) => Promise<ThisDeviceStop | null>;
  /** End the connection for good: this device was removed. Idempotent. */
  endConnection: () => void;
  /** Stop everything that would still run, and say which stop it was. */
  quiesce: (stop: ThisDeviceStop, userId: string) => Promise<void>;
}

export function makeQuiesceOnStop(deps: QuiesceOnStopDeps): () => Promise<void> {
  let quiesced = false;
  return async () => {
    const userId = deps.userId();
    if (!userId) return;
    const stop = await deps.stop(userId);
    if (!stop) return;
    if (stop.kind === "removed") deps.endConnection();
    if (quiesced) return;
    quiesced = true;
    await deps.quiesce(stop, userId);
  };
}

interface StoppedDeviceQuiesceParts {
  /** Synchronous, first: membership off, the sync engine told. */
  begin: () => void;
  /** The stops to run — started together, waited for under ONE budget. */
  stops: Record<string, () => Promise<unknown>>;
  /**
   * The line that says the device is quiet, after the stops settled or the
   * budget ran out. It is told which: every stop settled, or these outlived the
   * budget / failed — two facts that must not read as one line.
   */
  said: (stop: ThisDeviceStop, userId: string, outcome: SettleOutcome) => void;
}

/**
 * The quiesce of a device its account stopped, bounded.
 *
 * The stops run together under the budget a teardown has (`QUIESCE_BUDGET_MS`), as a BACKSTOP: a stop still running at the budget is NAMED
 * (`infra.teardown_outlived`, with the budget) and left behind, a stop that
 * fails is named and does not stop the others, and the line saying the device
 * is quiet is said once they settled or the budget ran out, carrying which of
 * the two happened. The stops handed in must already be loaded: a stop that has
 * to fetch code when it runs is how this device once stalled (CompositionRoot).
 */
export function stoppedDeviceQuiesce(
  parts: StoppedDeviceQuiesceParts,
  budgetMs: number = QUIESCE_BUDGET_MS,
): QuiesceOnStopDeps["quiesce"] {
  return async (stop, userId) => {
    const outcome = await quiesceStack(
      { begin: parts.begin, start: parts.stops, wait: {}, undo: {} },
      budgetMs,
    );
    parts.said(stop, userId, outcome);
  };
}
