/**
 * useStorageClearQueued — whether a "Free up space" of this account is still on
 * its way from this phone (in the outbox, not yet acknowledged by the server),
 * and whether the last one did not go through (refused, or parked after its
 * attempts ran out).
 *
 * Between the tap and the acknowledgement the server has marked nothing, so
 * `storage.usage` cannot say anything is being released; this is the other half
 * of what the card says (storageUsage.ts `storageCardState`). Read from the local
 * outbox, so it survives a restart, and re-read on the three things that move it:
 * the row is enqueued (`outbox_changed`), acknowledged (`storage_changed`, the
 * flusher's emit for this op), or refused for good (`outbox_op_failed`).
 */

import { useEffect, useState } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { STORAGE_CLEAR_OP } from "@/core/use-cases/attachments";

export interface StorageClearState {
  /** A "Free up space" is in the outbox, not yet acknowledged. */
  queued: boolean;
  /** The last one did not go through: the card says so until another is on its way. */
  failed: boolean;
}

export function useStorageClearQueued(userId?: string): StorageClearState {
  const infra = useInfra();
  const [queued, setQueued] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!infra || !userId) {
      setQueued(false);
      setFailed(false);
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const now = await infra.outboxRepo.hasUnsettledOp(STORAGE_CLEAR_OP, userId);
        if (cancelled) return;
        setQueued(now);
        // A new request on its way replaces the refusal of the last.
        if (now) setFailed(false);
      } catch (err) {
        // Said, and the last answer kept: a failed read is not "nothing queued".
        logger.warn("storage.clear_queued_read_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void read();
    const offs = ["outbox_changed", "storage_changed"].map(topic =>
      infra.emitter.on(topic, () => void read()),
    );
    offs.push(
      infra.emitter.on("outbox_op_failed", payload => {
        // Refused, or parked after its attempts ran out (sent again at the next
        // start): either way it did not go through now, and is said.
        const p = payload as { op?: string };
        if (p.op === STORAGE_CLEAR_OP && !cancelled) setFailed(true);
        void read();
      }),
    );
    return () => {
      cancelled = true;
      offs.forEach(off => off());
    };
  }, [infra, userId]);

  return { queued, failed };
}
