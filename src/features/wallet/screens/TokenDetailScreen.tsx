/**
 * TokenDetailScreen (full-page route body)
 *
 * Renders inside a route at /wallet/token — takes a selected TokenBalance and
 * shows balance + price + activity filtered to this token. Navigation is
 * handled by the parent route file (router.back / emit events).
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import React, { useCallback, useMemo, useState } from "react";
import { View, Text, Image, Linking, Platform } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { PullToRefresh } from "@/ui/PullToRefresh";
import { LinearGradient } from "expo-linear-gradient";
import * as Clipboard from "expo-clipboard";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { InnerGlassHeader } from "@/ui";
import { useTheme } from "@/ui/theme";
import { Pressable, Spinner, fireHaptic, useDelayedFlag, useReducedMotion } from "@/ui/motion";
import {
  avatarCollapseStyle,
  ProfileTitlePanel,
  TITLE_AVATAR_SIZE,
  useProfileScroll,
} from "@/ui/ProfileIdentityCard";
import { heroOpacity, heroProgress } from "../heroCollapse";
import {
  walletContentTop,
  walletIconRange,
  walletPullOffset,
  WALLET_HERO_ICON,
} from "../walletLayout";
import { logger } from "@/infrastructure/logger";
import { useSolanaActivity, type ActivityItem } from "../hooks/useSolanaActivity";
import { useEvmActivity } from "../hooks/useEvmActivity";
import { BTC_ACTIVITY_PARTIAL, useBtcActivity } from "../hooks/useBtcActivity";
import type { TokenBalance } from "../hooks/useWalletBalance";
import type { FriendWallet } from "../hooks/useFriendWallets";
import { activityVerb } from "../activityLookalike";
import { activityCounterparty, truncateMiddle } from "../activityReceipt";
import { ActivityReceiptSheet } from "../components/ActivityReceiptSheet";
import { Toast, useToast } from "@/ui/Toast";
import { activityStatusView } from "../activityStatus";
import { activityPanelState } from "../activityPanel";
import { RelayPausedNotice } from "../components/RelayPausedNotice";
import { walletActivityLoadFailed, formatUserError } from "@/shared/errorMessages";
import type { Currency } from "../hooks/useWalletFlow";
import { formatCurrency, formatPrice } from "../utils/currency";
import { PrivacyShield } from "@/features/touchReveal";
import { compactAmount, pendingIncomingLabel } from "../compactAmount";
import { change24hText, holdingChange, showChangeChip } from "../walletTotals";
import { ACTION_ICON_SIZE } from "./WalletScreen.styles";
import { useWalletFreshness } from "../hooks/useWalletFreshness";

interface Props {
  token: TokenBalance;
  walletAddresses: { sol: string | null; evm: string | null; btc: string | null };
  friends: FriendWallet[];
  currency: Currency;
  eurRate: number | null;
  onSend: (token: TokenBalance) => void;
  onReceive: () => void;
  onClose: () => void;
  onRefresh?: () => Promise<void> | void;
  styles: any;
}

function formatShortDate(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return "—";
  }
}

/** The balance block's own padding above the icon. */
const BALANCE_BLOCK_PADDING = 18;

// ── About card styles ──
const aboutCardStyle = {
  backgroundColor: "rgba(255,255,255,0.04)",
  borderRadius: 14,
  paddingHorizontal: 14,
  overflow: "hidden" as const,
} as const;
const aboutRowStyle = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  justifyContent: "space-between" as const,
  paddingVertical: 14,
  gap: 12,
};
const aboutLabelStyle = {
  fontSize: 14,
  color: "rgba(255,255,255,0.55)",
};
const aboutValueStyle = {
  fontSize: 14,
  color: "#fff",
  fontWeight: "600" as const,
};
const aboutDividerStyle = {
  height: 1,
  backgroundColor: "rgba(255,255,255,0.06)",
};

export function TokenDetailScreen({
  token,
  walletAddresses,
  friends,
  currency,
  eurRate,
  onSend,
  onReceive,
  onClose,
  onRefresh,
  styles,
}: Props) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { toast, showToast } = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const reduced = useReducedMotion();

  // The page starts under the bar by its real height (walletLayout.ts). The balance block's
  // icon (18 into the block) passes under the bar over `iconRange`: the title panel comes in
  // with it, as a friend's profile does, and a scroll stopping inside it settles at the nearer end.
  const contentTop = walletContentTop(insets.top);
  // Both platforms pad the content under the bar: the page rests at 0 (on iOS the
  // contentInset start was lost and the page opened scrolled up, the title stuck in).
  const restOffset = 0;
  const iconRange = walletIconRange(
    insets.top,
    (Platform.OS === "android" ? contentTop : 0) + BALANCE_BLOCK_PADDING,
  );
  const scroll = useProfileScroll(iconRange, restOffset);
  const scrollY = scroll.scrollY;
  const iconStyle = useAnimatedStyle(() =>
    avatarCollapseStyle(
      scrollY.value,
      iconRange.from,
      iconRange.to,
      WALLET_HERO_ICON,
      TITLE_AVATAR_SIZE,
      reduced,
    ),
  );
  const textStyle = useAnimatedStyle(() => {
    const p = heroProgress(scrollY.value, 0);
    if (reduced) return { opacity: heroOpacity(p) };
    return {
      opacity: heroOpacity(p),
      transform: [{ translateY: Math.max(0, scrollY.value) * 0.35 }, { scale: 1 - p * 0.35 }],
    };
  });

  const solAct = useSolanaActivity(token.chain === "sol" ? walletAddresses.sol : null);
  const evmActChainId = token.chain === "evm" ? 1 : token.chain === "base" ? 8453 : 0;
  const evmAct = useEvmActivity(evmActChainId ? walletAddresses.evm : null, evmActChainId || 1);
  const btcAct = useBtcActivity(token.chain === "btc" ? walletAddresses.btc : null);

  const activeAct = token.chain === "sol" ? solAct : token.chain === "btc" ? btcAct : evmAct;

  const tokenActivity = useMemo<ActivityItem[]>(() => {
    const all = activeAct.items;
    return (
      all
        // A failed send stays in the list, labelled "Failed".
        .filter(tx => {
          if (token.isNative)
            return tx.tokenSymbol?.toUpperCase() === token.symbol.toUpperCase() && !tx.tokenMint;
          if (token.contractAddress) {
            return tx.tokenMint?.toLowerCase() === token.contractAddress.toLowerCase();
          }
          return tx.tokenSymbol?.toUpperCase() === token.symbol.toUpperCase();
        })
        .slice(0, 30)
    );
  }, [token, activeAct.items]);

  const activityPanel = activityPanelState({
    rowCount: tokenActivity.length,
    loading: activeAct.loading,
    error: activeAct.error,
    pausedUntil: activeAct.pausedUntil,
  });

  const activitySpinner = useDelayedFlag(activityPanel === "loading");

  // The receipt sheet: the row stays while the sheet leaves.
  const [receiptTx, setReceiptTx] = useState<ActivityItem | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const openReceipt = useCallback((tx: ActivityItem) => {
    setReceiptTx(tx);
    setReceiptOpen(true);
  }, []);

  const copyToClipboard = useCallback(
    (val: string, label: string) => {
      Clipboard.setStringAsync(val)
        .then(() => {
          fireHaptic("success");
          showToast(`${label} copied`);
        })
        .catch((error: unknown) => {
          logger.warn("wallet.copy_failed", { what: label, error: String(error) });
        });
    },
    [showToast],
  );

  // The token screen gains focus, or the app comes to the front while it is
  // focused (F18b): the balances first (`onRefresh` is the trigger read here, each
  // chain in its backoff), then the activity. One read per edge; an edge during a
  // read in flight joins it (walletFreshness.ts).
  useWalletFreshness(`token:${token.chain ?? "sol"}`, async () => {
    const balances = onRefresh ? Promise.resolve(onRefresh()) : Promise.resolve();
    await Promise.all([balances, activeAct.refresh()]);
  });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        onRefresh ? Promise.resolve(onRefresh()) : Promise.resolve(),
        activeAct.refresh(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh, activeAct]);

  const chainLabel =
    token.chain === "sol"
      ? "Solana"
      : token.chain === "evm"
        ? "Ethereum"
        : token.chain === "base"
          ? "Base"
          : "Bitcoin";

  const priceChange = token.priceChange24h;
  const changeColor =
    priceChange == null ? "rgba(255,255,255,0.5)" : priceChange >= 0 ? "#10b981" : "#ef4444";
  // Drawn only with a known change and a value that is not zero: never a lone dash.
  const holding = holdingChange(token.usdValue, priceChange);
  const changeView = showChangeChip(holding, token.usdValue) ? holding : null;
  const changeText = change24hText(changeView, abs => formatCurrency(abs, currency, eurRate));

  return (
    <View style={{ flex: 1, backgroundColor: "#000" }}>
      <PullToRefresh
        refreshing={refreshing}
        onRefresh={handleRefresh}
        offsetTop={walletPullOffset(insets.top)}
        restOffset={restOffset}
        animatedList
      >
        <Animated.ScrollView
          ref={scroll.scrollRef}
          onScroll={scroll.onScroll}
          onLayout={scroll.onLayout}
          onContentSizeChange={scroll.onContentSizeChange}
          scrollEventThrottle={16}
          contentContainerStyle={{
            paddingBottom: 120,
            paddingTop: contentTop,
          }}
          automaticallyAdjustContentInsets={false}
          showsVerticalScrollIndicator={false}
        >
          <View style={{ paddingHorizontal: 20 }}>
            {/* Balance block */}
            <View style={{ alignItems: "center", paddingVertical: BALANCE_BLOCK_PADDING }}>
              {/* clipChildren OFF: the chain L1 badge overhangs the icon's
                bottom-right corner; clipping would crop it on reveal. */}
              <Animated.View style={iconStyle}>
                <PrivacyShield kind="image" coverBorderRadius={36} style={{ marginBottom: 14 }}>
                  <View style={{ width: 72, height: 72 }}>
                    {token.iconUrl ? (
                      <Image
                        source={{ uri: token.iconUrl }}
                        style={{ width: 72, height: 72, borderRadius: 36 }}
                      />
                    ) : (
                      <View
                        style={{
                          width: 72,
                          height: 72,
                          borderRadius: 36,
                          backgroundColor: "rgba(255,255,255,0.08)",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 26,
                            fontWeight: "700",
                            color: "rgba(255,255,255,0.8)",
                          }}
                        >
                          {token.symbol.charAt(0)}
                        </Text>
                      </View>
                    )}
                    {(!token.isNative || token.chain === "base") && (
                      <View
                        style={{
                          position: "absolute",
                          right: -2,
                          bottom: -2,
                          width: 28,
                          height: 28,
                          borderRadius: 14,
                          backgroundColor: "#000",
                          borderWidth: 3,
                          borderColor: "#000",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Image
                          source={{
                            uri:
                              token.chain === "sol"
                                ? "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/solana/info/logo.png"
                                : token.chain === "base"
                                  ? "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/base/info/logo.png"
                                  : token.chain === "btc"
                                    ? "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/bitcoin/info/logo.png"
                                    : "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/info/logo.png",
                          }}
                          style={{ width: 22, height: 22, borderRadius: 11 }}
                        />
                      </View>
                    )}
                  </View>
                </PrivacyShield>
              </Animated.View>
              <Animated.View style={[{ alignItems: "center" }, textStyle]}>
                <PrivacyShield kind="text">
                  <Text style={{ fontSize: 28, fontWeight: "700", color: "#fff" }}>
                    {token.balance === null
                      ? `Balance unknown · ${token.symbol}`
                      : `${compactAmount(token.balance)} ${token.symbol}`}
                  </Text>
                </PrivacyShield>
                {token.pendingIncoming !== undefined && (
                  <PrivacyShield kind="text">
                    <Text style={{ fontSize: 14, color: "rgba(255,255,255,0.55)", marginTop: 4 }}>
                      {pendingIncomingLabel(token.pendingIncoming, token.symbol)}
                    </Text>
                  </PrivacyShield>
                )}
                {token.usdValue != null && (
                  <PrivacyShield kind="text">
                    <Text style={{ fontSize: 16, color: "rgba(255,255,255,0.7)", marginTop: 4 }}>
                      ≈ {formatCurrency(token.usdValue, currency, eurRate)}
                    </Text>
                  </PrivacyShield>
                )}
                {token.priceUsd != null && (
                  <View
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 12 }}
                  >
                    <PrivacyShield kind="text">
                      <Text style={{ fontSize: 13, color: "rgba(255,255,255,0.6)" }}>
                        {formatPrice(token.priceUsd, currency, eurRate)} / {token.symbol}
                      </Text>
                    </PrivacyShield>
                    {changeView && (
                      <PrivacyShield kind="text">
                        <Text style={{ fontSize: 13, fontWeight: "600", color: changeColor }}>
                          {changeText}
                        </Text>
                      </PrivacyShield>
                    )}
                  </View>
                )}
              </Animated.View>
            </View>

            {/* Actions */}
            <View style={{ flexDirection: "row", gap: 10, marginTop: 8 }}>
              <Pressable
                onPress={() => onSend(token)}
                style={[styles.actionButton, styles.sendButton, { flex: 1 }]}
              >
                <IconSymbol
                  name="arrow.up.right"
                  size={ACTION_ICON_SIZE}
                  color={theme.colors.primary}
                />
                <Text style={[styles.actionButtonText, styles.sendButtonText]}>Send</Text>
              </Pressable>
              <Pressable
                onPress={onReceive}
                style={[styles.actionButton, styles.receiveButton, { flex: 1 }]}
              >
                <IconSymbol
                  name="arrow.down.left"
                  size={ACTION_ICON_SIZE}
                  color={theme.colors.text}
                />
                <Text style={[styles.actionButtonText, styles.receiveButtonText]}>Receive</Text>
              </Pressable>
            </View>

            {/* About */}
            <Text style={[styles.detailSectionTitle, { marginTop: 28 }]}>About</Text>
            <View style={aboutCardStyle}>
              {token.contractAddress && (
                <>
                  <Pressable
                    onPress={() =>
                      copyToClipboard(
                        token.contractAddress!,
                        token.chain === "sol" ? "Mint" : "Contract",
                      )
                    }
                    feedback="overlay"
                    style={aboutRowStyle}
                  >
                    <Text style={aboutLabelStyle}>
                      {token.chain === "sol" ? "Mint" : "Contract"}
                    </Text>
                    <View
                      style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}
                    >
                      <PrivacyShield kind="text">
                        <Text style={aboutValueStyle} numberOfLines={1}>
                          {truncateMiddle(token.contractAddress)}
                        </Text>
                      </PrivacyShield>
                      <IconSymbol name="doc.on.doc" size={13} color="rgba(255,255,255,0.5)" />
                    </View>
                  </Pressable>
                  <View style={aboutDividerStyle} />
                </>
              )}
              <View style={aboutRowStyle}>
                <Text style={aboutLabelStyle}>Chain</Text>
                <Text style={aboutValueStyle}>{chainLabel}</Text>
              </View>
              {token.decimals != null && (
                <>
                  <View style={aboutDividerStyle} />
                  <View style={aboutRowStyle}>
                    <Text style={aboutLabelStyle}>Decimals</Text>
                    <Text style={aboutValueStyle}>{token.decimals}</Text>
                  </View>
                </>
              )}
              {token.contractAddress &&
                token.chain !== "btc" &&
                (() => {
                  const explorer =
                    token.chain === "sol"
                      ? `https://solscan.io/token/${token.contractAddress}`
                      : token.chain === "base"
                        ? `https://basescan.org/token/${token.contractAddress}`
                        : `https://etherscan.io/token/${token.contractAddress}`;
                  const explorerLabel =
                    token.chain === "sol"
                      ? "Solscan"
                      : token.chain === "base"
                        ? "BaseScan"
                        : "Etherscan";
                  return (
                    <>
                      <View style={aboutDividerStyle} />
                      <Pressable
                        onPress={() => {
                          beginAppExcursion("browser");
                          Linking.openURL(explorer).catch(() => {});
                        }}
                        feedback="overlay"
                        style={aboutRowStyle}
                      >
                        <Text style={aboutLabelStyle}>Explorer</Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text style={[aboutValueStyle, { color: "#3B82F6" }]}>
                            {explorerLabel}
                          </Text>
                          <IconSymbol name="arrow.up.right" size={13} color="#3B82F6" />
                        </View>
                      </Pressable>
                    </>
                  );
                })()}
            </View>

            {/* Recent activity */}
            <Text style={[styles.sectionTitle, { marginTop: 28 }]}>Recent Activity</Text>
            {token.chain === "btc" && btcAct.partial && (
              <Text style={[styles.emptyText, { paddingHorizontal: 16, paddingBottom: 8 }]}>
                {BTC_ACTIVITY_PARTIAL}
              </Text>
            )}
            {activityPanel === "loading" ? (
              <View style={styles.emptyContainer}>
                {activitySpinner && <Spinner size={20} tone="muted" />}
              </View>
            ) : activityPanel === "paused" && activeAct.pausedUntil !== null ? (
              <RelayPausedNotice
                pausedUntil={activeAct.pausedUntil}
                onRetry={() => {
                  activeAct.refresh().catch(() => {});
                }}
                containerStyle={[styles.emptyContainer, { paddingVertical: 24, gap: 12 }]}
                textStyle={styles.emptyText}
              />
            ) : activityPanel === "error" ? (
              <View style={[styles.emptyContainer, { paddingVertical: 24, gap: 12 }]}>
                <Text style={styles.emptyText}>{formatUserError(walletActivityLoadFailed)}</Text>
                <Pressable
                  onPress={() => {
                    activeAct.refresh().catch(() => {});
                  }}
                  style={{
                    paddingHorizontal: 18,
                    paddingVertical: 8,
                    borderRadius: 10,
                    backgroundColor: "rgba(255,255,255,0.1)",
                  }}
                >
                  <Text style={{ color: "rgba(255,255,255,0.9)", fontWeight: "600", fontSize: 14 }}>
                    Retry
                  </Text>
                </Pressable>
              </View>
            ) : activityPanel === "empty" ? (
              <View style={[styles.emptyContainer, { paddingVertical: 30 }]}>
                <Text style={styles.emptyText}>No activity yet</Text>
              </View>
            ) : (
              tokenActivity.map((tx, idx) => (
                <React.Fragment key={`${tx.hash}-${idx}`}>
                  <TokenActivityRow
                    tx={tx}
                    friends={friends}
                    styles={styles}
                    onOpen={openReceipt}
                  />
                  {idx < tokenActivity.length - 1 && <View style={styles.separator} />}
                </React.Fragment>
              ))
            )}
          </View>
        </Animated.ScrollView>
      </PullToRefresh>

      {/* Shadow backdrops (header + footer) */}
      <LinearGradient
        colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.headerBackdropAndroid : styles.headerBackdropIos}
        pointerEvents="none"
      />
      <LinearGradient
        colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.footerBackdropAndroid : styles.footerBackdropIos}
        pointerEvents="none"
      />

      <InnerGlassHeader
        title={token.name || token.symbol}
        overCover
        coverTitle={
          <ProfileTitlePanel
            avatar={
              token.iconUrl ? (
                <Image
                  source={{ uri: token.iconUrl }}
                  style={{
                    width: TITLE_AVATAR_SIZE,
                    height: TITLE_AVATAR_SIZE,
                    borderRadius: TITLE_AVATAR_SIZE / 2,
                  }}
                />
              ) : (
                <View
                  style={{
                    width: TITLE_AVATAR_SIZE,
                    height: TITLE_AVATAR_SIZE,
                    borderRadius: TITLE_AVATAR_SIZE / 2,
                    backgroundColor: "rgba(255,255,255,0.08)",
                  }}
                />
              )
            }
            name={token.name || token.symbol}
            scrollY={scrollY}
            from={iconRange.from}
            to={iconRange.to}
          />
        }
        onBackPress={onClose}
      />

      <Toast toast={toast} belowHeader={72} />

      <ActivityReceiptSheet
        tx={receiptTx}
        visible={receiptOpen}
        friends={friends}
        onClose={() => setReceiptOpen(false)}
        onClosed={() => setReceiptTx(null)}
      />
    </View>
  );
}

function TokenActivityRow({
  tx,
  friends,
  styles,
  onOpen,
}: {
  tx: ActivityItem;
  friends: FriendWallet[];
  styles: any;
  onOpen: (tx: ActivityItem) => void;
}) {
  const isSwap = tx.direction === "swap";
  const isReceive = tx.direction === "in";
  const view = activityStatusView(tx.status);
  const statusColor = view.color ?? (isSwap ? "#f59e0b" : isReceive ? "#10b981" : "#3B82F6");
  // A lookalike of an address the user sent to is named as such and never by its
  // own address; a friend is matched by the exact address only.
  const counterparty = activityCounterparty(tx, friends);
  const counterpartyLabel = counterparty.text;
  const counterpartyPhrase = counterparty.suspicious
    ? counterpartyLabel
    : `${isReceive ? "from " : "to "}${counterpartyLabel}`;

  return (
    <Pressable
      onPress={() => onOpen(tx)}
      feedback="overlay"
      style={styles.tokenRow}
      accessibilityRole="button"
    >
      <View
        style={[
          styles.tokenIcon,
          styles.tokenIconPlaceholder,
          { backgroundColor: `${statusColor}22` },
        ]}
      >
        {view.busy ? (
          <Spinner size={18} tone="muted" />
        ) : (
          <IconSymbol
            name={
              isSwap ? "arrow.left.arrow.right" : isReceive ? "arrow.down.left" : "arrow.up.right"
            }
            size={16}
            color={statusColor}
          />
        )}
      </View>
      <View style={styles.tokenInfo}>
        <PrivacyShield kind="text">
          <Text style={styles.tokenName} numberOfLines={1}>
            {isSwap ? `Swapped to ${tx.swapTo?.symbol || ""}` : activityVerb(tx)}
          </Text>
        </PrivacyShield>
        <PrivacyShield kind="text">
          <Text
            style={[styles.tokenSymbol, counterparty.suspicious && { color: "#f59e0b" }]}
            numberOfLines={1}
          >
            {(tx.status === "confirmed" ? "" : `${view.label} · `) +
              (isSwap
                ? formatShortDate(tx.timestamp)
                : `${counterpartyPhrase} · ${formatShortDate(tx.timestamp)}`)}
          </Text>
        </PrivacyShield>
      </View>
      <PrivacyShield kind="text">
        <Text
          style={[
            styles.tokenBalance,
            { color: view.color ?? (isReceive || isSwap ? "#10b981" : "#fff") },
            view.struck && { textDecorationLine: "line-through" },
          ]}
          numberOfLines={1}
        >
          {isReceive || isSwap ? "+" : "−"}
          {compactAmount(tx.amount)} {tx.tokenSymbol}
        </Text>
      </PrivacyShield>
    </Pressable>
  );
}
