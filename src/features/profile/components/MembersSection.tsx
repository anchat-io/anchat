/**
 * MembersSection Component
 * Displays and manages group members list
 */

import type { User } from "@/db/types";
import { ListActionButton } from "@/ui/ListActionButton";
import React from "react";
import { Text, View } from "react-native";
import { useBareProfilesAsked } from "@/presentation/hooks/useBareProfilesAsked";
import { drawnMembers } from "../memberVisibility";
import { MemberItem } from "./MemberItem";
import { styles } from "./MembersSection.styles";

// The first five members, then "See all N": a group of up to 1,024 never makes
// the profile unbounded; "See all" opens a full screen of its own (`AllMembersPage`) with a
// search above the list. Replaces the old 5-row scroll box.
const PREVIEW_MEMBERS = 5;

export interface MembersListProps {
  /** Ghost_trail_exempt is per-conversation, so it rides here. */
  members: (User & { ghost_trail_exempt?: boolean })[];
  currentUserId: string | null;
  participantRoles: Map<string, string>;
  /** The group's owner — `conversations.created_by` (domain/group/owner), never offered a removal. */
  ownerUserId: string | null;
  canEdit: boolean;
  onAddMember: () => void;
  onManageMember: (member: User) => void;
  onMemberPress: (member: User) => void;
  theme: {
    colors: {
      text: string;
      textSecondary: string;
      primary: string;
      border: string;
    };
  };
}

type MemberRowUser = User & { ghost_trail_exempt?: boolean };

/**
 * The members a list DRAWS and the count it shows: shared by the tab's preview and the full
 * screen, so both obey the same rules (Ghost Trail; the count is never derived from
 * the drawn rows).
 */
export function memberListing(
  members: MemberRowUser[],
  who: { currentUserId: string | null; canEdit: boolean },
): { visibleMembers: MemberRowUser[]; count: number; hasHiddenMembers: boolean } {
  // Filter out System.
  const listableMembers = members.filter(member => member.display_name !== "System");

  // Ghost Trail members are not drawn. Two lists, deliberately: the
  // COUNT stays derived from `listableMembers` and the ROWS from this one.
  //
  // Deriving the count from the filtered list is the single mistake that makes
  // this change wrong, and it is what the obvious implementation does. A group
  // of 10,000 where half use Ghost Trail must not present itself as 5,000 — the
  // size of a group is its draw, and shrinking it punishes the group for its
  // members' privacy choices. The count is a public fact about the GROUP and
  // identifies nobody; a row is about a person.
  const visibleMembers = drawnMembers(listableMembers, who);

  return {
    visibleMembers,
    count: listableMembers.length,
    hasHiddenMembers: visibleMembers.length < listableMembers.length,
  };
}

/** The note under the title when the count exceeds the rows: states the rule only. */
export function MembersListingNote({ color }: { color: string }) {
  return (
    <Text style={[styles.listingNote, { color }]}>
      Some members aren't shown in this list. The count includes them.
    </Text>
  );
}

/** One member's row with its actions: the same in the tab and on the full screen. */
export function renderMemberRows(
  rows: MemberRowUser[],
  p: Pick<
    MembersListProps,
    | "currentUserId"
    | "participantRoles"
    | "ownerUserId"
    | "canEdit"
    | "onManageMember"
    | "onMemberPress"
    | "theme"
  >,
) {
  return rows.map(member => {
    const isCurrentUser = member.user_id === p.currentUserId;
    const memberRole = member.user_id
      ? p.participantRoles.get(member.user_id) || "MEMBER"
      : "MEMBER";
    // Can manage if: is admin/owner, not self, target is not the group's
    // owner — by created_by, the server's rule: no admin removes
    // the owner, and the row's role string is not who the owner is.
    // FAILS CLOSED: while the owner is not known (the conversation is
    // still loading) nobody is offered a removal.
    const canManage =
      p.canEdit &&
      !isCurrentUser &&
      p.ownerUserId !== null &&
      !!member.user_id &&
      member.user_id !== p.ownerUserId;

    return (
      <MemberItem
        key={member.user_id}
        member={member}
        isCurrentUser={isCurrentUser}
        memberRole={memberRole}
        canManage={canManage}
        onManage={() => p.onManageMember(member)}
        onPress={() => p.onMemberPress(member)}
        theme={p.theme}
      />
    );
  });
}

interface MembersSectionProps extends MembersListProps {
  /** Opens the full-screen list of every member. */
  onSeeAll: () => void;
}

export function MembersSection({
  members,
  currentUserId,
  participantRoles,
  ownerUserId,
  canEdit,
  onAddMember,
  onManageMember,
  onMemberPress,
  onSeeAll,
  theme,
}: MembersSectionProps) {
  const { visibleMembers, count, hasHiddenMembers } = memberListing(members, {
    currentUserId,
    canEdit,
  });
  // Every member, drawn or not: one read as having no profile is asked for again while shown.
  useBareProfilesAsked(members.flatMap(m => (m.user_id ? [m.user_id] : [])));

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: theme.colors.textSecondary }]}>MEMBERS ({count})</Text>
        {canEdit && <ListActionButton label="Add Member" icon="plus" onPress={onAddMember} />}
      </View>

      {hasHiddenMembers && <MembersListingNote color={theme.colors.textSecondary} />}

      {renderMemberRows(visibleMembers.slice(0, PREVIEW_MEMBERS), {
        currentUserId,
        participantRoles,
        ownerUserId,
        canEdit,
        onManageMember,
        onMemberPress,
        theme,
      })}
      {visibleMembers.length > PREVIEW_MEMBERS && (
        <ListActionButton
          wide
          label={`See all ${visibleMembers.length}`}
          icon="chevron.right"
          onPress={onSeeAll}
        />
      )}
    </View>
  );
}
