/**
 * The APK's two crypto payment ops, and what each answer
 * means for the payment in hand.
 *
 * ONLINE calls, not outbox rows (architecture: "A store purchase is not an
 * outbox write" — the same holds here): a price is live by nature, and a
 * payment needs the chain. What the payment buys (the CRYPTO line) reaches every
 * device only by sync (`subscription.created`), never from these answers. What
 * makes a payment durable is this channel's pending store (`pendingPayments.ts`):
 * the signature is kept before the confirm is asked, and asked again until it is
 * answered for good.
 *
 * Each refusal has its own outcome, never one "failed": a confirm that may change
 * (`wait`) is asked again; a final one (`refused`) is told and never sent again.
 */
import { RpcError } from "@/infrastructure/sync/types";
import type { PaidTier } from "../types";

export interface CryptoRpc {
  invoke<Req, Res>(op: string, payload: Req): Promise<Res>;
}

export const CRYPTO_OPS = {
  quote: "subscription.crypto-quote",
  confirm: "subscription.crypto-confirm",
} as const;

export type CryptoCurrency = "USDC" | "SOL" | "ANCHAT";
export type CryptoPeriod = "1mo" | "6mo" | "1yr";

export const CRYPTO_CURRENCIES: readonly CryptoCurrency[] = ["USDC", "SOL", "ANCHAT"];
export const CRYPTO_PERIODS: readonly CryptoPeriod[] = ["1mo", "6mo", "1yr"];

/** What one payment must be, as the server fixed it. */
export interface CryptoQuote {
  quoteId: string;
  tier: PaidTier;
  period: CryptoPeriod;
  currency: CryptoCurrency;
  /** The SPL mint, or "SOL" for the chain's own coin. */
  mint: string;
  decimals: number;
  /** Exactly what must arrive, in the asset's smallest unit. */
  amountRaw: string;
  usdPrice: number;
  /**
   * Where it is paid: the receiving address the namespace held when the quote
   * was made (the owner's secret, which he may change). The app holds no address
   * of its own and pays exactly this one. Never shown.
   */
  recipient: string;
  /** The account's Solana identity: the wallet address that must pay. */
  payer: string;
  /** The last moment the payment may be made (ms). */
  validUntil: number;
  /** The last moment the payment may be confirmed (ms). */
  confirmableUntil: number;
}

export type QuoteOutcome =
  | { kind: "quote"; quote: CryptoQuote }
  /** VIP time a Premium payment would not add to, or a lifetime tier. */
  | { kind: "cannot_stack"; reason: "would_downgrade" | "lifetime" }
  /** A renewing App Store or Google Play line already covers the plan. */
  | { kind: "already_entitled" }
  | { kind: "rate_limited" }
  /** The price feed, the network or the server: asking later may succeed. */
  | { kind: "unavailable"; code: string };

export type ConfirmOutcome =
  /** The line is the account's (or was already: a resend answered from its record). */
  | { kind: "credited" }
  /** Not settled yet (the transaction not on the chain, the node, the network): ask again. */
  | { kind: "wait"; code: string }
  /** Final: this transaction does not pay this quote, and never will. */
  | { kind: "refused"; code: string };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGITS = /^[1-9][0-9]*$/;
/** A Solana address as text: base58, 32 to 44 characters. */
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isCurrency(v: unknown): v is CryptoCurrency {
  return v === "USDC" || v === "SOL" || v === "ANCHAT";
}
function isPeriod(v: unknown): v is CryptoPeriod {
  return v === "1mo" || v === "6mo" || v === "1yr";
}

/** The server's answer read as a quote, or throws: a quote missing a field is not paid. */
export function readQuote(res: Record<string, unknown>, asked: QuoteRequest): CryptoQuote {
  const q = {
    quoteId: res.quote_id,
    tier: res.tier,
    period: res.period,
    currency: res.currency,
    mint: res.mint,
    decimals: res.decimals,
    amountRaw: res.amount_base_units,
    usdPrice: res.usd_price,
    recipient: res.recipient,
    payer: res.payer,
    validUntil: res.valid_until,
    confirmableUntil: res.confirmable_until,
  };
  if (
    typeof q.quoteId !== "string" ||
    !UUID_V4.test(q.quoteId) ||
    q.tier !== asked.tier ||
    q.period !== asked.period ||
    q.currency !== asked.currency ||
    !isCurrency(q.currency) ||
    !isPeriod(q.period) ||
    typeof q.mint !== "string" ||
    typeof q.decimals !== "number" ||
    typeof q.amountRaw !== "string" ||
    !DIGITS.test(q.amountRaw) ||
    typeof q.usdPrice !== "number" ||
    typeof q.recipient !== "string" ||
    !SOLANA_ADDRESS.test(q.recipient) ||
    typeof q.payer !== "string" ||
    typeof q.validUntil !== "number" ||
    typeof q.confirmableUntil !== "number"
  ) {
    throw new Error("subscription.crypto-quote answered without a whole quote");
  }
  return q as CryptoQuote;
}

export interface QuoteRequest {
  tier: PaidTier;
  period: CryptoPeriod;
  currency: CryptoCurrency;
}

export async function askQuote(rpc: CryptoRpc, req: QuoteRequest): Promise<QuoteOutcome> {
  let res: Record<string, unknown>;
  try {
    res = await rpc.invoke<QuoteRequest, Record<string, unknown>>(CRYPTO_OPS.quote, req);
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
    const reason = (err.details as { reason?: unknown } | undefined)?.reason;
    if (err.code === "CONFLICT" && (reason === "would_downgrade" || reason === "lifetime")) {
      return { kind: "cannot_stack", reason };
    }
    if (err.code === "ALREADY_ENTITLED") return { kind: "already_entitled" };
    if (err.code === "RATE_LIMITED") return { kind: "rate_limited" };
    if (err.retryable) return { kind: "unavailable", code: err.code };
    throw err;
  }
  return { kind: "quote", quote: readQuote(res, req) };
}

/** The confirm's refusals that may change on asking again. */
const WAIT_CODES = new Set(["TX_NOT_CONFIRMED", "RPC_UNAVAILABLE"]);

export async function confirmPayment(
  rpc: CryptoRpc,
  quoteId: string,
  signature: string,
): Promise<ConfirmOutcome> {
  let res: { source?: unknown; subscription_id?: unknown };
  try {
    res = await rpc.invoke<
      { quote_id: string; signature: string },
      { source?: unknown; subscription_id?: unknown }
    >(CRYPTO_OPS.confirm, { quote_id: quoteId, signature });
  } catch (err) {
    if (!(err instanceof RpcError)) {
      // The transport, before any answer: the payment is on the chain or not,
      // and the confirm is asked again either way.
      return { kind: "wait", code: err instanceof Error ? err.name : "UNKNOWN" };
    }
    if (WAIT_CODES.has(err.code) || err.retryable) return { kind: "wait", code: err.code };
    return { kind: "refused", code: err.code };
  }
  if (res?.source !== "CRYPTO" || typeof res.subscription_id !== "string") {
    throw new Error("subscription.crypto-confirm answered without the line");
  }
  return { kind: "credited" };
}
