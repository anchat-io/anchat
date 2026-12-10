/**
 * ReceiveSheet
 * Shows QR code + wallet address. Copy, Share, or Share to Friend (sends DM).
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import React, { useCallback } from "react";
import { View, Text, Pressable, ScrollView, Share } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import QRCode from "react-native-qrcode-svg";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { AppModal } from "@/ui/AppModal/AppModal";
import { useAlert } from "@/contexts/AlertContext";
import { FriendPickerSheet } from "./FriendPickerSheet";
import type { FriendWallet } from "../hooks/useFriendWallets";
import { receiveNetworkNote, receiveUri, sharedAddressText } from "../receiveUri";

type ChainKey = "sol" | "evm" | "btc" | "base";

interface ReceiveSheetProps {
  visible: boolean;
  onClose: () => void;
  walletAddress: string;
  chainLabel: string;
  symbol: string;
  styles: any;
  // Share-to-friend
  /** The friends whose tier can use this chain. */
  friends: FriendWallet[];
  /** Whether the account has any friend at all: an empty list says which of the two it is. */
  hasFriends: boolean;
  friendsLoading: boolean;
  shareMode: boolean;
  onOpenShareMode: () => void;
  onCloseShareMode: () => void;
  /** Share the address with every selected friend in one go. */
  onShareToFriend: (friends: FriendWallet[]) => void;
  // Chain picker
  selectedChain?: ChainKey;
  onChainChange?: (chain: ChainKey) => void;
  /** Available addresses per chain — chain buttons hidden when address is missing */
  availableChains?: { sol: boolean; evm: boolean; btc: boolean };
}

const ALL_CHAINS: { key: ChainKey; label: string }[] = [
  { key: "sol", label: "Solana" },
  { key: "evm", label: "Ethereum" },
  { key: "base", label: "Base" },
  { key: "btc", label: "Bitcoin" },
];

export function ReceiveSheet({
  visible,
  onClose,
  walletAddress,
  chainLabel,
  symbol,
  styles,
  friends,
  hasFriends,
  friendsLoading,
  shareMode,
  onOpenShareMode,
  onCloseShareMode,
  onShareToFriend,
  selectedChain,
  onChainChange,
  availableChains,
}: ReceiveSheetProps) {
  const { showAlert } = useAlert();

  // Multi-select for share-to-friend: tapping a row toggles, and a footer CTA
  // commits them all at once. Cleared whenever share mode is left so a reopened
  // picker never starts with someone already ticked.
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  React.useEffect(() => {
    if (!shareMode) setSelectedIds([]);
  }, [shareMode]);
  const toggleFriend = useCallback((f: FriendWallet) => {
    setSelectedIds(prev =>
      prev.includes(f.userId) ? prev.filter(id => id !== f.userId) : [...prev, f.userId],
    );
  }, []);
  const confirmShare = useCallback(() => {
    const chosen = friends.filter(f => selectedIds.includes(f.userId));
    if (chosen.length === 0) return;
    onShareToFriend(chosen);
  }, [friends, selectedIds, onShareToFriend]);

  // Filter chains by availability; Base shares the EVM address
  const CHAINS = availableChains
    ? ALL_CHAINS.filter(c =>
        c.key === "sol"
          ? availableChains.sol
          : c.key === "evm"
            ? availableChains.evm
            : c.key === "base"
              ? availableChains.evm
              : availableChains.btc,
      )
    : ALL_CHAINS;

  const handleCopy = useCallback(async () => {
    await Clipboard.setStringAsync(walletAddress);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    showAlert("Copied", "Wallet address copied to clipboard", [{ text: "OK" }]);
  }, [walletAddress, showAlert]);

  const handleShare = useCallback(async () => {
    try {
      beginAppExcursion("share");
      await Share.share({
        message: sharedAddressText(chainLabel, walletAddress),
      });
    } catch (err) {
      console.error("[ReceiveSheet] Share error:", err);
    }
  }, [walletAddress, chainLabel]);

  // NOTE: deliberately NO `if (!visible) return null` here. That guard is a
  // leftover from when this was an in-tree view, where unmounting was the same as
  // hiding. AppModal renders a native <Modal>: returning null rips that Modal out
  // of the tree without ever telling it visible=false, so it never runs its
  // dismiss — the window can be left stranded on screen (the class).
  // Passing `visible` straight through lets the Modal close itself properly.

  return (
    // Android back leaves share-mode first and only then closes the sheet, so it
    // mirrors the header's own Back action instead of skipping a level.
    <AppModal visible={visible} onClose={shareMode ? onCloseShareMode : onClose}>
      {/* Custom header — AppModal's built-in one has no back affordance. Three
          slots so the title stays centered whether or not Back is showing. */}
      <View style={styles.modalHeader}>
        {shareMode ? (
          <Pressable onPress={onCloseShareMode} style={styles.modalHeaderCancel} hitSlop={8}>
            <Text style={styles.modalHeaderCancelText}>Back</Text>
          </Pressable>
        ) : (
          <View style={styles.modalHeaderSpacer} />
        )}
        <Text style={styles.modalHeaderTitle} numberOfLines={1}>
          {shareMode ? "Share to Friend" : `Receive ${symbol}`}
        </Text>
        <Pressable onPress={onClose} style={styles.modalHeaderRightBtn} hitSlop={8}>
          <Text style={styles.modalHeaderCancelText}>Close</Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.modalScroll}
        contentContainerStyle={styles.modalBody}
        keyboardShouldPersistTaps="always"
      >
        {shareMode ? (
          <FriendPickerSheet
            friends={friends}
            friendsLoading={friendsLoading}
            onSelect={toggleFriend}
            selectedUserIds={selectedIds}
            title="Share to Friend"
            // The list holds the friends whose tier can use this chain: a Solana address goes to every friend, the others
            // to paid friends only. Empty says which of the two facts it is.
            emptyMessage={
              hasFriends
                ? `None of your friends can use ${chainLabel} yet: it needs Premium or VIP.`
                : "You have no friends yet. Add a friend to share your address with them."
            }
            styles={styles}
          />
        ) : (
          <>
            {/* Chain picker — only when there is an actual choice to make. With a
                single available chain the row was one inert button naming a chain
                the header title already states, so it is dropped entirely. */}
            {onChainChange && CHAINS.length > 1 && (
              <View style={{ flexDirection: "row", gap: 6, marginBottom: 16 }}>
                {CHAINS.map(c => (
                  <Pressable
                    key={c.key}
                    onPress={() => onChainChange(c.key)}
                    style={{
                      flex: 1,
                      paddingVertical: 8,
                      borderRadius: 10,
                      alignItems: "center" as const,
                      backgroundColor:
                        selectedChain === c.key
                          ? "rgba(255,255,255,0.15)"
                          : "rgba(255,255,255,0.05)",
                      borderWidth: selectedChain === c.key ? 1 : 0,
                      borderColor: "rgba(255,255,255,0.2)",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: "600",
                        color: selectedChain === c.key ? "#fff" : "rgba(255,255,255,0.4)",
                      }}
                    >
                      {c.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}

            {/* QR Code */}
            <View style={styles.qrContainer}>
              <View style={styles.qrBackground}>
                <QRCode
                  value={receiveUri(chainLabel, walletAddress)}
                  size={180}
                  backgroundColor="#FFFFFF"
                  color="#000000"
                />
              </View>
            </View>

            {/* Address */}
            <Text style={[styles.sheetLabel, { marginTop: 0 }]}>{chainLabel} Address</Text>
            <Text style={styles.receiveAddress} selectable>
              {walletAddress}
            </Text>
            {receiveNetworkNote(chainLabel) !== null && (
              <Text style={styles.receiveNetworkNote}>{receiveNetworkNote(chainLabel)}</Text>
            )}

            {/* Action buttons */}
            <View style={styles.receiveButtonsRow}>
              <Pressable
                style={({ pressed }) => [styles.receiveActionBtn, pressed && { opacity: 0.7 }]}
                onPress={handleCopy}
              >
                <IconSymbol name="doc.on.doc" size={16} color="rgba(255,255,255,0.8)" />
                <Text style={styles.receiveActionText}>Copy</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [styles.receiveActionBtn, pressed && { opacity: 0.7 }]}
                onPress={handleShare}
              >
                <IconSymbol name="arrow.up.right" size={16} color="rgba(255,255,255,0.8)" />
                <Text style={styles.receiveActionText}>Share</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [styles.receiveActionBtn, pressed && { opacity: 0.7 }]}
                onPress={onOpenShareMode}
              >
                <IconSymbol name="person.2" size={16} color="rgba(255,255,255,0.8)" />
                <Text style={styles.receiveActionText}>Friend</Text>
              </Pressable>
            </View>
          </>
        )}
      </ScrollView>

      {shareMode && (
        <View style={styles.modalFooter}>
          <Pressable
            style={({ pressed }) => [
              styles.sheetPrimaryBtn,
              selectedIds.length === 0 && styles.sheetPrimaryBtnDisabled,
              pressed && selectedIds.length > 0 && { opacity: 0.8 },
            ]}
            onPress={confirmShare}
            disabled={selectedIds.length === 0}
          >
            <Text
              style={[
                styles.sheetPrimaryText,
                selectedIds.length === 0 && styles.sheetPrimaryTextDisabled,
              ]}
            >
              {selectedIds.length > 1
                ? `Share with ${selectedIds.length} friends`
                : "Share with friend"}
            </Text>
          </Pressable>
        </View>
      )}
    </AppModal>
  );
}
