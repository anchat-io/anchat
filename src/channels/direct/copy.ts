/**
 * The APK's payment words. Pure, so a
 * spec holds them to the copy rules (no NFT, no store) without rendering.
 *
 * The APK sells Premium and VIP for USDC, SOL or ANCHAT on Solana, paid from
 * AnChat's own wallet. No address is shown and no outside wallet is
 * offered: the app pays exactly the quoted amount itself.
 */
import type { CryptoCurrency, CryptoPeriod } from "./cryptoServer";
import type { CostMismatch } from "./payFlow";

export const DIRECT_COPY = {
  /** What paying tells whom: a Solana transfer, public on the chain. */
  paymentPrivacy:
    "You pay with USDC, SOL or ANCHAT on the Solana network, from your AnChat wallet. The payment is public on the blockchain and links your wallet address to AnChat. No store account is involved, and crypto payments are final: there are no refunds.",
  title: "Pay with crypto",
  periodLabel: "Length",
  currencyLabel: "Pay in",
  getPrice: "Get the price",
  anchatDiscount: "20% off",
  /** Said beside the price while the quote holds. */
  priceHeld: (left: string) => `This price holds for ${left}.`,
  priceExpired: "This price has expired. Get a new one.",
  networkFee: "Network fee",
  confirmTitle: "Pay from your AnChat wallet?",
  final: "Crypto payments are final. There are no refunds.",
  waiting:
    "Your payment was sent. It is waiting for the Solana network; your plan starts as soon as it is seen.",
  credited: "Paid. Your plan starts now.",
  cannotStack: {
    would_downgrade: "You have VIP time left. Premium would not add to it.",
    lifetime: "Your plan does not end. There is nothing to add to it.",
  },
  alreadyEntitled:
    "A subscription you bought in a store renews this plan already. Paying here too would pay twice.",
  rateLimited: "Too many prices asked for. Try again in a few minutes.",
  priceUnavailable: "The price could not be read right now. Try again in a moment.",
  dismiss: "OK",
} as const;

export function periodText(p: CryptoPeriod): string {
  return p === "1mo" ? "1 month" : p === "6mo" ? "6 months" : "1 year";
}

export function payCta(c: CryptoCurrency): string {
  return `Pay with ${c}`;
}

/** Why nothing was sent, when the wallet's quote is not the server's. */
export function notSentText(reason: CostMismatch | "quote_expired"): string {
  switch (reason) {
    case "quote_expired":
      return DIRECT_COPY.priceExpired;
    case "wrong_wallet":
      return "Your wallet's active account is not this AnChat account's. Nothing was sent.";
    case "amount":
    case "recipient":
    case "asset":
      return "The wallet could not prepare exactly this payment. Nothing was sent. Get a new price.";
    case "token_fee":
      return "This currency takes a transfer fee, so AnChat would not receive the exact price. Nothing was sent. Pay with another currency.";
  }
}

/** A final refusal of a sent payment, by its name. */
export function refusalText(code: string): string {
  switch (code) {
    case "AMOUNT_MISMATCH":
      return "The payment was not exactly the quoted price, so it was not credited.";
    case "WRONG_MINT":
      return "The payment was made in another currency than the one quoted, so it was not credited.";
    case "WRONG_RECIPIENT":
    case "WRONG_SOURCE":
    case "WRONG_PAYER":
      return "The payment did not go from your AnChat wallet to AnChat, so it was not credited.";
    case "PAID_OUTSIDE_QUOTE":
      return "The payment was made after the price expired, so it was not credited.";
    case "QUOTE_EXPIRED":
      return "The payment could not be checked within 90 minutes of its price, so it was not credited.";
    case "TX_FAILED":
      return "The Solana network refused the payment. Nothing was taken but the network fee.";
    default:
      return "The payment was not credited.";
  }
}

/** The line under a refusal: what to quote to support. */
export function refusalReference(code: string, quoteId: string): string {
  return `Crypto payments are final. If you contact support, give this: ${code} ${quoteId}`;
}
