/**
 * Whether this group's membership is what its members signed for.
 *
 * WHAT IT CATCHES
 *
 * Group membership comes from the gateway's event log, and the protocol is blunt
 * about the consequence: a gateway can insert a member it controls, every
 * honest member then distributes the next key rotation to it, and no safety
 * number anywhere changes — because nothing about any PAIR is wrong. The check
 * here is local and automatic: the signed chain says who the members
 * authorised, the participant list says who the server puts in the room, and
 * anyone in the second but not the first was added by nobody.
 *
 * NO NUMBER TO READ ALOUD. A sixty-digit group commitment compared between two
 * people is a ritual nobody performs, and a control nobody performs is not a
 * control. The value is the comparison, which costs the user nothing.
 *
 * ADMINS AND OWNERS ONLY, BY PRODUCT DECISION
 *
 * They are the only ones who can act — remove the account and end it. A regular
 * member shown an alarm they cannot resolve is frightened to no purpose, so
 * they are not shown one.
 *
 * The honest cost, recorded because it is a real trade and not a free one: the
 * CHECK still runs on every device, but until the group-state binding is enforced nothing
 * gates key distribution, so a member whose view has been poisoned will wrap the
 * group key for the intruder — and now does so without knowing. The alarm never
 * prevented that either; what it bought was the chance to stop sending anything
 * sensitive. That is what is being traded away here.
 *
 * TWO SHAPES. A finding (`unattested-members`,
 * `broken`) is a card above the member list, with the Remove the admin acts by.
 * Every other answer is a small line on the group's card ("Signed membership",
 * as "Verified" is on a person's profile), whose tap says the
 * full sentence, as the Public and Owner pills do. The screen reads the state once
 * (`useGroupState`) and hands it to both.
 */

import React, { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";

import { showAlert } from "@/shared/alert";

import { useTheme, type Theme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { Pressable } from "@/ui/motion";
import type { useGroupState } from "@/presentation/hooks/useGroupState";
import { isMembershipAlarm, membershipPillCopy } from "../membershipBadge";

const SIGNED_TINT = "#10B981";
const NEUTRAL_TINT = "#9CA3AF";

type GroupStateView = Pick<ReturnType<typeof useGroupState>, "status" | "unattested">;

/**
 * What the small line says: "Signed membership" for a verified membership,
 * else the answer's own label in sentence case ("Membership unchecked").
 */
export function membershipLineLabel(copy: { tone: "success" | "neutral"; label: string }): string {
  if (copy.tone === "success") return "Signed membership";
  const lower = copy.label.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** The small line on the group's card; only an admin or owner is shown one. */
export function GroupMembershipPill({
  view,
  canManage,
}: {
  view: GroupStateView;
  canManage: boolean;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const copy = canManage ? membershipPillCopy(view.status) : null;
  if (!copy) return null;
  // A hex colour, never a theme token: the pill appends an alpha byte to it, and
  // the dark theme's textSecondary is an rgba() string, which "rgba(...)1A" makes
  // invalid (iOS drew the whole pill frosted).
  const tint = copy.tone === "success" ? SIGNED_TINT : NEUTRAL_TINT;
  return (
    <Pressable
      feedback="opacity"
      accessibilityRole="button"
      accessibilityLabel={copy.title}
      accessibilityHint="Shows what it means"
      onPress={() => showAlert(copy.title, copy.body)}
      hitSlop={6}
      style={[styles.line, { backgroundColor: `${tint}14`, borderColor: `${tint}40` }]}
    >
      <IconSymbol name={copy.icon} size={12} color={tint} />
      <Text style={[styles.lineText, { color: tint }]}>{membershipLineLabel(copy)}</Text>
    </Pressable>
  );
}

interface Props {
  view: GroupStateView;
  /** Only an admin or owner can act on a finding, so only they are shown one. */
  canManage: boolean;
  /** Display name for a user id, so a finding names a person and not a uuid. */
  resolveName: (userId: string) => string;
  /** The group's owner (created_by): named by the finding, never offered a removal. */
  ownerUserId: string | null;
  onRemove: (userId: string) => void;
}

/** The finding's card, above the member list; nothing when there is no finding. */
export function GroupSafetySection({ view, canManage, resolveName, ownerUserId, onRemove }: Props) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { status, unattested } = view;

  if (!canManage || !isMembershipAlarm(status)) return null;

  const copy =
    status === "unattested-members"
      ? {
          title:
            unattested.length === 1
              ? "Someone is in this group that nobody added"
              : `${unattested.length} accounts are in this group that nobody added`,
          body: "No member of this group signed for them. Until that is explained, treat everything here as readable by someone you did not choose.",
        }
      : {
          title: "This group's membership record does not hold together",
          body: "The history of who joined is not one this group's members signed. Do not treat this conversation as private until it is resolved.",
        };
  const tint = theme.colors.error;

  return (
    <View
      style={[styles.container, { backgroundColor: `${tint}14`, borderColor: `${tint}59` }]}
    >
      <View style={styles.header}>
        <View style={[styles.badge, { backgroundColor: `${tint}26` }]}>
          <IconSymbol name="exclamationmark.triangle.fill" size={14} color={tint} />
        </View>
        <View style={styles.headerText}>
          <Text style={[styles.title, { color: tint }]}>{copy.title}</Text>
          <Text style={styles.body}>{copy.body}</Text>
        </View>
      </View>
      {status === "unattested-members" &&
        unattested.map(userId => (
          <View key={userId} style={styles.row}>
            <IconSymbol name="person.crop.circle" size={18} color={theme.colors.textSecondary} />
            <Text style={styles.name} numberOfLines={1}>
              {resolveName(userId)}
            </Text>
            {userId !== ownerUserId && (
              <Pressable
                feedback="opacity"
                haptic="warning"
                onPress={() => onRemove(userId)}
                hitSlop={8}
                accessibilityRole="button"
                style={[styles.actionPill, { backgroundColor: tint }]}
              >
                <Text style={styles.action}>Remove</Text>
              </Pressable>
            )}
          </View>
        ))}
    </View>
  );
}

const createStyles = (theme: Theme) =>
  StyleSheet.create({
    // The width of the rows around it (the Space row, the tabs): the screen's
    // own padding, nothing added. Space above, so it does not touch the row.
    container: {
      marginTop: 14,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 16,
      borderWidth: 1,
      gap: 8,
    },
    // A warning that asks the admin to act, so it reads as one: the icon beside
    // the title and the explanation under it, left-aligned like the member rows
    // the admin acts on below.
    header: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
    },
    badge: {
      width: 28,
      height: 28,
      borderRadius: 14,
      alignItems: "center",
      justifyContent: "center",
    },
    headerText: {
      flex: 1,
      gap: 2,
    },
    title: {
      fontSize: 14,
      lineHeight: 19,
      fontWeight: "700",
    },
    body: {
      fontSize: 12,
      lineHeight: 16,
      color: theme.colors.textSecondary,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 12,
      backgroundColor: theme.colors.surface,
    },
    name: {
      flex: 1,
      fontSize: 14,
      fontWeight: "600",
      color: theme.colors.text,
    },
    actionPill: {
      paddingHorizontal: 12,
      paddingVertical: 4,
      borderRadius: 999,
    },
    action: {
      fontSize: 13,
      fontWeight: "700",
      color: "#FFFFFF",
    },
    // The small line's shape: the identity card's status line (ProfileIdentityCard).
    // The same size as the group's other pills (one row of equal badges), with a
    // hairline of its own tint where they have their border.
    line: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
    },
    lineText: {
      fontSize: 12,
      fontWeight: "600",
    },
  });
