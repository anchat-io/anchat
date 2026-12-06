/**
 * TokenManagementSheet
 *
 * Centered sheet listing all wallet tokens with per-item show/hide switches.
 * Reflects spam-auto-detection by default; user can override per token.
 */

import React, { useMemo } from "react";
import { View, Text, Pressable, ScrollView, Image, Switch } from "react-native";
import { AppModal } from "@/ui/AppModal/AppModal";
import {
  useChainVisibility,
  useItemVisibility,
  tokenKey,
  useVisibilityPrefs,
} from "../state/hiddenItemsStore";
import type { WalletChain } from "@/features/subscription/gates";
import { CHAIN_LABEL } from "../chainLock";
import { isSpamToken } from "../utils/spamFilter";
import type { TokenBalance } from "../hooks/useWalletBalance";

interface Props {
  visible: boolean;
  onClose: () => void;
  tokens: TokenBalance[]; // raw list, unfiltered
  /** The locked or hidden chains: each has the same switch as a token. */
  chains: readonly WalletChain[];
  styles: any;
}

export function TokenManagementSheet({ visible, onClose, tokens, chains, styles }: Props) {
  // Subscribe so rows re-render on toggle
  useVisibilityPrefs();

  // Sort: shown first (so the action cluster is at top), then hidden.
  const sorted = useMemo(() => {
    return [...tokens].sort((a, b) => {
      const aKey = tokenKey(a);
      const bKey = tokenKey(b);
      const aAuto = isSpamToken(a);
      const bAuto = isSpamToken(b);
      const aVisible = a.isNative || !aAuto; // rough pre-prefs visibility
      const bVisible = b.isNative || !bAuto;
      if (aVisible && !bVisible) return -1;
      if (!aVisible && bVisible) return 1;
      // Stable within groups
      return a.symbol.localeCompare(b.symbol) || aKey.localeCompare(bKey);
    });
  }, [tokens]);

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
          Manage Tokens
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
          Toggle a token or a chain to hide it from your wallet. Suspicious airdrops are hidden
          automatically — you can unhide them here.
        </Text>
        {chains.map(chain => (
          <ChainRow key={`chain-${chain}`} chain={chain} styles={styles} />
        ))}
        {sorted.length === 0 && chains.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={styles.emptyText}>No tokens</Text>
          </View>
        ) : (
          sorted.map((t, idx) => <TokenRow key={tokenKey(t) + idx} token={t} styles={styles} />)
        )}
      </ScrollView>
    </AppModal>
  );
}

/** A chain the tier does not open (or the person hid): hide or show it like a token. */
function ChainRow({ chain, styles }: { chain: WalletChain; styles: any }) {
  const { visible, toggle } = useChainVisibility(chain);
  return (
    <View style={[styles.tokenRow, { opacity: visible ? 1 : 0.5 }]}>
      <View style={[styles.tokenIcon, styles.tokenIconPlaceholder]}>
        <Text style={styles.tokenIconText}>{CHAIN_LABEL[chain].charAt(0)}</Text>
      </View>
      <View style={styles.tokenInfo}>
        <Text style={styles.tokenName} numberOfLines={1}>
          {CHAIN_LABEL[chain]}
        </Text>
        <Text style={styles.tokenSymbol} numberOfLines={1}>
          Chain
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

function TokenRow({ token, styles }: { token: TokenBalance; styles: any }) {
  const key = tokenKey(token);
  const autoHidden = isSpamToken(token);
  const { visible, toggle } = useItemVisibility(key, "token", autoHidden);

  return (
    <View style={[styles.tokenRow, { opacity: visible ? 1 : 0.5 }]}>
      {token.iconUrl ? (
        <Image source={{ uri: token.iconUrl }} style={styles.tokenIcon} />
      ) : (
        <View style={[styles.tokenIcon, styles.tokenIconPlaceholder]}>
          <Text style={styles.tokenIconText}>{token.symbol.charAt(0)}</Text>
        </View>
      )}
      <View style={styles.tokenInfo}>
        <Text style={styles.tokenName} numberOfLines={1}>
          {token.name || token.symbol}
        </Text>
        <Text style={styles.tokenSymbol} numberOfLines={1}>
          {token.symbol}
          {token.chain ? ` · ${chainBadge(token.chain)}` : ""}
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

function chainBadge(chain: string): string {
  if (chain === "sol") return "Solana";
  if (chain === "evm") return "Ethereum";
  if (chain === "base") return "Base";
  if (chain === "btc") return "Bitcoin";
  return chain;
}
