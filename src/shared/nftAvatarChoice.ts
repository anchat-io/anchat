/**
 * Choosing one of the person's own NFTs as their avatar.
 *
 * The picker shows the wallet's NFTs that have an image the profile can name;
 * the person taps one and confirms; ONLY then is that NFT's image written as
 * the avatar, through the one own-avatar path (`chooseOwnAvatarUrl` →
 * `replaceOwnAvatar`, kind "url"). Nothing chosen, or a choice that is not one
 * of the candidates shown, writes nothing: the avatar stays as it was.
 *
 * Pure: no I/O, no React. The write is the caller's (`write`).
 */

/** What the picker needs of an NFT (the wallet's `WalletNft` has it). */
export interface OwnNft {
  contractAddress: string;
  tokenId: string;
  chain: string | number;
  name: string;
  imageUri: string | null;
}

export interface NftAvatarCandidate {
  /** One per NFT: its chain, contract (Solana: the asset id) and token id. */
  key: string;
  name: string;
  /** The image the avatar will name: https only. */
  imageUri: string;
}

/**
 * The NFTs the picker offers, in the wallet's order: each with an https image
 * (the url is published in the profile and drawn on other phones; an http,
 * ipfs:// or data: url is not one every phone can draw safely), each once.
 */
export function nftAvatarCandidates(nfts: readonly OwnNft[]): NftAvatarCandidate[] {
  const seen = new Set<string>();
  const out: NftAvatarCandidate[] = [];
  for (const n of nfts) {
    const uri = n.imageUri?.trim();
    if (!uri || !/^https:\/\/\S+$/i.test(uri)) continue;
    const key = `${String(n.chain)}:${n.contractAddress}:${n.tokenId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, name: n.name, imageUri: uri });
  }
  return out;
}

/**
 * Write the chosen NFT's image as the avatar. Resolves true when it wrote;
 * false, writing nothing, when nothing was chosen or the key is not one of the
 * candidates. A failure of the write rejects, unchanged.
 */
export async function applyNftAvatarChoice(
  selectedKey: string | null,
  candidates: readonly NftAvatarCandidate[],
  write: (imageUri: string) => Promise<void>,
): Promise<boolean> {
  if (!selectedKey) return false;
  const chosen = candidates.find(c => c.key === selectedKey);
  if (!chosen) return false;
  await write(chosen.imageUri);
  return true;
}

/**
 * Whether "Choose an NFT" is offered: only when the
 * person holds one the picker can show. A read that failed is offered too, for
 * the picker says it failed and retries: hiding it would make "could not read"
 * and "holds none" the same. Never for a list known to hold none.
 */
export function offersNftAvatar(
  nfts: readonly OwnNft[],
  loading: boolean,
  failed: boolean,
): boolean {
  return nftAvatarCandidates(nfts).length > 0 || (failed && !loading);
}
