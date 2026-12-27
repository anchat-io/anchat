/**
 * Wallet Screen
 * Displays wallet balance, token list, friend list, send/receive flows.
 */

import React, { useMemo, useCallback, useState, useEffect, useRef } from "react";
import { View, Text, Platform, Image, DeviceEventEmitter } from "react-native";
import { PullToRefresh } from "@/ui/PullToRefresh";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import Animated from "react-native-reanimated";
import { LinearGradient } from "expo-linear-gradient";
import * as Haptics from "expo-haptics";
import { useTheme } from "@/ui/theme";
import { Pressable, Spinner, useDelayedFlag } from "@/ui/motion";
import { useLocationContext } from "@/contexts/LocationContext";
import { GlassHeader, EmptyState } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { NetworkStatusDrawer } from "@/features/chats/components/NetworkStatusDrawer";
import { useNetworkDrawer } from "@/features/chats/hooks/useNetworkDrawer";
import { useAlert } from "@/contexts/AlertContext";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { authStore } from "@/state/stores/authStore";
import { useAccount } from "@rootwallet-io/root/react";
import { useAuthUser } from "@/shared/hooks";
import { UpgradeRequiredModal } from "@/features/subscription/components/UpgradeRequiredModal";
import { PrivacyShield } from "@/features/touchReveal";
import { TokenListRow } from "../components/TokenListRow";
import { formatCurrency } from "../utils/currency";
import { useWalletFlow, type Currency } from "../hooks/useWalletFlow";
import { useWalletChainLockView } from "../hooks/useWalletChainLockView";
import { useWalletFreshness } from "../hooks/useWalletFreshness";
import { useMultiChainBalance, type ChainBalanceFailure } from "../hooks/useWalletBalance";
import { ChainBalanceNotice } from "../components/ChainBalanceNotice";
import { PricesPausedNotice } from "../components/PricesPausedNotice";
import type { BalanceChain } from "../chainBalanceState";
import { walletAddressesCacheKey, walletWarmGate, walletWarmKey } from "../warm/walletWarm";
import { useFirstPaintLog } from "@/shared/hooks/useFirstPaintLog";
import { sendDirectTextMessage } from "@/presentation/hooks/useMessages.sending";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { ReceiveSheet } from "../components/ReceiveSheet";
import { SendSheet } from "../components/SendSheet";
import { walletSelectionStore } from "../state/walletSelectionStore";
import { useBalancesHidden } from "../state/balancesVisibilityStore";
import { TokenManagementSheet } from "../components/TokenManagementSheet";
import { ACTION_ICON_SIZE, createStyles } from "./WalletScreen.styles";
import type { TokenBalance } from "../hooks/useWalletBalance";
import type { FriendWallet } from "../hooks/useFriendWallets";
import { useWalletCloakShareOffer } from "@/features/walletCloak";
import { LockedChainRow } from "../components/LockedChainRow";
import {
  lockedWalletChains,
  manageableChains,
  modalOpensOn,
  visibleLockedChains,
  walletChainOfBalance,
  walletChainOpen,
} from "../chainLock";
import { useVisibilityPrefs } from "../state/hiddenItemsStore";
import {
  UNKNOWN_TOTAL,
  changeDirection,
  change24hText,
  splitCents,
  totalChipChange,
  showChangeChip,
  walletTotalView,
} from "../walletTotals";

type ChainKey = "sol" | "evm" | "base" | "btc";

const BALANCE_CHAIN_LABEL: Record<BalanceChain, string> = {
  sol: "Solana",
  evm: "Ethereum",
  base: "Base",
  btc: "Bitcoin",
};

export default function WalletScreen() {
  const { theme } = useTheme();
  const { activeAccount } = useAccount();
  const { userId: authUserId } = useAuthUser();
  // Solana is every account's; Ethereum, Base and Bitcoin open with a
  // paid tier. The tier is re-read live (useSubscription follows the own user's
  // tier changes), so a switch unlocks or locks the chains with no restart. While
  // it is UNKNOWN nothing is fetched for a paid chain and nothing is drawn locked
  // (`useSubscription` reads "FREE" as a placeholder: a Premium account must not
  // see a lock flash, and a Free one must not spend RPC quota on a paid chain).
  // The view's `serverRefusedTier` is the server's own word (rpc-evm TIER_GATE);
  // the refusal locks the rows, and the modal is the person's tap on one
  // (`modalOpensOn`), never a server answer re-read on a focus.
  const chainLockView = useWalletChainLockView();
  const { tier: walletTier, tierKnown: walletTierKnown } = chainLockView;
  const [upgradeVisible, setUpgradeVisible] = useState(false);
  const evmOpen = walletChainOpen("ethereum", chainLockView);
  const btcOpen = walletChainOpen("bitcoin", chainLockView);
  const lockedChains = lockedWalletChains(chainLockView);
  // Chains the person hid: no locked row, and Manage tokens offers
  // the switch for every locked or hidden chain.
  const chainPrefs = useVisibilityPrefs().chains;
  const shownLockedChains = visibleLockedChains(lockedChains, chainPrefs);
  const managedChains = manageableChains(lockedChains, chainPrefs);
  const [selectedChain, setSelectedChain] = useState<"sol" | "evm" | "btc" | "base">("sol");
  // Separate manual pull-to-refresh state — avoids showing the big RefreshControl spinner
  // during initial / background fetches (those get small inline spinners instead).
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);

  // No auto-unlock here. WalletProvider now outlives the session gate,
  // so a signed-in session always reaches this screen with the wallet already
  // unlocked by WalletAutoUnlockAgent. This screen-local effect was a second,
  // racing unlock path with its own prefix handling and its own swallowed error —
  // it is why the Wallet tab looked healthy while Export reported no active wallet.

  const { locationText } = useLocationContext();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { isNetworkDrawerVisible, openNetworkDrawer, closeNetworkDrawer } = useNetworkDrawer();
  const { showAlert } = useAlert();
  const offerShareException = useWalletCloakShareOffer();

  const insets = useSafeAreaInsets();

  const flow = useWalletFlow();
  const {
    walletAddress,
    chainType: flowChainType,
    currency,
    eurRate,
    friends,
    friendsLoading,
    shareFriendsFor,
    shareHasFriends,
    shareFriendsLoading,
    refreshShareFriends,
    refreshFriends,
    askFriends,
    sendSheetVisible,
    sendStep,
    sendTarget,
    sendToken,
    sendAmount,
    sendMessage,
    openSendFlow,
    selectSendFriend,
    selectSendToken,
    setSendAmount,
    confirmSendAmount,
    setSendMessage,
    targetHasConversation,
    goBackSendStep,
    closeSend,
    receiveSheetVisible,
    receiveShareMode,
    openReceive,
    closeReceive,
    openReceiveShare,
    closeReceiveShare,
  } = flow;

  const router = useGuardedRouter();

  // Multichain balance — fetches all chains in parallel.
  // Fallback to authStore.walletAddress when the SDK's activeAccount hasn't populated yet
  // (observed on some iOS devices after auto-unlock where the hook stays null).
  const fallbackSol = flowChainType === "solana" ? walletAddress : null;
  const fallbackEvm = flowChainType === "ethereum" ? walletAddress : null;

  // Cache the last-seen activeAccount addresses so that on next app boot we can
  // start the balance fetches for ALL chains in parallel — without waiting for
  // the SDK's activeAccount.addresses to populate per-chain (otherwise EVM/BTC
  // rows appear seconds after Solana). The cache is scoped by rootId so each
  // wallet/account has its own addresses; switching accounts loads the
  // matching cache, never another account's data.
  const [rootId, setRootId] = useState<string | null>(null);
  const [cachedAddresses, setCachedAddresses] = useState<{
    sol: string | null;
    evm: string | null;
    btc: string | null;
  } | null>(null);

  useEffect(() => {
    import("@/data/crypto")
      .then(({ SeedStorage }) => {
        SeedStorage.getActiveWallet()
          .then(id => setRootId(id || null))
          .catch(() => {});
      })
      .catch(() => {});
  }, []);

  const addressesCacheKey = useMemo(
    () => (rootId ? walletAddressesCacheKey(rootId) : null),
    [rootId],
  );

  // Load cached addresses for the current rootId (fires once rootId is known).
  useEffect(() => {
    if (!addressesCacheKey) return;
    phoneStorage
      .getItem(addressesCacheKey)
      .then((raw: string | null) => {
        if (raw)
          try {
            setCachedAddresses(JSON.parse(raw));
          } catch {
            /* ignore */
          }
      })
      .catch(() => {});
  }, [addressesCacheKey]);

  // Persist whenever the SDK's activeAccount populates (keeps cache fresh).
  useEffect(() => {
    if (!addressesCacheKey || !activeAccount?.addresses) return;
    const addrs = {
      sol: activeAccount.addresses.solana || null,
      evm: activeAccount.addresses.evm || null,
      btc: activeAccount.addresses.bitcoin || null,
    };
    phoneStorage.setItem(addressesCacheKey, JSON.stringify(addrs)).catch(() => {});
  }, [addressesCacheKey, activeAccount]);

  // Gate balance fetching on tier — a chain the tier does not unlock gets a null
  // address so the hook short-circuits and never hits Alchemy / the Bitcoin
  // indexer for it.
  //
  // LATCH the per-chain addresses. The SDK's `activeAccount.addresses` populates
  // in stages AND intermittently drops back to undefined between renders; the
  // `|| fallback || cached` chain then resolves to a DIFFERENT address, so the
  // value oscillated every render (observed: Helius alternating 4↔38 assets =
  // two different SOL addresses). That flipped useMultiChainBalance's primitive
  // fetch deps → an endless Helius/DexScreener refetch loop that visibly flashes
  // the wallet screen. Fix: prefer the authoritative live address and, once seen,
  // keep it (never revert to the fallback). Cleared on lock so re-unlock
  // re-resolves.
  const solAddrRef = useRef<string | null>(null);
  const evmAddrRef = useRef<string | null>(null);
  const btcAddrRef = useRef<string | null>(null);
  // Authoritative live values latch (and update on account switch); the
  // fallback/cached are only the bootstrap value until the live one arrives. A
  // chain the tier does not unlock has its latch cleared, so it re-resolves when
  // it opens again.
  if (activeAccount?.addresses.solana) solAddrRef.current = activeAccount.addresses.solana;
  if (!evmOpen) evmAddrRef.current = null;
  else if (activeAccount?.addresses.evm) evmAddrRef.current = activeAccount.addresses.evm;
  if (!btcOpen) btcAddrRef.current = null;
  else if (activeAccount?.addresses.bitcoin) btcAddrRef.current = activeAccount.addresses.bitcoin;
  const balanceSol = solAddrRef.current || fallbackSol || cachedAddresses?.sol || null;
  const balanceEvm = evmOpen
    ? evmAddrRef.current || fallbackEvm || cachedAddresses?.evm || null
    : null;
  const balanceBtc = btcOpen ? btcAddrRef.current || cachedAddresses?.btc || null : null;

  const {
    totalUsdValue,
    tokens: visibleTokens,
    allTokens,
    loading: balanceLoading,
    chainsShown,
    chainErrors,
    pricesPausedUntil,
    refresh: refreshBalance,
    refreshNow: refreshBalanceNow,
  } = useMultiChainBalance({ sol: balanceSol, evm: balanceEvm, btc: balanceBtc });

  // Mount -> every chain the account has an address for is on screen,
  // and whether the background warm had completed before this mount. Said only
  // once the tier is known (the chains on screen depend on it).
  useFirstPaintLog("wallet.first_paint", walletTierKnown && chainsShown, () =>
    authUserId ? walletWarmGate.isWarm(walletWarmKey(authUserId)) : false,
  );

  // Visibility (spam auto-detection + user overrides) is applied by the hook, so
  // this screen, the chain page and the header total all describe one set. What
  // is left here is purely this screen's ORDER: highest holding value first
  // (usdValue = my balance × price), tokens with no known value last. Copied
  // before sorting — the hook's array is shared with the other consumers.
  const tokens = useMemo(
    () => [...visibleTokens].sort((a, b) => (b.usdValue ?? 0) - (a.usdValue ?? 0)),
    [visibleTokens],
  );
  const [manageVisible, setManageVisible] = useState(false);
  const balancesHidden = useBalancesHidden();
  // The card's state: "—" for an unknown total, never a zero.
  const totalView = walletTotalView(totalUsdValue, balanceLoading, tokens.length);
  // The 24h chip is derived from the rows, and drawn only once every chain has
  // answered, none failed, and every row has its 24h change (all or nothing).
  const failedChains = Object.keys(chainErrors).length;
  const totalChange = useMemo(
    () => totalChipChange(tokens, chainsShown, failedChains),
    [tokens, chainsShown, failedChains],
  );
  const totalChangeColor =
    totalChange == null
      ? theme.colors.textSecondary
      : changeDirection(totalChange.percent) === "up"
        ? theme.colors.success
        : theme.colors.error;
  const firstLoadSpinner = useDelayedFlag(totalView.kind === "loading");

  // Chain/token tap handlers — navigate to detail routes.
  const handleOpenChain = useCallback(
    (key: ChainKey) => {
      setSelectedChain(key);
      walletSelectionStore.setChain(key);
      router.push("/wallet/chain");
    },
    [router],
  );
  const handleOpenToken = useCallback(
    (token: TokenBalance) => {
      if (token.chain) setSelectedChain(token.chain as ChainKey);
      walletSelectionStore.setToken(token);
      // Warm the image cache so the detail screen's large icon is instant.
      if (token.iconUrl) Image.prefetch(token.iconUrl).catch(() => {});
      router.push("/wallet/token");
    },
    [router],
  );

  // Keep selectedChain aligned with a chain the active account actually has
  // (e.g. EVM-only imported key should default to "evm", not the empty "sol").
  useEffect(() => {
    if (!activeAccount) return;
    // Only a chain the tier opens can be the selection (a locked one has no
    // balance, send or receive).
    const hasSelected =
      (selectedChain === "sol" && !!activeAccount.addresses.solana) ||
      (selectedChain === "evm" && evmOpen && !!activeAccount.addresses.evm) ||
      (selectedChain === "base" && evmOpen && !!activeAccount.addresses.evm) ||
      (selectedChain === "btc" && btcOpen && !!activeAccount.addresses.bitcoin);
    if (hasSelected) return;
    if (activeAccount.addresses.solana) setSelectedChain("sol");
    else if (evmOpen && activeAccount.addresses.evm) setSelectedChain("evm");
    else if (btcOpen && activeAccount.addresses.bitcoin) setSelectedChain("btc");
  }, [activeAccount, selectedChain, evmOpen, btcOpen]);

  // The wallet tab gains focus, or the app comes to the front while it is focused
  // (F18b): the balances are read again first, then the friends. One read per
  // edge, an edge during a read in flight joins it; no timer (walletFreshness.ts).
  // No haptic here — the tab press already fires one. The friends are READ here,
  // never asked: an ask is a sealed deposit in every contact's mailbox, and a
  // focus asked them all on every tab visit. Asking is the
  // mount's and the pull's, bounded per contact.
  useWalletFreshness("wallet", async () => {
    const balances = refreshBalance();
    await Promise.all([balances, refreshFriends(), refreshShareFriends()]);
  });

  // Single bounded refresh used by BOTH the pull gesture and the "wallet:refresh"
  // event, so the spinner can never outlive the work that justifies it.
  //
  // The event path used to be its own thing: it fired refreshBalance() WITHOUT
  // awaiting and cleared the spinner on a fixed 2.5s setTimeout with no cleanup.
  // That decoupled the spinner from the actual refresh and left it stuck on the
  // wallet screen after sending a token or NFT — PendingTxWatcher emits
  // "wallet:refresh" the moment a transfer confirms, and WalletScreen is a tab so
  // it stays mounted and the bad state survives navigation. Sharing the pull
  // gesture's bounded race makes a stuck spinner impossible from either
  // trigger, and the guard below drops overlapping calls instead of stacking
  // timers that fight each other.
  const refreshInFlight = useRef(false);
  // `showSpinner` is deliberately a parameter: RefreshControl represents the
  // USER'S PULL GESTURE, and driving `refreshing` programmatically is unreliable
  // on iOS — it shows, but often never animates away, leaving a spinner frozen
  // under the balance card after a transfer confirms. Diagnostics proved the
  // state itself was fine (START -> ON, END -> OFF, twice), so the stuck spinner
  // was the control not honouring a programmatic false, not a stuck flag.
  // Background triggers therefore refresh SILENTLY; only a real pull spins.
  const runBoundedRefresh = useCallback(
    async (showSpinner: boolean) => {
      if (refreshInFlight.current) return;
      refreshInFlight.current = true;
      if (showSpinner) setIsManualRefreshing(true);
      try {
        // Bound it: a hung wallet RPC (slow/failed Helius/Alchemy) must never be
        // able to freeze the spinner.
        await Promise.race([
          // A pull is the user asking: it ignores a chain's backoff once. The
          // silent event path is a trigger and respects it.
          Promise.all([
            showSpinner ? refreshBalanceNow() : Promise.resolve(refreshBalance()),
            // The pull is the user asking: it may ask the contacts that owe an
            // answer (askContactsForWallets bounds it per contact). The silent
            // event path only reads.
            showSpinner ? askFriends() : refreshFriends(),
            refreshShareFriends(),
          ]),
          new Promise<void>(resolve => setTimeout(resolve, 12000)),
        ]);
      } catch (err) {
        console.warn("[WalletScreen] refresh failed:", err);
      } finally {
        refreshInFlight.current = false;
        if (showSpinner) setIsManualRefreshing(false);
      }
    },
    [refreshBalance, refreshBalanceNow, refreshFriends, askFriends, refreshShareFriends],
  );

  // FAB refresh button + PendingTxWatcher confirmations both emit "wallet:refresh".
  // Chain-specific activity/NFT refreshes happen inside ChainDetailScreen when the
  // user opens a chain.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("wallet:refresh", () => {
      // Silent: the data updates, but no pull-spinner is faked.
      void runBoundedRefresh(false);
    });
    return () => sub.remove();
  }, [runBoundedRefresh]);

  // FAB → "Manage Tokens" menu item opens the management sheet.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("wallet:manageTokens", () => {
      setManageVisible(true);
    });
    return () => sub.remove();
  }, []);

  // Send DM message (for send confirmation + receive share)
  const handleSendMessage = useCallback(
    (conversationId: string, message: string) => {
      if (!flow.walletAddress) return;
      const { userId } = authStore.getState();
      if (!userId) return;
      sendDirectTextMessage(conversationId, userId, message).catch(err => {
        console.error("[WalletScreen] Failed to send message:", err);
      });
    },
    [flow.walletAddress],
  );

  // Receive: share address to a friend via DM.
  // Uses the chain the user picked in the Receive sheet, NOT the flow's primary chain.
  const handleShareToFriend = useCallback(
    (recipients: FriendWallet[]) => {
      const shareAddress =
        selectedChain === "sol"
          ? activeAccount?.addresses.solana
          : selectedChain === "evm"
            ? activeAccount?.addresses.evm
            : selectedChain === "base"
              ? activeAccount?.addresses.evm
              : activeAccount?.addresses.bitcoin;
      const shareLabel =
        selectedChain === "sol"
          ? "Solana"
          : selectedChain === "evm"
            ? "Ethereum"
            : selectedChain === "base"
              ? "Base"
              : "Bitcoin";
      if (!shareAddress) {
        showAlert("No address", `No ${shareLabel} address available.`, [{ text: "OK" }]);
        return;
      }
      const msg = `Hey! Here's my ${shareLabel} address:\n${shareAddress}`;
      recipients.forEach(f => handleSendMessage(f.conversationId, msg));
      closeReceiveShare();
      void offerShareException(
        recipients,
        "Shared!",
        recipients.length > 1
          ? `Address sent to ${recipients.length} friends`
          : `Address sent to ${recipients[0].displayName}`,
      );
    },
    [
      selectedChain,
      activeAccount,
      handleSendMessage,
      closeReceiveShare,
      showAlert,
      offerShareException,
    ],
  );

  // No wallet connected
  if (!walletAddress) {
    return (
      <View style={styles.container}>
        <GlassHeader
          title="Wallet"
          showLocationStatus={true}
          locationText={locationText}
          onLocationPress={openNetworkDrawer}
          floating={true}
        />
        <View style={[styles.emptyContainer, { flex: 1, justifyContent: "center" }]}>
          <EmptyState
            message="No wallet connected"
            icon={
              <IconSymbol
                name="creditcard"
                size={48}
                color={theme.colors.textSecondary}
                style={{ opacity: 0.5 }}
              />
            }
          />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={{ flex: 1 }}>
        {/* Fixed top: Balance Card + Content Tabs */}
        <View style={[styles.fixedTop, { paddingTop: insets.top + 70 }]}>
          <View style={styles.balanceSection}>
            <View style={styles.balanceCard}>
              {/* Teal → Purple blend — uses app primary (#00ced1) + accent (#7C4DFF) */}
              <LinearGradient
                colors={["rgba(0, 206, 209, 0.26)", "rgba(124, 77, 255, 0.20)", "rgba(0, 0, 0, 0)"]}
                start={{ x: 1, y: 0 }}
                end={{ x: 0, y: 1 }}
                style={styles.balanceBackdrop}
                pointerEvents="none"
              />
              {/* A second, softer glow from the opposite corner: one gradient, not a
                  texture of views (the 600-dot pattern it replaces). */}
              <LinearGradient
                colors={["rgba(124, 77, 255, 0.16)", "rgba(0, 0, 0, 0)"]}
                start={{ x: 0, y: 1 }}
                end={{ x: 0.6, y: 0.2 }}
                style={styles.balanceBackdrop}
                pointerEvents="none"
              />
              {totalView.kind === "loading" ? (
                <View style={styles.balanceSkeleton}>
                  {firstLoadSpinner && <Spinner size={20} tone="muted" />}
                </View>
              ) : totalView.kind === "value" ? (
                <>
                  <PrivacyShield kind="text">
                    {balancesHidden ? (
                      <Text style={styles.balanceText}>****</Text>
                    ) : (
                      <BalanceFigure
                        formatted={formatCurrency(totalView.value, currency, eurRate)}
                        styles={styles}
                      />
                    )}
                  </PrivacyShield>
                  {!balancesHidden && showChangeChip(totalChange, totalView.value) && (
                    <PrivacyShield kind="text">
                      <View
                        style={[
                          styles.totalChangeChip,
                          { backgroundColor: `${totalChangeColor}1F` },
                        ]}
                      >
                        <Text style={[styles.totalChangeText, { color: totalChangeColor }]}>
                          {change24hText(totalChange, abs =>
                            formatCurrency(abs, currency, eurRate),
                          )}
                        </Text>
                      </View>
                    </PrivacyShield>
                  )}
                </>
              ) : (
                <View style={styles.balanceUnknown}>
                  <Text style={styles.balanceText}>{UNKNOWN_TOTAL}</Text>
                  <Text style={styles.balanceUnknownLabel}>Balance unavailable</Text>
                </View>
              )}

              <View style={styles.actionButtons}>
                <Pressable
                  style={[styles.actionButton, styles.sendButton]}
                  onPress={openSendFlow}
                  haptic="light"
                >
                  <IconSymbol
                    name="arrow.up.right"
                    size={ACTION_ICON_SIZE}
                    color={theme.colors.primary}
                  />
                  <Text style={[styles.actionButtonText, styles.sendButtonText]}>Send</Text>
                </Pressable>
                <Pressable
                  style={[styles.actionButton, styles.receiveButton]}
                  onPress={openReceive}
                >
                  <IconSymbol
                    name="arrow.down.left"
                    size={ACTION_ICON_SIZE}
                    color={theme.colors.text}
                  />
                  <Text style={[styles.actionButtonText, styles.receiveButtonText]}>Receive</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </View>

        {/* Scrollable chain list — grouped by chain, tap to drill down */}
        <PullToRefresh
          refreshing={isManualRefreshing}
          onRefresh={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            return runBoundedRefresh(true);
          }}
        >
          <Animated.ScrollView
            style={styles.tabContentScroll}
            contentContainerStyle={styles.tabContentContainer}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
          >
            {balanceLoading && tokens.length === 0 ? (
              <View style={styles.emptyContainer}>
                {firstLoadSpinner && <Spinner size={20} tone="muted" />}
              </View>
            ) : tokens.length === 0 &&
              shownLockedChains.length === 0 &&
              Object.keys(chainErrors).length === 0 ? (
              <View style={styles.emptyContainer}>
                <Text style={styles.emptyText}>No tokens found</Text>
              </View>
            ) : (
              <>
                {tokens.map(token => (
                  <TokenListRow
                    key={`${token.chain}-${token.contractAddress || token.symbol}`}
                    token={token}
                    onPress={() => {
                      if (token.isNative) {
                        handleOpenChain((token.chain ?? "sol") as ChainKey);
                      } else {
                        handleOpenToken(token);
                      }
                    }}
                    styles={styles}
                    currency={currency}
                    eurRate={eurRate}
                    balancesHidden={balancesHidden}
                  />
                ))}
              </>
            )}
            {(Object.entries(chainErrors) as [BalanceChain, ChainBalanceFailure][]).map(
              ([chain, failure]) => (
                <ChainBalanceNotice
                  key={`balance-failed-${chain}`}
                  failure={failure}
                  chainLabel={BALANCE_CHAIN_LABEL[chain]}
                  inset={4}
                  onRetry={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    return refreshBalanceNow();
                  }}
                />
              ),
            )}
            {pricesPausedUntil !== null ? (
              <PricesPausedNotice pausedUntil={pricesPausedUntil} inset={4} />
            ) : null}
            {shownLockedChains.map(chain => (
              <LockedChainRow
                key={`locked-${chain}`}
                chain={chain}
                onPress={() => setUpgradeVisible(modalOpensOn("row-tap"))}
                styles={styles}
              />
            ))}
          </Animated.ScrollView>
        </PullToRefresh>
      </View>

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

      {/* Floating Header */}
      <GlassHeader
        title="Wallet"
        showLocationStatus={true}
        locationText={locationText}
        onLocationPress={openNetworkDrawer}
        floating={true}
      />

      <NetworkStatusDrawer
        visible={isNetworkDrawerVisible}
        onClose={closeNetworkDrawer}
        location={locationText}
      />

      {/* Token management sheet */}
      <TokenManagementSheet
        visible={manageVisible}
        onClose={() => setManageVisible(false)}
        tokens={allTokens}
        chains={managedChains}
        styles={styles}
      />

      {/* Send Sheet (multi-step wizard) */}
      <SendSheet
        visible={sendSheetVisible}
        onClose={closeSend}
        step={sendStep}
        friend={sendTarget}
        token={sendToken}
        amount={sendAmount}
        message={sendMessage}
        onSelectFriend={selectSendFriend}
        onSelectToken={selectSendToken}
        onSetAmount={setSendAmount}
        onConfirmAmount={confirmSendAmount}
        onSetMessage={setSendMessage}
        targetHasConversation={targetHasConversation}
        onGoBack={goBackSendStep}
        friends={friends}
        friendsLoading={friendsLoading}
        tokens={tokens}
        chainType={
          selectedChain === "evm"
            ? "ethereum"
            : selectedChain === "base"
              ? "base"
              : selectedChain === "btc"
                ? "bitcoin"
                : "solana"
        }
        onSendMessage={handleSendMessage}
        currency={currency}
        eurRate={eurRate}
        styles={styles}
      />

      <UpgradeRequiredModal
        visible={upgradeVisible}
        onClose={() => setUpgradeVisible(false)}
        reason="wallet-chains"
        requiredTier="PREMIUM"
        currentTier={walletTier}
      />

      {/* Receive Sheet (QR + chain picker) */}
      <ReceiveSheet
        visible={receiveSheetVisible}
        onClose={closeReceive}
        walletAddress={
          selectedChain === "sol"
            ? activeAccount?.addresses.solana || ""
            : selectedChain === "evm"
              ? activeAccount?.addresses.evm || ""
              : selectedChain === "base"
                ? activeAccount?.addresses.evm || ""
                : activeAccount?.addresses.bitcoin || ""
        }
        chainLabel={
          selectedChain === "sol"
            ? "Solana"
            : selectedChain === "evm"
              ? "Ethereum"
              : selectedChain === "base"
                ? "Base"
                : "Bitcoin"
        }
        symbol={
          selectedChain === "sol"
            ? "SOL"
            : selectedChain === "evm"
              ? "ETH"
              : selectedChain === "base"
                ? "ETH"
                : "BTC"
        }
        styles={styles}
        friends={shareFriendsFor(walletChainOfBalance(selectedChain))}
        hasFriends={shareHasFriends}
        friendsLoading={shareFriendsLoading}
        shareMode={receiveShareMode}
        onOpenShareMode={openReceiveShare}
        onCloseShareMode={closeReceiveShare}
        onShareToFriend={handleShareToFriend}
        selectedChain={selectedChain}
        onChainChange={setSelectedChain}
        availableChains={{
          sol: !!activeAccount?.addresses.solana,
          evm: evmOpen && !!activeAccount?.addresses.evm,
          btc: btcOpen && !!activeAccount?.addresses.bitcoin,
        }}
      />
    </View>
  );
}

// ─── The total: whole part large, cents smaller, tabular figures ───
function BalanceFigure({ formatted, styles }: { formatted: string; styles: any }) {
  const { whole, cents } = splitCents(formatted);
  return (
    <Text style={styles.balanceText}>
      {whole}
      {cents ? <Text style={styles.balanceCents}>{cents}</Text> : null}
    </Text>
  );
}
