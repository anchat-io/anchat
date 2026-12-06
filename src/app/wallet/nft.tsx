/**
 * NFT detail route — /wallet/nft
 * Hosts its own SendNFTSheet so the Send action opens in-place.
 */

import React, { useMemo, useState } from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { NFTDetailScreen } from "@/features/wallet/screens/NFTDetailScreen";
import { createStyles } from "@/features/wallet/screens/WalletScreen.styles";
import { SendNFTSheet } from "@/features/wallet/components/SendNFTSheet";
import { useWalletFlow } from "@/features/wallet/hooks/useWalletFlow";
import { useWalletSelection } from "@/features/wallet/state/walletSelectionStore";

export default function NFTRoute() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { nft } = useWalletSelection();
  const flow = useWalletFlow();
  const [sending, setSending] = useState(false);

  if (!nft) {
    router.back();
    return null;
  }

  return (
    <>
      <NFTDetailScreen
        nft={nft}
        onSend={() => {
          // The friends are read again when the sheet opens, as the token sheet does: a friend whose address landed since the screen mounted is offered.
          void flow.refreshFriends();
          setSending(true);
        }}
        onClose={() => router.back()}
        styles={styles}
      />
      <SendNFTSheet
        visible={sending}
        onClose={() => setSending(false)}
        onSent={() => {
          setSending(false);
          // Leave the NFT detail route → land on the chain screen (Activity),
          // where the pending "Sending…" tx and the dimmed NFT are visible.
          router.back();
        }}
        nft={nft}
        friends={flow.friends}
        friendsLoading={flow.friendsLoading}
        styles={styles}
      />
    </>
  );
}
