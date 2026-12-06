/**
 * BannedMembersSection
 *
 * The group's ban list for its owner and admins, with Unban, at the end of the
 * Members tab: a red card that opens. Read from the local `group_bans` (useGroupBans);
 * it is not drawn for anyone else, nor when nobody is banned. A person with no
 * profile on this device (a requester whose profile never arrived) is named by
 * what is known of them, never "Unknown".
 *
 * Each row shows who banned the person and when ("Banned by Maria · 3 Nov",
 * `bannedLine`), the admin named through `peerDisplayName`. The avatar is grey and
 * faded; the avatar, the name and that line are inside their `PrivacyShield`s.
 * Unban asks once more in the row itself (Cancel / Unban), saying what it does;
 * the row leaves when the list no longer holds it.
 */

import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated from "react-native-reanimated";
import { IconSymbol, UserAvatar } from "@/ui";
import { BusyLabel, Pressable, rowEntering, rowExiting, useReducedMotion } from "@/ui/motion";
import { PrivacyShield } from "@/features/touchReveal";
import type { BannedPerson } from "@/data/repositories/GroupBanRepository";
import { avatarInfoOf } from "@/shared/avatarContext";
import { knownPeerName, requesterDisplayName } from "@/shared/formatters/userDisplay";
import { bannedLine } from "../bannedLine";

const BAN_RED = "#FF3B30";

interface BannedMembersSectionProps {
  bans: BannedPerson[];
  /** The viewer is an owner or admin: the only ones shown the list. */
  visible: boolean;
  busyUserId: string | null;
  onUnban: (userId: string) => void;
  /** The viewer: their own bans say "Banned by you". */
  viewerUserId: string | null;
  theme: {
    colors: {
      text: string;
      textSecondary: string;
    };
  };
}

export function BannedMembersSection({
  bans,
  visible,
  busyUserId,
  onUnban,
  viewerUserId,
  theme,
}: BannedMembersSectionProps) {
  const reduced = useReducedMotion();
  const [isExpanded, setIsExpanded] = useState(false);
  // The row whose Unban is being confirmed in place.
  const [asking, setAsking] = useState<string | null>(null);
  if (!visible || bans.length === 0) return null;

  return (
    <View style={styles.container}>
      <Pressable
        feedback="overlay"
        haptic="selection"
        onPress={() => setIsExpanded(!isExpanded)}
        accessibilityRole="button"
        accessibilityState={{ expanded: isExpanded }}
        style={[styles.header, isExpanded && styles.headerExpanded]}
      >
        <IconSymbol name="person.slash" size={24} color={BAN_RED} />
        <View style={styles.headerTextContainer}>
          <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
            Banned ({bans.length})
          </Text>
          <Text style={[styles.headerSubtitle, { color: theme.colors.textSecondary }]}>
            {isExpanded ? "Tap to collapse" : "They can't ask to join or find this group"}
          </Text>
        </View>
        <IconSymbol
          name={isExpanded ? "chevron.down" : "chevron.right"}
          size={16}
          color={theme.colors.textSecondary}
        />
      </Pressable>

      {isExpanded && (
        <View style={styles.listContainer}>
          {bans.map((person, index) => {
            const isBusy = busyUserId === person.user_id;
            const info = avatarInfoOf(person.profile_picture_url, person.avatar_encryption_key);
            const name = requesterDisplayName(person);
            const confirming = asking === person.user_id;
            return (
              <Animated.View
                key={person.user_id}
                entering={rowEntering(reduced)}
                exiting={rowExiting(reduced)}
                style={[styles.userItem, index > 0 && styles.userItemBorder]}
              >
                <View style={styles.fadedAvatar}>
                  <PrivacyShield kind="avatar" coverBorderRadius={999} clipChildren>
                    <UserAvatar
                      avatarUrl={person.profile_picture_url ?? undefined}
                      displayName={knownPeerName(person) ?? undefined}
                      size="small"
                      userId={person.user_id}
                      encryptionKey={info.encryptionKey}
                      isUserAvatar={info.isCustom}
                    />
                  </PrivacyShield>
                </View>
                <View style={styles.userInfo}>
                  <PrivacyShield kind="text">
                    <Text style={[styles.userName, { color: theme.colors.text }]} numberOfLines={1}>
                      {name}
                    </Text>
                  </PrivacyShield>
                  <PrivacyShield kind="text">
                    <Text
                      style={[styles.bannedBy, { color: theme.colors.textSecondary }]}
                      numberOfLines={confirming ? 2 : 1}
                    >
                      {confirming
                        ? `${name} can ask to join again.`
                        : bannedLine(person, viewerUserId)}
                    </Text>
                  </PrivacyShield>
                </View>
                {confirming ? (
                  <View style={styles.confirmRow}>
                    <Pressable
                      feedback="opacity"
                      onPress={() => setAsking(null)}
                      disabled={isBusy}
                      accessibilityRole="button"
                      style={styles.cancelButton}
                    >
                      <Text style={[styles.cancelText, { color: theme.colors.textSecondary }]}>
                        Cancel
                      </Text>
                    </Pressable>
                    <Pressable
                      haptic="warning"
                      onPress={() => {
                        setAsking(null);
                        onUnban(person.user_id);
                      }}
                      disabled={isBusy}
                      busy={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel={`Unban ${name}`}
                      style={[styles.unbanButton, styles.unbanConfirm]}
                    >
                      <BusyLabel busy={isBusy} tone="onPrimary">
                        <Text style={styles.unbanConfirmText}>Unban</Text>
                      </BusyLabel>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    onPress={() => setAsking(person.user_id)}
                    disabled={isBusy}
                    busy={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={`Unban ${name}`}
                    style={styles.unbanButton}
                  >
                    <BusyLabel busy={isBusy} tone="muted">
                      <Text style={styles.unbanText}>Unban</Text>
                    </BusyLabel>
                  </Pressable>
                )}
              </Animated.View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: 16,
  },
  header: {
    backgroundColor: "rgba(255, 59, 48, 0.12)",
    borderColor: "rgba(255, 59, 48, 0.55)",
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  headerExpanded: {
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  },
  headerTextContainer: {
    flex: 1,
  },
  headerTitle: {
    fontWeight: "600",
    fontSize: 15,
  },
  headerSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  listContainer: {
    backgroundColor: "rgba(255, 59, 48, 0.06)",
    borderColor: "rgba(255, 59, 48, 0.55)",
    borderWidth: 1,
    borderTopWidth: 0,
    borderBottomLeftRadius: 12,
    borderBottomRightRadius: 12,
    overflow: "hidden",
  },
  userItem: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    paddingHorizontal: 16,
  },
  userItemBorder: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "rgba(255, 59, 48, 0.3)",
  },
  // A banned person's avatar is grey and faded.
  fadedAvatar: {
    opacity: 0.45,
  },
  userInfo: {
    flex: 1,
    marginLeft: 12,
    marginRight: 8,
  },
  userName: {
    fontWeight: "500",
    fontSize: 15,
  },
  bannedBy: {
    fontSize: 12,
    marginTop: 2,
  },
  confirmRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  cancelButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  cancelText: {
    fontWeight: "600",
    fontSize: 13,
  },
  unbanButton: {
    backgroundColor: "rgba(255, 59, 48, 0.15)",
    borderColor: BAN_RED,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  unbanConfirm: {
    backgroundColor: BAN_RED,
  },
  unbanText: {
    color: BAN_RED,
    fontWeight: "600",
    fontSize: 13,
  },
  unbanConfirmText: {
    color: "#FFFFFF",
    fontWeight: "700",
    fontSize: 13,
  },
});
