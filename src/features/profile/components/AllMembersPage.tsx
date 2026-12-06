/**
 * AllMembersPage: every member of a group on a screen of its own, opened by
 * "See all N" on the Members tab. The page itself is the shared `AllListPage`; this is its
 * members content. It is OWNED by GroupProfileScreen (not a route): the manage sheet, the
 * add-member sheet and the ban list are that screen's state and handlers, and a second
 * route would copy them. The rows, the Ghost Trail rule and the count are the tab's own
 * (`memberListing`, `renderMemberRows`).
 */

import React, { useMemo, useState } from "react";
import { Text } from "react-native";
import { knownPeerName } from "@/shared/formatters/userDisplay";
import { AllListPage } from "@/ui/AllListPage";
import {
  MembersListingNote,
  memberListing,
  renderMemberRows,
  type MembersListProps,
} from "./MembersSection";
import { styles } from "./AllMembersPage.styles";

interface AllMembersPageProps extends MembersListProps {
  onClose: () => void;
  /** The ban list (owner and admins), drawn at the end of the list as on the tab. */
  footer?: React.ReactNode;
  background: string;
}

export function AllMembersPage({
  members,
  currentUserId,
  participantRoles,
  ownerUserId,
  canEdit,
  onAddMember,
  onManageMember,
  onMemberPress,
  onClose,
  footer,
  background,
  theme,
}: AllMembersPageProps) {
  const [query, setQuery] = useState("");
  const { visibleMembers, count, hasHiddenMembers } = memberListing(members, {
    currentUserId,
    canEdit,
  });

  const needle = query.trim().toLowerCase();
  const rows = useMemo(
    () =>
      needle === ""
        ? visibleMembers
        : visibleMembers.filter(
            m =>
              (knownPeerName(m) ?? "").toLowerCase().includes(needle) ||
              (m.username ?? "").toLowerCase().includes(needle),
          ),
    [visibleMembers, needle],
  );

  return (
    <AllListPage
      title={`Members (${count})`}
      searchPlaceholder="Search members..."
      query={query}
      onQueryChange={setQuery}
      onAdd={canEdit ? onAddMember : undefined}
      addLabel="Add Member"
      onClose={onClose}
      background={background}
      theme={theme}
    >
      {hasHiddenMembers && needle === "" && (
        <MembersListingNote color={theme.colors.textSecondary} />
      )}

      {renderMemberRows(rows, {
        currentUserId,
        participantRoles,
        ownerUserId,
        canEdit,
        onManageMember,
        onMemberPress,
        theme,
      })}
      {rows.length === 0 && (
        <Text style={[styles.empty, { color: theme.colors.textSecondary }]}>
          No member matches.
        </Text>
      )}
      {footer}
    </AllListPage>
  );
}
