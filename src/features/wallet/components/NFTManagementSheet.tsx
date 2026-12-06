/**
 * NFTManagementSheet
 *
 * Centered sheet listing all NFTs on a chain with per-item show/hide switches.
 */

import React, { useMemo } from "react";
import { View, Text, Pressable, ScrollView, Image, Switch } from "react-native";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { AppModal } from "@/ui/AppModal/AppModal";
import { useItemVisibility, nftKey, useVisibilityPrefs } from "../state/hiddenItemsStore";
import { isSpamNft } from "../utils/spamFilter";

interface Props {
  visible: boolean;
  onClose: () => void;
  nfts: any[]; // raw list for the current chain, unfiltered
  styles: any;
}

export function NFTManagementSheet({ visible, onClose, nfts, styles }: Props) {
  useVisibilityPrefs();

  const sorted = useMemo(() => {
    return [...nfts].sort((a, b) => {
      const aAuto = isSpamNft(a);
      const bAuto = isSpamNft(b);
      if (!aAuto && bAuto) return -1;
      if (aAuto && !bAuto) return 1;
      return (a.name || "").localeCompare(b.name || "");
    });
  }, [nfts]);

  // NOTE: deliberately NO `if (!visible) return null` here. That guard is a
  // leftover from when this was an in-tree view, where unmounting was the same as
  // hiding. AppModal renders a native <Modal>: returning null rips that Modal out
  // of the tree without ever telling it visible=false, so it never runs its
  // dismiss — the window can be left stranded on screen (the class).
  // Passing `visible` straight through lets the Modal close itself properly.

  return (
    <AppModal visible={visible} onClose={onClose}>
      {/* Same three-slot header the other wallet sheets use — the left slot is
          empty here (no back step) but kept so the title lines up with them. */}
      <View style={styles.modalHeader}>
        <View style={styles.modalHeaderSpacer} />
        <Text style={styles.modalHeaderTitle} numberOfLines={1}>
          Manage NFTs
        </Text>
        <Pressable onPress={onClose} style={styles.modalHeaderRightBtn} hitSlop={8}>
          <Text style={styles.modalHeaderCancelText}>Close</Text>
        </Pressable>
      </View>

      {/* One scroll for intro + list. The old inner ScrollView was capped at
          maxHeight 440 because it lived inside a fixed card; full screen has no
          such bound, so the list simply scrolls. */}
      <ScrollView style={styles.modalScroll} contentContainerStyle={styles.modalBody}>
        <Text
          style={{
            fontSize: 12,
            color: "rgba(255,255,255,0.5)",
            lineHeight: 17,
            marginBottom: 16,
          }}
        >
          Toggle an NFT to hide it from your collection. Suspicious spam drops are hidden
          automatically.
        </Text>
        {sorted.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={styles.emptyText}>No NFTs</Text>
          </View>
        ) : (
          sorted.map((n, idx) => <NFTRow key={nftKey(n) + idx} nft={n} styles={styles} />)
        )}
      </ScrollView>
    </AppModal>
  );
}

function NFTRow({ nft, styles }: { nft: any; styles: any }) {
  const key = nftKey(nft);
  const autoHidden = isSpamNft(nft);
  const { visible, toggle } = useItemVisibility(key, "nft", autoHidden);

  return (
    <View style={[styles.tokenRow, { opacity: visible ? 1 : 0.5 }]}>
      {nft.imageUri ? (
        <Image source={{ uri: nft.imageUri }} style={[styles.tokenIcon, { borderRadius: 8 }]} />
      ) : (
        <View style={[styles.tokenIcon, styles.tokenIconPlaceholder, { borderRadius: 8 }]}>
          <IconSymbol name="photo" size={18} color="rgba(255,255,255,0.4)" />
        </View>
      )}
      <View style={styles.tokenInfo}>
        <Text style={styles.tokenName} numberOfLines={1}>
          {nft.name || "Unnamed"}
        </Text>
        <Text style={styles.tokenSymbol} numberOfLines={1}>
          {nft.collectionName || "—"}
        </Text>
      </View>
      <Switch
        value={visible}
        onValueChange={toggle}
        trackColor={{ false: "rgba(255,255,255,0.1)", true: "#10B981" }}
        thumbColor="#ffffff"
        ios_backgroundColor="rgba(255,255,255,0.1)"
      />
    </View>
  );
}
