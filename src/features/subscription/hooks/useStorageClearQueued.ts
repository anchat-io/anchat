/**
 * useStorageClearQueued — whether a "Free up space" of this account is still on
 * its way from this phone: in the outbox, not yet acknowledged by the server.
 *
 * Between the tap and the acknowledgement the server has marked nothing, so
 * `storage.usage` cannot say anything is being released; this is the other half
 * of "freeing up space" (storageUsage.ts `freeingUpSpace`). Read from the local
 * outbox, so it survives a restart, and re-read on the three things that move it:
 * the row is enqueued (`outbox_changed`), acknowledged (`storage_changed`, the
 * flusher's emit for this op), or refused for good (`outbox_op_failed`).
 */

import { useEffect, useState } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { STORAGE_CLEAR_OP } from "@/core/use-cases/attachments";

export function useStorageClearQueued(userId?: string): boolean {
  const infra = useInfra();
  const [queued, setQueued] = useState(false);

  useEffect(() => {
    if (!infra || !userId) {
      setQueued(false);
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const now = await infra.outboxRepo.hasUnsettledOp(STORAGE_CLEAR_OP, userId);
        if (!cancelled) setQueued(now);
      } catch (err) {
        // Said, and the last answer kept: a failed read is not "nothing queued".
        logger.warn("storage.clear_queued_read_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void read();
    const offs = ["outbox_changed", "storage_changed", "outbox_op_failed"].map(topic =>
      infra.emitter.on(topic, () => void read()),
    );
    return () => {
      cancelled = true;
      offs.forEach(off => off());
    };
  }, [infra, userId]);

  return queued;
}
