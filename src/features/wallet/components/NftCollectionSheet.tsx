/**
 * One NFT collection's items in a 3-column grid.
 *
 * A collection with more than one NFT is a stacked card on the chain page; its
 * tap opens this sheet, and a tap on an NFT opens it as the carousel did. The
 * caller navigates from `onClosed`, once the sheet is gone (SheetModal's rule).
 *
 * The images are drawn by the caller (`renderThumb`): the chain page draws every
 * NFT image of the wallet the same way, one public remote image, and that one
 * place is the one the plain-media gate lists.
 */
import React, { type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useTheme } from "@/ui/theme";
import { Pressable, SheetModal } from "@/ui/motion";
import { PrivacyShield } from "@/features/touchReveal";

const COLUMNS = 3;
const GAP = 10;
const SIDE = 20;

export interface NftCollectionView<T> {
  name: string;
  items: T[];
}

interface Props<T> {
  collection: NftCollectionView<T> | null;
  visible: boolean;
  onClose: () => void;
  onClosed: () => void;
  keyOf: (nft: T) => string;
  nameOf: (nft: T) => string;
  isSending: (nft: T) => boolean;
  renderThumb: (nft: T, size: number) => ReactNode;
  onPick: (nft: T) => void;
}

export function NftCollectionSheet<T>({
  collection,
  visible,
  onClose,
  onClosed,
  keyOf,
  nameOf,
  isSending,
  renderThumb,
  onPick,
}: Props<T>) {
  const { theme } = useTheme();
  const { width, height } = useWindowDimensions();
  const cell = Math.floor((width - SIDE * 2 - GAP * (COLUMNS - 1)) / COLUMNS);

  return (
    <SheetModal
      visible={visible && collection != null}
      onClose={onClose}
      onClosed={onClosed}
      dragFrom="grabber"
      accessibilityLabel="NFT collection"
    >
      {collection && (
        <View>
          <View style={styles.header}>
            <PrivacyShield kind="text">
              <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
                {collection.name}
              </Text>
            </PrivacyShield>
            <PrivacyShield kind="text">
              <Text style={[styles.sub, { color: theme.colors.textSecondary }]}>
                {collection.items.length} items
              </Text>
            </PrivacyShield>
          </View>
          <ScrollView
            style={{ maxHeight: height * 0.7 }}
            contentContainerStyle={styles.grid}
            showsVerticalScrollIndicator={false}
          >
            {collection.items.map(nft => {
              const sending = isSending(nft);
              return (
                <Pressable
                  key={keyOf(nft)}
                  onPress={() => onPick(nft)}
                  disabled={sending}
                  // Dimmed once, by the press primitive's disabled opacity.
                  style={{ width: cell }}
                  accessibilityLabel={nameOf(nft)}
                >
                  {renderThumb(nft, cell)}
                  {sending && (
                    <View style={styles.sendingBadge} pointerEvents="none">
                      <Text style={[styles.sendingText, { color: theme.colors.text }]}>
                        Sending…
                      </Text>
                    </View>
                  )}
                  <PrivacyShield kind="text">
                    <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>
                      {nameOf(nft)}
                    </Text>
                  </PrivacyShield>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      )}
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: SIDE,
    paddingTop: 4,
    paddingBottom: 14,
    gap: 2,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
  },
  sub: {
    fontSize: 13,
  },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: GAP,
    paddingHorizontal: SIDE,
    paddingBottom: 12,
  },
  name: {
    fontSize: 12,
    fontWeight: "600",
    marginTop: 6,
  },
  sendingBadge: {
    position: "absolute",
    top: 6,
    left: 6,
    backgroundColor: "rgba(0,0,0,0.72)",
    borderRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  sendingText: {
    fontSize: 10,
    fontWeight: "600",
  },
});
