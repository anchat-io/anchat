/**
 * TokenListRow — the canonical way a token is presented anywhere in the wallet.
 *
 * Extracted from WalletScreen so the wallet's own list and the send flow's token
 * picker render the SAME component rather than two look-alikes. They were
 * different before (the picker had smaller icons, no chain badge, no fiat value,
 * no 24h change) and any future tweak to one would have drifted from the other.
 * Sharing the component makes them identical by construction.
 *
 * The token amount reads through `compactAmount` (../compactAmount.ts), the one
 * compact formatter every wallet screen shares (three copies of it each
 * carried the trailing-zero pattern). The fiat formatters moved to
 * utils/currency.ts — three copies of `formatCurrency` had already drifted apart.
 */

import React from "react";
import { View, Text } from "react-native";
import { Image } from "expo-image";
import { useTheme } from "@/ui/theme";
import { Pressable } from "@/ui/motion";
import { PrivacyShield } from "@/features/touchReveal";
import type { TokenBalance } from "../hooks/useWalletBalance";
import type { Currency } from "../hooks/useWalletFlow";
import { formatCurrency } from "../utils/currency";
import { compactAmount, pendingIncomingLabel } from "../compactAmount";
import { changeDirection, signedPercent, UNKNOWN_TOTAL } from "../walletTotals";

type ChainKey = "sol" | "evm" | "base" | "btc";

const CHAIN_ICON: Record<ChainKey, string> = {
  sol: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/solana/info/logo.png",
  evm: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/info/logo.png",
  base: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/base/info/logo.png",
  btc: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/bitcoin/info/logo.png",
};

export function TokenListRow({
  token,
  onPress,
  styles,
  currency,
  eurRate,
  balancesHidden,
}: {
  token: TokenBalance;
  onPress: () => void;
  styles: any;
  currency: Currency;
  eurRate: number | null;
  balancesHidden: boolean;
}) {
  const { theme } = useTheme();
  const [imgError, setImgError] = React.useState(false);
  const showPlaceholder = !token.iconUrl || imgError;
  const chainKey = (token.chain ?? "sol") as ChainKey;
  const chainIconUrl = CHAIN_ICON[chainKey];
  // Show chain badge when the token icon doesn't already imply the chain.
  // Natives on sol/evm/btc carry their own chain identity in the icon (SOL logo = Solana, ETH logo = Ethereum mainnet, BTC logo = Bitcoin).
  // Base native ETH uses the SAME Ethereum icon so it needs the Base badge to disambiguate.
  const showChainBadge = !token.isNative || chainKey === "base";

  // The 24h change as a signed chip in the theme's success / error, no arrows.
  const priceChange = token.priceChange24h;
  const changeColor =
    priceChange == null
      ? theme.colors.textSecondary
      : changeDirection(priceChange) === "up"
        ? theme.colors.success
        : theme.colors.error;
  // A row says the 24h change as a percent alone: the amount and the "24h" are
  // the total's and the token screen's; "—" when it is not known.
  const changeText = priceChange == null ? UNKNOWN_TOTAL : signedPercent(priceChange);

  return (
    <Pressable onPress={onPress} feedback="overlay" style={styles.tokenListRow}>
      {/* clipChildren intentionally OFF: the chain L1 badge sits at the
          icon's bottom-right corner (right:-2, bottom:-2), which sticks
          past the wrapper's bounds. Clipping the wrapper to a 48px circle
          would crop the badge on reveal. The cover layer still has its
          own rounded shape internally for the blurred state. */}
      <PrivacyShield kind="image" coverBorderRadius={24}>
        <View style={styles.tokenListIconWrap}>
          {!showPlaceholder ? (
            <Image
              source={{ uri: token.iconUrl! }}
              style={styles.tokenListIcon}
              transition={150}
              onError={() => setImgError(true)}
            />
          ) : (
            <View style={styles.tokenListIconPlaceholder}>
              <Text style={styles.tokenListIconPlaceholderText}>{token.symbol.charAt(0)}</Text>
            </View>
          )}
          {showChainBadge && (
            <View style={styles.chainBadge}>
              <Image source={{ uri: chainIconUrl }} style={styles.chainBadgeImage} />
            </View>
          )}
        </View>
      </PrivacyShield>
      <View style={{ flex: 1 }}>
        <PrivacyShield kind="text">
          <Text style={styles.tokenListName} numberOfLines={1}>
            {token.name || token.symbol}
          </Text>
        </PrivacyShield>
        <PrivacyShield kind="text">
          <Text style={styles.tokenListSub} numberOfLines={1}>
            {balancesHidden
              ? "****"
              : token.balance === null
                ? `Balance unknown · ${token.symbol}`
                : `${compactAmount(token.balance)} ${token.symbol}` +
                  (token.pendingIncoming === undefined
                    ? ""
                    : ` · ${pendingIncomingLabel(token.pendingIncoming, token.symbol)}`)}
          </Text>
        </PrivacyShield>
      </View>
      <View style={styles.tokenListValueCol}>
        {token.usdValue != null && (
          <PrivacyShield kind="text">
            <Text style={styles.tokenListValue} numberOfLines={1}>
              {balancesHidden ? "****" : formatCurrency(token.usdValue, currency, eurRate)}
            </Text>
          </PrivacyShield>
        )}
        {!balancesHidden && (
          <PrivacyShield kind="text">
            <View style={[styles.tokenListChangeRow, { backgroundColor: `${changeColor}1F` }]}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: changeColor,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {changeText}
              </Text>
            </View>
          </PrivacyShield>
        )}
      </View>
    </Pressable>
  );
}
