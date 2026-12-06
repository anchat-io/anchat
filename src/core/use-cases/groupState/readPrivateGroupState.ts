/**
 * The group safety indicator of a PRIVATE group (or a room of one), from this device alone:
 * the head is the one the group's log applier last applied, and the server holds no
 * membership, no participant row and no key for the group.
 * `refreshGroupState` asks the server (`caller is not a participant`);
 * this never does, and takes no rpc to make the point.
 *
 * No head held is `unwritten` and nothing is written here: a private group's log is written by
 * the group flows, never by the indicator.
 */
import type { Tx } from "@/infrastructure/db";
import type { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { privateGroupStateView } from "@/infrastructure/delivery/groupChainRead";
import { groupStateIndicator } from "@/data/crypto/v2/safetyNumber";

export interface PrivateGroupStateDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  store: Pick<GroupLogStore, "load">;
}

export type PrivateGroupStateResult =
  | { status: "verified"; digits: string; memberCount: number }
  | { status: "unwritten"; digits: null; memberCount: 0 };

export async function readPrivateGroupState(
  conversationId: string,
  deps: PrivateGroupStateDeps,
): Promise<PrivateGroupStateResult> {
  const view = await deps.db.runInTransaction(tx =>
    privateGroupStateView({ store: deps.store }, conversationId, tx),
  );
  if (!view) return { status: "unwritten", digits: null, memberCount: 0 };
  return {
    status: "verified",
    digits: groupStateIndicator(view.head).digits,
    memberCount: view.memberCount,
  };
}
