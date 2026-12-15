/**
 * FriendPickerSheet
 * Reusable friend list with search. Used by SendSheet (step 1) and ReceiveSheet (share mode).
 */

import React, { useState, useMemo } from "react";
import { View, Text, Pressable, FlatList } from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { UserAvatar } from "@/ui";
import { useTierBadgeColors } from "@/features/subscription";
import type { FriendWallet } from "../hooks/useFriendWallets";
import { UNCONFIRMED_FRIEND_LINE, type DbChain } from "../sendRecipient";

function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

interface FriendPickerSheetProps {
  friends: FriendWallet[];
  friendsLoading: boolean;
  onSelect: (friend: FriendWallet) => void;
  title?: string;
  styles: any;
  /**
   * Multi-select mode. When provided, rows show a checkbox reflecting membership
   * and `onSelect` acts as a TOGGLE rather than a commit — the caller supplies its
   * own confirm action (a footer CTA). Omitted (the send flows) keeps the original
   * behaviour: one tap picks a recipient and advances.
   */
  selectedUserIds?: string[];
  /**
   * Shown instead of the generic "No friends yet" when the caller has filtered
   * the list and can explain WHY it came back empty (e.g. no friend has a wallet
   * on this chain). Only used when there is no active search.
   */
  emptyMessage?: string;
  /**
   * The chain of the send the friend is picked for: each row shows the friend's
   * address on THAT chain. Omitted when you share YOUR address — the row shows the @username.
   */
  addressChain?: DbChain;
  /**
   * Friends who shared an address on the send's chain but cannot be confirmed now
   * (`unconfirmedOnChain`): listed after the others, dimmed, with one line saying why,
   * and never selectable.
   */
  unreachable?: FriendWallet[];
}

export function FriendPickerSheet({
  friends,
  friendsLoading,
  onSelect,
  title = "Pick a Friend",
  styles,
  selectedUserIds,
  emptyMessage,
  addressChain,
  unreachable,
}: FriendPickerSheetProps) {
  const multiSelect = selectedUserIds !== undefined;
  const selected = useMemo(() => new Set(selectedUserIds ?? []), [selectedUserIds]);
  const [searchQuery, setSearchQuery] = useState("");

  // Server-authoritative paid tier (Premium/VIP) for each friend — a paid tier a
  // device never synced locally would otherwise show no badge.
  const friendIds = useMemo(
    () => [...friends, ...(unreachable ?? [])].map(f => f.userId),
    [friends, unreachable],
  );
  const tierColors = useTierBadgeColors(friendIds);

  const matches = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    // A friend whose profile has not arrived has no username in its row (a stub).
    return (f: FriendWallet) =>
      !q || (f.username ?? "").toLowerCase().includes(q) || f.displayName.toLowerCase().includes(q);
  }, [searchQuery]);
  const filtered = useMemo(() => friends.filter(matches), [friends, matches]);
  const filteredUnreachable = useMemo(
    () => (unreachable ?? []).filter(matches),
    [unreachable, matches],
  );

  const renderIdentity = (friend: FriendWallet, subtitle: string) => (
    <>
      <UserAvatar
        userId={friend.userId}
        displayName={friend.displayName || friend.username}
        size={40}
        avatarUrl={friend.profilePictureUrl}
        encryptionKey={friend.avatarEncryptionKey ?? undefined}
        isUserAvatar={friend.isCustomAvatar}
      />
      <View style={styles.friendInfo}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Text style={styles.friendName} numberOfLines={1}>
            {friend.displayName}
          </Text>
          {(() => {
            const badge = tierColors.get(friend.userId) ?? null;
            return badge ? <IconSymbol name="checkmark.seal.fill" size={14} color={badge} /> : null;
          })()}
        </View>
        <Text style={styles.friendAddress}>{subtitle}</Text>
      </View>
    </>
  );

  return (
    <View>
      {/* Search */}
      <View style={styles.friendSearchContainer}>
        <IconSymbol name="magnifyingglass" size={14} color="rgba(255,255,255,0.4)" />
        <PrivateTextInput
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Search friends..."
          placeholderTextColor="rgba(255,255,255,0.3)"
          style={styles.friendSearchInput}
          noSuggestions
          autoCapitalize="none"
        />
      </View>

      {/* List */}
      {friendsLoading ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyText}>Loading...</Text>
        </View>
      ) : filtered.length === 0 && filteredUnreachable.length === 0 ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyText}>
            {searchQuery.trim() ? "No friends found" : (emptyMessage ?? "No friends yet")}
          </Text>
        </View>
      ) : (
        <>
          {filtered.length === 0 && !searchQuery.trim() && emptyMessage ? (
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyText}>{emptyMessage}</Text>
            </View>
          ) : null}
          {filtered.map((friend, index) => (
            <React.Fragment key={friend.userId}>
              <Pressable
                style={({ pressed }) => [styles.friendRow, pressed && { opacity: 0.7 }]}
                onPress={() => onSelect(friend)}
              >
                {/* The address the send goes to; none when you are the one
                  sharing yours — the handle identifies the friend. */}
                {renderIdentity(
                  friend,
                  addressChain && friend.addresses[addressChain]
                    ? truncateAddress(friend.addresses[addressChain])
                    : friend.handle,
                )}
                {multiSelect && (
                  <View
                    style={[
                      styles.friendCheckbox,
                      selected.has(friend.userId) && styles.friendCheckboxOn,
                    ]}
                  >
                    {selected.has(friend.userId) && (
                      <IconSymbol name="checkmark" size={13} color="#000000" />
                    )}
                  </View>
                )}
              </Pressable>
              {index < filtered.length - 1 && <View style={styles.separator} />}
            </React.Fragment>
          ))}
          {/* Shared an address, but not reachable now: shown so the friend is not
            silently missing, never selectable (no send to an account that may be gone). */}
          {filteredUnreachable.map((friend, index) => (
            <React.Fragment key={`unreachable-${friend.userId}`}>
              {filtered.length > 0 || index > 0 ? <View style={styles.separator} /> : null}
              <View
                style={[styles.friendRow, { opacity: 0.45 }]}
                accessibilityState={{ disabled: true }}
              >
                {renderIdentity(friend, UNCONFIRMED_FRIEND_LINE)}
              </View>
            </React.Fragment>
          ))}
        </>
      )}
    </View>
  );
}
