/**
 * SyncEngine apply handlers — a group's ban list.
 *
 * Event coverage, both on the GROUP's topic alone (never a feed or an inbox: two
 * streams of one value are not ordered with each other, and a device keeps no
 * tombstone of a lifted ban, so a replay from the second stream would bring a
 * lifted ban back — group-ban/function.go):
 *   - group.ban_set     conversation_id, user_id, banned_by, banned_at, server_seq
 *   - group.ban_lifted  conversation_id, user_id, lifted_by, server_seq
 *
 * `server_seq` is the group topic's seq, stamped by the commit; the repository
 * lays a ban in last-writer-wins on it (GroupBanRepository). A malformed event
 * is a server bug and is thrown, never skipped: a skipped ban is a banned person
 * the admins' list does not show.
 */

import type { GroupBanRepository } from "@/data/repositories/GroupBanRepository";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";

export interface GroupBanApplyDeps {
  groupBanRepo: Pick<GroupBanRepository, "applyBanSet" | "applyBanLifted">;
}

function text(data: Record<string, unknown>, name: string, event: string): string {
  const v = data[name];
  if (typeof v !== "string" || v === "") throw new Error(`${event} without its ${name}`);
  return v;
}

function number(data: Record<string, unknown>, name: string, event: string): number {
  const v = data[name];
  if (typeof v !== "number") throw new Error(`${event} without its ${name}`);
  return v;
}

export const applyGroupBanSet =
  (deps: GroupBanApplyDeps): ApplyHandler =>
  async (data, tx) => {
    await deps.groupBanRepo.applyBanSet(
      {
        conversation_id: text(data, "conversation_id", "group.ban_set"),
        user_id: text(data, "user_id", "group.ban_set"),
        banned_by: text(data, "banned_by", "group.ban_set"),
        banned_at: number(data, "banned_at", "group.ban_set"),
        server_seq: number(data, "server_seq", "group.ban_set"),
      },
      tx,
    );
  };

export const applyGroupBanLifted =
  (deps: GroupBanApplyDeps): ApplyHandler =>
  async (data, tx) => {
    await deps.groupBanRepo.applyBanLifted(
      {
        conversationId: text(data, "conversation_id", "group.ban_lifted"),
        userId: text(data, "user_id", "group.ban_lifted"),
        seq: number(data, "server_seq", "group.ban_lifted"),
      },
      tx,
    );
  };

export function registerGroupBanApplyHandlers(engine: SyncEngine, deps: GroupBanApplyDeps): void {
  engine.registerHandler("group.ban_set", applyGroupBanSet(deps));
  engine.registerHandler("group.ban_lifted", applyGroupBanLifted(deps));
}
