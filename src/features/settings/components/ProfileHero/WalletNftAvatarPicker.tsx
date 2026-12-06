/**
 * Settings' NFT avatar picker: the wallet's own NFT list
 * (`useCachedNFTs`, every chain the wallet holds, by public address) in the
 * shared picker. The list is read by ProfileHero, which offers the picker only
 * when there is an NFT to choose (`offersNftAvatar`). What a confirmed choice
 * does is the caller's (`onConfirm`).
 */

import React from "react";
import { NftAvatarPicker } from "@/ui/NftAvatarPicker/NftAvatarPicker";
import type { OwnNft } from "@/shared/nftAvatarChoice";

interface Props {
  nfts: readonly OwnNft[];
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  onCancel: () => void;
  onConfirm: (imageUri: string) => Promise<void>;
}

export function WalletNftAvatarPicker({
  nfts,
  loading,
  failed,
  onRetry,
  onCancel,
  onConfirm,
}: Props) {
  return (
    <NftAvatarPicker
      visible
      nfts={nfts}
      loading={loading}
      failed={failed}
      onRetry={onRetry}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
