/**
 * LockedChainRow — a wallet chain the account's tier does not unlock.
 * Drawn in the token list's own row shape; a tap asks the screen to open the
 * upgrade modal. The funds of a lapsed account stay on their chain: the row says
 * nothing about a balance, because none is read.
 */

import React from "react";
import { View, Text, Pressable } from "react-native";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import type { WalletChain } from "@/features/subscription/gates";
import { CHAIN_LABEL as LABEL } from "../chainLock";

export function LockedChainRow({
  chain,
  onPress,
  styles,
}: {
  chain: WalletChain;
  onPress: () => void;
  styles: any;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${LABEL[chain]} is locked`}
      style={({ pressed }) => [styles.tokenListRow, pressed && { opacity: 0.6 }]}
    >
      <View style={styles.tokenListIconWrap}>
        <View style={styles.tokenListIconPlaceholder}>
          <IconSymbol name="lock.fill" size={20} color="rgba(255,255,255,0.6)" />
        </View>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.tokenListName} numberOfLines={1}>
          {LABEL[chain]}
        </Text>
        <Text style={styles.tokenListSub} numberOfLines={1}>
          Premium and VIP
        </Text>
      </View>
    </Pressable>
  );
}
