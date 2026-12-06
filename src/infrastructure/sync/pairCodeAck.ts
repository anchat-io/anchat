/**
 * What the ack of a pair-code write settles.
 *
 * The server holds only the pair code's tag, so the code reaches
 * the account's other devices by device mail, and mail from two devices has no order.
 * The server's order is the settings topic's seq: every write of the code (a rotation,
 * or the settings update that clears it) is accepted at one, which its ack names. The
 * device takes the code (or none) as the server's at that seq, in the transaction that
 * marks the row SYNCED (`UserSettingsRepository.adoptServerPairCode`): a sibling's mail
 * or the server's later word is then judged against it, and the directory publisher
 * publishes only a code the server holds.
 *
 * An ack that names no seq throws: the row stays in flight and is sent again (the
 * server answers a repeat from its record, seq included), never marked done with the
 * code's place in the order unknown.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { UserSettingsRepository } from "@/data/repositories/UserRepositories";
import { logger } from "@/infrastructure/logger";

/** Whether a `user-settings.update` payload writes the pair code (it then writes nothing else). */
export function writesPairCode(payload: Record<string, unknown>): boolean {
  const changes = payload.changes;
  return typeof changes === "object" && changes !== null && "invite_code" in changes;
}

export async function settlePairCodeWrite(
  settings: Pick<UserSettingsRepository, "adoptServerPairCode">,
  input: {
    row: Pick<OutboxRow, "op" | "user_id" | "outbox_id">;
    payload: Record<string, unknown>;
    ack: unknown;
  },
  tx: Tx,
): Promise<void> {
  const userId = input.row.user_id;
  if (!userId) throw new Error(`pair code ack: row ${input.row.outbox_id} names no account`);
  const seq = (input.ack as { server_seq?: unknown } | null | undefined)?.server_seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) {
    throw new Error(`pair code ack: ${input.row.op} answered with no server_seq`);
  }
  let code: unknown;
  if (input.row.op === "user-settings.rotate-stealth-code") {
    code = input.payload.invite_code;
    if (typeof code !== "string" || code === "") {
      throw new Error(`pair code ack: rotation ${input.row.outbox_id} carries no code`);
    }
  } else {
    code = (input.payload.changes as { invite_code?: unknown }).invite_code ?? null;
    if (code !== null && typeof code !== "string") {
      throw new Error(`pair code ack: update ${input.row.outbox_id} carries no code`);
    }
  }
  const { outcome, heldSeq } = await settings.adoptServerPairCode(
    userId,
    code as string | null,
    seq,
    tx,
  );
  // `older`: a newer code (another device's, accepted after this one) is held here already. The
  // accepted code is the one every device shows, this device's too.
  logger.info("settings.pair_code_accepted", {
    op: input.row.op,
    seq,
    held_seq: heldSeq,
    outcome,
    cleared: code === null,
  });
}
