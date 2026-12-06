/**
 * Who a group's add-member picker offers: this
 * device's friends, minus the people this account blocked and the people this
 * device already knows have blocked this account. Nothing else, nothing asked
 * of the server — the ONE list every group picker shows (CreateGroupModal, the
 * chats tab's NewGroupMemberPicker, and an existing group's own picker on
 * GroupProfileScreen, public or private), so they cannot offer different people.
 *
 * The pickers used to offer only what `group.addable-friends` answered. That
 * function is gone (the server knows no friendships since DMs left the
 * account plane), and an existing public group's picker that still asked it
 * drew nobody. What the server refuses in the admission's commit is
 * the GROUP's: an account that blocked the group (`InviteeNotBlockingGroup`, USER_BLOCKED, naming
 * nobody) and a banned one (USER_BANNED_FROM_GROUP), told to the admin by name
 * (`handleFailedParticipantOp`); a new group's first admission refused leaves the group
 * standing and says so. A PERSON's block is not the server's to judge (the
 * block is the blocker's own sealed record): an invitation to someone who blocked the admin is
 * PENDING, and the invitee's device declines it; inviting someone the admin blocked is filtered
 * here, and nothing on the server would refuse it.
 *
 * Both block lists are rows this device holds, so using them discloses nothing new. The
 * pickers offer nobody until the lists were read (`useBlockedUsers().read`): an empty list
 * before the read is not "nobody is blocked".
 */

interface Candidate {
  user_id?: string | null;
}

export interface KnownBlocks {
  /** The people this account blocks. */
  blockedUsers: ReadonlyArray<{ blocked_user_id?: string | null }>;
  /** The people this device knows block this account. */
  blockedByUsers: ReadonlyArray<{ blocker_user_id?: string | null }>;
}

export function createGroupCandidates<T extends Candidate>(
  friends: readonly T[],
  blocks: KnownBlocks,
): T[] {
  const excluded = new Set<string>();
  for (const b of blocks.blockedUsers) if (b.blocked_user_id) excluded.add(b.blocked_user_id);
  for (const b of blocks.blockedByUsers) if (b.blocker_user_id) excluded.add(b.blocker_user_id);
  return friends.filter(f => !!f.user_id && !excluded.has(f.user_id));
}
