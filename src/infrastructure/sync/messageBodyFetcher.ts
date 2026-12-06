/**
 * THE BODIES A PUBLIC GROUP'S FEED NOTICES LEFT OWED.
 *
 * A feed notice of an archive conversation records the position of a body this
 * device lacks (`message_fetches_owed`, in the notice's transaction). This reads
 * them from the conversation's history — `messages.history` from just below
 * the lowest owed position, the server's whole page at a time — through the one
 * client of that op and its page writer (`fetchHistoryPage` →
 * `applyMessageHistoryPage` → `writeSyncedMessage`), so every rule the live
 * apply owes is kept and the page's interval is claimed as held. The owed row is
 * settled IN THE PAGE'S TRANSACTION: deleted once a page reached its end, moved
 * past what a page covered when it did not. A failure leaves the row, and the
 * next notice, connect or run takes it again — bounded by a fact: the row
 * exists until a page settles it, or the conversation is erased.
 *
 * Single-flight per conversation: a call while one runs asks it to go round
 * once more. `shouldContinue` is read before every page: a fetch that outlives
 * its infra (a logout, an account switch) stops instead of writing into a
 * database that is closing.
 *
 * A DM or a private group never comes here: its bodies are the owed queue's
 * (`drainOwedMessages`).
 */

import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  dropOwedFetches,
  settleOwedFetch,
  type FetchSettlement,
} from "@/data/repositories/MessageFetchesOwedRepository";
import { logger } from "@/infrastructure/logger";
import { fetchHistoryPage, HISTORY_PAGE_MAX } from "./messageHistory";

type Infra = ReturnType<typeof getLocalFirstInfra>;

interface Run {
  rerun: boolean;
  running: Promise<void>;
  shouldContinue: () => boolean;
}

const runs = new WeakMap<object, Map<string, Run>>();

/** Every conversation owed a fetch, each in turn; the failures said together at the end. */
export async function fetchOwedArchiveBodies(
  infra: Infra,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const failed: string[] = [];
  for (const conversationId of await infra.messageFetchesOwedRepo.conversations()) {
    if (!shouldContinue()) return;
    try {
      await fetchOwedBodiesOf(infra, conversationId, shouldContinue);
    } catch (err) {
      // One conversation's failure does not hold the others back; it is said
      // here and again, with the rest, when the pass ends.
      logger.warn("message_fetches.conversation_failed", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      failed.push(conversationId);
    }
  }
  if (failed.length > 0) {
    throw new Error(
      `owed fetches failed for ${failed.length} conversation(s): ${failed.join(", ")}`,
    );
  }
}

/** The owed fetches of one conversation, until none is left. */
export function fetchOwedBodiesOf(
  infra: Infra,
  conversationId: string,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  let ofInfra = runs.get(infra);
  if (!ofInfra) {
    ofInfra = new Map();
    runs.set(infra, ofInfra);
  }
  const inFlight = ofInfra.get(conversationId);
  if (inFlight) {
    inFlight.rerun = true;
    const before = inFlight.shouldContinue;
    inFlight.shouldContinue = () => before() && shouldContinue();
    return inFlight.running;
  }
  const run: Run = { rerun: false, running: Promise.resolve(), shouldContinue };
  const map = ofInfra;
  run.running = (async () => {
    try {
      do {
        run.rerun = false;
        await fetchUntilSettled(infra, conversationId, () => run.shouldContinue());
      } while (run.rerun && run.shouldContinue());
    } finally {
      map.delete(conversationId);
    }
  })();
  map.set(conversationId, run);
  return run.running;
}

async function fetchUntilSettled(
  infra: Infra,
  conversationId: string,
  shouldContinue: () => boolean,
): Promise<void> {
  let pages = 0;
  for (;;) {
    if (!shouldContinue()) return;
    const row = await infra.messageFetchesOwedRepo.first(conversationId);
    if (!row) break;
    let outcome: FetchSettlement | null = null;
    await fetchHistoryPage(
      infra,
      conversationId,
      { kind: "after", seq: row.from_seq - 1, limit: HISTORY_PAGE_MAX },
      async (tx, covered) => {
        // A page that does not reach the owed position settles nothing, and
        // asking again would answer the same: the server's word that the
        // position does not exist, which a notice that named it contradicts.
        // MUTATION: no check — the same page asked for forever.
        if (!covered || covered.to < row.from_seq) {
          throw new Error(
            `messages.history for ${conversationId} did not reach owed position ${row.from_seq}` +
              ` (covered ${covered ? `${covered.from}-${covered.to}` : "nothing"})`,
          );
        }
        outcome = await settleOwedFetch(tx, row, covered.to);
      },
    );
    pages++;
    if (outcome === null) {
      // The page writer did not run its transaction's settle: the conversation
      // is erased from this device, and owes nothing more.
      await infra.db.runInTransaction(tx => dropOwedFetches(tx, conversationId));
      logger.info("message_fetches.dropped_erased", { conversationId });
      return;
    }
  }
  if (pages > 0) logger.info("message_fetches.settled", { conversationId, pages });
}
