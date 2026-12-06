/**
 * What a `prekeys.publish` ack settles: the server's own
 * moment of acceptance, recorded on the pair's mark, and every older pair of
 * this device retired from it. Run inside the transaction that marks the
 * outbox row SYNCED, so a failure leaves the row to be sent again — the server
 * answers a repeat with the original moment — and nothing is half-recorded.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type {
  AcceptOutcome,
  SignedPrekeyMarkRepository,
} from "@/data/repositories/SignedPrekeyMarkRepository";
import { logger } from "@/infrastructure/logger";

interface PrekeysPublishedInput {
  row: Pick<OutboxRow, "outbox_id" | "user_id">;
  payload: Record<string, unknown>;
  ack: unknown;
}

/**
 * Null when the publish carried no signed prekey (a one-time-prekey top-up
 * settles nothing here). Throws on an ack that should have carried the
 * acceptance moment and did not — the row then stays in flight and is sent
 * again, loudly, rather than being marked done with the grace unstarted.
 */
export async function settlePrekeysPublished(
  marks: Pick<SignedPrekeyMarkRepository, "accept">,
  input: PrekeysPublishedInput,
  tx: Tx,
): Promise<AcceptOutcome | null> {
  const spk = input.payload.signed_prekey as { spk_id?: unknown } | undefined;
  if (!spk) return null;
  const spkId = spk.spk_id;
  const deviceId = input.payload.device_id;
  const acceptedAt = (input.ack as { spk_accepted_at?: unknown } | null)?.spk_accepted_at;
  const userId = input.row.user_id;
  if (
    typeof spkId !== "string" ||
    typeof deviceId !== "string" ||
    typeof acceptedAt !== "string" ||
    acceptedAt === "" ||
    !userId
  ) {
    throw new Error(
      `prekeys.publish ack for outbox row ${input.row.outbox_id} does not say when the server accepted the signed prekey`,
    );
  }
  const outcome = await marks.accept(userId, deviceId, spkId, acceptedAt, tx);
  if (outcome.kind === "unknown") {
    // Discarded or purged meanwhile: nothing here to settle. Said, never silent.
    logger.warn("spk.ack_for_unknown_pair", { spkId });
  }
  return outcome;
}
