/**
 * SendNFTSheet
 *
 * Minimal send flow for NFTs: pick friend (chain-filtered) or paste address → confirm → transfer.
 * Reuses the SDK's `useNFT().transferNFT` method.
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { logger } from "@/infrastructure/logger";
import { sendFailureFields } from "@/features/wallet/sendFailureFields";
import React, { useCallback, useState } from "react";
import { View, Text, Pressable, ScrollView, Image, Linking } from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import * as Haptics from "expo-haptics";
import * as Clipboard from "expo-clipboard";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { UserAvatar } from "@/ui";
import { AppModal } from "@/ui/AppModal/AppModal";
import { useModalKeyboardLift } from "@/ui/AppModal/useModalKeyboardLift";
import { useAlert } from "@/contexts/AlertContext";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { humanizeTransferError, formatUserError } from "@/shared/errorMessages";
import { useAccount, useNFT, useWallet } from "@rootwallet-io/root/react";
import { FriendPickerSheet } from "./FriendPickerSheet";
import {
  dbChainOf,
  friendsOnChain,
  unconfirmedOnChain,
  noFriendOnChainMessage,
  unconfirmedFriendForAddress,
  recipientOnChain,
  type DbChain,
  type SendRecipient,
} from "../sendRecipient";
import { authStore } from "@/state/stores/authStore";
import { trackTransaction, type PendingTxChain } from "../state/pendingTxStore";
import { recordOwnSend } from "../knownRecipientStore";
import { knownRecipientChain } from "../knownRecipients";
import { explorerFor } from "../utils/explorer";
import { friendLabel, type FriendWallet } from "../hooks/useFriendWallets";
import { useRecipientVerdict } from "../hooks/useRecipientVerdict";
import {
  pastedUnconfirmedMessage,
  recipientVerdictMessage,
  useConfirmRecipient,
} from "../hooks/useConfirmRecipient";
import { RecipientVerdictNotice, verdictShowsWholeAddress } from "./RecipientVerdictNotice";

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

function truncateAddress(addr: string): string {
  if (!addr) return "—";
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function isValidAddressForChain(addr: string, chain: string | number): boolean {
  const trimmed = addr.trim();
  if (!trimmed) return false;
  if (chain === "solana") return SOLANA_ADDRESS_RE.test(trimmed);
  if (chain === "bitcoin") return trimmed.length >= 26; // loose BTC check
  return EVM_ADDRESS_RE.test(trimmed);
}

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Called after a send is accepted (tx submitted). The host uses it to leave
   *  the NFT detail route and return to the chain screen so the user lands on
   *  Activity where the pending "Sending…" tx is visible. Falls back to onClose. */
  onSent?: () => void;
  nft: {
    name?: string;
    imageUri?: string;
    contractAddress: string;
    tokenId: string;
    collectionName?: string;
    collectionAddress?: string | null;
    chain: string | number;
  } | null;
  friends: FriendWallet[];
  friendsLoading: boolean;
  styles: any;
}

type Step = "pick-target" | "confirm" | "done";
type Mode = "choose" | "friend" | "address";

export function SendNFTSheet({
  visible,
  onClose,
  onSent,
  nft,
  friends,
  friendsLoading,
  styles,
}: Props) {
  const { showAlert } = useAlert();
  const confirmRecipient = useConfirmRecipient();
  // Lifts the body + pinned footer clear of the keyboard on the address step.
  const keyboardLift = useModalKeyboardLift();
  const { transferNFT } = useNFT();
  const { unlock: unlockWallet, isUnlocked } = useWallet();
  const { activeAccount } = useAccount();

  const [step, setStep] = useState<Step>("pick-target");
  const [mode, setMode] = useState<Mode>("choose");
  const [targetAddress, setTargetAddress] = useState<string>("");
  const [targetLabel, setTargetLabel] = useState<string>(""); // friend display name if picked via friend
  // The full friend record when one was picked (null for a pasted address), so
  // the confirm step can render the same avatar + name the picker did.
  const [targetFriend, setTargetFriend] = useState<FriendWallet | null>(null);
  const [addressInput, setAddressInput] = useState("");
  const [sending, setSending] = useState(false);
  // The recipient is judged as the token send judges it: a
  // lookalike of an address this account has sent to, a friend's or its own is
  // named and waits for "I checked every character"; one that could not be
  // compared is said so (useRecipientVerdict).
  const recipientGate = useRecipientVerdict({
    chain: nft?.chain ?? null,
    recipient: step === "confirm" && targetAddress ? targetAddress : null,
    friends,
    active: visible,
  });

  const reset = useCallback(() => {
    setStep("pick-target");
    setMode("choose");
    setTargetAddress("");
    setTargetLabel("");
    setTargetFriend(null);
    setAddressInput("");
    setSending(false);
  }, []);

  const handleClose = useCallback(() => {
    reset();
    onClose();
  }, [reset, onClose]);

  // After a successful send: reset + hand control to the host so it can navigate
  // back to the chain/Activity screen (onSent). Falls back to a plain close.
  const handleSentClose = useCallback(() => {
    reset();
    if (onSent) onSent();
    else onClose();
  }, [reset, onSent, onClose]);

  const handleSelectFriend = useCallback(
    (f: FriendWallet) => {
      if (!nft) return;
      // The friend's address on the NFT's chain — the picker offers only friends
      // who have one.
      const dbChain = dbChainOf(nft.chain);
      if (!dbChain) return;
      setTargetAddress(recipientOnChain(f, dbChain).walletAddress);
      setTargetLabel(friendLabel(f));
      setTargetFriend(f);
      setStep("confirm");
    },
    [nft],
  );

  const handleSelectAddress = useCallback(() => {
    if (!nft) return;
    const trimmed = addressInput.trim();
    if (!isValidAddressForChain(trimmed, nft.chain)) return;
    const pick = () => {
      setTargetAddress(trimmed);
      setTargetLabel(truncateAddress(trimmed));
      setTargetFriend(null);
      setStep("confirm");
    };
    // A friend's held address, pasted, while that friend cannot be confirmed: named first.
    const dbChain = dbChainOf(nft.chain);
    const unconfirmed = dbChain
      ? unconfirmedFriendForAddress(friends, dbChain, trimmed)
      : undefined;
    if (!unconfirmed) {
      pick();
      return;
    }
    showAlert("Unconfirmed address", pastedUnconfirmedMessage(unconfirmed), [
      { text: "Cancel", style: "cancel" },
      { text: "Continue", onPress: pick },
    ]);
  }, [addressInput, nft, friends, showAlert]);

  const handleConfirm = useCallback(async () => {
    if (!nft || !targetAddress || recipientGate.held) return;

    setSending(true);
    // A friend recipient is confirmed once more before anything is signed (`confirmSendRecipient`).
    // MUTATION: skipped — a friend gone since the pick, or whose address changed, is sent to.
    const nftChain = dbChainOf(nft.chain);
    if (targetFriend) {
      // A friend recipient with no chain to confirm on is not sent to.
      // MUTATION: `targetFriend && nftChain` — an unknown chain skips the confirm.
      const recipient = nftChain ? friendRecipientOrNull(targetFriend, nftChain) : null;
      const verdict = recipient
        ? await confirmRecipient({ ...recipient, walletAddress: targetAddress })
        : "unconfirmed";
      if (verdict !== "confirmed") {
        setSending(false);
        showAlert("Not sent", recipientVerdictMessage(verdict, friendLabel(targetFriend)), [
          { text: "OK" },
        ]);
        return;
      }
    }
    // Step-up authentication, right before signing: an
    // unlocked phone is not proof the owner is holding it.
    const allowed = await requireStepUp({ reason: "Send NFT", onLeaveForSetup: handleClose });
    if (!allowed) {
      setSending(false);
      return;
    }
    try {
      // readInternalPassword (NOT a raw SecureStore read): includes the
      // interrupted-migration crash recovery; never generates.
      const { readInternalPassword } = await import("@/features/auth/services/WalletAuthService");
      const pwd = await readInternalPassword();
      if (!pwd) {
        setSending(false);
        showAlert("Error", "Wallet key not found. Please re-login.", [{ text: "OK" }]);
        return;
      }
      // unlock() on an unlocked wallet re-derives the key (a scrypt pass) and
      // never throws for being unlocked, so a failure here is a real one.
      if (!isUnlocked) await unlockWallet(pwd);
      const SEND_TIMEOUT_MS = 30000;
      const TIMEOUT_SENTINEL = "__SEND_TIMEOUT__";
      // The account making this send, read now: a late answer (below) can
      // arrive after a switch or a sign-out, and the record is still this
      // account's. Nothing has been sent yet if there is none.
      const senderRootId = authStore.getState().rootId;
      if (!senderRootId) throw new Error("no signed-in account to send from");
      const senderUserId = authStore.getState().userId;
      const sendChain = knownRecipientChain(nft.chain);
      const senderAddress =
        sendChain === "solana"
          ? (activeAccount?.addresses.solana ?? null)
          : sendChain === "bitcoin"
            ? (activeAccount?.addresses.bitcoin ?? null)
            : (activeAccount?.addresses.evm ?? null);
      const registerPending = (hash: string) => {
        if (!hash) return;
        // The recipient of this device's own signed send joins the account's
        // kept set.
        void recordOwnSend({
          userId: senderUserId,
          chain: nft.chain,
          ownAddress: senderAddress,
          recipient: targetAddress,
          txHash: hash,
        });
        trackTransaction({
          rootId: senderRootId,
          hash,
          chain: nft.chain as PendingTxChain,
          kind: "send-nft",
          // One NFT — mirror the confirmed on-chain activity row (amount "1",
          // symbol = collection/NFT) so the pending row reads "-1 NFT" instead
          // of running the NFT name through compactNumber() and rendering "-0".
          amount: "1",
          tokenSymbol: nft.collectionName || "NFT",
          tokenMint: nft.contractAddress,
          tokenId: nft.tokenId,
          recipient: targetLabel,
          recipientAddress: targetAddress,
          iconUrl: nft.imageUri,
        });
      };

      const transferPromise = transferNFT({
        chain: nft.chain as any,
        contractAddress: nft.contractAddress,
        tokenId: nft.tokenId,
        to: targetAddress,
        password: pwd,
      });
      let result: { hash?: string; explorerUrl?: string } | null;
      try {
        result = await Promise.race([
          transferPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(TIMEOUT_SENTINEL)), SEND_TIMEOUT_MS),
          ),
        ]);
      } catch (raceErr: any) {
        if (raceErr?.message === TIMEOUT_SENTINEL) {
          transferPromise
            .then((r: any) => registerPending(r?.hash ?? ""))
            .catch((e: unknown) =>
              logger.warn("wallet.nft_send_late_failed", sendFailureFields(e)),
            );
          setSending(false);
          showAlert(
            "Network is slow",
            "Your wallet is still waiting on a response from the network. If a transfer was sent, it will appear in Activity shortly.",
            [{ text: "OK", onPress: handleClose }],
          );
          return;
        }
        throw raceErr;
      }
      const txHash = result?.hash ?? "";
      // Built from the NFT's own chain, not the SDK's explorerUrl.
      const explorer = explorerFor(nft.chain as any, txHash);
      registerPending(txHash);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSending(false);
      // Same shape as the token send: show the transaction, offer Copy and the
      // explorer. Every button runs handleSentClose, so the post-send navigation
      // happens exactly once whichever one is tapped.
      const sentMessage =
        "Your NFT is on its way. It stays visible until the network confirms the transfer, then leaves your wallet." +
        (txHash ? `\n\nTransaction\n${truncateAddress(txHash)}` : "") +
        "\n\nYou can track it in Activity.";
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
            handleSentClose();
          },
        });
      }
      if (explorer) {
        sentButtons.push({
          text: explorer.label,
          onPress: () => {
            beginAppExcursion("browser");
            Linking.openURL(explorer.url).catch(() => {});
            handleSentClose();
          },
        });
      }
      sentButtons.push({ text: "OK", onPress: handleSentClose });
      showAlert("Sent", sentMessage, sentButtons);
    } catch (err: any) {
      // Said in the log, never console.error: in a development build that draws a red
      // full-screen box over the sheet's own message.
      logger.warn("wallet.nft_send_failed", sendFailureFields(err));
      setSending(false);
      showAlert(
        "Send Failed",
        formatUserError(
          humanizeTransferError(
            err,
            { asset: "nft", feeSymbol: dbChainOf(nft?.chain) },
            "WALLET-001",
          ),
        ),
        [{ text: "OK" }],
      );
    }
  }, [
    nft,
    targetAddress,
    targetLabel,
    transferNFT,
    unlockWallet,
    isUnlocked,
    showAlert,
    handleClose,
    handleSentClose,
    activeAccount,
    recipientGate.held,
    targetFriend,
    confirmRecipient,
  ]);

  // One step backwards through the pick-target → confirm flow. Shared by the
  // header's Back action and by Android hardware back, so both behave the same:
  // walk the wizard back rather than throwing the whole sheet away.
  const goBackOneStep = () => {
    if (step === "confirm") setStep("pick-target");
    else setMode("choose");
  };
  const canGoBack = step !== "pick-target" || mode !== "choose";

  // NOTE: deliberately NO `if (!visible) return null` here. That guard is a
  // leftover from when this was an in-tree view, where unmounting was the same as
  // hiding. AppModal renders a native <Modal>: returning null rips that Modal out
  // of the tree without ever telling it visible=false, so it never runs its
  // dismiss — the window can be left stranded on screen (the class).
  // Passing `visible` straight through lets the Modal close itself properly.
  // `nft` is still required: the body dereferences it.
  if (!nft) return null;

  const dbChain = dbChainOf(nft.chain);
  // Only friends with a wallet for this chain
  const matchingFriends = friendsOnChain(friends, dbChain);
  const unreachableFriends = unconfirmedOnChain(friends, dbChain);

  return (
    <AppModal visible={visible} onClose={canGoBack ? goBackOneStep : handleClose}>
      {/* Custom header — AppModal's built-in one has no back affordance. Three
          slots so the title stays centered whether or not Back is showing, the
          same trick the Create Group header uses. */}
      <View style={styles.modalHeader}>
        {step !== "pick-target" || mode !== "choose" ? (
          <Pressable onPress={goBackOneStep} style={styles.modalHeaderCancel} hitSlop={8}>
            <Text style={styles.modalHeaderCancelText}>Back</Text>
          </Pressable>
        ) : (
          <View style={styles.modalHeaderSpacer} />
        )}
        <Text style={styles.modalHeaderTitle} numberOfLines={1}>
          {step === "confirm" ? "Confirm Send NFT" : "Send NFT"}
        </Text>
        <Pressable onPress={handleClose} style={styles.modalHeaderRightBtn} hitSlop={8}>
          {/* "Cancel" on the confirm step — by then there is a prepared transfer
              to abandon, not just a sheet to dismiss. Matches Send Token. */}
          <Text style={styles.modalHeaderCancelText}>
            {step === "confirm" ? "Cancel" : "Close"}
          </Text>
        </Pressable>
      </View>

      <View style={{ flex: 1, marginBottom: keyboardLift }}>
        <ScrollView
          style={styles.modalScroll}
          contentContainerStyle={styles.modalBody}
          keyboardShouldPersistTaps="always"
        >
          {/* Pick target */}
          {step === "pick-target" && mode === "choose" && (
            // Same stacked destination cards as the token send flow. No NFT preview
            // here — you arrived from that NFT's own screen and the confirm step
            // shows it again, so repeating it in between is noise.
            <View style={{ gap: 20 }}>
              <Pressable
                onPress={() => setMode("friend")}
                style={({ pressed }) => [styles.targetCard, pressed && { opacity: 0.7 }]}
              >
                <View style={[styles.targetCardIcon, { backgroundColor: "rgba(59,130,246,0.2)" }]}>
                  <IconSymbol name="person.2" size={28} color="#3B82F6" />
                </View>
                <Text style={styles.targetCardTitle}>Send to Friend</Text>
                <Text style={styles.targetCardSub}>Choose from your friend list</Text>
              </Pressable>

              <View style={styles.targetOrRow}>
                <View style={styles.targetOrLine} />
                <Text style={styles.targetOrText}>or</Text>
                <View style={styles.targetOrLine} />
              </View>

              <Pressable
                onPress={() => setMode("address")}
                style={({ pressed }) => [styles.targetCard, pressed && { opacity: 0.7 }]}
              >
                <View style={[styles.targetCardIcon, { backgroundColor: "rgba(16,185,129,0.2)" }]}>
                  <IconSymbol name="doc" size={28} color="#10B981" />
                </View>
                <Text style={styles.targetCardTitle}>Send to Address</Text>
                <Text style={styles.targetCardSub}>Paste a wallet address</Text>
              </Pressable>
            </View>
          )}

          {step === "pick-target" && mode === "friend" && (
            <FriendPickerSheet
              friends={matchingFriends}
              friendsLoading={friendsLoading}
              onSelect={handleSelectFriend}
              title="Pick a Friend"
              addressChain={dbChain ?? undefined}
              unreachable={unreachableFriends}
              emptyMessage={
                noFriendOnChainMessage(
                  friends,
                  dbChain,
                  dbChain === "SOL" ? "Solana" : dbChain === "BTC" ? "Bitcoin" : "Ethereum",
                ) ?? undefined
              }
              styles={styles}
            />
          )}

          {step === "pick-target" &&
            mode === "address" &&
            (() => {
              const trimmed = addressInput.trim();
              const valid = isValidAddressForChain(trimmed, nft.chain);
              const showErr = trimmed.length > 0 && !valid;
              return (
                <View>
                  <Text style={[styles.sheetLabel, { marginTop: 0 }]}>Wallet Address</Text>
                  {/* Multiline and tall enough for a full address to wrap and stay
                    readable — a single line truncated it to a few characters. */}
                  <PrivateTextInput
                    style={[styles.sheetInput, styles.addressInput]}
                    value={addressInput}
                    onChangeText={setAddressInput}
                    placeholder="Paste address..."
                    placeholderTextColor="rgba(255,255,255,0.3)"
                    autoCapitalize="none"
                    noSuggestions
                    autoFocus
                    multiline
                    textAlignVertical="top"
                  />
                  {/* Validation sits directly under the field it validates; Paste
                      sits below it with room reserved so nothing jumps. */}
                  {showErr && <Text style={styles.addressError}>Invalid address</Text>}
                  <Pressable
                    style={({ pressed }) => [styles.pasteButton, pressed && { opacity: 0.7 }]}
                    onPress={async () => {
                      const text = await Clipboard.getStringAsync();
                      if (text?.trim()) setAddressInput(text.trim());
                    }}
                    hitSlop={8}
                  >
                    <IconSymbol name="doc.on.doc" size={13} color="#3B82F6" />
                    <Text style={styles.pasteButtonText}>Paste</Text>
                  </Pressable>
                  {/* Continue lives in the pinned footer below, like every other
                    step's CTA, so it sits above the keyboard instead of under it. */}
                </View>
              );
            })()}

          {/* Confirm */}
          {step === "confirm" && (
            <View>
              <Text style={[styles.sheetLabel, { marginTop: 0 }]}>NFT</Text>
              <View style={styles.confirmSummaryRow}>
                {nft.imageUri ? (
                  <Image
                    source={{ uri: nft.imageUri }}
                    style={{ width: 36, height: 36, borderRadius: 8 }}
                  />
                ) : (
                  <View
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 8,
                      backgroundColor: "rgba(255,255,255,0.1)",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <IconSymbol name="photo" size={16} color="rgba(255,255,255,0.4)" />
                  </View>
                )}
                <View style={{ flex: 1 }}>
                  <Text style={styles.sendToName}>{nft.name || "Unnamed NFT"}</Text>
                  {nft.collectionName && (
                    <Text style={styles.sendToAddress}>{nft.collectionName}</Text>
                  )}
                </View>
              </View>

              <Text style={styles.sheetLabel}>To</Text>
              <View style={styles.confirmSummaryRow}>
                {targetFriend ? (
                  <UserAvatar
                    userId={targetFriend.userId}
                    displayName={targetFriend.displayName || targetFriend.username}
                    size={40}
                    avatarUrl={targetFriend.profilePictureUrl}
                    encryptionKey={targetFriend.avatarEncryptionKey ?? undefined}
                    isUserAvatar={targetFriend.isCustomAvatar}
                  />
                ) : (
                  <View
                    style={{
                      width: 40,
                      height: 40,
                      borderRadius: 20,
                      backgroundColor: "rgba(255,255,255,0.1)",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <IconSymbol name="doc" size={18} color="rgba(255,255,255,0.5)" />
                  </View>
                )}
                <View style={{ flex: 1 }}>
                  <Text style={styles.sendToName}>
                    {targetFriend ? targetFriend.displayName || targetFriend.username : targetLabel}
                  </Text>
                  {/* A recipient not judged clean is shown whole, to be compared
                      character by character. */}
                  <Text style={styles.sendToAddress}>
                    {verdictShowsWholeAddress(recipientGate.verdict)
                      ? targetAddress
                      : truncateAddress(targetAddress)}
                  </Text>
                </View>
              </View>
              <RecipientVerdictNotice
                verdict={recipientGate.verdict}
                checked={recipientGate.checked}
                onChecked={recipientGate.setChecked}
                styles={styles}
              />
            </View>
          )}
        </ScrollView>

        {/* Pinned footer, outside the scroll — the CTA stays reachable no matter
          how long the friend list gets. */}
        {step === "pick-target" && mode === "address" && (
          <View style={styles.modalFooter}>
            <Pressable
              style={({ pressed }) => {
                const valid = isValidAddressForChain(addressInput.trim(), nft.chain);
                return [
                  styles.sheetPrimaryBtn,
                  !valid && styles.sheetPrimaryBtnDisabled,
                  pressed && valid && { opacity: 0.8 },
                ];
              }}
              onPress={handleSelectAddress}
              disabled={!isValidAddressForChain(addressInput.trim(), nft.chain)}
            >
              <Text
                style={[
                  styles.sheetPrimaryText,
                  !isValidAddressForChain(addressInput.trim(), nft.chain) &&
                    styles.sheetPrimaryTextDisabled,
                ]}
              >
                Continue
              </Text>
            </Pressable>
          </View>
        )}

        {step === "confirm" && (
          <View style={styles.modalFooter}>
            <Pressable
              style={({ pressed }) => [
                styles.sheetPrimaryBtn,
                (sending || recipientGate.held) && styles.sheetPrimaryBtnDisabled,
                pressed && !sending && !recipientGate.held && { opacity: 0.8 },
                { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
              ]}
              onPress={handleConfirm}
              disabled={sending || recipientGate.held}
            >
              {sending && <Spinner size={20} tone="onPrimary" />}
              <Text
                style={[
                  styles.sheetPrimaryText,
                  (sending || recipientGate.held) && styles.sheetPrimaryTextDisabled,
                ]}
              >
                {sending ? "Sending..." : "Send NFT"}
              </Text>
            </Pressable>
          </View>
        )}
      </View>
    </AppModal>
  );
}

/** The friend as a recipient on `chain`, or null when it cannot be one (never a throw mid-send). */
function friendRecipientOrNull(friend: FriendWallet, chain: DbChain): SendRecipient | null {
  try {
    return recipientOnChain(friend, chain);
  } catch {
    return null;
  }
}
