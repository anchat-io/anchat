/**
 * Who the add-friend search leaves out, and who it shows as already related.
 *
 * Left out, found or not: this account and blocks in both directions. Shown
 * with a line and not selectable: the people it already has a chat with and the
 * requests waiting either way (`addFriendSearchRule` decides both).
 * One answer for both hosts of the search (the Friends tab's modal and the Add
 * friend → Search screen), so they can never disagree on who may be found or
 * on what a found account is. All of it is read from what this device holds,
 * through the shared contexts.
 */

import { useMemo } from "react";
import { useMessageRequestsContext } from "@/contexts/MessageRequestsContext";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";
import { addFriendSearchRule, type FoundRelation } from "@/shared/userSearchQuery";

const ids = (values: (string | null | undefined)[]): string[] =>
  values.filter((id): id is string => !!id);

export function useAddFriendSearchRule(
  userId: string | null,
  friendSummaries: ConversationSummary[],
): { excludeUserIds: string[]; relations: ReadonlyMap<string, FoundRelation> } {
  const { pendingSentRequests, pendingDirectRequests } = useMessageRequestsContext();
  const { blockedUsers, blockedByUsers } = useBlockedUsersContext();

  return useMemo(() => {
    const { excludedUserIds, relations } = addFriendSearchRule({
      selfUserId: userId,
      blockedUserIds: ids(blockedUsers.map(u => u.blocked_user_id)),
      blockedByUserIds: ids(blockedByUsers.map(u => u.blocker_user_id)),
      // Friends: the users this account has an ACTIVE conversation with.
      friendUserIds: ids(friendSummaries.map(s => s.otherUser?.user_id)),
      requestedInUserIds: ids(pendingDirectRequests.map(r => r.sender_id)),
      requestedOutUserIds: ids(pendingSentRequests.map(r => r.recipient_id)),
    });
    return { excludeUserIds: excludedUserIds, relations };
  }, [
    userId,
    friendSummaries,
    pendingSentRequests,
    pendingDirectRequests,
    blockedUsers,
    blockedByUsers,
  ]);
}
