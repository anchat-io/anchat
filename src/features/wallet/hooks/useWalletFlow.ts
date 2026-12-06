/**
 * useWalletFlow Hook
 * Orchestrates wallet screen state: multi-step send, receive, tokens, friends, currency.
 */

import { useState, useCallback, useMemo } from "react";
import { Keyboard } from "react-native";
import { authStore } from "@/state/stores/authStore";
import { useAuthUser } from "@/shared/hooks";
import { type TokenBalance } from "./useWalletBalance";
import { useFriendWallets, type FriendWallet } from "./useFriendWallets";
import type { SendRecipient } from "../sendRecipient";
import { useWalletShareFriends } from "./useWalletShareFriends";
import type { WalletChain } from "@/features/subscription/gates";
import { useCurrency, type Currency } from "../state/currencyStore";
import { useEurRate } from "../state/eurRateStore";

type ChainType = "ethereum" | "solana" | null;
export type { Currency };
// 1 Select Token · 2 Send to · 3 Amount + optional note · 4 Confirm.
// The note used to be its own step 4 with Confirm at 5; it moved onto the
// amount step once the sheet went full screen and had room for both.
export type SendStep = 1 | 2 | 3 | 4;

interface UseWalletFlowReturn {
  // Identity
  walletAddress: string | null;
  chainType: ChainType;
  chainLabel: string;

  // Currency. Both come straight from their stores — this hook does not own
  // them, it only passes them down the prop chain the wallet screens already
  // use. `eurRate` is null until the USD→EUR rate resolves (see eurRateStore);
  // the formatters in utils/currency.ts render honest USD in the meantime.
  currency: Currency;
  eurRate: number | null;

  // Friends + search
  friends: FriendWallet[];
  friendsLoading: boolean;
  /** Friends you can share YOUR address with — independent of theirs. */
  /** Per chain: the friends whose tier can use the chain of the shared address. */
  shareFriendsFor: (chain: WalletChain) => FriendWallet[];
  /** Whether the account has any friend at all, whatever the chain. */
  shareHasFriends: boolean;
  shareFriendsLoading: boolean;
  refreshShareFriends: () => Promise<void>;
  /** Reads the friends' wallets this device holds; asks nobody (a focus, an event). */
  refreshFriends: () => Promise<void>;
  /** The user's pull: asks the contacts that owe an answer (bounded per contact), then reads. */
  askFriends: () => Promise<void>;
  friendSearch: string;
  setFriendSearch: (q: string) => void;
  filteredFriends: FriendWallet[];

  // Send flow (multi-step)
  sendSheetVisible: boolean;
  sendStep: SendStep;
  sendTarget: SendRecipient | null;
  sendToken: TokenBalance | null;
  sendAmount: string;
  sendMessage: string;
  openSendFlow: () => void;
  /** Open send flow with a pre-selected token (skips the token picker step). */
  openSendWithToken: (token: TokenBalance) => void;
  selectSendFriend: (recipient: SendRecipient) => void;
  selectSendToken: (token: TokenBalance) => void;
  setSendAmount: (amount: string) => void;
  confirmSendAmount: () => void;
  /** True when the recipient is a friend with a conversation, i.e. a note can be sent. */
  targetHasConversation: boolean;
  setSendMessage: (message: string) => void;
  goBackSendStep: () => void;
  closeSend: () => void;

  // Receive flow
  receiveSheetVisible: boolean;
  receiveShareMode: boolean;
  openReceive: () => void;
  closeReceive: () => void;
  openReceiveShare: () => void;
  closeReceiveShare: () => void;
}

export function useWalletFlow(opts: { enabled?: boolean } = {}): UseWalletFlowReturn {
  const enabled = opts.enabled !== false;
  const { userId } = useAuthUser();
  const authState = authStore.getState();
  // Gate the wallet address — when the caller has decided this user can't use
  // the wallet (e.g. FREE tier), expose null. Balances are NOT fetched here:
  // useMultiChainBalance (the single balance source) is owned by the screens
  // that render balances (WalletScreen, chain/token routes). This hook is pure
  // send/receive/friends/currency orchestration.
  const walletAddress = enabled ? authState.walletAddress : null;
  const chainType = (authState.chainType as ChainType) ?? null;

  const chainLabel =
    chainType === "ethereum" ? "Ethereum" : chainType === "solana" ? "Solana" : "Unknown";

  // Currency + rate: read straight from their stores, never mirrored here.
  //
  // The toggle used to travel a full round trip through DeviceEventEmitter — the
  // tab menu emitted `wallet:toggleCurrency`, THIS hook listened and called
  // `currencyStore.toggle()`, then emitted `wallet:currencyChanged` back for the
  // menu label. But this hook is mounted more than once at a time (the wallet
  // tab stays mounted underneath an open chain/token route), so every mounted
  // instance received the same emit and toggled the store. Two instances meant
  // usd→eur→usd: one tap, no change. That was the whole bug — the currency
  // simply refused to change while a token screen was open. The store already
  // broadcasts to every subscriber, so the events were never needed; the menu
  // now calls `currencyStore.toggle()` directly, exactly once.
  const currency = useCurrency();
  const eurRate = useEurRate();

  // Friends
  const {
    friends,
    loading: friendsLoading,
    refresh: refreshFriends,
    ask: askFriends,
  } = useFriendWallets(userId ?? null);
  const {
    friendsFor: shareFriendsFor,
    hasFriends: shareHasFriends,
    loading: shareFriendsLoading,
    refresh: refreshShareFriends,
  } = useWalletShareFriends(userId ?? null);

  // Friend search (wallet screen section)
  const [friendSearch, setFriendSearch] = useState("");
  const filteredFriends = useMemo(() => {
    if (!friendSearch.trim()) return friends;
    const q = friendSearch.toLowerCase().trim();
    return friends.filter(
      // A friend whose profile has not arrived has no username in its row (a stub).
      f => (f.username ?? "").toLowerCase().includes(q) || f.displayName.toLowerCase().includes(q),
    );
  }, [friends, friendSearch]);

  // ── Send flow (multi-step) ──
  const [sendSheetVisible, setSendSheetVisible] = useState(false);
  const [sendStep, setSendStep] = useState<SendStep>(1);
  const [sendStartStep, setSendStartStep] = useState<SendStep>(1);
  const [sendTarget, setSendTarget] = useState<SendRecipient | null>(null);
  const [sendToken, setSendToken] = useState<TokenBalance | null>(null);
  const [sendAmount, setSendAmount] = useState("");
  const [sendMessage, setSendMessage] = useState("");

  const resetSendState = useCallback(() => {
    setSendSheetVisible(false);
    setSendStep(1);
    setSendStartStep(1);
    setSendTarget(null);
    setSendToken(null);
    setSendAmount("");
    setSendMessage("");
  }, []);

  // The sheet reads the friends again as it opens: its picker lists what
  // the device holds now, not what the last read saw.
  const openSendFlow = useCallback(() => {
    Keyboard.dismiss();
    resetSendState();
    setSendStartStep(1);
    setSendStep(1);
    setSendSheetVisible(true);
    // MUTATION: no read on open — a friend held since the last read is missing.
    void refreshFriends();
  }, [resetSendState, refreshFriends]);

  /** Open the send wizard with a pre-selected token — starts at step 2 (target picker). */
  const openSendWithToken = useCallback(
    (token: TokenBalance) => {
      Keyboard.dismiss();
      resetSendState();
      setSendToken(token);
      setSendStartStep(2);
      setSendStep(2);
      setSendSheetVisible(true);
      // MUTATION: no read on open — a friend held since the last read is missing.
      void refreshFriends();
    },
    [resetSendState, refreshFriends],
  );

  // Step 1 → select token → go to step 2
  const selectSendToken = useCallback((token: TokenBalance) => {
    Keyboard.dismiss();
    setSendToken(token);
    setSendStep(2);
  }, []);

  // Step 2 → select friend/address → go to step 3
  const selectSendFriend = useCallback((recipient: SendRecipient) => {
    Keyboard.dismiss();
    setSendTarget(recipient);
    setSendStep(3);
  }, []);

  // Pasted raw address (no friend) → no chat conversation, so skip the "Add a Note" step.
  const targetHasConversation = !!sendTarget?.conversationId;

  const confirmSendAmount = useCallback(() => {
    Keyboard.dismiss();
    setSendStep(4);
  }, []);

  const goBackSendStep = useCallback(() => {
    Keyboard.dismiss();
    if (sendStep === 4) setSendStep(3);
    else if (sendStep === 3) setSendStep(2);
    else if (sendStep === 2) {
      if (sendStartStep === 1) setSendStep(1);
      else resetSendState();
    } else {
      resetSendState();
    }
  }, [sendStep, sendStartStep, resetSendState]);

  const closeSend = resetSendState;

  // ── Receive flow ──
  const [receiveSheetVisible, setReceiveSheetVisible] = useState(false);
  const [receiveShareMode, setReceiveShareMode] = useState(false);

  const openReceive = useCallback(() => {
    setReceiveSheetVisible(true);
    setReceiveShareMode(false);
  }, []);

  const closeReceive = useCallback(() => {
    setReceiveSheetVisible(false);
    setReceiveShareMode(false);
  }, []);

  const openReceiveShare = useCallback(() => {
    setReceiveShareMode(true);
  }, []);

  const closeReceiveShare = useCallback(() => {
    setReceiveShareMode(false);
  }, []);

  return {
    walletAddress,
    chainType,
    chainLabel,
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
    friendSearch,
    setFriendSearch,
    filteredFriends,
    sendSheetVisible,
    sendStep,
    sendTarget,
    sendToken,
    sendAmount,
    sendMessage,
    openSendFlow,
    openSendWithToken,
    selectSendFriend,
    selectSendToken,
    setSendAmount,
    confirmSendAmount,
    targetHasConversation,
    setSendMessage,
    goBackSendStep,
    closeSend,
    receiveSheetVisible,
    receiveShareMode,
    openReceive,
    closeReceive,
    openReceiveShare,
    closeReceiveShare,
  };
}
