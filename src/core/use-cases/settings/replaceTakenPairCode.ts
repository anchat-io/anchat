/**
 * A pair code the server refused because another account holds its tag
 * (`CONFLICT`, `details.reason = invite_code_taken`).
 *
 * The device drew the code, so the device draws ANOTHER: a new code in a new row, in
 * one transaction. Bounded (`PAIR_CODE_MAX_ATTEMPTS`, the legacy generator's five):
 * past it nothing more is drawn and the user is told; the code shown stays the one the
 * server holds, which a refused draw never replaced.
 *
 * Two facts, two answers: the refused code is replaced ONLY while no newer rotation of
 * this device is queued. A user who rotated again meanwhile has a newer row of their
 * own; this one is stale and replaces nothing. Past the bound the code the server
 * holds stays shown (the settings row is the server's code).
 */
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { LocalDb } from "@/infrastructure/db";
import { generateUUID } from "@/shared/uuid";
import { PAIR_CODE_MAX_ATTEMPTS, queuePairCode } from "./index";

export const PAIR_CODE_TAKEN_REASON = "invite_code_taken";
export const PAIR_CODE_ROTATE_OP = "user-settings.rotate-stealth-code";

export type ReplaceTakenPairCode =
  | { kind: "replaced"; attempt: number }
  | { kind: "gave-up"; attempts: number }
  | { kind: "superseded" }
  | { kind: "not-a-rotation" };

export async function replaceTakenPairCode(
  outboxId: string,
  deps: {
    db: Pick<LocalDb, "runInTransaction">;
    outbox: Pick<
      OutboxRepository,
      "findById" | "enqueue" | "replacePendingPairCodeDraw" | "newestUnsettledOfOp"
    >;
  },
): Promise<ReplaceTakenPairCode> {
  const row = await deps.outbox.findById(outboxId);
  if (!row || row.op !== PAIR_CODE_ROTATE_OP || !row.user_id) return { kind: "not-a-rotation" };
  const payload = JSON.parse(row.payload) as {
    invite_code?: unknown;
    pair_code_attempt?: unknown;
  };
  const refused = typeof payload.invite_code === "string" ? payload.invite_code : null;
  const attempt = typeof payload.pair_code_attempt === "number" ? payload.pair_code_attempt : 1;
  if (refused === null) throw new Error(`rotate-stealth-code row ${outboxId} carries no pair code`);
  const userId = row.user_id;

  return deps.db.runInTransaction(async tx => {
    // A newer rotation of this device is queued (a tap since): it is the one that will land, and
    // this refusal replaces nothing. The settings row holds the server's code, never a draw
    //so the outbox is where "newer" is read.
    // MUTATION (read the settings row again): every refusal reads as superseded, and a taken
    // code is never drawn again.
    const newer = await deps.outbox.newestUnsettledOfOp(PAIR_CODE_ROTATE_OP, userId, tx);
    if (newer && newer.outbox_id !== outboxId) return { kind: "superseded" } as const;
    // Past the bound: nothing is drawn again, and the code the server holds stays the one shown.
    // MUTATION (clear the settings row as before): every device shows the active code, this one none.
    if (attempt >= PAIR_CODE_MAX_ATTEMPTS) return { kind: "gave-up", attempts: attempt } as const;
    const drawn = await queuePairCode(
      {
        userId,
        ts: new Date().toISOString(),
        idempotencyKey: `${userId}:rotate-stealth:${generateUUID()}`,
        attempt: attempt + 1,
      },
      deps,
      tx,
    );
    if (drawn.kind === "in-flight") return { kind: "superseded" } as const;
    return { kind: "replaced", attempt: attempt + 1 } as const;
  });
}
