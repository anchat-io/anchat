/**
 * The chats tab's new-group member picker: the friends
 * picker, restricted to the ONE new-group candidate list
 * (`createGroupCandidates` — this device's friends minus the blocks it holds
 * either way), the same list CreateGroupModal shows. Read locally, offline as
 * online; the server is asked nothing. The members chosen become the new
 * group's first admission, which the server decides.
 *
 * Its own component so the friends read runs only while the picker is mounted
 * (ChatsScreen mounts it only when visible), never behind the chat list.
 */
import { useMemo } from "react";
import type { User } from "@/db/types";
import { UserSearchModal } from "@/features/friends/components/UserSearchModal";
import { useFriends } from "@/presentation/hooks/useFriends";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import { createGroupCandidates } from "@/shared/createGroupCandidates";

interface NewGroupMemberPickerProps {
  userId: string;
  onClose: () => void;
  isLoading: boolean;
  onSelectUsers: (users: User[]) => void;
}

export function NewGroupMemberPicker({
  userId,
  onClose,
  isLoading,
  onSelectUsers,
}: NewGroupMemberPickerProps) {
  // Memoized: useFriends has the exclude list in its dep chain.
  const self = useMemo(() => (userId ? [userId] : []), [userId]);
  const { friends } = useFriends({ userId, excludeUserIds: self });
  const {
    blockedUsers,
    blockedByUsers,
    read: blocksRead,
    error: blocksError,
    retry: retryBlocks,
  } = useBlockedUsersContext();
  const candidateIds = useMemo(
    () =>
      createGroupCandidates(friends, { blockedUsers, blockedByUsers }).map(
        f => f.user_id as string,
      ),
    [friends, blockedUsers, blockedByUsers],
  );

  return (
    <UserSearchModal
      visible
      onClose={onClose}
      isLoading={isLoading}
      onSelectUsers={onSelectUsers}
      excludeUserIds={self}
      restrictToUserIds={candidateIds}
      // Nobody offered until the blocks are read: a person this account blocked is not a moment's
      // candidate.
      candidatesLoading={!blocksRead && !blocksError}
      // A read that failed is said, with a retry, not a spinner for ever.
      candidatesError={blocksError ? { onRetry: retryBlocks } : null}
      title="Create Group"
      actionButtonText="Next"
      friendsOnly={true}
      minSelection={2}
    />
  );
}
