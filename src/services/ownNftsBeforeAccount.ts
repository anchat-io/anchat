/**
 * The signed-in wallet's own Solana NFTs, before its account is finished: the
 * signup's avatar picker. The wallet's own list (`useCachedNFTs`)
 * reads through rpc-solana, which serves a finished account only, so the signup
 * asks nft-verify, which relays exactly this one read for the caller's own
 * wallet under the namespace's Helius key (serverless/nft-verify).
 *
 * It decides nothing about a tier: which NFT grants one is the server's alone
 * (nft-reconcile, from a secret the app never sees). A failure throws, named;
 * the picker shows it with a retry, never an empty wallet.
 */

import {
  gatewayFunctionUrl,
  solanaNftsByOwnerRequest,
  solanaNftsFromAnswer,
  type SolanaNftsAnswer,
  type WalletNft,
} from "@/features/wallet/rpc/walletRpc";
import { gatewayFetch } from "@/infrastructure/sdk/gatewayFetch";

export async function fetchOwnSolanaNftsBeforeAccount(address: string): Promise<WalletNft[]> {
  const response = await gatewayFetch(gatewayFunctionUrl("nft-verify"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(solanaNftsByOwnerRequest(address)),
  });
  if (!response.ok) {
    throw new Error(`nft-verify answered ${response.status}`);
  }
  const data = (await response.json()) as SolanaNftsAnswer & { error?: unknown };
  if (data.error != null) {
    throw new Error("nft-verify answered a JSON-RPC error");
  }
  return solanaNftsFromAnswer(data);
}
