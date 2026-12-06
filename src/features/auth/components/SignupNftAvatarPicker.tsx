/**
 * The signup's NFT avatar picker: the signed-in wallet's own Solana
 * NFTs, read through nft-verify (the account is not finished yet, so the
 * wallet's own list cannot be read), in the shared picker. The list is read by
 * the form (`useOwnNftsBeforeAccount`), which offers the picker only when there
 * is an NFT to choose (`offersNftAvatar`). A failed read is shown as that, with
 * a retry.
 */

import React, { useCallback, useEffect, useState } from "react";
import { NftAvatarPicker } from "@/ui/NftAvatarPicker/NftAvatarPicker";
import { fetchOwnSolanaNftsBeforeAccount } from "@/services/ownNftsBeforeAccount";
import type { WalletNft } from "@/features/wallet/rpc/walletRpc";
import { logger } from "@/infrastructure/logger";

export interface OwnNftsRead {
  nfts: WalletNft[];
  loading: boolean;
  failed: boolean;
  retry: () => void;
}

/** The wallet's own NFTs before the account is finished; none read without a wallet. */
export function useOwnNftsBeforeAccount(walletAddress: string | null): OwnNftsRead {
  const [nfts, setNfts] = useState<WalletNft[]>([]);
  const [loading, setLoading] = useState(walletAddress !== null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!walletAddress) return;
    let alive = true;
    setLoading(true);
    setFailed(false);
    fetchOwnSolanaNftsBeforeAccount(walletAddress).then(
      list => {
        if (!alive) return;
        setNfts(list);
        setLoading(false);
      },
      (err: unknown) => {
        if (!alive) return;
        logger.warn("signup.nft_avatar_list_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setFailed(true);
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [walletAddress, attempt]);

  const retry = useCallback(() => setAttempt(a => a + 1), []);
  return { nfts, loading, failed, retry };
}

interface Props {
  read: OwnNftsRead;
  onCancel: () => void;
  onConfirm: (imageUri: string) => Promise<void>;
}

export function SignupNftAvatarPicker({ read, onCancel, onConfirm }: Props) {
  return (
    <NftAvatarPicker
      visible
      nfts={read.nfts}
      loading={read.loading}
      failed={read.failed}
      onRetry={read.retry}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
