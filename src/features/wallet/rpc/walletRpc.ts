/**
 * walletRpc — client side of the AnChat-owned RPC proxy functions
 * (serverless/rpc-solana, serverless/rpc-evm).
 *
 * Routes wallet blockchain RPC through our own namespace so the paid
 * Helius/Alchemy API keys live in namespace secrets, NEVER in the mobile
 * bundle. Auth is the per-user JWT carried by the
 * authenticated rpc client — a scraped namespace api_key alone cannot reach
 * these functions.
 *
 * Each helper returns the upstream response body verbatim (the function passes
 * it through), so call sites read it exactly as they did from the old direct
 * `fetch(...).json()` — e.g. `.result` for JSON-RPC, the array for parse.
 */
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { ENV } from "@/config/env";
import { SDK_CONFIG } from "@/infrastructure/sdk/config";
import { gatewayFetch } from "@/infrastructure/sdk/gatewayFetch";
import { RpcError } from "@/infrastructure/sync/types";
import { DeviceEventEmitter } from "react-native";
import { relayed, relayedFetch, type RelayProvider } from "../relayPause";

export type EvmChain = "ethereum" | "base";

/** Emitted (payload: the chain) when the server refuses a wallet read for the caller's tier. */
export const WALLET_CHAIN_LOCKED_EVENT = "wallet:chain-locked";

/**
 * rpc-evm answered TIER_GATE: the server holds this account to Free, whatever this
 * phone's rows say. It is the locked state, not a failed read: the
 * wallet screen listens for the event and shows the chain locked with the upgrade
 * modal, and no caller turns it into a generic load error.
 */
export class WalletChainLockedError extends Error {
  constructor(readonly chain: EvmChain | "bitcoin") {
    super("This wallet needs Premium or VIP.");
    this.name = "WalletChainLockedError";
  }
}

/**
 * Whether a raw-HTTP wallet proxy (rpc-evm-http, rpc-btc-http) refused for the
 * caller's tier: 403 with `error.data.code` TIER_GATE in a JSON body. A 403 whose
 * body is not that JSON is some other refusal (the gateway's own), not ours.
 */
export function isRawTierGate(status: number, bodyText: string): boolean {
  if (status !== 403) return false;
  let parsed: { error?: { data?: { code?: unknown } } } | null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return false;
  }
  return parsed?.error?.data?.code === "TIER_GATE";
}

/**
 * The SDK path's twin of {@link invokeRpcEvm}'s mapping: a proxy's TIER_GATE
 * becomes the same locked state (the `wallet:chain-locked` event). The response is
 * handed back untouched for the SDK, which fails its own call as it always did.
 */
export async function surfaceRawTierGate(
  res: Response,
  chain: EvmChain | "bitcoin",
): Promise<Response> {
  if (res.status === 403 && isRawTierGate(res.status, await res.clone().text())) {
    DeviceEventEmitter.emit(WALLET_CHAIN_LOCKED_EVENT, chain);
  }
  return res;
}

/**
 * The SDK path's other half: the proxy's 403
 * TIER_GATE reaches the caller as the SDK's own error (`BitcoinHttpError`, code
 * RPC_ERROR), which the balance hook recorded as a failed read with a backoff and
 * a "Couldn't refresh" row. It is the locked state: this returns the
 * {@link WalletChainLockedError} for an SDK error that carries the raw tier gate
 * (itself or through its `cause`), or null for any other error — a real network
 * failure stays an error. The event was already emitted where the response passed
 * through {@link surfaceRawTierGate}.
 */
export function lockedFromRawTierGate(
  err: unknown,
  chain: EvmChain | "bitcoin",
): WalletChainLockedError | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur instanceof Error; depth++) {
    const e = cur as Error & { status?: unknown; responseBody?: unknown };
    if (
      e.name === "BitcoinHttpError" &&
      typeof e.status === "number" &&
      typeof e.responseBody === "string" &&
      isRawTierGate(e.status, e.responseBody)
    ) {
      return new WalletChainLockedError(chain);
    }
    cur = (e as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * One rpc-evm call; a TIER_GATE refusal becomes the locked state
 * ({@link WalletChainLockedError}). A call that reaches Alchemy is a relay
 * (`relay`): held while the Alchemy budget is paused, and its budget refusal is
 * the pause (relayPause.ts). The `prices` endpoint reaches no Alchemy key but
 * has a budget of its own (oh.RelayPrices, spent when it goes past the server's
 * cache): it is relayed as "prices", so a paused prices budget holds prices
 * alone and never Alchemy.
 */
async function invokeRpcEvm<Req extends { chain: EvmChain }, Res>(
  payload: Req,
  relay: RelayProvider,
): Promise<Res> {
  const infra = getLocalFirstInfra();
  const send = () => infra.rpc.invoke<Req, Res>("rpc.evm", payload, { timeoutMs: RPC_TIMEOUT_MS });
  try {
    return await relayed(relay, send);
  } catch (err) {
    if (err instanceof RpcError && err.code === "TIER_GATE") {
      DeviceEventEmitter.emit(WALLET_CHAIN_LOCKED_EVENT, payload.chain);
      throw new WalletChainLockedError(payload.chain);
    }
    throw err;
  }
}

/** The namespace every invoke is routed by (EXPO_PUBLIC_NAMESPACE). */
function gatewayNamespace(): string {
  return ENV.NAMESPACE;
}

/**
 * Build the function-invoke URL for a `raw_http_response: true` function. Used by consumers that need a real HTTP endpoint returning
 * the raw body — the wallet SDK's Solana RPC (rpc-solana-http) and the
 * pre-auth NFT scan (nft-verify) — rather than the WS/Ack rpc path.
 *
 * Route: `/v1/invoke/<ns>/<fn>`, carried with `gatewayFetch` — the session's
 * JWT (the app holds no key).
 */
export function gatewayFunctionUrl(fnName: string): string {
  const gw = (SDK_CONFIG.gatewayURLs[0] || "").replace(/\/$/, "");
  return `${gw}/v1/invoke/${gatewayNamespace()}/${fnName}`;
}

/**
 * The wallet SDK's Bitcoin endpoint, and ours: rpc-btc-http relays Esplora
 * requests (it is a raw_http function, so it reads only its body — the method,
 * path and body of the Esplora request travel in it). Sent with `gatewayFetch`,
 * like rpc-evm-http: it backs the user's own wallet.
 */
export const BTC_RPC_BASE = gatewayFunctionUrl("rpc-btc-http");

/** The request that asks rpc-btc-http for `method path`. */
export function btcRpcRequest(
  method: string,
  path: string,
  body: string,
  signal?: AbortSignal | null,
): [string, RequestInit] {
  return [
    BTC_RPC_BASE,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: method.toUpperCase(), path, body }),
      signal: signal ?? undefined,
    },
  ];
}

/**
 * One Esplora request through rpc-btc-http (GET with no body). Held while the
 * Esplora budget is paused; its budget refusal throws the pause
 * (`WalletRelayPausedError`), never a 429 handed to the caller as an answer.
 */
export async function btcEsplora(path: string): Promise<Response> {
  return surfaceRawTierGate(
    await relayedFetch("esplora", () => gatewayFetch(...btcRpcRequest("GET", path, ""))),
    "bitcoin",
  );
}

// Blockchain RPC can be slower than our own ops (DAS scans, asset transfers).
const RPC_TIMEOUT_MS = 20000;

/**
 * Helius JSON-RPC (getBalance, getAssetsByOwner, getAssetBatch, ...). A relay:
 * held while the Helius budget is paused, its budget refusal the pause.
 */
export async function solanaRpc<T = any>(body: Record<string, unknown>): Promise<T> {
  const infra = getLocalFirstInfra();
  return relayed("helius", () =>
    infra.rpc.invoke<{ endpoint: string; body: Record<string, unknown> }, T>(
      "rpc.solana",
      { endpoint: "rpc", body },
      { timeoutMs: RPC_TIMEOUT_MS },
    ),
  );
}

/** Helius Enhanced Transactions parse endpoint — returns the parsed-tx array. A relay, as above. */
export async function solanaParse<T = any>(transactions: string[]): Promise<T> {
  const infra = getLocalFirstInfra();
  return relayed("helius", () =>
    infra.rpc.invoke<{ endpoint: string; body: { transactions: string[] } }, T>(
      "rpc.solana",
      { endpoint: "parse", body: { transactions } },
      { timeoutMs: RPC_TIMEOUT_MS },
    ),
  );
}

/** One resolved token price from the server-side price proxy. */
interface TokenPriceInfo {
  price_usd: number;
  price_change_24h: number;
}

/**
 * Server-side token prices (rpc-solana `prices` endpoint: Jupiter v3 ->
 * DexScreener, cache-first 45s). Used for Solana mints whose Helius price_info
 * (already in the proxied getAssetsByOwner response) was absent — so the client
 * never calls a third-party price API directly. Keyed by mint; a mint with no
 * price is simply absent. A relay to its own budget (oh.RelayPrices): held while
 * prices are paused, and its budget refusal is the pause
 * (`WalletRelayPausedError`, provider "prices"), never a missing price.
 */
export async function fetchSolanaTokenPrices(
  mints: string[],
): Promise<Record<string, TokenPriceInfo>> {
  if (mints.length === 0) return {};
  const infra = getLocalFirstInfra();
  const res = await relayed("prices", () =>
    infra.rpc.invoke<
      { endpoint: string; mints: string[] },
      { prices?: Record<string, TokenPriceInfo> }
    >("rpc.solana", { endpoint: "prices", mints }, { timeoutMs: RPC_TIMEOUT_MS }),
  );
  return res.prices ?? {};
}

/** The server's Bitcoin answer (serverless/fx-rate, Coinbase Exchange BTC-USD stats). */
interface BtcQuoteAnswer {
  btc_usd: number;
  btc_change_24h: number;
  fetched_at: number;
}

/**
 * The price of Bitcoin itself from the server: Coinbase Exchange's
 * public BTC-USD stats, cached a minute per namespace, so no device calls a
 * third-party price API. A number that is not a positive finite price is a broken
 * answer and throws; the caller leaves the price null (never 0).
 */
export async function fetchBtcPrice(): Promise<{ priceUsd: number; priceChange24h: number }> {
  const infra = getLocalFirstInfra();
  const a = await infra.rpc.invoke<{ endpoint: string }, BtcQuoteAnswer>(
    "fx.rate",
    { endpoint: "btc-usd" },
    { timeoutMs: RPC_TIMEOUT_MS },
  );
  if (!(typeof a?.btc_usd === "number" && Number.isFinite(a.btc_usd) && a.btc_usd > 0)) {
    throw new Error("fx.rate btc-usd: btc_usd is not a positive number");
  }
  if (typeof a.btc_change_24h !== "number" || !Number.isFinite(a.btc_change_24h)) {
    throw new Error("fx.rate btc-usd: btc_change_24h is not a number");
  }
  return { priceUsd: a.btc_usd, priceChange24h: a.btc_change_24h };
}

/** The server's USD→EUR answer (serverless/fx-rate): ECB reference rate, fetched_at in unix seconds. */
export interface EurRateAnswer {
  usd_to_eur: number;
  ecb_date: string;
  fetched_at: number;
}

/**
 * The USD→EUR display rate from our server: the ECB daily file
 * cached per namespace, so no device calls a third-party FX API. Failures keep
 * the server's code (RpcError).
 */
export async function fetchEurRate(): Promise<EurRateAnswer> {
  const infra = getLocalFirstInfra();
  return infra.rpc.invoke<{ endpoint: string }, EurRateAnswer>(
    "fx.rate",
    { endpoint: "eur-rate" },
    { timeoutMs: RPC_TIMEOUT_MS },
  );
}

/**
 * EVM twin of {@link fetchSolanaTokenPrices} (rpc-evm `prices` endpoint:
 * DexScreener, cache-first 45s). Alchemy's tokensByOwner gives a price but NO
 * 24h change, so this fills priceChange24h (and any price Alchemy missed) for
 * EVM tokens — keyed by lowercased address; a miss is simply absent. A relay
 * to the prices budget, as {@link fetchSolanaTokenPrices}.
 */
export async function fetchEvmTokenPrices(
  chain: EvmChain,
  mints: string[],
): Promise<Record<string, TokenPriceInfo>> {
  if (mints.length === 0) return {};
  const res = await invokeRpcEvm<
    { chain: EvmChain; endpoint: string; mints: string[] },
    { prices?: Record<string, TokenPriceInfo> }
  >({ chain, endpoint: "prices", mints }, "prices");
  return res.prices ?? {};
}

/** Alchemy JSON-RPC (eth_getBalance, alchemy_getTokenBalances, alchemy_getAssetTransfers). */
export async function evmRpc<T = any>(chain: EvmChain, body: Record<string, unknown>): Promise<T> {
  return invokeRpcEvm<{ chain: EvmChain; body: Record<string, unknown> }, T>(
    { chain, body },
    "alchemy",
  );
}

/** Map a numeric EVM chainId to the proxy's chain name (null if unsupported). */
export function evmChainName(chainId: number): EvmChain | null {
  if (chainId === 1) return "ethereum";
  if (chainId === 8453) return "base";
  return null;
}

// ─── NFTs by PUBLIC address (no wallet unlock) ──────────────────────
// NFTs are public on-chain data — reading them needs ONLY the owner's public
// address, never the private key. The @rootwallet-io/root SDK's NFT handler resolves
// via the keypair, so it throws "Wallet is locked" whenever the wallet auto-locks
// (background, session blip) → the NFT list silently blanks. Fetching
// by address through the same JWT-gated Helius proxy used for token balances side-
// steps the lock entirely. Shape matches what the NFT UI reads.

export interface WalletNft {
  contractAddress: string;
  tokenId: string;
  /** "solana" | 1 (ethereum) | 8453 (base) — must match ChainDetailScreen's filter. */
  chain: string | number;
  name: string;
  imageUri: string | null;
  collectionName: string | null;
  /**
   * The collection the asset belongs to, as the chain names it (Solana: the
   * collection mint). Not `collectionName`, which falls back through a display
   * name. Null where the asset has no collection, and on EVM, where the
   * collection IS `contractAddress`.
   */
  collectionAddress: string | null;
  description: string | null;
  attributes: { trait_type?: string; value?: unknown }[] | null;
  standard: string | null;
}

interface DasNftAsset {
  id: string;
  interface?: string;
  content?: {
    metadata?: {
      name?: string;
      description?: string;
      token_standard?: string;
      attributes?: { trait_type?: string; value?: unknown }[];
    };
    links?: { image?: string };
    files?: { uri?: string; cdn_uri?: string }[];
  };
  grouping?: {
    group_key?: string;
    group_value?: string;
    collection_metadata?: { name?: string };
  }[];
  token_info?: { balance?: number; decimals?: number; supply?: number };
  compression?: { compressed?: boolean };
}

/**
 * The token standard of a Solana asset, in the words a holder would recognise.
 *
 * Helius does not return a standard — it returns two different internal
 * vocabularies, and the previous `token_standard || interface` fell through
 * between them:
 *
 *   - `content.metadata.token_standard` classifies FUNGIBILITY, not standard.
 *     Every ordinary NFT reports `NonFungible`, which is what the Details row
 *     was showing: true, useless, and not a standard.
 *   - `interface` is the DAS asset-interface tag (`V1_NFT`, `MplCoreAsset`, …),
 *     a different taxonomy entirely. Falling back to it meant the same row
 *     showed a value from one vocabulary or the other depending on which field
 *     the API happened to populate.
 *
 * What actually distinguishes these assets is the program that mints them, so
 * that is what we report. Compression is checked first because a compressed
 * asset still carries an ordinary `token_standard`, and being compressed is the
 * more consequential fact about it (it lives in a Merkle tree, not in an
 * account).
 *
 * An asset we cannot place returns null and the row is hidden. Printing a raw
 * API enum is worse than printing nothing — it reads as information while
 * telling the holder nothing, which is exactly the bug being fixed.
 */
function solanaNftStandard(asset: DasNftAsset): string | null {
  if (asset.compression?.compressed) return "Compressed NFT (cNFT)";
  if (asset.interface === "MplCoreAsset") return "Metaplex Core";
  switch (asset.content?.metadata?.token_standard) {
    case "ProgrammableNonFungible":
      return "Programmable NFT (pNFT)";
    case "ProgrammableNonFungibleEdition":
      return "Programmable NFT Edition";
    case "NonFungibleEdition":
      return "Metaplex NFT Edition";
    case "NonFungible":
      return "Metaplex NFT";
    default:
      return null;
  }
}

/**
 * Alchemy reports `UNKNOWN` / `NOT_A_CONTRACT` when it cannot classify a
 * contract. Those are the absence of an answer, not an answer — same reasoning
 * as above, so they hide the row instead of being rendered verbatim.
 */
function evmNftStandard(tokenType: string | undefined): string | null {
  if (!tokenType) return null;
  const t = tokenType.toUpperCase();
  return t === "ERC721" || t === "ERC1155" ? t : null;
}

/**
 * One chain's NFT read as the wallet logs it (F18 diagnostics): what the
 * upstream answered (`raw`), what the mapper kept (`nfts`), and every item it
 * dropped with the reason. Ids only (an asset id, a token id), never an address
 * of the owner.
 */
export interface NftRead {
  nfts: WalletNft[];
  raw: number;
  dropped: DroppedNft[];
}

export interface DroppedNft {
  /** The asset id (Solana) or the token id (EVM). */
  id: string;
  /** The DAS interface tag (Solana), or null. */
  interface: string | null;
  reason: "fungible_interface" | "divisible_balance" | "no_contract";
  decimals: number | null;
  supply: number | null;
}

/**
 * Fetch the owner's Solana NFTs by PUBLIC address via Helius DAS
 * `getAssetsByOwner` (the same endpoint token balances use, just non-fungible).
 * Needs no wallet unlock.
 *
 * An answer that carries a JSON-RPC `error`, or no `result.items` list, throws:
 * it is a failed read, never an empty wallet (a chain's read is cached as its
 * truth, so an error read as [] would be written down as "no NFTs").
 */
export async function fetchSolanaNftsByOwner(address: string): Promise<SolanaNftRead> {
  const data = await solanaRpc<SolanaNftsAnswer & { error?: unknown }>(
    solanaNftsByOwnerRequest(address),
  );
  if (data?.error != null) throw new Error("getAssetsByOwner answered a JSON-RPC error");
  if (!Array.isArray(data?.result?.items)) {
    throw new Error("getAssetsByOwner answered no result.items");
  }
  return solanaNftsReadOf(data);
}

/** Helius DAS's answer to `solanaNftsByOwnerRequest`. */
export type SolanaNftsAnswer = { result?: { items?: DasNftAsset[] } };

/**
 * The one request for an owner's Solana NFTs: one page, no fungibles. The same
 * body goes to rpc-solana (a finished account) and to nft-verify (the signup's
 * avatar picker, before the account is finished), which relays exactly this
 * shape for the caller's own wallet.
 */
export function solanaNftsByOwnerRequest(address: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: "wallet-nfts",
    method: "getAssetsByOwner",
    params: {
      ownerAddress: address,
      page: 1,
      limit: SOLANA_NFTS_PAGE_LIMIT,
      displayOptions: { showFungible: false, showCollectionMetadata: true },
    },
  };
}

/** The NFTs of a DAS `getAssetsByOwner` answer, in the wallet's shape. */
export function solanaNftsFromAnswer(data: SolanaNftsAnswer): WalletNft[] {
  return solanaNftsReadOf(data).nfts;
}

/** The one page `solanaNftsByOwnerRequest` asks for. */
export const SOLANA_NFTS_PAGE_LIMIT = 1000;

/**
 * A Solana NFT read, with the set it proves: every DAS item id the
 * page answered, kept or dropped — what the sign-in wallet's NFT set is judged by
 * (nftHoldingsWatch.ts), never the filtered list. `null` when the page came back
 * FULL: the wallet may hold more than one page, so the ids may be a partial set
 * in an unstable order, and no digest is ever taken from them.
 */
export interface SolanaNftRead extends NftRead {
  rawIds: string[] | null;
}

/** {@link solanaNftsFromAnswer} with what it dropped and why (diagnostics). */
export function solanaNftsReadOf(data: SolanaNftsAnswer): SolanaNftRead {
  const items = data.result?.items ?? [];
  const out: WalletNft[] = [];
  const dropped: DroppedNft[] = [];
  for (const a of items) {
    const iface = (a.interface || "").toLowerCase();
    const drop = (reason: DroppedNft["reason"]) =>
      dropped.push({
        id: a.id,
        interface: a.interface ?? null,
        reason,
        decimals: typeof a.token_info?.decimals === "number" ? a.token_info.decimals : null,
        supply: typeof a.token_info?.supply === "number" ? a.token_info.supply : null,
      });
    if (iface.includes("fungible")) {
      drop("fungible_interface"); // SPL tokens, not NFTs
      continue;
    }
    // A non-fungible asset has no divisible balance; guard against any fungible
    // that slipped through showFungible:false.
    if (a.token_info?.balance != null && (a.token_info.decimals ?? 0) > 0) {
      drop("divisible_balance");
      continue;
    }
    const meta = a.content?.metadata;
    const imageUri =
      a.content?.links?.image ||
      a.content?.files?.[0]?.cdn_uri ||
      a.content?.files?.[0]?.uri ||
      null;
    const coll = a.grouping?.find(g => g.group_key === "collection");
    out.push({
      contractAddress: a.id,
      tokenId: "",
      chain: "solana",
      name: meta?.name || "Unnamed",
      imageUri,
      collectionName: coll?.collection_metadata?.name || coll?.group_value || null,
      collectionAddress: coll?.group_value || null,
      description: meta?.description || null,
      attributes: meta?.attributes ?? null,
      standard: solanaNftStandard(a),
    });
  }
  const rawIds = items.length >= SOLANA_NFTS_PAGE_LIMIT ? null : items.map(a => a.id);
  return { nfts: out, raw: items.length, rawIds, dropped };
}

/** Shape of one entry in Alchemy NFT v3 `getNFTsForOwner` `ownedNfts`. */
interface AlchemyNft {
  contract?: {
    address?: string;
    name?: string;
    openSeaMetadata?: { collectionName?: string };
  };
  tokenId?: string;
  tokenType?: string;
  name?: string;
  description?: string;
  image?: { cachedUrl?: string; originalUrl?: string; pngUrl?: string };
  raw?: { metadata?: { attributes?: { trait_type?: string; value?: unknown }[] } };
}

/**
 * Fetch the owner's EVM NFTs by PUBLIC address via Alchemy NFT v3
 * `getNFTsForOwner` through the JWT-gated rpc-evm proxy (endpoint `nftsByOwner`).
 * The exact EVM mirror of {@link fetchSolanaNftsByOwner} — public-data read, no
 * wallet unlock. `chain` sets the WalletNft `chain` to
 * the numeric chainId (1 / 8453) so ChainDetailScreen's per-chain filter matches.
 */
export async function fetchEvmNftsByOwner(address: string, chain: EvmChain): Promise<NftRead> {
  const chainId = chain === "base" ? 8453 : 1;
  const out: WalletNft[] = [];
  const dropped: DroppedNft[] = [];
  let raw = 0;
  let pageKey: string | undefined;
  // Bounded pagination: Alchemy caps pageSize at 100; 5 pages (~500 NFTs) is far
  // beyond any real wallet and stops a pathological account from looping forever.
  for (let page = 0; page < 5; page++) {
    const data = await evmRpcNftsByOwner(chain, address, pageKey);
    // No `ownedNfts` list is a failed read, never an empty wallet (as on Solana).
    if (!Array.isArray(data?.ownedNfts)) throw new Error("getNFTsForOwner answered no ownedNfts");
    for (const n of data.ownedNfts) {
      raw++;
      const contractAddr = n.contract?.address;
      if (!contractAddr) {
        dropped.push({
          id: n.tokenId || "",
          interface: null,
          reason: "no_contract",
          decimals: null,
          supply: null,
        });
        continue;
      }
      out.push({
        contractAddress: contractAddr,
        tokenId: n.tokenId || "",
        chain: chainId,
        name: n.name || n.contract?.name || "Unnamed",
        imageUri: n.image?.cachedUrl || n.image?.originalUrl || n.image?.pngUrl || null,
        collectionName: n.contract?.openSeaMetadata?.collectionName || n.contract?.name || null,
        collectionAddress: null,
        description: n.description || null,
        attributes: n.raw?.metadata?.attributes ?? null,
        standard: evmNftStandard(n.tokenType),
      });
    }
    pageKey = data.pageKey;
    if (!pageKey) break;
  }
  return { nfts: out, raw, dropped };
}

/** One Alchemy NFT v3 page through the rpc-evm proxy. */
async function evmRpcNftsByOwner(
  chain: EvmChain,
  owner: string,
  pageKey: string | undefined,
): Promise<{ ownedNfts?: AlchemyNft[]; pageKey?: string }> {
  return invokeRpcEvm<
    { chain: EvmChain; endpoint: string; owner: string; page_key?: string },
    { ownedNfts?: AlchemyNft[]; pageKey?: string }
  >({ chain, endpoint: "nftsByOwner", owner, page_key: pageKey }, "alchemy");
}

// ─── EVM tokens by PUBLIC address (Alchemy Data API, with metadata + prices) ──
// One call returns ALL of the address's token balances WITH metadata AND market
// prices. Powers the wallet's "other tokens": every received token shows (not a
// curated allowlist), and `verified` is decided by whether the token has a price
// (Alchemy only prices real tokens, so no-price ≈ spam) — the same price-as-
// verified model the Solana path uses.

/** One entry of Alchemy Data API `assets/tokens/by-address`. */
interface AlchemyDataToken {
  /** null = the chain's native coin (ETH). */
  tokenAddress: string | null;
  tokenBalance: string; // hex
  tokenMetadata?: {
    symbol?: string | null;
    decimals?: number | null;
    name?: string | null;
    logo?: string | null;
  } | null;
  tokenPrices?: { currency?: string; value?: string }[] | null;
}

/** Fetch all token balances (+ metadata + prices) for an EVM address+chain. */
export async function fetchEvmTokensByOwner(
  address: string,
  chain: EvmChain,
): Promise<AlchemyDataToken[]> {
  const res = await invokeRpcEvm<
    { chain: EvmChain; endpoint: string; owner: string },
    { data?: { tokens?: AlchemyDataToken[] } }
  >({ chain, endpoint: "tokensByOwner", owner: address }, "alchemy");
  return res.data?.tokens ?? [];
}
