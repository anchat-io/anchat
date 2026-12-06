/**
 * Chain detail route — /wallet/chain
 * Hosts its own SendSheet + ReceiveSheet so Send/Receive open in-place.
 */

import React, { useCallback, useMemo } from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { useAccount } from "@rootwallet-io/root/react";
import { ChainDetailScreen } from "@/features/wallet/screens/ChainDetailScreen";
import { createStyles } from "@/features/wallet/screens/WalletScreen.styles";
import { SendSheet } from "@/features/wallet/components/SendSheet";
import { ReceiveSheet } from "@/features/wallet/components/ReceiveSheet";
import { useMultiChainBalance } from "@/features/wallet/hooks/useWalletBalance";
import { useWalletFlow } from "@/features/wallet/hooks/useWalletFlow";
import { sendDirectTextMessage } from "@/presentation/hooks/useMessages.sending";
import {
  walletSelectionStore,
  useWalletSelection,
} from "@/features/wallet/state/walletSelectionStore";
import { authStore } from "@/state/stores/authStore";
import type { FriendWallet } from "@/features/wallet/hooks/useFriendWallets";
import { useWalletCloakShareOffer } from "@/features/walletCloak";
import { walletChainOfBalance, walletChainOpen } from "@/features/wallet/chainLock";
import { useWalletChainLockView } from "@/features/wallet/hooks/useWalletChainLockView";

export default function ChainRoute() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { activeAccount } = useAccount();
  const { chain: chainKey } = useWalletSelection();
  const flow = useWalletFlow();
  const offerShareException = useWalletCloakShareOffer();
  // The paid chains are read only while the tier opens them (F18b):
  // a Free account's chain screen asked rpc-evm and was refused TIER_GATE on every
  // open. The same rule as the Wallet screen; while the tier is unknown nothing is
  // read for a paid chain.
  const lockView = useWalletChainLockView();
  const walletAddresses = {
    sol: activeAccount?.addresses.solana || null,
    evm: walletChainOpen("ethereum", lockView) ? activeAccount?.addresses.evm || null : null,
    btc: walletChainOpen("bitcoin", lockView) ? activeAccount?.addresses.bitcoin || null : null,
  };
  const {
    tokens,
    chainErrors,
    pricesPausedUntil,
    refresh: freshenBalances,
    refreshNow: refreshBalances,
  } = useMultiChainBalance(walletAddresses);

  const handleSendMessage = useCallback((conversationId: string, message: string) => {
    const { userId } = authStore.getState();
    if (!userId) return;
    sendDirectTextMessage(conversationId, userId, message).catch(() => {});
  }, []);

  const handleShareToFriend = useCallback(
    (recipients: FriendWallet[]) => {
      const shareAddress =
        chainKey === "sol"
          ? activeAccount?.addresses.solana
          : chainKey === "btc"
            ? activeAccount?.addresses.bitcoin
            : activeAccount?.addresses.evm;
      const shareLabel =
        chainKey === "sol"
          ? "Solana"
          : chainKey === "btc"
            ? "Bitcoin"
            : chainKey === "base"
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
    [chainKey, activeAccount, handleSendMessage, flow, offerShareException],
  );

  if (!chainKey) {
    router.back();
    return null;
  }

  return (
    <>
      <ChainDetailScreen
        chainKey={chainKey}
        tokens={tokens}
        walletAddresses={walletAddresses}
        friends={flow.friends}
        currency={flow.currency}
        eurRate={flow.eurRate}
        onSendNative={() => {
          const native = tokens.find(t => t.isNative && (t.chain ?? "sol") === chainKey);
          if (native) flow.openSendWithToken(native);
          else flow.openSendFlow();
        }}
        onReceive={() => flow.openReceive()}
        onOpenToken={token => {
          walletSelectionStore.setToken(token);
          router.push("/wallet/token");
        }}
        onOpenNft={nft => {
          walletSelectionStore.setNft(nft);
          router.push("/wallet/nft");
        }}
        onClose={() => router.back()}
        onRefresh={refreshBalances}
        onFreshen={freshenBalances}
        balanceFailure={chainErrors[chainKey]}
        pricesPausedUntil={pricesPausedUntil}
        onRetryBalance={() => refreshBalances()}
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
        tokens={tokens.filter(t => (t.chain ?? "sol") === chainKey)}
        chainType={
          chainKey === "evm"
            ? "ethereum"
            : chainKey === "base"
              ? "base"
              : chainKey === "btc"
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
          chainKey === "sol"
            ? activeAccount?.addresses.solana || ""
            : chainKey === "btc"
              ? activeAccount?.addresses.bitcoin || ""
              : activeAccount?.addresses.evm || ""
        }
        chainLabel={
          chainKey === "sol"
            ? "Solana"
            : chainKey === "evm"
              ? "Ethereum"
              : chainKey === "base"
                ? "Base"
                : "Bitcoin"
        }
        symbol={chainKey === "sol" ? "SOL" : chainKey === "btc" ? "BTC" : "ETH"}
        styles={styles}
        friends={flow.shareFriendsFor(walletChainOfBalance(chainKey))}
        hasFriends={flow.shareHasFriends}
        friendsLoading={flow.shareFriendsLoading}
        shareMode={flow.receiveShareMode}
        onOpenShareMode={flow.openReceiveShare}
        onCloseShareMode={flow.closeReceiveShare}
        onShareToFriend={handleShareToFriend}
        selectedChain={chainKey}
        onChainChange={() => {
          /* locked to this chain */
        }}
        availableChains={{
          sol: !!activeAccount?.addresses.solana,
          evm: !!activeAccount?.addresses.evm,
          btc: !!activeAccount?.addresses.bitcoin,
        }}
      />
    </>
  );
}
