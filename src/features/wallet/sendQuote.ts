/**
 * What a send costs and the most that can be sent, as the wallet SDK states them.
 *
 * The app computes no fee. The confirmation draws the SDK's quote of THIS send
 * (`quoteSend`: the network fee, a Solana token account the send creates, on
 * Bitcoin the change kept or given to the miner, and the total that leaves the
 * account), and the send is handed that same quote object (`send({ quote })`): it
 * is signed at exactly that cost or refused before signing, by name
 * (`QUOTE_CHANGED`, `QUOTE_MISMATCH`). Max is the SDK's `maxSendable`, net of the
 * fee on every chain (Solana keeps the rent-exempt minimum, Bitcoin spends every
 * confirmed coin with no change, a token is its whole balance and says when the
 * chain's coin is short for the fee).
 *
 * Pure apart from the wallet it is handed — tests/specs/send-quote.test.ts.
 */
import type { MaxSendable, SendQuote } from "@rootwallet-io/root";
import { exactAmount } from "./sendAmount";

/** The chain a send is on, as the SDK names it: EVM by numeric id (1, 8453), the others by name. */
export type SdkSendChain = "solana" | "bitcoin" | 1 | 8453;

export type SendChainType = "ethereum" | "solana" | "base" | "bitcoin" | null;

/**
 * The SDK's chain for a send. EVM chains are registered by NUMERIC id: the
 * string "ethereum" throws "Chain ID ethereum is not registered".
 */
export function sdkChainOf(chainType: SendChainType): SdkSendChain | null {
  switch (chainType) {
    case "ethereum":
      return 1;
    case "base":
      return 8453;
    case "bitcoin":
      return "bitcoin";
    case "solana":
      return "solana";
    default:
      return null;
  }
}

/** The send a quote is of: the same fields the send itself is given, minus the password. */
export interface SendIntent {
  chain: SdkSendChain;
  to: string;
  amount: string;
  /** Contract address or mint; absent for the chain's own coin. */
  token?: string;
}

/** The slice of the SDK wallet these reads need (`useWalletContext().wallet`). */
export interface SendCostSource {
  quoteSend(options: SendIntent): Promise<SendQuote>;
  maxSendable(options: { chain: SdkSendChain; to: string; token?: string }): Promise<MaxSendable>;
}

/** The SDK's quote of exactly this send. Throws what the send would throw. */
export function quoteSend(wallet: SendCostSource, intent: SendIntent): Promise<SendQuote> {
  return wallet.quoteSend({
    chain: intent.chain,
    to: intent.to,
    amount: intent.amount,
    ...(intent.token ? { token: intent.token } : {}),
  });
}

/**
 * One line of the confirmation's cost, as the quote states it. A total in two
 * assets (a token and the fee's coin) is two values, drawn one under the other.
 */
export interface CostLine {
  label: string;
  values: string[];
}

/**
 * The cost lines the confirmation draws, every figure the quote's own (no
 * arithmetic here: the total is the SDK's `total`, which already holds the fee,
 * the setup cost and, on Bitcoin, change too small to keep). A Token-2022 mint's
 * transfer fee is a line of its own in the token (`tokenFee`, withheld from the
 * amount, never part of `total`). A token's amount is
 * read from the quote's `amountRaw` in the token's decimals: the SDK's own
 * formatter writes a 0-decimal token's 100 as "0.1".
 */
export function costLines(quote: SendQuote, tokenDecimals: number): CostLine[] {
  const lines: CostLine[] = [{ label: "Network fee", values: [`${quote.fee} ${quote.feeSymbol}`] }];
  if (quote.setupCostRaw !== "0") {
    lines.push({ label: "Account setup", values: [`${quote.setupCost} ${quote.feeSymbol}`] });
  }
  if (quote.tokenFeeRaw !== undefined && quote.tokenFeeRaw !== "0") {
    lines.push({
      label: "Token fee",
      values: [`${exactAmount(quote.tokenFeeRaw, tokenDecimals)} ${quote.symbol}`],
    });
  }
  const native = quote.token === undefined;
  lines.push({
    label: "Total",
    values: native
      ? [`${quote.total} ${quote.feeSymbol}`]
      : [
          `${exactAmount(quote.amountRaw, tokenDecimals)} ${quote.symbol}`,
          `+ ${quote.total} ${quote.feeSymbol}`,
        ],
  });
  return lines;
}

/**
 * Said under the cost when the token's mint takes a transfer fee (Token-2022
 * TransferFeeConfig, quoted by the SDK since 0.9.3 as `tokenFee`): the fee is withheld from the amount sent, so the recipient receives
 * less than the amount. The app does no arithmetic: it says so, it does not
 * compute what arrives.
 */
export function tokenFeeNote(quote: SendQuote): string | null {
  if (quote.tokenFeeRaw === undefined || quote.tokenFeeRaw === "0") return null;
  return "This token keeps its fee from the amount sent, so the recipient receives the amount minus the token fee.";
}

/**
 * Said under the cost when a Bitcoin send gives its change to the miner: the
 * leftover is below the dust limit, so no change output is written and the
 * amount is already part of the fee (README "Quote a send").
 */
export function absorbedChangeNote(quote: SendQuote): string | null {
  const btc = quote.bitcoin;
  if (!btc || !btc.changeAbsorbed) return null;
  return `The fee includes ${exactAmount(btc.absorbedRaw, 8)} BTC of change too small to send back.`;
}

/** What Max puts in the amount field, and what it says beside it. */
export interface MaxAmount {
  /** The amount, every digit of the SDK's raw figure in the token's decimals. */
  amount: string;
  /** Token only: the chain's coin missing for the fee, or null when the fee is covered. */
  feeShortfall: string | null;
}

/**
 * Max as the SDK states it. The amount is read from `amountRaw` in the token's
 * own decimals (exactAmount), so it is the SDK's figure to the last unit.
 */
export async function maxAmount(
  wallet: SendCostSource,
  intent: Omit<SendIntent, "amount">,
  decimals: number,
): Promise<MaxAmount> {
  const max = await wallet.maxSendable({
    chain: intent.chain,
    to: intent.to,
    ...(intent.token ? { token: intent.token } : {}),
  });
  return {
    amount: exactAmount(max.amountRaw, decimals),
    feeShortfall: max.feeCovered ? null : `${max.feeShortfall} ${max.feeSymbol}`,
  };
}
