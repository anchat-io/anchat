/**
 * SendSheet - Multi-step send wizard
 * Step 1: Pick friend | Step 2: Pick token | Step 3: Enter amount | Step 4: Confirm + message
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { logger } from "@/infrastructure/logger";
import { sendFailureFields } from "@/features/wallet/sendFailureFields";
import React, { useCallback } from "react";
import { View, Text, Pressable, ScrollView, Image, Linking } from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import * as Haptics from "expo-haptics";
import * as Clipboard from "expo-clipboard";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { AppModal } from "@/ui/AppModal/AppModal";
import { useModalKeyboardLift } from "@/ui/AppModal/useModalKeyboardLift";
import { UserAvatar } from "@/ui";
import { useTierBadgeColors } from "@/features/subscription";
import { useAlert } from "@/contexts/AlertContext";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import {
  formatUserError,
  humanizeError,
  humanizeTransferError,
  sendRecipientOtherChain,
  tokenDecimalsUnknown,
  walletRelayPaused,
  type FriendlyError,
} from "@/shared/errorMessages";
import { WalletRelayPausedError } from "../relayPause";
import type { SendQuote } from "@rootwallet-io/root";
import { useAccount, useTransaction, useWallet, useWalletContext } from "@rootwallet-io/root/react";
import { FriendPickerSheet } from "./FriendPickerSheet";
import { TokenListRow } from "./TokenListRow";
import { useBalancesHidden } from "../state/balancesVisibilityStore";
import { authStore } from "@/state/stores/authStore";
import { trackTransaction } from "../state/pendingTxStore";
import {
  amountCursor,
  amountExceedsBalance,
  amountToSend,
  shareOfBalance,
  typedAmount,
} from "../sendAmount";
import {
  absorbedChangeNote,
  costLines,
  tokenFeeNote,
  maxAmount,
  quoteSend,
  sdkChainOf,
  type SdkSendChain,
} from "../sendQuote";
import { explorerFor } from "../utils/explorer";
import { formatCurrency } from "../utils/currency";
import { friendLabel, type FriendWallet } from "../hooks/useFriendWallets";
import {
  pastedUnconfirmedMessage,
  recipientVerdictMessage,
  useConfirmRecipient,
} from "../hooks/useConfirmRecipient";
import { useRecipientVerdict } from "../hooks/useRecipientVerdict";
import { addressKindOfSendChain, type RecipientVerdict } from "../knownRecipients";
import { RecipientVerdictNotice, verdictShowsWholeAddress } from "./RecipientVerdictNotice";
import { recordOwnSend } from "../knownRecipientStore";
import {
  dbChainOf,
  friendsOnChain,
  unconfirmedOnChain,
  pastedRecipient,
  unconfirmedFriendForAddress,
  recipientOnChain,
  noFriendOnChainMessage,
  type SendRecipient,
} from "../sendRecipient";
import type { TokenBalance } from "../hooks/useWalletBalance";
import type { SendStep, Currency } from "../hooks/useWalletFlow";

type ChainType = "ethereum" | "solana" | "base" | "bitcoin" | null;

/** Human name for a chain, used when no specific token has been chosen yet. */
function chainDisplayName(c: ChainType): string {
  if (c === "solana") return "Solana";
  if (c === "base") return "Base";
  if (c === "ethereum") return "Ethereum";
  if (c === "bitcoin") return "Bitcoin";
  return "";
}

function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

/** The balance shortcuts beside Max. */
const SHARES = [25, 50] as const;

/** The cost the confirmation draws: the SDK's quote of this send, or why there is none. */
type QuoteState =
  | { status: "idle" }
  | { status: "quoting" }
  | { status: "ready"; quote: SendQuote }
  | { status: "failed"; error: FriendlyError };

/** Max while the SDK works it out, and what it said when it could not, or a token's fee is short. */
type MaxState =
  { status: "idle" } | { status: "loading" } | { status: "failed"; error: FriendlyError };

/** This device holds no internal wallet password: nothing can be unlocked. */
class WalletKeyMissingError extends Error {
  constructor() {
    super("wallet key not found");
    this.name = "WalletKeyMissingError";
  }
}

/**
 * The chain's relay is paused (its provider's budget is spent): said as the
 * pause it is, with when it ends, as the activity screens say it — never as a failed quote.
 */
function relayPauseFailure(err: unknown): FriendlyError | null {
  if (!(err instanceof WalletRelayPausedError)) return null;
  return walletRelayPaused(Math.max(1, Math.ceil((err.resumeAt - Date.now()) / 60_000)));
}

/** What the transfer's error mapping needs to know about a send that was not made. */
function sentOf(token: TokenBalance, chainType: ChainType) {
  return {
    asset: token.isNative ? ("native" as const) : ("token" as const),
    feeSymbol: dbChainOf(chainType),
  };
}

/**
 * Why the cost could not be quoted. A quote throws what the send would throw
 * (short of funds, rent, dust), which the transfer mapping says in words; any
 * other failure is the quote's own (WALLET-043), retryable.
 */
function costFailure(err: unknown, token: TokenBalance, chainType: ChainType): FriendlyError {
  const paused = relayPauseFailure(err);
  if (paused) return paused;
  const named = humanizeTransferError(err, sentOf(token, chainType), "WALLET-043");
  return named.code === "WALLET-043"
    ? humanizeError(err, {
        message: "Couldn't work out the network fee. Go back and try again.",
        code: "WALLET-043",
        retryable: true,
      })
    : named;
}

/** Why Max could not be worked out: a balance that cannot pay its own fee is named. */
function maxFailure(err: unknown, token: TokenBalance, chainType: ChainType): FriendlyError {
  const paused = relayPauseFailure(err);
  if (paused) return paused;
  const named = humanizeTransferError(err, sentOf(token, chainType), "WALLET-044");
  return named.code === "WALLET-044"
    ? humanizeError(err, {
        message: "Couldn't work out the most you can send. Try again.",
        code: "WALLET-044",
        retryable: true,
      })
    : named;
}

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58, no 0/O/I/l
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
// Bitcoin: bech32/bech32m segwit (bc1… p2wpkh/p2wsh/p2tr) OR legacy base58 (1…/3…).
// Format-only (the SDK validates the bech32 checksum at tx-build time) — same
// posture as the Solana/EVM regexes above. Note base58 excludes 0/O/I/l, but
// bech32's charset INCLUDES l, so a bech32 BTC address must NOT be checked with
// the Solana regex (that was the "invalid address" bug for bc1…l… addresses).
const BTC_ADDRESS_RE = /^(bc1[a-z0-9]{8,87}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/;

function isValidAddressForChain(raw: string, chainType: ChainType): boolean {
  const addr = raw.trim();
  if (!addr) return false;
  if (chainType === "solana") return SOLANA_ADDRESS_RE.test(addr);
  if (chainType === "ethereum" || chainType === "base") return EVM_ADDRESS_RE.test(addr);
  if (chainType === "bitcoin") return BTC_ADDRESS_RE.test(addr);
  // Unknown chain: accept any supported format as a fallback
  return SOLANA_ADDRESS_RE.test(addr) || EVM_ADDRESS_RE.test(addr) || BTC_ADDRESS_RE.test(addr);
}

interface SendSheetProps {
  visible: boolean;
  onClose: () => void;
  step: SendStep;
  friend: SendRecipient | null;
  token: TokenBalance | null;
  amount: string;
  message: string;
  onSelectFriend: (recipient: SendRecipient) => void;
  onSelectToken: (token: TokenBalance) => void;
  onSetAmount: (amount: string) => void;
  onConfirmAmount: () => void;
  onSetMessage: (message: string) => void;
  /** Recipient is a friend with a conversation → the note field is offered. */
  targetHasConversation: boolean;
  onGoBack: () => void;
  friends: FriendWallet[];
  friendsLoading: boolean;
  tokens: TokenBalance[];
  chainType: ChainType;
  onSendMessage?: (conversationId: string, message: string) => void;
  currency: Currency;
  eurRate: number | null;
  styles: any;
}

export function SendSheet({
  visible,
  onClose,
  step,
  friend,
  token,
  amount,
  message,
  onSelectFriend,
  onSelectToken,
  onSetAmount,
  onConfirmAmount,
  onSetMessage,
  targetHasConversation,
  onGoBack,
  friends,
  friendsLoading,
  tokens,
  chainType,
  onSendMessage,
  currency,
  eurRate,
  styles,
}: SendSheetProps) {
  const { showAlert } = useAlert();
  const confirmRecipient = useConfirmRecipient();
  // The old shell measured a maxCardHeight here to stop a long friend/token list
  // growing a vertically-centered card past both screen edges, which pushed the
  // header under the status bar and clipped rows with no way to scroll.
  // AppModal is full screen and owns the safe-area insets, so the bound — and the
  // insets/window-height reads that computed it — are no longer needed: the body
  // scroll simply fills whatever space is left.
  // Lifts the body + pinned footer clear of the keyboard. See the hook for why
  // KeyboardAvoidingView cannot do this inside a Modal.
  const keyboardLift = useModalKeyboardLift();

  const [targetMode, setTargetMode] = React.useState<"choose" | "friend" | "address">("choose");
  // Lifted out of SendTargetPicker for the same reason as the mode: the Continue
  // CTA lives in the sheet's pinned footer, so the sheet needs the value.
  const [addressInput, setAddressInput] = React.useState("");
  React.useEffect(() => {
    if (!visible || step === 1) {
      setTargetMode("choose");
      setAddressInput("");
    }
  }, [visible, step]);
  // One level back: out of a branch first, and only from the choice itself does
  // it fall through to the wizard's own step-back.
  const handleBack = React.useCallback(() => {
    if (step === 2 && targetMode !== "choose") {
      setTargetMode("choose");
      return;
    }
    onGoBack();
  }, [step, targetMode, onGoBack]);

  const [sending, setSending] = React.useState(false);
  // Outcome is reported with the shared alert (same as SendNFTSheet) rather than
  // in-sheet animated overlays. The overlays were full-screen absolutely-filled
  // views with their own auto-dismiss timer layered on top of a native Modal —
  // more moving parts than a confirmation needs, and a second way for the sheet to
  // get stuck open.

  // Root Wallet SDK transaction hook
  const { send: sdkSend } = useTransaction();
  const { unlock: unlockWallet, isUnlocked } = useWallet();
  // quoteSend / maxSendable are not on useTransaction(): they are the wallet's.
  const { wallet } = useWalletContext();

  // Effective chain for this send: derived from the selected token once picked,
  // fallback to the sheet's passed-in chainType (pre-selection).
  const effectiveChainType: ChainType = React.useMemo(() => {
    if (!token?.chain) return chainType;
    if (token.chain === "sol") return "solana";
    if (token.chain === "evm") return "ethereum";
    if (token.chain === "base") return "base";
    if (token.chain === "btc") return "bitcoin";
    return chainType;
  }, [token?.chain, chainType]);

  // A recipient that imitates an address this account has sent to, a friend's
  // or the account's own — the same first and last characters, a different
  // address — is named on the confirm step (a poisoned address copied
  // from the history lands here), and a lookalike is not sent with one tap: the
  // person says they checked the address first. One gate for
  // both send sheets (useRecipientVerdict, RecipientVerdictNotice).
  const { activeAccount } = useAccount();
  const lookalikeKind = addressKindOfSendChain(effectiveChainType);
  const ownAddress =
    lookalikeKind === "solana"
      ? (activeAccount?.addresses.solana ?? null)
      : lookalikeKind === "evm"
        ? (activeAccount?.addresses.evm ?? null)
        : lookalikeKind === "bitcoin"
          ? (activeAccount?.addresses.bitcoin ?? null)
          : null;
  const recipientGate = useRecipientVerdict({
    chain: effectiveChainType,
    recipient: friend?.walletAddress ?? null,
    friends,
    active: visible,
  });
  const sendHeld = recipientGate.held;

  const addressIsValid = React.useMemo(
    () => isValidAddressForChain(addressInput.trim(), effectiveChainType),
    [addressInput, effectiveChainType],
  );
  // A pasted address is a recipient with no profile and no conversation, so the
  // note field is hidden for it (sendRecipient.pastedRecipient).
  const handleSelectPastedAddress = React.useCallback(
    (addr: string) => {
      const chain = dbChainOf(effectiveChainType);
      if (!chain) return;
      const pick = () => onSelectFriend(pastedRecipient(addr, chain, truncateAddress(addr)));
      // A friend's held address, pasted, while that friend cannot be confirmed: named, so it is
      // not taken for a stranger's, and sent to only if the person says so.
      // MUTATION: not looked up — a gone friend's address pasted goes without a word.
      const unconfirmed = unconfirmedFriendForAddress(friends, chain, addr);
      if (!unconfirmed) {
        pick();
        return;
      }
      showAlert("Unconfirmed address", pastedUnconfirmedMessage(unconfirmed), [
        { text: "Cancel", style: "cancel" },
        { text: "Continue", onPress: pick },
      ]);
    },
    [onSelectFriend, effectiveChainType, friends, showAlert],
  );

  // The amount as it is sent — the field may hold an unfinished form ("5.").
  const sendAmount = amountToSend(amount);
  const numericAmount = Number(sendAmount ?? 0);
  // A token whose decimals are unknown has no balance and no amount that means
  // anything: nothing is offered to send, whatever the field holds.
  const amountScaleKnown = token?.decimals != null && token.balance != null;
  const numericBalance = token?.balance == null ? 0 : Number(token.balance);
  const hasAmount = sendAmount !== null;
  // Weighed in the smallest unit, never against the rounded figure drawn: Max is
  // the SDK's figure to the last unit, which the six-digit display can be
  // a hair under.
  const exceedsBalance =
    sendAmount !== null &&
    token != null &&
    (token.decimals === null
      ? numericAmount > numericBalance
      : amountExceedsBalance(sendAmount, token.balanceRaw, token.decimals));
  const isValidAmount = hasAmount && amountScaleKnown && !exceedsBalance;

  const sdkChain: SdkSendChain | null = sdkChainOf(effectiveChainType);

  /**
   * The wallet unlocked with this device's internal password, or a named
   * failure. A Bitcoin quote reads the account's ledger, which is sealed with the
   * wallet key, so a quote needs it as much as a send does.
   */
  const ensureUnlocked = useCallback(async (): Promise<string> => {
    // readInternalPassword (NOT a raw SecureStore read): includes the
    // interrupted-migration crash recovery; never generates.
    const { readInternalPassword } = await import("@/features/auth/services/WalletAuthService");
    const pwd = await readInternalPassword();
    if (!pwd) throw new WalletKeyMissingError();
    // unlock() on an unlocked wallet re-derives the key (a scrypt pass) and
    // never throws for being unlocked, so a failure here is a real one.
    if (!isUnlocked) await unlockWallet(pwd);
    return pwd;
  }, [isUnlocked, unlockWallet]);

  // ── The cost of this send, as the SDK quotes it ──
  // Quoted when the confirmation opens, and again after a send the SDK refused
  // because the chain moved since (QUOTE_CHANGED). The quote object drawn is the
  // one the send is held to.
  const [quoteState, setQuoteState] = React.useState<QuoteState>({ status: "idle" });
  const quoteRun = React.useRef(0);
  const intentToken = token && !token.isNative ? token.contractAddress : undefined;
  const requote = useCallback(async () => {
    const run = ++quoteRun.current;
    if (!friend || !token || sendAmount === null || sdkChain === null || !wallet) {
      setQuoteState({ status: "idle" });
      return;
    }
    setQuoteState({ status: "quoting" });
    try {
      await ensureUnlocked();
      const quote = await quoteSend(wallet, {
        chain: sdkChain,
        to: friend.walletAddress,
        amount: sendAmount,
        token: intentToken,
      });
      if (run === quoteRun.current) setQuoteState({ status: "ready", quote });
    } catch (err) {
      logger.warn("wallet.quote_failed", sendFailureFields(err));
      if (run !== quoteRun.current) return;
      setQuoteState({ status: "failed", error: costFailure(err, token, effectiveChainType) });
    }
  }, [
    friend,
    token,
    sendAmount,
    sdkChain,
    wallet,
    intentToken,
    ensureUnlocked,
    effectiveChainType,
  ]);
  // Keyed on the send itself, not on object identities: a balance poll hands new
  // token objects, and an unlock flips `isUnlocked`; neither is another send.
  const requoteRef = React.useRef(requote);
  requoteRef.current = requote;
  const quoteKey =
    visible && step === 4
      ? `${String(sdkChain)}|${friend?.walletAddress ?? ""}|${sendAmount ?? ""}|${intentToken ?? ""}`
      : null;
  React.useEffect(() => {
    if (quoteKey !== null) {
      void requoteRef.current();
    } else {
      quoteRun.current++;
      setQuoteState({ status: "idle" });
    }
  }, [quoteKey]);

  // ── Max: the SDK's most that can be sent, net of fees ──
  const [maxState, setMaxState] = React.useState<MaxState>({ status: "idle" });
  const maxRun = React.useRef(0);
  const maxKey = `${step}|${String(sdkChain)}|${intentToken ?? ""}|${friend?.walletAddress ?? ""}`;
  React.useEffect(() => {
    maxRun.current++;
    setMaxState({ status: "idle" });
  }, [maxKey]);
  const handleMax = useCallback(async () => {
    const run = ++maxRun.current;
    if (!friend || !token || token.decimals === null || sdkChain === null || !wallet) return;
    setMaxState({ status: "loading" });
    try {
      await ensureUnlocked();
      const max = await maxAmount(
        wallet,
        { chain: sdkChain, to: friend.walletAddress, token: intentToken },
        token.decimals,
      );
      if (run !== maxRun.current) return;
      onSetAmount(max.amount);
      setMaxState(
        max.feeShortfall === null
          ? { status: "idle" }
          : {
              status: "failed",
              error: {
                message: `You need ${max.feeShortfall} more to pay the network fee.`,
                code: "WALLET-045",
              },
            },
      );
    } catch (err) {
      logger.warn("wallet.max_failed", sendFailureFields(err));
      if (run !== maxRun.current) return;
      setMaxState({ status: "failed", error: maxFailure(err, token, effectiveChainType) });
    }
  }, [
    friend,
    token,
    sdkChain,
    wallet,
    intentToken,
    ensureUnlocked,
    onSetAmount,
    effectiveChainType,
  ]);

  // ── Transaction execution via Root Wallet SDK ──
  const handleConfirmSend = useCallback(async () => {
    if (!friend || !token || !isValidAmount || sendAmount === null || sendHeld) return;
    // The send is held to the cost the confirmation shows: nothing goes without it.
    if (quoteState.status !== "ready" || sdkChain === null) return;
    const quote = quoteState.quote;
    // The recipient's address is the one on the chain it was picked for; the
    // money goes there only if that is this send's chain. The step
    // order makes them equal; this is where it is enforced.
    if (friend.chainType !== dbChainOf(effectiveChainType)) {
      showAlert("Error", formatUserError(sendRecipientOtherChain), [{ text: "OK" }]);
      return;
    }

    setSending(true);
    // A friend recipient is confirmed once more before anything is signed: still reachable,
    // the address still the one picked (`confirmSendRecipient`). A pasted address passes.
    // MUTATION: skipped — a friend gone since the pick, or whose address changed, is sent to.
    const verdict = await confirmRecipient(friend);
    if (verdict !== "confirmed") {
      setSending(false);
      showAlert("Not sent", recipientVerdictMessage(verdict, friendLabel(friend)), [
        { text: "OK" },
      ]);
      return;
    }
    // Step-up authentication, right before signing: an
    // unlocked phone is not proof the owner is holding it.
    const allowed = await requireStepUp({
      reason: `Send ${sendAmount} ${token.symbol}`,
      onLeaveForSetup: onClose,
    });
    if (!allowed) {
      setSending(false);
      return;
    }
    try {
      let pwd: string;
      try {
        pwd = await ensureUnlocked();
      } catch (unlockErr) {
        if (!(unlockErr instanceof WalletKeyMissingError)) throw unlockErr;
        setSending(false);
        showAlert("Error", "Wallet key not found. Please re-login.", [{ text: "OK" }]);
        return;
      }
      const chain = sdkChain;

      const SEND_TIMEOUT_MS = 30000;
      const TIMEOUT_SENTINEL = "__SEND_TIMEOUT__";
      // The account making this send, read now: a late answer (below) can
      // arrive after a switch or a sign-out, and the record is still this
      // account's. Nothing has been sent yet if there is none.
      const senderRootId = authStore.getState().rootId;
      if (!senderRootId) throw new Error("no signed-in account to send from");
      const senderUserId = authStore.getState().userId;
      const senderAddress = ownAddress;
      const registerPending = (hash: string) => {
        if (!hash) return;
        // The recipient of this device's own signed send joins the account's
        // kept set, with the record of the send.
        void recordOwnSend({
          userId: senderUserId,
          chain,
          ownAddress: senderAddress,
          recipient: friend.walletAddress,
          txHash: hash,
        });
        trackTransaction({
          rootId: senderRootId,
          hash,
          chain,
          kind: "send",
          amount: sendAmount,
          tokenSymbol: token.symbol,
          tokenMint: token.isNative ? undefined : token.contractAddress,
          recipient: friend.displayName,
          recipientAddress: friend.walletAddress,
          iconUrl: token.iconUrl ?? undefined,
        });
      };

      // Held to the quote drawn on the confirmation: signed at exactly that cost,
      // or refused before signing (QUOTE_CHANGED / QUOTE_MISMATCH).
      const sendPromise = sdkSend({
        chain,
        to: friend.walletAddress,
        amount: sendAmount,
        password: pwd,
        token: intentToken,
        quote,
      });
      let result: { hash?: string; explorerUrl?: string } | null;
      try {
        result = await Promise.race([
          sendPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(TIMEOUT_SENTINEL)), SEND_TIMEOUT_MS),
          ),
        ]);
      } catch (raceErr: any) {
        if (raceErr?.message === TIMEOUT_SENTINEL) {
          // If the broadcast eventually returns a hash, still register it as pending
          sendPromise
            .then((r: any) => registerPending(r?.hash ?? ""))
            .catch((e: unknown) => logger.warn("wallet.send_late_failed", sendFailureFields(e)));
          setSending(false);
          showAlert(
            "Network is slow",
            "Your wallet is still waiting on a response from the network. If a transaction was sent, it will appear in Activity shortly.",
            [{ text: "OK", onPress: onClose }],
          );
          return;
        }
        throw raceErr;
      }

      const txHash = result?.hash ?? "";
      // Built from the chain we just sent on, not the SDK's own explorerUrl —
      // see utils/explorer for why.
      const explorer = explorerFor(effectiveChainType, txHash);
      registerPending(txHash);
      // Chat message is opt-in: only post to the conversation if the user
      // explicitly typed a note in step 4. Skipping the note → no chat post.
      const trimmedMessage = message.trim();
      if (onSendMessage && friend.conversationId && trimmedMessage) {
        onSendMessage(friend.conversationId, trimmedMessage);
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSending(false);
      // Show the transaction itself, and offer the explorer when the SDK gave us
      // a link — same "View on <explorer>" affordance the activity list uses.
      const sentMessage =
        `${sendAmount} ${token?.symbol ?? ""} is on its way to ${friend.displayName}.` +
        (txHash ? `\n\nTransaction\n${truncateAddress(txHash)}` : "") +
        `\n\nYou can track it in Activity.`;
      // Every button closes the sheet — they differ only in the extra action, so
      // the outcome is predictable whichever one is tapped.
      const sentButtons: {
        text: string;
        style?: "default" | "cancel" | "destructive";
        onPress?: () => void;
      }[] = [];
      if (txHash) {
        sentButtons.push({
          text: "Copy",
          onPress: () => {
            void Clipboard.setStringAsync(txHash);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            onClose();
          },
        });
      }
      if (explorer) {
        sentButtons.push({
          text: explorer.label,
          onPress: () => {
            beginAppExcursion("browser");
            Linking.openURL(explorer.url).catch(() => {});
            onClose();
          },
        });
      }
      sentButtons.push({ text: "OK", onPress: onClose });
      showAlert("Sent", sentMessage, sentButtons);
    } catch (err: any) {
      // Said in the log, never console.error: in a development build that draws a red
      // full-screen box over the sheet's own message.
      logger.warn("wallet.send_failed", sendFailureFields(err));
      setSending(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      // The fee coin of this chain (Base pays in ETH); the technical cause
      // stays in the log above.
      const sent = sentOf(token, effectiveChainType);
      const friendly = humanizeTransferError(err, sent);
      showAlert("Transfer failed", formatUserError(friendly), [{ text: "OK" }]);
      // The chain moved since the cost was shown: nothing was signed, and the new
      // cost is quoted for the person to confirm again.
      if (friendly.code === "WALLET-041") void requote();
    }
  }, [
    friend,
    token,
    sendAmount,
    message,
    isValidAmount,
    sendHeld,
    effectiveChainType,
    sdkSend,
    sdkChain,
    quoteState,
    intentToken,
    ensureUnlocked,
    requote,
    onSendMessage,
    onClose,
    showAlert,
    confirmRecipient,
    ownAddress,
  ]);

  // NOTE: deliberately NO `if (!visible) return null` here. That guard is a
  // leftover from when this was an in-tree view, where unmounting was the same as
  // hiding. AppModal renders a native <Modal>: returning null rips that Modal out
  // of the tree without ever telling it visible=false, so it never runs its
  // dismiss — the window can be left stranded on screen (the class).
  // Passing `visible` straight through lets the Modal close itself properly.

  // Nothing is sent without the cost drawn above the button.
  const sendBlocked = sending || sendHeld || quoteState.status !== "ready";

  const stepTitle =
    step === 1
      ? "Select Token"
      : step === 2
        ? `Send ${token?.symbol ?? ""}`
        : step === 3
          ? "Enter Amount"
          : "Confirm";

  return (
    <AppModal
      visible={visible}
      // Android back walks the wizard BACKWARDS one step at a time and only
      // closes the sheet from step 1 — pressing back on "Enter Amount" returns to
      // the recipient list, matching the header's own Back chevron. Dismissing the
      // whole sheet from a mid-wizard step threw away everything the user had
      // entered. The X in the header remains the explicit "close it all" exit.
      // While a success/error overlay is up the dismiss is swallowed entirely so
      // back cannot tear the sheet down mid-confirmation (the old shell got this
      // by disabling backdrop taps); SendError carries its own explicit close.
      onClose={step > 1 || targetMode !== "choose" ? handleBack : onClose}
    >
      {/* Custom header — AppModal's built-in one has no back affordance. Text
          actions and equal side slots, copied from the Create Group header so
          every full-screen sheet reads the same. */}
      <View style={styles.modalHeader}>
        {step > 1 || targetMode !== "choose" ? (
          <Pressable onPress={handleBack} style={styles.modalHeaderCancel} hitSlop={8}>
            <Text style={styles.modalHeaderCancelText}>Back</Text>
          </Pressable>
        ) : (
          <View style={styles.modalHeaderSpacer} />
        )}
        <Text style={styles.modalHeaderTitle} numberOfLines={1}>
          {stepTitle}
        </Text>
        <Pressable onPress={onClose} style={styles.modalHeaderRightBtn} hitSlop={8}>
          {/* "Cancel" on the confirm step — by then there is a prepared transfer
              to abandon, not just a sheet to dismiss. */}
          <Text style={styles.modalHeaderCancelText}>{step === 4 ? "Cancel" : "Close"}</Text>
        </Pressable>
      </View>

      <View style={{ flex: 1, marginBottom: keyboardLift }}>
        {/* Step content. The old shell needed flexShrink to fit inside a
            maxHeight-capped card; full screen removes that bound, so a
            plain flex:1 scroll is enough.
            keyboardShouldPersistTaps="handled" (not "always"): "always" kept the
            keyboard up no matter where you tapped, so it could never be dismissed.
            "handled" still delivers a single tap to buttons and list rows, but a
            tap on empty space dismisses. Dragging the list dismisses too. */}
        <ScrollView
          style={styles.modalScroll}
          contentContainerStyle={styles.modalBody}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {step === 1 && (
            <TokenPicker
              tokens={tokens}
              onSelect={onSelectToken}
              currency={currency}
              eurRate={eurRate}
              styles={styles}
            />
          )}

          {step === 2 && (
            <SendTargetPicker
              friends={friends}
              friendsLoading={friendsLoading}
              onSelectFriend={f => {
                // The friend's address on the send's chain (derived from the token)
                // — the picker offers only friends who have one.
                const dbChain = dbChainOf(effectiveChainType);
                if (dbChain) onSelectFriend(recipientOnChain(f, dbChain));
              }}
              chainType={effectiveChainType}
              tokenSymbol={token?.symbol}
              mode={targetMode}
              onModeChange={setTargetMode}
              addressInput={addressInput}
              onAddressInputChange={setAddressInput}
              styles={styles}
            />
          )}

          {step === 3 && token && (
            <AmountInput
              token={token}
              tokens={tokens}
              amount={amount}
              onSetAmount={onSetAmount}
              onMax={handleMax}
              maxState={maxState}
              onNext={() => onSetAmount(amount)} // just advances via parent
              currency={currency}
              eurRate={eurRate}
              styles={styles}
            />
          )}

          {/* The note lives on the amount step now that the sheet is full screen
              and has the room. Only rendered when the recipient is a friend with a
              conversation — a pasted raw address has nowhere to deliver a note. */}
          {step === 3 && targetHasConversation && (
            <MessageStep message={message} onSetMessage={onSetMessage} styles={styles} />
          )}

          {step === 4 && friend && token && token.decimals !== null && sendAmount !== null && (
            <ConfirmStep
              friend={friend}
              token={token}
              decimals={token.decimals}
              amount={sendAmount}
              quoteState={quoteState}
              message={message}
              verdict={recipientGate.verdict}
              lookalikeChecked={recipientGate.checked}
              onLookalikeChecked={recipientGate.setChecked}
              styles={styles}
            />
          )}
        </ScrollView>

        {/* Address branch CTA — in the pinned footer with every other step's
            primary action, so it clears the keyboard. */}
        {step === 2 && targetMode === "address" && (
          <View style={styles.modalFooter}>
            <Pressable
              style={({ pressed }) => [
                styles.sheetPrimaryBtn,
                !addressIsValid && styles.sheetPrimaryBtnDisabled,
                pressed && addressIsValid && { opacity: 0.8 },
              ]}
              onPress={() => handleSelectPastedAddress(addressInput.trim())}
              disabled={!addressIsValid}
            >
              <Text
                style={[
                  styles.sheetPrimaryText,
                  !addressIsValid && styles.sheetPrimaryTextDisabled,
                ]}
              >
                Continue
              </Text>
            </Pressable>
          </View>
        )}

        {step === 3 && (
          <View style={styles.modalFooter}>
            <Pressable
              style={({ pressed }) => [
                styles.sheetPrimaryBtn,
                !isValidAmount && styles.sheetPrimaryBtnDisabled,
                pressed && isValidAmount && { opacity: 0.8 },
              ]}
              onPress={onConfirmAmount}
              disabled={!isValidAmount}
            >
              <Text
                style={[styles.sheetPrimaryText, !isValidAmount && styles.sheetPrimaryTextDisabled]}
              >
                Review Transfer
              </Text>
            </Pressable>
          </View>
        )}

        {step === 4 && (
          <View style={styles.modalFooter}>
            <Pressable
              style={({ pressed }) => [
                styles.sheetPrimaryBtn,
                sendBlocked && styles.sheetPrimaryBtnDisabled,
                pressed && !sendBlocked && { opacity: 0.8 },
                { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
              ]}
              onPress={handleConfirmSend}
              disabled={sendBlocked}
            >
              {sending && <Spinner size={20} tone="onPrimary" />}
              <Text
                style={[styles.sheetPrimaryText, sendBlocked && styles.sheetPrimaryTextDisabled]}
              >
                {sending ? "Sending..." : "Send"}
              </Text>
            </Pressable>
          </View>
        )}
      </View>
    </AppModal>
  );
}

// ── Sub-components ──

function TokenPicker({
  tokens,
  onSelect,
  styles,
  currency,
  eurRate,
}: {
  tokens: TokenBalance[];
  onSelect: (token: TokenBalance) => void;
  styles: any;
  currency: Currency;
  eurRate: number | null;
}) {
  // Same TokenListRow the wallet screen renders — identical sizing, chain badge,
  // fiat value and 24h change — instead of a smaller look-alike that had to be
  // kept in sync by hand.
  const balancesHidden = useBalancesHidden();
  // Highest USD value first; tokens with no known value sort last.
  const sortedTokens = React.useMemo(
    () => [...tokens].sort((a, b) => (b.usdValue ?? 0) - (a.usdValue ?? 0)),
    [tokens],
  );
  return (
    <View>
      {sortedTokens.length === 0 ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyText}>No tokens available</Text>
        </View>
      ) : (
        sortedTokens.map((token, index) => (
          <React.Fragment key={`${token.symbol}-${index}`}>
            <TokenListRow
              token={token}
              onPress={() => onSelect(token)}
              styles={styles}
              currency={currency}
              eurRate={eurRate}
              balancesHidden={balancesHidden}
            />
            {index < sortedTokens.length - 1 && <View style={styles.separator} />}
          </React.Fragment>
        ))
      )}
    </View>
  );
}

/** The typed amount is more than the token holds (see `amountExceedsBalance`). */
function heldLessThan(token: TokenBalance, amount: string): boolean {
  const toSend = amountToSend(amount);
  if (toSend === null || token.decimals === null || token.balance === null) return false;
  return amountExceedsBalance(toSend, token.balanceRaw, token.decimals);
}

/** A long amount (an 18-decimal Max) is drawn smaller, so more of it shows. */
export function amountFontSize(amount: string): number {
  if (amount.length > 16) return 13;
  if (amount.length > 11) return 14;
  return 16;
}

function AmountInput({
  token,
  tokens,
  amount,
  onSetAmount,
  onMax,
  maxState,
  currency,
  eurRate,
  styles,
}: {
  token: TokenBalance;
  tokens: TokenBalance[];
  amount: string;
  onSetAmount: (val: string) => void;
  /** Max: the SDK's most that can be sent to this recipient, net of fees. */
  onMax: () => void;
  maxState: MaxState;
  onNext: () => void;
  currency: Currency;
  eurRate: number | null;
  styles: any;
}) {
  // Whether the amount is the person's (typed or touched) or a button's (`amountCursor`).
  const [cursor] = React.useState(() => amountCursor(amount));
  // The cursor's rule depends on focus (`amountCursor`): a re-render on each change applies it.
  const [, setAmountFocused] = React.useState(false);
  // Prefer live price from tokens list (user may have selected before prices loaded).
  const liveToken =
    tokens.find(
      t =>
        (t.contractAddress &&
          token.contractAddress &&
          t.contractAddress.toLowerCase() === token.contractAddress.toLowerCase()) ||
        (t.isNative && token.isNative && t.symbol === token.symbol),
    ) || token;

  // Per-unit price: use explicit `priceUsd` when available; fallback to usdValue / balance.
  const numericBalance = liveToken.balance === null ? NaN : Number(liveToken.balance);
  const pricePerUnitUsd =
    liveToken.priceUsd != null
      ? liveToken.priceUsd
      : liveToken.usdValue != null && numericBalance > 0
        ? liveToken.usdValue / numericBalance
        : null;
  const numericAmount = Number(amount);
  // The USD value of what is being sent. Conversion and formatting are NOT done
  // here — this was a fourth hand-rolled copy of the same currency logic, and
  // the one that would have multiplied by a null rate. `formatCurrency` owns
  // both, so the preview reads exactly like the balance it is spending from.
  const fiatValueUsd =
    pricePerUnitUsd != null && !isNaN(numericAmount) && numericAmount > 0
      ? numericAmount * pricePerUnitUsd
      : null;
  const zeroLabel = formatCurrency(0, currency, eurRate);
  const fiatLabel =
    fiatValueUsd == null
      ? null
      : // Below a cent the rounded figure would read as the zero label, which
        // looks like "this is worth nothing" rather than "this is worth very
        // little". Threshold applies to the DISPLAYED currency, so it stays one
        // displayed cent whichever one that is.
        formatCurrency(fiatValueUsd, currency, eurRate) === zeroLabel
        ? `< ${formatCurrency(0.01, currency, eurRate)}`
        : formatCurrency(fiatValueUsd, currency, eurRate);

  // Unknown decimals: no scale to read an amount in. The field, the
  // shortcuts and Max are off, and the reason is said beside them.
  const { decimals, balance } = token;
  const scaleKnown = decimals !== null && balance !== null;

  return (
    <View>
      {/* Token info */}
      <View style={[styles.sendToRow, { marginBottom: 16 }]}>
        {token.iconUrl ? (
          <Image source={{ uri: token.iconUrl }} style={styles.tokenIcon} />
        ) : (
          <View style={[styles.tokenIcon, styles.tokenIconPlaceholder]}>
            <Text style={styles.tokenIconText}>{token.symbol.charAt(0)}</Text>
          </View>
        )}
        <View style={{ flex: 1 }}>
          <Text style={styles.sendToName}>{token.name}</Text>
          <Text style={styles.sendToAddress}>
            {token.balance ?? "Balance unknown"} {token.symbol}
          </Text>
        </View>
      </View>

      {/* Amount input */}
      <Text style={[styles.sheetLabel, { marginTop: 0 }]}>Amount</Text>
      {/* stretch (not center): the 25% / 50% / Max buttons then match the
          input's height exactly instead of floating as shorter pills beside it. */}
      <View style={{ flexDirection: "row", alignItems: "stretch", gap: 8 }}>
        <PrivateTextInput
          style={[styles.sheetInput, { flex: 1, fontSize: amountFontSize(amount) }]}
          value={amount}
          editable={scaleKnown}
          // Never forced while the field is edited; an amount a button wrote (25%, 50%,
          // Max) while it is not shows from its start (`amountCursor`).
          selection={cursor.render(amount)}
          onChangeText={text => {
            if (decimals === null) return;
            const next = typedAmount(text, decimals);
            cursor.typed(next);
            onSetAmount(next);
          }}
          onSelectionChange={() => {
            cursor.selectionMoved();
          }}
          onFocus={() => {
            cursor.focus();
            setAmountFocused(true);
          }}
          onBlur={() => {
            cursor.blur();
            setAmountFocused(false);
          }}
          placeholder={`0.0 ${token.symbol}`}
          placeholderTextColor="rgba(255,255,255,0.3)"
          keyboardType="decimal-pad"
          autoFocus
        />
        {/* A share of the balance, exact in the token's smallest unit. */}
        {SHARES.map(percent => (
          <Pressable
            key={percent}
            style={[styles.maxButton, !scaleKnown && { opacity: 0.4 }]}
            disabled={!scaleKnown}
            onPress={() => {
              if (decimals === null) return;
              onSetAmount(shareOfBalance(token.balanceRaw, decimals, percent));
            }}
          >
            <Text style={styles.maxButtonText}>{percent}%</Text>
          </Pressable>
        ))}
        <Pressable
          style={[
            styles.maxButton,
            (!scaleKnown || maxState.status === "loading") && { opacity: 0.4 },
          ]}
          disabled={!scaleKnown || maxState.status === "loading"}
          // The SDK's figure, net of the fee on every chain: Solana keeps
          // the rent-exempt minimum, Bitcoin spends every confirmed coin with no
          // change, a token is its whole balance.
          onPress={onMax}
        >
          {maxState.status === "loading" ? (
            <Spinner size={20} tone="onPrimary" />
          ) : (
            <Text style={styles.maxButtonText}>Max</Text>
          )}
        </Pressable>
      </View>
      {numericAmount > 0 && (
        <Text style={[styles.sendBalanceHint, { marginTop: 6, color: "rgba(255,255,255,0.7)" }]}>
          ≈ {fiatLabel || (pricePerUnitUsd == null ? "price unavailable" : zeroLabel)}
        </Text>
      )}
      <Text style={styles.sendBalanceHint}>
        Balance: {balance ?? "unknown"} {token.symbol}
      </Text>
      {!scaleKnown && (
        <Text style={[styles.sendBalanceHint, { color: "#ef4444", marginTop: 4 }]}>
          {formatUserError(tokenDecimalsUnknown)}
        </Text>
      )}
      {maxState.status === "failed" && (
        <Text style={[styles.sendBalanceHint, { color: "#ef4444", marginTop: 4 }]}>
          {formatUserError(maxState.error)}
        </Text>
      )}
      {scaleKnown && heldLessThan(token, amount) && (
        <Text style={[styles.sendBalanceHint, { color: "#ef4444", marginTop: 4 }]}>
          Amount exceeds your balance
        </Text>
      )}
    </View>
  );
}

function MessageStep({
  message,
  onSetMessage,
  styles,
}: {
  message: string;
  onSetMessage: (msg: string) => void;
  styles: any;
}) {
  return (
    // Sits under the amount field on the same step now, so it needs its own
    // separation from it.
    <View style={{ marginTop: 28 }}>
      <Text style={[styles.sheetLabel, { marginTop: 0 }]}>Message (optional)</Text>
      <PrivateTextInput
        style={[styles.sendMessageInput, { minHeight: 80 }]}
        value={message}
        onChangeText={onSetMessage}
        placeholder="Add a note..."
        placeholderTextColor="rgba(255,255,255,0.3)"
        maxLength={200}
        multiline
        // Deliberately NOT autoFocus: this used to be a step of its own, where
        // grabbing focus was right. Sharing the step with the amount field, it
        // would steal focus from it — the amount is what you came here to type.
      />
    </View>
  );
}

function ConfirmStep({
  friend,
  token,
  decimals,
  amount,
  quoteState,
  message,
  verdict,
  lookalikeChecked,
  onLookalikeChecked,
  styles,
}: {
  friend: SendRecipient;
  token: TokenBalance;
  /** The token's decimals: a confirmation exists only for a token whose scale is known. */
  decimals: number;
  amount: string;
  /** The SDK's quote of this send: what the confirmation says it costs. */
  quoteState: QuoteState;
  message: string;
  /** What the recipient was compared with, and what came of it. */
  verdict: RecipientVerdict | null;
  lookalikeChecked: boolean;
  onLookalikeChecked: (checked: boolean) => void;
  styles: any;
}) {
  const tierColors = useTierBadgeColors([friend.userId]);
  const badge = tierColors.get(friend.userId) ?? null;
  return (
    <View>
      {/* To */}
      <Text style={[styles.sheetLabel, { marginTop: 0 }]}>To</Text>
      <View style={styles.confirmSummaryRow}>
        <UserAvatar
          userId={friend.userId}
          displayName={friend.displayName || friend.username}
          size={36}
          avatarUrl={friend.profilePictureUrl}
          encryptionKey={friend.avatarEncryptionKey ?? undefined}
          isUserAvatar={friend.isCustomAvatar}
        />
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text style={styles.sendToName}>{friend.displayName}</Text>
            {badge && <IconSymbol name="checkmark.seal.fill" size={14} color={badge} />}
          </View>
          {/* A lookalike shares exactly the edges the short form shows: the
              whole address, so it can be compared character by character. */}
          <Text style={styles.sendToAddress}>
            {verdictShowsWholeAddress(verdict)
              ? friend.walletAddress
              : truncateAddress(friend.walletAddress)}
          </Text>
        </View>
      </View>
      <RecipientVerdictNotice
        verdict={verdict}
        checked={lookalikeChecked}
        onChecked={onLookalikeChecked}
        styles={styles}
      />

      {/* Token + Amount */}
      <Text style={styles.sheetLabel}>Amount</Text>
      <View style={styles.confirmSummaryRow}>
        {token.iconUrl ? (
          <Image
            source={{ uri: token.iconUrl }}
            style={{ width: 28, height: 28, borderRadius: 14 }}
          />
        ) : (
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: 14,
              backgroundColor: "rgba(255,255,255,0.1)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: "700", color: "rgba(255,255,255,0.5)" }}>
              {token.symbol.charAt(0)}
            </Text>
          </View>
        )}
        <Text style={[styles.sendToName, { flex: 1 }]}>
          {amount} {token.symbol}
        </Text>
      </View>

      {/* Cost: the SDK's quote of this very send, every figure its own. */}
      <Text style={styles.sheetLabel}>Cost</Text>
      {quoteState.status === "ready" ? (
        <>
          <View style={styles.costCard}>
            {costLines(quoteState.quote, decimals).map((line, i) => (
              <View key={line.label} style={[styles.costRow, i > 0 && styles.costRowDivided]}>
                <Text style={styles.costLabel}>{line.label}</Text>
                <View style={styles.costValues}>
                  {line.values.map(value => (
                    <Text key={value} style={styles.costValue}>
                      {value}
                    </Text>
                  ))}
                </View>
              </View>
            ))}
          </View>
          {absorbedChangeNote(quoteState.quote) !== null && (
            <Text style={styles.sendBalanceHint}>{absorbedChangeNote(quoteState.quote)}</Text>
          )}
          {tokenFeeNote(quoteState.quote) !== null && (
            <Text style={styles.sendBalanceHint}>{tokenFeeNote(quoteState.quote)}</Text>
          )}
        </>
      ) : quoteState.status === "failed" ? (
        <Text style={[styles.sendBalanceHint, { color: "#ef4444" }]}>
          {formatUserError(quoteState.error)}
        </Text>
      ) : (
        <View style={styles.confirmSummaryRow}>
          <Spinner size={20} tone="muted" />
          <Text style={[styles.sendToAddress, { flex: 1 }]}>Working out the network fee…</Text>
        </View>
      )}

      {/* Message preview */}
      {message.trim() !== "" && (
        <>
          <Text style={styles.sheetLabel}>Message</Text>
          <View style={styles.confirmSummaryRow}>
            <Text style={[styles.sendToAddress, { flex: 1, color: "rgba(255,255,255,0.7)" }]}>
              {message}
            </Text>
          </View>
        </>
      )}
    </View>
  );
}

/** Step 1: Choose to send to Friend or Address */
function SendTargetPicker({
  friends,
  friendsLoading,
  onSelectFriend,
  chainType,
  mode,
  onModeChange,
  addressInput,
  onAddressInputChange,
  tokenSymbol,
  styles,
}: {
  friends: FriendWallet[];
  friendsLoading: boolean;
  onSelectFriend: (friend: FriendWallet) => void;
  chainType: ChainType;
  /** Owned by SendSheet so Back can unwind branch → choice → previous step. */
  mode: "choose" | "friend" | "address";
  onModeChange: (mode: "choose" | "friend" | "address") => void;
  addressInput: string;
  onAddressInputChange: (value: string) => void;
  /** Symbol of the token being sent, used to name what the recipient must accept. */
  tokenSymbol?: string;
  styles: any;
}) {
  // Only friends with an address on the selected chain.
  const dbChain = dbChainOf(chainType);
  const matchingFriends = React.useMemo(() => friendsOnChain(friends, dbChain), [friends, dbChain]);
  const unreachableFriends = React.useMemo(
    () => unconfirmedOnChain(friends, dbChain),
    [friends, dbChain],
  );

  const assetLabel = tokenSymbol || chainDisplayName(chainType);
  const friendSubtitle = assetLabel
    ? `Friends who can receive ${assetLabel}`
    : "Choose from your friend list";

  if (mode === "friend") {
    return (
      <View>
        <FriendPickerSheet
          friends={matchingFriends}
          friendsLoading={friendsLoading}
          onSelect={onSelectFriend}
          title="Pick a Friend"
          addressChain={dbChain ?? undefined}
          unreachable={unreachableFriends}
          emptyMessage={noFriendOnChainMessage(friends, dbChain, assetLabel) ?? undefined}
          styles={styles}
        />
      </View>
    );
  }

  if (mode === "address") {
    const trimmed = addressInput.trim();
    const isValid = isValidAddressForChain(trimmed, chainType);
    const showError = trimmed.length > 0 && !isValid;
    const chainLabel =
      chainType === "solana"
        ? "Solana"
        : chainType === "base"
          ? "Base"
          : chainType === "ethereum"
            ? "Ethereum"
            : "";
    return (
      <View>
        <Text style={[styles.sheetLabel, { marginTop: 0 }]}>
          {chainLabel ? `${chainLabel} Wallet Address` : "Wallet Address"}
        </Text>
        {/* Multiline and tall enough for a full address to wrap and stay readable —
            a single line truncated it to a few characters. */}
        <PrivateTextInput
          style={[styles.sheetInput, styles.addressInput]}
          value={addressInput}
          onChangeText={onAddressInputChange}
          placeholder="Paste address..."
          placeholderTextColor="rgba(255,255,255,0.3)"
          autoCapitalize="none"
          noSuggestions
          autoFocus
          multiline
          textAlignVertical="top"
        />
        {showError && (
          <Text style={styles.addressError}>Invalid {chainLabel || "wallet"} address</Text>
        )}
        <Pressable
          style={({ pressed }) => [styles.pasteButton, pressed && { opacity: 0.7 }]}
          onPress={async () => {
            const text = await Clipboard.getStringAsync();
            if (text?.trim()) onAddressInputChange(text.trim());
          }}
          hitSlop={8}
        >
          <IconSymbol name="doc.on.doc" size={13} color="#3B82F6" />
          <Text style={styles.pasteButtonText}>Paste</Text>
        </Pressable>
        {/* Continue lives in the sheet's pinned footer, like every other step's
            CTA, so it sits above the keyboard instead of under it. */}
      </View>
    );
  }

  return (
    // Stacked cards rather than list rows: these are the two destinations for the
    // whole flow, so they read better as targets — icon above, label and
    // description beneath — than as a dense two-line list.
    <View style={{ gap: 20, paddingTop: 8 }}>
      <Pressable
        style={({ pressed }) => [styles.targetCard, pressed && { opacity: 0.7 }]}
        onPress={() => onModeChange("friend")}
      >
        <View style={[styles.targetCardIcon, { backgroundColor: "rgba(59,130,246,0.2)" }]}>
          <IconSymbol name="person.2" size={28} color="#3B82F6" />
        </View>
        <Text style={styles.targetCardTitle}>Send to Friend</Text>
        <Text style={styles.targetCardSub}>{friendSubtitle}</Text>
      </Pressable>

      <View style={styles.targetOrRow}>
        <View style={styles.targetOrLine} />
        <Text style={styles.targetOrText}>or</Text>
        <View style={styles.targetOrLine} />
      </View>

      <Pressable
        style={({ pressed }) => [styles.targetCard, pressed && { opacity: 0.7 }]}
        onPress={() => onModeChange("address")}
      >
        <View style={[styles.targetCardIcon, { backgroundColor: "rgba(16,185,129,0.2)" }]}>
          <IconSymbol name="doc" size={28} color="#10B981" />
        </View>
        <Text style={styles.targetCardTitle}>Send to Address</Text>
        <Text style={styles.targetCardSub}>Paste a wallet address</Text>
      </Pressable>
    </View>
  );
}
