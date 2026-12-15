/**
 * ChainDetailScreen (full-page route body)
 *
 * Renders at /wallet/chain — shows native balance, send/receive actions,
 * NFTs grouped by collection (non-BTC), and recent activity.
 *
 * W-B: the hero (balance, 24h, copy address) collapses into the bar
 * as the page scrolls, with the compact balance inside its PrivacyShield; Send and
 * Receive stay pinned under the bar. A collection of several NFTs is a stacked
 * card that opens a grid sheet, a single NFT shows directly; the section exists
 * only while the chain holds NFTs (or is loading them, or failed to). An activity
 * row opens its receipt in a sheet, and the activity is grouped by day.
 */

import { BlurView } from "expo-blur";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, Text, ScrollView, Platform, StyleSheet } from "react-native";
import { PullToRefresh } from "@/ui/PullToRefresh";
import Animated, {
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import * as Clipboard from "expo-clipboard";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { InnerGlassHeader } from "@/ui";
import { useTheme, type Theme } from "@/ui/theme";
import {
  BusyLabel,
  Pressable,
  Spinner,
  fireHaptic,
  useDelayedFlag,
  useReducedMotion,
} from "@/ui/motion";
import { logger } from "@/infrastructure/logger";
import { useCachedNFTs } from "../hooks/useCachedNFTs";
import { useWalletFreshness } from "../hooks/useWalletFreshness";
import { usePendingNftSendKeys, nftPendingKey } from "../state/pendingTxStore";
import { useSolanaActivity, type ActivityItem } from "../hooks/useSolanaActivity";
import { useEvmActivity } from "../hooks/useEvmActivity";
import { BTC_ACTIVITY_PARTIAL, useBtcActivity } from "../hooks/useBtcActivity";
import type { TokenBalance, ChainBalanceFailure } from "../hooks/useWalletBalance";
import { ChainBalanceNotice } from "../components/ChainBalanceNotice";
import { PricesPausedNotice } from "../components/PricesPausedNotice";
import { PrivacyShield } from "@/features/touchReveal";
import type { FriendWallet } from "../hooks/useFriendWallets";
import { activityVerb } from "../activityLookalike";
import { activityStatusView } from "../activityStatus";
import { activityPanelState } from "../activityPanel";
import { activityCounterparty, activityDayGroups, truncateMiddle } from "../activityReceipt";
import { RelayPausedNotice } from "../components/RelayPausedNotice";
import { ActivityReceiptSheet } from "../components/ActivityReceiptSheet";
import { NftCollectionSheet, type NftCollectionView } from "../components/NftCollectionSheet";
import { Toast, useToast } from "@/ui/Toast";
import { walletActivityLoadFailed, formatUserError } from "@/shared/errorMessages";
import { formatCurrency, formatPrice } from "../utils/currency";
import type { Currency } from "../hooks/useWalletFlow";
import type { SelectedNft } from "../state/walletSelectionStore";
import { isSpamNft, nftSpamRule } from "../utils/spamFilter";
import { nftChainOfSdkId, nftSectionState } from "../nftChains";
import { logHiddenNft } from "../nftDiagnostics";
import { nftKey, useVisibilityPrefs } from "../state/hiddenItemsStore";
import { NFTManagementSheet } from "../components/NFTManagementSheet";
import { compactAmount, pendingIncomingLabel } from "../compactAmount";
import { ACTION_ICON_SIZE } from "./WalletScreen.styles";
import {
  change24hText,
  changeDirection,
  holdingChange,
  showChangeChip,
  splitCents,
} from "../walletTotals";
import {
  walletBarBottom,
  walletContentTop,
  walletIconRange,
  walletPullOffset,
  WALLET_HERO_ICON,
} from "../walletLayout";
import {
  avatarCollapseStyle,
  ProfileTitlePanel,
  TITLE_AVATAR_SIZE,
  useProfileScroll,
} from "@/ui/ProfileIdentityCard";
import { heroCollapsed, heroOpacity, heroProgress, pinTranslate } from "../heroCollapse";

type ChainKey = "sol" | "evm" | "base" | "btc";

interface Props {
  chainKey: ChainKey;
  tokens: TokenBalance[];
  walletAddresses: { sol: string | null; evm: string | null; btc: string | null };
  friends: FriendWallet[];
  currency: Currency;
  eurRate: number | null;
  onSendNative: () => void;
  onReceive: () => void;
  onOpenToken: (token: TokenBalance) => void;
  onOpenNft: (nft: SelectedNft) => void;
  onClose: () => void;
  onRefresh?: () => Promise<void> | void;
  /**
   * The balances' trigger read (each chain in its backoff), asked first at a focus
   * or foreground edge (F18b); `onRefresh` is the person's pull.
   */
  onFreshen?: () => Promise<void>;
  /** This chain's failed balance read, if any, and the user's Retry. */
  balanceFailure?: ChainBalanceFailure;
  onRetryBalance?: () => Promise<void>;
  /** When the account's prices budget pause ends (ms), or null (oh.RelayPrices). */
  pricesPausedUntil?: number | null;
  styles: any;
}

const CHAIN_LABEL: Record<ChainKey, string> = {
  sol: "Solana",
  evm: "Ethereum",
  base: "Base",
  btc: "Bitcoin",
};

/** The icon's top within the hero (its top padding). */
const HERO_ICON_TOP = 10;

const BASE_LOGO =
  "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/base/info/logo.png";

/** How long the pill says "Copied" (time on screen, not an animation). */
const COPIED_VISIBLE_MS = 1500;

/** The NFT card's side on the page, in points. */
const NFT_CARD = 118;

function chainKeyToSdkChain(k: ChainKey): string | number {
  if (k === "sol") return "solana";
  if (k === "evm") return 1;
  if (k === "base") return 8453;
  return "bitcoin";
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  } catch {
    return "—";
  }
}

function nftItemKey(nft: any): string {
  return `${nft.contractAddress}-${nft.tokenId}`;
}

/**
 * Every NFT image on this page is drawn here: the NFT's public remote image, as
 * the carousel drew it, inside its PrivacyShield (the plain-media gate lists
 * this file for exactly that).
 */
function NftThumb({ nft, size, radius }: { nft: any; size: number; radius: number }) {
  return (
    <PrivacyShield kind="image" coverBorderRadius={radius}>
      {nft.imageUri ? (
        <Image
          source={{ uri: nft.imageUri }}
          style={{ width: size, height: size, borderRadius: radius }}
          contentFit="cover"
          cachePolicy="memory-disk"
          transition={150}
          recyclingKey={nftItemKey(nft)}
        />
      ) : (
        <View
          style={{
            width: size,
            height: size,
            borderRadius: radius,
            backgroundColor: "rgba(255,255,255,0.06)",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <IconSymbol name="photo" size={size / 4} color="rgba(255,255,255,0.25)" />
        </View>
      )}
    </PrivacyShield>
  );
}

/** Android cannot blur what scrolls behind the pinned buttons (see the buttons): it backs them. */
const ANDROID_BACKED = Platform.OS === "android";

export function ChainDetailScreen({
  chainKey,
  tokens,
  walletAddresses,
  friends,
  currency,
  eurRate,
  onSendNative,
  onReceive,
  onOpenNft,
  onClose,
  onRefresh,
  onFreshen,
  balanceFailure,
  pricesPausedUntil,
  onRetryBalance,
  styles,
}: Props) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const local = useMemo(() => createChainStyles(theme), [theme]);
  const reduced = useReducedMotion();
  const [refreshing, setRefreshing] = useState(false);
  const { toast, showToast } = useToast();
  const [addressCopied, setAddressCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );

  const solAct = useSolanaActivity(chainKey === "sol" ? walletAddresses.sol : null);
  const evmChainId = chainKey === "evm" ? 1 : chainKey === "base" ? 8453 : 0;
  const evmAct = useEvmActivity(evmChainId ? walletAddresses.evm : null, evmChainId || 1);
  const btcAct = useBtcActivity(chainKey === "btc" ? walletAddresses.btc : null);
  const act = chainKey === "sol" ? solAct : chainKey === "btc" ? btcAct : evmAct;

  const {
    nfts: allNfts,
    chains: nftChains,
    refetch: refetchNfts,
    rereadOnEdge: rereadNftsOnEdge,
  } = useCachedNFTs();
  // NFTs with an in-flight send — shown "Sending…" + not re-tappable until the
  // tx confirms (then the by-address read drops them). Transient overlay over
  // the on-chain truth, never a separate store.
  const sendingNftKeys = usePendingNftSendKeys();
  const isSending = useCallback(
    (nft: any) => sendingNftKeys.has(nftPendingKey(nft.chain, nft.contractAddress, nft.tokenId)),
    [sendingNftKeys],
  );
  const chainSdkId = chainKeyToSdkChain(chainKey);
  // Only THIS chain's read: its phase (loading, failed, empty …) is its own, so a
  // degraded Base never makes the Solana tab show "Could not load NFTs", and a
  // Solana failure shows Retry even while another chain holds NFTs.
  const nftChain = nftChainOfSdkId(chainSdkId);
  const nftPhase = nftChain ? nftChains[nftChain].phase : "absent";
  const nftsLoading = nftPhase === "loading" || nftPhase === "waiting";
  const prefs = useVisibilityPrefs(); // subscribe for reactivity
  const chainNfts = useMemo(
    () => (allNfts || []).filter((n: any) => n.chain === chainSdkId),
    [allNfts, chainSdkId],
  );
  const nfts = useMemo(
    () =>
      chainNfts.filter((n: any) => {
        const key = nftKey(n);
        const pref = prefs.nfts[key];
        if (pref === "hidden") return false;
        if (pref === "shown") return true;
        return !isSpamNft(n);
      }),
    [chainNfts, prefs.nfts],
  );
  // Diagnostics: each NFT not drawn, and why — the person's choice or the
  // spam rule that matched. Said when the hidden set changes.
  const hiddenSig = useRef("");
  useEffect(() => {
    const shown = new Set(nfts.map((n: any) => nftKey(n)));
    const hidden = chainNfts.filter((n: any) => !shown.has(nftKey(n)));
    const sig = hidden.map((n: any) => nftKey(n)).join(",");
    if (sig === hiddenSig.current) return;
    hiddenSig.current = sig;
    for (const n of hidden) {
      const rule = prefs.nfts[nftKey(n)] === "hidden" ? null : nftSpamRule(n);
      logHiddenNft(
        n.tokenId ? `${n.contractAddress}:${n.tokenId}` : n.contractAddress,
        rule ? { by: "spam", rule } : { by: "pref" },
      );
    }
  }, [chainNfts, nfts, prefs.nfts]);
  const [manageNftsVisible, setManageNftsVisible] = useState(false);
  const nftCollections = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const n of nfts) {
      const key = n.collectionName || "Other";
      const arr = map.get(key) ?? [];
      arr.push(n);
      map.set(key, arr);
    }
    return Array.from(map.entries()).map(([name, items]) => ({ name, items }));
  }, [nfts]);

  // The collection open in the grid sheet, and the NFT picked there (opened once
  // the sheet is gone).
  const [openCollection, setOpenCollection] = useState<NftCollectionView<any> | null>(null);
  const [collectionVisible, setCollectionVisible] = useState(false);
  const [pickedNft, setPickedNft] = useState<any | null>(null);

  const chainTokens = useMemo(
    () => tokens.filter(t => (t.chain || "sol") === chainKey),
    [tokens, chainKey],
  );
  const nativeToken = chainTokens.find(t => t.isNative) || null;

  // Every row the chain returned, a failed send included: it carries the "Failed"
  // label (activityStatusView) instead of being left out.
  const visibleActivity = act.items;
  const activityPanel = activityPanelState({
    rowCount: visibleActivity.length,
    loading: act.loading,
    error: act.error,
    pausedUntil: act.pausedUntil,
  });
  const activityGroups = useMemo(
    () => activityDayGroups(visibleActivity, Date.now()),
    [visibleActivity],
  );
  const activitySpinner = useDelayedFlag(activityPanel === "loading");
  const nftsSpinner = useDelayedFlag(nftsLoading && nfts.length === 0);

  // The receipt sheet: the row stays while the sheet leaves.
  const [receiptTx, setReceiptTx] = useState<ActivityItem | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const openReceipt = useCallback((tx: ActivityItem) => {
    setReceiptTx(tx);
    setReceiptOpen(true);
  }, []);

  const copyAddress = useCallback(
    (addr: string) => {
      Clipboard.setStringAsync(addr)
        .then(() => {
          fireHaptic("success");
          setAddressCopied(true);
          showToast("Address copied");
          if (copiedTimer.current) clearTimeout(copiedTimer.current);
          copiedTimer.current = setTimeout(() => setAddressCopied(false), COPIED_VISIBLE_MS);
        })
        .catch((error: unknown) => {
          logger.warn("wallet.copy_failed", { what: "address", error: String(error) });
        });
    },
    [showToast],
  );

  // The chain screen gains focus, or the app comes to the front while it is
  // focused (F18b): its balances first, then its activity and NFTs. One read per
  // edge; an edge during a read in flight joins it (walletFreshness.ts).
  useWalletFreshness(`chain:${chainKey}`, async () => {
    const balances = onFreshen ? onFreshen() : Promise.resolve();
    if (nftChain) rereadNftsOnEdge(nftChain);
    await Promise.all([balances, act.refresh()]);
  });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        onRefresh ? Promise.resolve(onRefresh()) : Promise.resolve(),
        act.refresh(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh, act]);

  const chainLabel = CHAIN_LABEL[chainKey];
  const showNFTs = chainKey !== "btc";
  const priceChange = nativeToken?.priceChange24h ?? null;
  const changeColor =
    priceChange == null
      ? theme.colors.textSecondary
      : changeDirection(priceChange) === "up"
        ? theme.colors.success
        : theme.colors.error;

  const addr =
    chainKey === "sol"
      ? walletAddresses.sol
      : chainKey === "btc"
        ? walletAddresses.btc
        : walletAddresses.evm;

  // ── The collapse (UI thread) ──
  // The page's content starts under the bar by the bar's real height (walletLayout.ts), padded
  // on both platforms, so every reading below is the same on both.
  const contentTop = walletContentTop(insets.top);
  // Both platforms pad the content under the bar: the page rests at 0 (on iOS the
  // contentInset start was lost and the page opened scrolled up, the title stuck in).
  const restOffset = 0;
  const pinAt = walletBarBottom(insets.top);
  // The hero's icon (10 below the hero's top) passes under the bar over this range: the title
  // panel comes in with it and a scroll stopping inside it settles at the nearer end.
  const [heroY, setHeroY] = useState(0);
  const iconRange = walletIconRange(insets.top, heroY + HERO_ICON_TOP);
  const scroll = useProfileScroll(iconRange, restOffset);
  const scrollY = scroll.scrollY;
  const actionsY = useSharedValue(0);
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
  const heroStyle = useAnimatedStyle(() => {
    const p = heroProgress(scrollY.value, 0);
    if (reduced) return { opacity: heroOpacity(p) };
    const pulled = Math.max(0, scrollY.value);
    return {
      opacity: heroOpacity(p),
      transform: [{ translateY: pulled * 0.35 }, { scale: 1 - p * 0.35 }],
    };
  });
  // Who takes a touch follows the collapse: crossing the line, not every frame.
  const [collapsed, setCollapsed] = useState(false);
  useAnimatedReaction(
    () => heroCollapsed(heroProgress(scrollY.value, 0)),
    (now, before) => {
      if (now !== before) runOnJS(setCollapsed)(now);
    },
  );
  const actionsStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: pinTranslate(scrollY.value + restOffset, actionsY.value, pinAt) }],
  }));

  const fiat =
    nativeToken?.usdValue != null
      ? splitCents(formatCurrency(nativeToken.usdValue, currency, eurRate))
      : null;
  const nativeAmount = nativeToken
    ? nativeToken.balance === null
      ? `Balance unknown · ${nativeToken.symbol}`
      : `${compactAmount(nativeToken.balance)} ${nativeToken.symbol}`
    : null;

  const nftCount = nfts.length;
  // The section is on every chain that has NFTs (not Bitcoin, not a chain locked
  // for the tier), in one of its states (nftChains.ts); Manage is reachable
  // whenever the chain holds an NFT, hidden or not.
  const nftSection = nftSectionState({
    phase: nftPhase,
    chainCount: chainNfts.length,
    visibleCount: nfts.length,
  });
  const nftSectionShown = showNFTs && nftSection.state.kind !== "none";
  const nftsHidden =
    nftSection.state.kind === "list" || nftSection.state.kind === "all-hidden"
      ? nftSection.state.hidden
      : 0;
  const nftShownSummary =
    nftCollections.length > 1
      ? `${nftCount} in ${nftCollections.length} collections`
      : nftCount > 0
        ? `${nftCount}`
        : null;
  const nftSummary =
    nftsHidden > 0 && nftShownSummary
      ? `${nftShownSummary} · ${nftsHidden} hidden`
      : nftShownSummary;

  const openNftDirect = (nft: any) => {
    if (isSending(nft)) return;
    onOpenNft(nft as SelectedNft);
  };

  return (
    <View style={[local.screen, { backgroundColor: theme.colors.background }]}>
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
          <View style={local.px}>
            {balanceFailure && onRetryBalance && (
              <ChainBalanceNotice failure={balanceFailure} onRetry={onRetryBalance} inset={0} />
            )}
            {pricesPausedUntil != null ? (
              <PricesPausedNotice pausedUntil={pricesPausedUntil} inset={0} />
            ) : null}
          </View>

          {/* Hero: the icon goes up into the bar's title panel as the page scrolls, the balance
              folds away with it */}
          <Animated.View
            style={local.hero}
            onLayout={e => setHeroY(e.nativeEvent.layout.y)}
            pointerEvents={collapsed ? "none" : "auto"}
          >
            {nativeToken?.iconUrl && (
              <Animated.View style={[local.heroIcon, iconStyle]}>
                {/* clipChildren OFF: the Base chain badge overhangs the
                   icon's bottom-right corner; clipping would crop it on
                   reveal. */}
                <PrivacyShield kind="image" coverBorderRadius={26} style={{ marginBottom: 10 }}>
                  <View style={{ width: 52, height: 52 }}>
                    <Image
                      source={{ uri: nativeToken.iconUrl }}
                      style={{ width: 52, height: 52, borderRadius: 26 }}
                      transition={150}
                    />
                    {chainKey === "base" && (
                      <View style={local.chainBadge}>
                        <Image
                          source={{ uri: BASE_LOGO }}
                          style={{ width: 16, height: 16, borderRadius: 8 }}
                        />
                      </View>
                    )}
                  </View>
                </PrivacyShield>
              </Animated.View>
            )}
            <Animated.View style={[local.heroText, heroStyle]}>
              {nativeToken && (
                <>
                  {fiat ? (
                    <>
                      <PrivacyShield kind="text">
                        <Text style={[local.heroValue, { color: theme.colors.text }]}>
                          {fiat.whole}
                          <Text style={[local.heroCents, { color: theme.colors.textSecondary }]}>
                            {fiat.cents}
                          </Text>
                        </Text>
                      </PrivacyShield>
                      <PrivacyShield kind="text">
                        <Text style={[local.heroSub, { color: theme.colors.textSecondary }]}>
                          {nativeAmount}
                        </Text>
                      </PrivacyShield>
                    </>
                  ) : (
                    <PrivacyShield kind="text">
                      <Text style={[local.heroAmount, { color: theme.colors.text }]}>
                        {nativeAmount}
                      </Text>
                    </PrivacyShield>
                  )}
                  {nativeToken?.pendingIncoming !== undefined && (
                    <PrivacyShield kind="text">
                      <Text style={[local.heroSub, { color: theme.colors.textSecondary }]}>
                        {pendingIncomingLabel(nativeToken.pendingIncoming, nativeToken.symbol)}
                      </Text>
                    </PrivacyShield>
                  )}
                  {/* Unit price + 24h change, laid out exactly as TokenDetailScreen
                  lays them out. This screen showed the change alone and never
                  read priceUsd at all, so the three coins a holder looks at
                  most -- SOL, ETH, BTC, the ones reached through this hero
                  rather than through a token row -- were the only ones in the
                  wallet with no price per unit. The number was always resolved;
                  only this screen never asked for it.

                  The change sits INSIDE the price block, as it does there: a
                  percentage with no price beside it is a percentage of nothing.
                  Same reason the two screens are one layout now and not two. */}
                  {nativeToken.priceUsd != null && (
                    <View style={local.priceBlock}>
                      <PrivacyShield kind="text">
                        <Text style={[local.priceText, { color: theme.colors.textSecondary }]}>
                          {formatPrice(nativeToken.priceUsd, currency, eurRate)} /{" "}
                          {nativeToken.symbol}
                        </Text>
                      </PrivacyShield>
                      {showChangeChip(
                        holdingChange(nativeToken.usdValue, priceChange),
                        nativeToken.usdValue,
                      ) && (
                        <PrivacyShield kind="text">
                          <View style={[local.chip, { backgroundColor: `${changeColor}1F` }]}>
                            <Text style={[local.chipText, { color: changeColor }]}>
                              {change24hText(
                                holdingChange(nativeToken.usdValue, priceChange),
                                abs => formatCurrency(abs, currency, eurRate),
                              )}
                            </Text>
                          </View>
                        </PrivacyShield>
                      )}
                    </View>
                  )}
                </>
              )}

              {/* Wallet address: a pill under the balance */}
              {addr && (
                <Pressable
                  onPress={() => copyAddress(addr)}
                  style={[
                    local.copyPill,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: addressCopied
                        ? `${theme.colors.success}66`
                        : theme.colors.border,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Copy address"
                >
                  <PrivacyShield kind="text">
                    <Text style={[local.copyAddr, { color: theme.colors.textSecondary }]}>
                      {truncateMiddle(addr, 4, 4)}
                    </Text>
                  </PrivacyShield>
                  <Text
                    style={[
                      local.copyAction,
                      { color: addressCopied ? theme.colors.success : theme.colors.primary },
                    ]}
                  >
                    {addressCopied ? "✓ Copied" : "Copy"}
                  </Text>
                </Pressable>
              )}
            </Animated.View>
          </Animated.View>

          {/* Actions: pinned under the bar */}
          <Animated.View
            // No backdrop: only the two buttons stay pinned, and what scrolls
            // passes behind them.
            style={[local.actions, actionsStyle]}
            onLayout={e => {
              actionsY.value = e.nativeEvent.layout.y;
            }}
          >
            <Pressable
              onPress={onSendNative}
              style={[
                styles.actionButton,
                styles.sendButton,
                local.pinnedButton,
                ANDROID_BACKED && local.pinnedButtonBacked,
              ]}
            >
              {/* A light blur behind each button: what scrolls under them reads
                  as passing behind, not through. Clipped to the button's own corners.
                  Android blurs only a target it is pointed at, and these buttons scroll
                  inside what would be blurred: a near-opaque dark backing there, the
                  button's own tint drawn over it, keeps text behind from showing through. */}
              {!ANDROID_BACKED && (
                <BlurView intensity={30} tint="dark" style={StyleSheet.absoluteFill} />
              )}
              {ANDROID_BACKED && (
                <View
                  pointerEvents="none"
                  style={[
                    StyleSheet.absoluteFill,
                    { backgroundColor: styles.sendButton.backgroundColor },
                  ]}
                />
              )}
              <IconSymbol
                name="arrow.up.right"
                size={ACTION_ICON_SIZE}
                color={theme.colors.primary}
              />
              <Text style={[styles.actionButtonText, styles.sendButtonText]}>Send</Text>
            </Pressable>
            <Pressable
              onPress={onReceive}
              style={[
                styles.actionButton,
                styles.receiveButton,
                local.pinnedButton,
                ANDROID_BACKED && local.pinnedButtonBacked,
              ]}
            >
              {!ANDROID_BACKED && (
                <BlurView intensity={30} tint="dark" style={StyleSheet.absoluteFill} />
              )}
              {ANDROID_BACKED && (
                <View
                  pointerEvents="none"
                  style={[
                    StyleSheet.absoluteFill,
                    { backgroundColor: styles.receiveButton.backgroundColor },
                  ]}
                />
              )}
              <IconSymbol
                name="arrow.down.left"
                size={ACTION_ICON_SIZE}
                color={theme.colors.text}
              />
              <Text style={[styles.actionButtonText, styles.receiveButtonText]}>Receive</Text>
            </Pressable>
          </Animated.View>

          <View style={local.px}>
            {/* NFTs by collection (not for BTC); the section exists only with NFTs */}
            {nftSectionShown && (
              <>
                <View style={local.sectionHeader}>
                  <View style={local.sectionTitleRow}>
                    <Text style={[local.sectionTitle, { color: theme.colors.textSecondary }]}>
                      NFTs
                    </Text>
                    {nftSummary ? (
                      <PrivacyShield kind="text">
                        <Text style={[local.sectionTitle, { color: theme.colors.textSecondary }]}>
                          {` · ${nftSummary}`}
                        </Text>
                      </PrivacyShield>
                    ) : null}
                  </View>
                  {nftSection.manage && (
                    <Pressable
                      onPress={() => setManageNftsVisible(true)}
                      hitSlop={10}
                      feedback="opacity"
                      style={local.gearButton}
                      accessibilityLabel="Manage NFTs"
                    >
                      <IconSymbol name="gearshape.fill" size={13} color="rgba(255,255,255,0.65)" />
                    </Pressable>
                  )}
                </View>
                {nftSection.state.kind === "loading" ? (
                  <View style={styles.emptyContainer}>
                    {nftsSpinner && <Spinner size={20} tone="muted" />}
                  </View>
                ) : nftSection.state.kind === "failed" ? (
                  // THIS chain's read failed with nothing to show — a genuine error,
                  // NOT an empty wallet. Offer Retry of this chain instead of a
                  // misleading "No NFTs" (never let a load failure
                  // masquerade as empty).
                  <View style={[styles.emptyContainer, { paddingVertical: 20, gap: 12 }]}>
                    <Text style={styles.emptyText}>Could not load NFTs</Text>
                    <Pressable
                      onPress={() => refetchNfts(nftChain ?? undefined)}
                      style={local.retryButton}
                    >
                      <Text style={local.retryText}>Retry</Text>
                    </Pressable>
                  </View>
                ) : nftSection.state.kind === "all-hidden" ? (
                  // Every NFT the chain holds is hidden: say how many, and the way
                  // to them (never "No NFTs on this chain").
                  <View style={[styles.emptyContainer, { paddingVertical: 20, gap: 12 }]}>
                    <Text style={styles.emptyText}>
                      {nftSection.state.hidden === 1
                        ? "1 NFT hidden"
                        : `All ${nftSection.state.hidden} NFTs hidden`}
                    </Text>
                    <Pressable
                      onPress={() => setManageNftsVisible(true)}
                      style={local.retryButton}
                      accessibilityLabel="Show hidden NFTs"
                    >
                      <Text style={local.retryText}>Manage</Text>
                    </Pressable>
                  </View>
                ) : nftSection.state.kind === "empty" ? (
                  <View style={[styles.emptyContainer, { paddingVertical: 20 }]}>
                    <Text style={styles.emptyText}>No NFTs on this chain</Text>
                  </View>
                ) : (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    style={local.nftRow}
                    contentContainerStyle={local.nftRowContent}
                  >
                    {nftCollections.map(coll =>
                      coll.items.length > 1 ? (
                        <NftStackCard
                          key={`coll-${coll.name}`}
                          collection={coll}
                          local={local}
                          theme={theme}
                          onPress={() => {
                            setOpenCollection(coll);
                            setCollectionVisible(true);
                          }}
                        />
                      ) : (
                        <NftSingleCard
                          key={`one-${nftItemKey(coll.items[0])}`}
                          nft={coll.items[0]}
                          sending={isSending(coll.items[0])}
                          local={local}
                          theme={theme}
                          onPress={() => openNftDirect(coll.items[0])}
                        />
                      ),
                    )}
                  </ScrollView>
                )}
              </>
            )}

            {/* Recent activity */}
            <View style={local.sectionHeader}>
              <Text style={[local.sectionTitle, { color: theme.colors.textSecondary }]}>
                Recent Activity
              </Text>
            </View>
            {chainKey === "btc" && btcAct.partial && (
              <Text style={[styles.emptyText, { paddingHorizontal: 16, paddingBottom: 8 }]}>
                {BTC_ACTIVITY_PARTIAL}
              </Text>
            )}
            {activityPanel === "loading" ? (
              <View style={styles.emptyContainer}>
                {activitySpinner && <Spinner size={20} tone="muted" />}
              </View>
            ) : activityPanel === "paused" && act.pausedUntil !== null ? (
              <RelayPausedNotice
                pausedUntil={act.pausedUntil}
                onRetry={() => {
                  act.refresh().catch(() => {});
                }}
                containerStyle={[styles.emptyContainer, { paddingVertical: 20, gap: 12 }]}
                textStyle={styles.emptyText}
              />
            ) : activityPanel === "error" ? (
              <View style={[styles.emptyContainer, { paddingVertical: 20, gap: 12 }]}>
                <Text style={styles.emptyText}>{formatUserError(walletActivityLoadFailed)}</Text>
                <Pressable
                  onPress={() => {
                    act.refresh().catch(() => {});
                  }}
                  style={local.retryButton}
                >
                  <Text style={local.retryText}>Retry</Text>
                </Pressable>
              </View>
            ) : activityPanel === "empty" ? (
              <View style={[styles.emptyContainer, { paddingVertical: 24 }]}>
                <Text style={styles.emptyText}>No activity yet</Text>
              </View>
            ) : (
              activityGroups.map(group => (
                <View key={`day-${group.label}`} style={local.dayGroup}>
                  <Text style={[local.dayLabel, { color: theme.colors.textSecondary }]}>
                    {group.label}
                  </Text>
                  <View
                    style={[local.dayCard, { backgroundColor: theme.colors.backgroundSecondary }]}
                  >
                    {group.items.map((tx, idx) => (
                      <React.Fragment key={`${tx.hash}-${idx}`}>
                        {idx > 0 && <View style={local.rowDivider} />}
                        <ChainActivityRow
                          tx={tx}
                          friends={friends}
                          styles={styles}
                          theme={theme}
                          onOpen={openReceipt}
                        />
                      </React.Fragment>
                    ))}
                  </View>
                </View>
              ))
            )}

            {act.hasMore && visibleActivity.length > 0 && (
              <Pressable
                onPress={() => {
                  act.loadMore().catch(() => {});
                }}
                busy={act.loading}
                style={styles.loadMoreButton}
              >
                <BusyLabel busy={act.loading} tone="muted">
                  <Text style={styles.loadMoreText}>Load more</Text>
                </BusyLabel>
              </Pressable>
            )}
          </View>
        </Animated.ScrollView>
      </PullToRefresh>

      {/* Shadow backdrops */}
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
        title={chainLabel}
        overCover
        coverTitle={
          nativeToken ? (
            <ProfileTitlePanel
              avatar={
                nativeToken.iconUrl ? (
                  <Image
                    source={{ uri: nativeToken.iconUrl }}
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
                      backgroundColor: theme.colors.surface,
                    }}
                  />
                )
              }
              name={chainLabel}
              scrollY={scrollY}
              from={iconRange.from}
              to={iconRange.to}
            />
          ) : undefined
        }
        onBackPress={onClose}
      />

      <Toast toast={toast} belowHeader={72} />

      <NFTManagementSheet
        visible={manageNftsVisible}
        onClose={() => setManageNftsVisible(false)}
        nfts={chainNfts}
        styles={styles}
      />

      <NftCollectionSheet
        collection={openCollection}
        visible={collectionVisible}
        onClose={() => setCollectionVisible(false)}
        onClosed={() => {
          setOpenCollection(null);
          const picked = pickedNft;
          setPickedNft(null);
          if (picked) openNftDirect(picked);
        }}
        keyOf={nftItemKey}
        nameOf={(nft: any) => nft.name || "Unnamed"}
        isSending={isSending}
        renderThumb={(nft: any, size: number) => <NftThumb nft={nft} size={size} radius={12} />}
        onPick={(nft: any) => {
          setPickedNft(nft);
          setCollectionVisible(false);
        }}
      />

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

/** A collection of several NFTs: a stacked card with its count. */
function NftStackCard({
  collection,
  local,
  theme,
  onPress,
}: {
  collection: { name: string; items: any[] };
  local: ChainStyles;
  theme: Theme;
  onPress: () => void;
}) {
  return (
    <Pressable onPress={onPress} style={local.nftCard} accessibilityLabel={collection.name}>
      <View style={local.stack}>
        <View style={[local.stackLayer, local.stackBack]} />
        <View style={[local.stackLayer, local.stackMid]} />
        <NftThumb nft={collection.items[0]} size={NFT_CARD} radius={16} />
        <View style={local.stackCount} pointerEvents="box-none">
          <PrivacyShield kind="text">
            <Text style={local.stackCountText}>{collection.items.length}</Text>
          </PrivacyShield>
        </View>
      </View>
      <PrivacyShield kind="text">
        <Text style={[local.nftName, { color: theme.colors.text }]} numberOfLines={1}>
          {collection.name}
        </Text>
      </PrivacyShield>
      <PrivacyShield kind="text">
        <Text style={[local.nftSub, { color: theme.colors.textSecondary }]}>
          {collection.items.length} items
        </Text>
      </PrivacyShield>
    </Pressable>
  );
}

/** A collection of one: the NFT itself, opened as before. */
function NftSingleCard({
  nft,
  sending,
  local,
  theme,
  onPress,
}: {
  nft: any;
  sending: boolean;
  local: ChainStyles;
  theme: Theme;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={sending}
      // Dimmed once, by the press primitive's disabled opacity.
      style={local.nftCard}
      accessibilityLabel={nft.name || "Unnamed"}
    >
      <View style={local.stack}>
        <NftThumb nft={nft} size={NFT_CARD} radius={16} />
        {sending && (
          <View style={local.sendingBadge} pointerEvents="none">
            <Text style={[local.sendingText, { color: theme.colors.text }]}>Sending…</Text>
          </View>
        )}
      </View>
      <PrivacyShield kind="text">
        <Text style={[local.nftName, { color: theme.colors.text }]} numberOfLines={1}>
          {nft.name || "Unnamed"}
        </Text>
      </PrivacyShield>
      <PrivacyShield kind="text">
        <Text style={[local.nftSub, { color: theme.colors.textSecondary }]} numberOfLines={1}>
          {nft.collectionName || "1 item"}
        </Text>
      </PrivacyShield>
    </Pressable>
  );
}

function ChainActivityRow({
  tx,
  friends,
  styles,
  theme,
  onOpen,
}: {
  tx: ActivityItem;
  friends: FriendWallet[];
  styles: any;
  theme: Theme;
  onOpen: (tx: ActivityItem) => void;
}) {
  const isSwap = tx.direction === "swap";
  const isReceive = tx.direction === "in";
  const view = activityStatusView(tx.status);
  const isPending = view.busy;
  const baseStatusColor = isSwap
    ? theme.colors.warning
    : isReceive
      ? theme.colors.success
      : theme.colors.primary;
  const statusColor = view.color ?? baseStatusColor;
  // A lookalike of an address the user sent to is named as such and never by its
  // own address; a friend is matched by the exact address only.
  const counterparty = activityCounterparty(tx, friends);
  const counterpartyLabel = counterparty.text;
  const counterpartyPhrase = counterparty.suspicious
    ? counterpartyLabel
    : `${isReceive ? "from " : "to "}${counterpartyLabel}`;

  // The day is the group's; each row keeps its own time.
  const subtitle = isSwap
    ? formatTime(tx.timestamp)
    : `${counterpartyPhrase} · ${formatTime(tx.timestamp)}`;

  return (
    <Pressable
      onPress={() => onOpen(tx)}
      feedback="overlay"
      style={[styles.tokenRow, { paddingHorizontal: 12 }]}
      accessibilityRole="button"
    >
      {/* The direction stays while pending; an amber ring says it is in flight. */}
      <View
        style={[
          styles.tokenIcon,
          styles.tokenIconPlaceholder,
          { backgroundColor: `${statusColor}22` },
        ]}
      >
        <IconSymbol
          name={
            isSwap ? "arrow.left.arrow.right" : isReceive ? "arrow.down.left" : "arrow.up.right"
          }
          size={16}
          color={statusColor}
        />
        {isPending && (
          <View
            style={[localRing.ring, { borderColor: view.color ?? theme.colors.warning }]}
            pointerEvents="none"
          />
        )}
      </View>
      <View style={styles.tokenInfo}>
        <PrivacyShield kind="text">
          <Text style={styles.tokenName} numberOfLines={1}>
            {isSwap
              ? `Swapped ${tx.swapFrom?.symbol || ""} → ${tx.swapTo?.symbol || tx.tokenSymbol}`
              : `${activityVerb(tx)} ${tx.tokenSymbol}`}
          </Text>
        </PrivacyShield>
        <PrivacyShield kind="text">
          <Text
            style={[styles.tokenSymbol, counterparty.suspicious && { color: "#f59e0b" }]}
            numberOfLines={1}
          >
            {tx.status === "confirmed" ? subtitle : `${view.label} · ${subtitle}`}
          </Text>
        </PrivacyShield>
      </View>
      <PrivacyShield kind="text">
        <Text
          style={[
            styles.tokenBalance,
            {
              color: view.color
                ? view.color
                : isReceive
                  ? theme.colors.success
                  : isSwap
                    ? theme.colors.warning
                    : theme.colors.text,
              fontVariant: ["tabular-nums"],
            },
            isPending && { opacity: 0.85 },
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

const localRing = StyleSheet.create({
  ring: {
    position: "absolute",
    top: -3,
    left: -3,
    right: -3,
    bottom: -3,
    borderRadius: 999,
    borderWidth: 2,
  },
});

type ChainStyles = ReturnType<typeof createChainStyles>;

function createChainStyles(theme: Theme) {
  return StyleSheet.create({
    screen: { flex: 1 },
    px: { paddingHorizontal: 20 },
    hero: {
      alignItems: "center",
      paddingTop: 10,
      paddingBottom: 6,
      paddingHorizontal: 20,
    },
    heroIcon: {
      marginBottom: 0,
      transformOrigin: "center",
    },
    heroText: {
      alignItems: "center",
      transformOrigin: "top",
    },
    chainBadge: {
      position: "absolute",
      right: -2,
      bottom: -2,
      width: 22,
      height: 22,
      borderRadius: 11,
      backgroundColor: theme.colors.background,
      borderWidth: 3,
      borderColor: theme.colors.background,
      alignItems: "center",
      justifyContent: "center",
    },
    heroValue: {
      fontSize: 40,
      fontWeight: "700",
      letterSpacing: -0.8,
      fontVariant: ["tabular-nums"],
    },
    heroCents: {
      fontSize: 22,
      fontWeight: "600",
    },
    heroAmount: {
      fontSize: 28,
      fontWeight: "700",
      fontVariant: ["tabular-nums"],
    },
    heroSub: {
      fontSize: 15,
      marginTop: 2,
      fontVariant: ["tabular-nums"],
    },
    priceBlock: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      marginTop: 10,
    },
    priceText: {
      fontSize: 13,
      fontVariant: ["tabular-nums"],
    },
    chip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
    },
    chipText: {
      fontSize: 12,
      fontWeight: "600",
      fontVariant: ["tabular-nums"],
    },
    copyPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      marginTop: 12,
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 999,
      borderWidth: 1,
    },
    copyAddr: {
      fontSize: 12,
      fontFamily: "monospace",
    },
    copyAction: {
      fontSize: 12,
      fontWeight: "600",
    },
    pinnedButton: {
      flex: 1,
      overflow: "hidden",
    },
    // Android: the button's fill is this near-opaque dark backing, its tint drawn over it.
    pinnedButtonBacked: {
      backgroundColor: "rgba(10, 10, 12, 0.94)",
    },
    actions: {
      flexDirection: "row",
      gap: 10,
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 8,
      zIndex: 10,
      elevation: 10,
    },
    sectionHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginTop: 24,
      marginBottom: 10,
      minHeight: 28,
    },
    sectionTitleRow: {
      flexDirection: "row",
      alignItems: "center",
      flexShrink: 1,
    },
    sectionTitle: {
      fontSize: 13,
      fontWeight: "600",
    },
    gearButton: {
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: "rgba(255,255,255,0.06)",
      alignItems: "center",
      justifyContent: "center",
    },
    retryButton: {
      paddingHorizontal: 18,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: "rgba(255,255,255,0.1)",
    },
    retryText: {
      color: "rgba(255,255,255,0.9)",
      fontWeight: "600",
      fontSize: 14,
    },
    nftRow: {
      marginHorizontal: -20, // bleed into page padding for edge-to-edge feel
    },
    nftRowContent: {
      paddingHorizontal: 20,
      paddingTop: 12,
      gap: 12,
    },
    nftCard: {
      width: NFT_CARD,
    },
    stack: {
      width: NFT_CARD,
      height: NFT_CARD,
    },
    stackLayer: {
      position: "absolute",
      left: 0,
      right: 0,
      height: NFT_CARD,
      borderRadius: 16,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: "rgba(255,255,255,0.12)",
    },
    stackBack: {
      top: -10,
      backgroundColor: "rgba(255,255,255,0.05)",
      transform: [{ scale: 0.86 }],
    },
    stackMid: {
      top: -5,
      backgroundColor: "rgba(255,255,255,0.09)",
      transform: [{ scale: 0.93 }],
    },
    stackCount: {
      position: "absolute",
      right: 8,
      bottom: 8,
      backgroundColor: "rgba(0,0,0,0.55)",
      borderRadius: 999,
      paddingHorizontal: 7,
      paddingVertical: 2,
    },
    stackCountText: {
      fontSize: 11,
      fontWeight: "700",
      color: "#fff",
    },
    nftName: {
      fontSize: 13,
      fontWeight: "600",
      marginTop: 8,
    },
    nftSub: {
      fontSize: 11,
      marginTop: 1,
    },
    sendingBadge: {
      position: "absolute",
      top: 8,
      left: 8,
      backgroundColor: "rgba(0,0,0,0.72)",
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 3,
    },
    sendingText: {
      fontSize: 11,
      fontWeight: "600",
    },
    dayGroup: {
      marginBottom: 12,
    },
    dayLabel: {
      fontSize: 12,
      fontWeight: "600",
      marginLeft: 4,
      marginBottom: 6,
    },
    dayCard: {
      borderRadius: 16,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: "rgba(255,255,255,0.08)",
      overflow: "hidden",
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: "rgba(255,255,255,0.08)",
      marginLeft: 60,
    },
  });
}
