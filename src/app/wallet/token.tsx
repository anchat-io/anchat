/**
 * Token detail route — /wallet/token
 * Hosts its own SendSheet + ReceiveSheet so Send/Receive open in-place.
 */

import React, { useCallback, useMemo } from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { useAccount } from "@rootwallet-io/root/react";
import { TokenDetailScreen } from "@/features/wallet/screens/TokenDetailScreen";
import { createStyles } from "@/features/wallet/screens/WalletScreen.styles";
import { SendSheet } from "@/features/wallet/components/SendSheet";
import { ReceiveSheet } from "@/features/wallet/components/ReceiveSheet";
import { useWalletFlow } from "@/features/wallet/hooks/useWalletFlow";
import { useMultiChainBalance } from "@/features/wallet/hooks/useWalletBalance";
import { sendDirectTextMessage } from "@/presentation/hooks/useMessages.sending";
import { useWalletSelection } from "@/features/wallet/state/walletSelectionStore";
import { authStore } from "@/state/stores/authStore";
import type { FriendWallet } from "@/features/wallet/hooks/useFriendWallets";
import { useWalletCloakShareOffer } from "@/features/walletCloak";
import { walletChainOfBalance, walletChainOpen } from "@/features/wallet/chainLock";
import { useWalletChainLockView } from "@/features/wallet/hooks/useWalletChainLockView";

export default function TokenRoute() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { activeAccount } = useAccount();
  const { token } = useWalletSelection();
  const flow = useWalletFlow();
  const offerShareException = useWalletCloakShareOffer();

  // Single balance source (same as chain route) — refresh re-fetches all chains
  // and repopulates the shared cache so WalletScreen is fresh on return.
  // The paid chains are read only while the tier opens them (F18b),
  // the Wallet screen's rule.
  const lockView = useWalletChainLockView();
  const walletAddresses = {
    sol: activeAccount?.addresses.solana || null,
    evm: walletChainOpen("ethereum", lockView) ? activeAccount?.addresses.evm || null : null,
    btc: walletChainOpen("bitcoin", lockView) ? activeAccount?.addresses.bitcoin || null : null,
  };
  const { refresh: refreshBalance } = useMultiChainBalance(walletAddresses);

  const handleSendMessage = useCallback((conversationId: string, message: string) => {
    const { userId } = authStore.getState();
    if (!userId) return;
    sendDirectTextMessage(conversationId, userId, message).catch(() => {});
  }, []);

  const handleShareToFriend = useCallback(
    (recipients: FriendWallet[]) => {
      const chain = token?.chain;
      const shareAddress =
        chain === "sol"
          ? activeAccount?.addresses.solana
          : chain === "btc"
            ? activeAccount?.addresses.bitcoin
            : activeAccount?.addresses.evm;
      const shareLabel =
        chain === "sol"
          ? "Solana"
          : chain === "btc"
            ? "Bitcoin"
            : chain === "base"
              ? "Base"
              : "Ethereum";
      if (!shareAddress) return;
      const msg = `Hey! Here's my ${shareLabel} address:\n${shareAddress}`;
      recipients.forEach(f => handleSendMessage(f.conversationId, msg));
      flow.closeReceiveShare();
      void offerShareException(
        recipients,
        "Shared!",
        recipients.length > 1
          ? `Address sent to ${recipients.length} friends`
          : `Address sent to ${recipients[0].displayName}`,
      );
    },
    [token, activeAccount, handleSendMessage, flow, offerShareException],
  );

  if (!token) {
    router.back();
    return null;
  }

  const selectedChain = token.chain ?? "sol";

  return (
    <>
      <TokenDetailScreen
        token={token}
        walletAddresses={walletAddresses}
        friends={flow.friends}
        currency={flow.currency}
        eurRate={flow.eurRate}
        onSend={tk => flow.openSendWithToken(tk)}
        onReceive={() => flow.openReceive()}
        onClose={() => router.back()}
        onRefresh={refreshBalance}
        styles={styles}
      />

      <SendSheet
        visible={flow.sendSheetVisible}
        onClose={flow.closeSend}
        step={flow.sendStep}
        friend={flow.sendTarget}
        token={flow.sendToken}
        amount={flow.sendAmount}
        message={flow.sendMessage}
        onSelectFriend={flow.selectSendFriend}
        onSelectToken={flow.selectSendToken}
        onSetAmount={flow.setSendAmount}
        onConfirmAmount={flow.confirmSendAmount}
        onSetMessage={flow.setSendMessage}
        targetHasConversation={flow.targetHasConversation}
        onGoBack={flow.goBackSendStep}
        friends={flow.friends}
        friendsLoading={flow.friendsLoading}
        tokens={[token]}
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
        currency={flow.currency}
        eurRate={flow.eurRate}
        styles={styles}
      />

      <ReceiveSheet
        visible={flow.receiveSheetVisible}
        onClose={flow.closeReceive}
        walletAddress={
          selectedChain === "sol"
            ? activeAccount?.addresses.solana || ""
            : selectedChain === "btc"
              ? activeAccount?.addresses.bitcoin || ""
              : activeAccount?.addresses.evm || ""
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
        symbol={selectedChain === "sol" ? "SOL" : selectedChain === "btc" ? "BTC" : "ETH"}
        styles={styles}
        friends={flow.shareFriendsFor(walletChainOfBalance(selectedChain))}
        hasFriends={flow.shareHasFriends}
        friendsLoading={flow.shareFriendsLoading}
        shareMode={flow.receiveShareMode}
        onOpenShareMode={flow.openReceiveShare}
        onCloseShareMode={flow.closeReceiveShare}
        onShareToFriend={handleShareToFriend}
        // No chain picker here on purpose: receiving from inside a token is
        // scoped to that token's own chain. It used to pass a no-op
        // onChainChange, which rendered the full chain row but made every other
        // chain inert — offering choices that do nothing. Only the wallet-level
        // Receive lets you switch chains.
      />
    </>
  );
}
