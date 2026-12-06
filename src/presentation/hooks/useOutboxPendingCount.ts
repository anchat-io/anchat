/**
 * The header's waiting count: how many of this account's
 * own writes wait to reach the server (`OutboxRepository.countWaitingToSend`). Read again on
 * `outbox_changed` (a write queued) and `OUTBOX_SETTLED_TOPIC` (one settled), both said after
 * their commit.
 *
 * `null` is UNKNOWN: no infra, or the first read has not answered. The pill then draws no
 * number. It is never 0, which would say "nothing is waiting" before anything was read.
 */

import { useEffect, useState } from "react";
import { OUTBOX_SETTLED_TOPIC } from "@/data/repositories/OutboxRepository";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { coalescedRead } from "./coalescedRead";
import { useInfra } from "./useInfraReactivity";

/** At most one read in this long while events keep coming. */
export const COUNT_COALESCE_MS = 250;

/** The topics after which the count is read again. */
export const OUTBOX_COUNT_TOPICS: readonly string[] = ["outbox_changed", OUTBOX_SETTLED_TOPIC];

export function useOutboxPendingCount(): number | null {
  const infra = useInfra();
  // The answer, with the infra it was read from: an answer of another account's infra is not
  // this one's, and reads as unknown until this one answers.
  const [read, setRead] = useState<{ infra: LocalFirstInfra; count: number } | null>(null);

  useEffect(() => {
    if (!infra) return;
    let alive = true;
    // One read per COUNT_COALESCE_MS while events keep coming, and one after the last
    // (`coalescedRead`): a burst of settles is a few reads per header, not one per settle.
    const reader = coalescedRead(
      () =>
        infra.outboxRepo.countWaitingToSend().then(
          count => {
            if (alive) setRead({ infra, count });
          },
          (err: unknown) => {
            logger.error("outbox.waiting_count_failed", err);
            if (alive) setRead(null);
          },
        ),
      COUNT_COALESCE_MS,
    );
    reader.ask();
    const offs = OUTBOX_COUNT_TOPICS.map(topic => infra.emitter.on(topic, () => reader.ask()));
    return () => {
      alive = false;
      reader.stop();
      offs.forEach(off => off());
    };
  }, [infra]);

  return read && read.infra === infra ? read.count : null;
}
