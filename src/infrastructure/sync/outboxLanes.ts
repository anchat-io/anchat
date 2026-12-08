/**
 * Which lane an outbox row runs in.
 *
 * A lane is the unit of order the flusher keeps by running ONE thing at a time: its rows go
 * in the selector's order, one after another, and nothing of a lane is in the air while
 * another of its rows is. Lanes do not wait for each other: a call that hangs in one holds that
 * lane alone (`OutboxFlusher`, the scan and its running set).
 *
 *   - A row written into a conversation runs in that conversation's lane.
 *   - The account's deliveries with no conversation (a DM request, an accept, a door hand-over)
 *     are one lane: they are started, never awaited.
 *   - An account op that depends on nothing ahead of it but through its order key and its parent
 *     link (`STANDALONE_ACCOUNT_OPS`) is a lane of its own, one per op.
 *   - Every other account op stays in the one serial account lane, as written: a door flag names
 *     a door that a record put creates, a roster link stands under the prekeys and records, and
 *     no key or parent says so.
 *
 * The selector leaves the rows of the running lanes out of its batch (`LANE_SQL`), or the rows
 * of one hung lane would fill every batch and hide the others. `laneOf` and `LANE_SQL` are one
 * rule written twice, held equal by `tests/specs/outbox-lanes-independent.test.ts`.
 */
import { DELIVERY_OPS, isDeliveryOp } from "@/infrastructure/delivery/interfaces";

/** The account's serial lane: every account op the table below does not name. */
export const ACCOUNT_LANE = "GLOBAL";

/** The account's deliveries with no conversation: started, never awaited. */
export const DELIVERY_LANE = "GLOBAL_DELIVERY";

/**
 * Account ops that run in a lane of their own, and why each needs nothing ahead of it but its
 * order key and its parent link. Judged at an unsettled parent as the delivery lane is: passed
 * over, never a wall.
 */
export const STANDALONE_ACCOUNT_OPS: Readonly<Record<string, string>> = {
  "device-mail.send":
    "profile mail and session confirms: ordered by key per recipient device and by parent; sealing reads the network, and a refused one must not stand in front of the prekeys and the records",
  "group-card.publish":
    "one group's card: its own read, decide and compare-and-set, reconciled from landed facts",
  "nft.reconcile": "reads the chain when it runs; declared order-free (outboxOrder UNORDERED)",
  "report.create": "uploads its file before its call; declared order-free (outboxOrder UNORDERED)",
  "storage.clear-attachments": "one act; declared order-free (outboxOrder UNORDERED)",
};

/**
 * Account ops (queued with no conversation) that stay in the serial account lane. Said, not
 * left to the default: `tests/specs/outbox-account-side-lanes.test.ts` fails on an op queued in
 * `src/` that is in neither list, nor a delivery op, nor one written into a conversation, so a
 * new account op is placed on purpose.
 */
export const SERIAL_ACCOUNT_OPS: readonly string[] = [
  "account-record.put",
  "account-record.delete",
  "account.vanish",
  "archivekey.link",
  "attachment.release",
  "attachment.upload",
  "attachment.upload-meta",
  "avatar.upload",
  "device.approve",
  "device.deny",
  "device.rename",
  "device.revoke",
  "directory.publish",
  "door.presence-flags",
  "door.revoke",
  "door.ring-flags",
  "keyring.publish",
  "mailbox.rings-off",
  "prekeys.publish",
  "profile.publish",
  "recovery.cancel",
  "recovery.unlock-ack",
  "roster.publish",
  "subscription.tier-switch",
  "user-settings.rotate-stealth-code",
  "user-settings.update",
  "username.set",
];

/** The lane `row` runs in. */
export function laneOf(row: { conversation_id: string | null; op: string }): string {
  if (row.conversation_id !== null) return row.conversation_id;
  if (isDeliveryOp(row.op)) return DELIVERY_LANE;
  if (Object.hasOwn(STANDALONE_ACCOUNT_OPS, row.op)) return `${ACCOUNT_LANE}:${row.op}`;
  return ACCOUNT_LANE;
}

/**
 * Whether `row` runs in a lane ordered by keys and parents alone: the deliveries' lane, or a
 * stand-alone account op's. Such a lane passes over a row whose parent is unsettled; nothing
 * behind it depends on it.
 */
export function orderedByKeysAndParentsAlone(row: {
  conversation_id: string | null;
  op: string;
}): boolean {
  return (
    row.conversation_id === null &&
    (isDeliveryOp(row.op) || Object.hasOwn(STANDALONE_ACCOUNT_OPS, row.op))
  );
}

const sqlList = (ops: readonly string[]): string => ops.map(op => `'${op}'`).join(", ");

/** `laneOf` as one SQL expression over the outbox row aliased `o`. */
export const LANE_SQL = (o: string): string =>
  `CASE WHEN ${o}.conversation_id IS NOT NULL THEN ${o}.conversation_id
        WHEN ${o}.op IN (${sqlList(DELIVERY_OPS)}) THEN '${DELIVERY_LANE}'
        WHEN ${o}.op IN (${sqlList(Object.keys(STANDALONE_ACCOUNT_OPS))}) THEN '${ACCOUNT_LANE}:' || ${o}.op
        ELSE '${ACCOUNT_LANE}' END`;
