/**
 * What the last ring pushes on this phone came to, as the native ring handler traced them
 * (`RingTrace`, iOS and Android): read at the app's start and at each foreground, logged once as
 * `push.ring_outcomes`, and the native trace emptied. A ring that did not ring (stale, not
 * opened, for an account that is not the active one) is otherwise indistinguishable here from a
 * push that never came.
 *
 * Only names go out: a line whose outcome or reason is not a plain name is logged as `unknown`,
 * so nothing the native side wrote by mistake (an id, a tag) reaches the log.
 */

import { takeRingOutcomes } from "anchat-notify";
import { logger } from "@/infrastructure/logger";

/** A name as the ring handler writes it: lower case, dots and underscores. */
const NAME = /^[a-z][a-z_.]{0,63}$/;

interface Line {
  at_s: number | null;
  outcome: string;
  reason?: string;
}

function clean(raw: unknown): Line {
  const o = (raw ?? {}) as { at_s?: unknown; outcome?: unknown; reason?: unknown };
  const line: Line = {
    at_s: typeof o.at_s === "number" && Number.isFinite(o.at_s) ? Math.floor(o.at_s) : null,
    outcome: typeof o.outcome === "string" && NAME.test(o.outcome) ? o.outcome : "unknown",
  };
  if (o.reason !== undefined) {
    line.reason = typeof o.reason === "string" && NAME.test(o.reason) ? o.reason : "unknown";
  }
  return line;
}

/**
 * Takes the native trace and logs it, all lines in one entry. The take empties the trace (under
 * the native side's lock): a start and a foreground asking together log each line once. Never
 * throws.
 */
export async function logRingOutcomes(): Promise<void> {
  try {
    const lines = await takeRingOutcomes();
    if (!Array.isArray(lines) || lines.length === 0) return;
    logger.info("push.ring_outcomes", { lines: lines.map(clean) });
  } catch (err) {
    logger.warn("push.ring_outcomes_unread", {
      error: err instanceof Error ? err.name : "unknown",
    });
  }
}
