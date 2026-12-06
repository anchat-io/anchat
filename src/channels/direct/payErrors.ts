/**
 * What a failure of the wallet says on the Plans screen.
 * A plan has a FIXED price: the wallet's own wording ("send a little
 * less") is wrong here, and one message for "the price is more than this wallet
 * holds" and "the price is covered, the network fee is not" told the person the
 * wrong thing. Three facts, three messages:
 *
 *   - the price is more than the wallet holds of the currency (BUY-008);
 *   - the price is covered, the SOL for the fee is not: WALLET-021 for a token,
 *     BUY-010 for SOL (never "send less");
 *   - a SOL payment would leave the wallet under Solana's rent minimum (BUY-011).
 *
 * Everything else is the wallet's own wording (`humanizeTransferError`).
 * Pure — tests/specs/crypto-pay-errors.test.ts.
 */
import { exactAmount } from "@/features/wallet/sendAmount";
import { humanizeTransferError, type FriendlyError } from "@/shared/errorMessages";
import type { CryptoQuote } from "./cryptoServer";

/** The part of a quote a message names. */
export type PricedPayment = Pick<CryptoQuote, "currency" | "amountRaw" | "decimals">;

const shown = (raw: bigint | string, decimals: number) => exactAmount(String(raw), decimals);

/** The price is more than the wallet holds (BUY-008). `held` null: the error did not say. */
export function priceShortError(q: PricedPayment, held: bigint | null): FriendlyError {
  const price = `${shown(q.amountRaw, q.decimals)} ${q.currency}`;
  return {
    message:
      held === null
        ? `This costs ${price}; this wallet holds less. Nothing was sent.`
        : `This costs ${price}; this wallet holds ${shown(held, q.decimals)} ${q.currency}. Nothing was sent.`,
    code: "BUY-008",
  };
}

const bigintOf = (v: unknown): bigint | null => (typeof v === "bigint" ? v : null);

/** The available amount a TokenError INSUFFICIENT_BALANCE names (root-core 0.3.2 `prepareTransfer`). */
function tokenAvailableOf(err: Error): bigint | null {
  const m = /Available: (\d+)/.exec(err.message);
  return m ? BigInt(m[1]) : null;
}

export function humanizePayError(err: unknown, q: PricedPayment): FriendlyError {
  const name = err instanceof Error ? err.name : "";
  const isSol = q.currency === "SOL";
  if (name === "InsufficientBalanceError") {
    const required = bigintOf((err as { required?: unknown }).required);
    const available = bigintOf((err as { available?: unknown }).available);
    if (!isSol) {
      // A token's InsufficientBalanceError is the SOL its fee (and any setup)
      // needs: the token amount itself is a TokenError (below).
      return {
        message: "You need some SOL in this wallet to pay the network fee.",
        code: "WALLET-021",
      };
    }
    // MUTATION: `<` — a price of exactly the balance read as a fee shortfall.
    if (required !== null && required <= BigInt(q.amountRaw)) {
      return priceShortError(q, available);
    }
    const left = available === null ? null : shown(available, q.decimals);
    return {
      message:
        left === null
          ? `This costs ${shown(q.amountRaw, q.decimals)} SOL plus the network fee, more than this wallet holds. Nothing was sent.`
          : `This costs ${shown(q.amountRaw, q.decimals)} SOL plus the network fee; this wallet holds ${left} SOL. Nothing was sent.`,
      code: "BUY-010",
    };
  }
  if (
    !isSol &&
    name === "TokenError" &&
    (err as { code?: unknown }).code === "INSUFFICIENT_BALANCE"
  ) {
    return priceShortError(q, tokenAvailableOf(err as Error));
  }
  if (isSol && name === "SolanaRentError" && (err as { party?: unknown }).party === "sender") {
    const minimum = bigintOf((err as { minimum?: unknown }).minimum);
    return {
      message: `This costs ${shown(q.amountRaw, q.decimals)} SOL. Paying it would leave this wallet under the ${
        minimum === null ? "small amount of" : shown(minimum, 9)
      } SOL Solana keeps in every wallet. Nothing was sent.`,
      code: "BUY-011",
    };
  }
  return humanizeTransferError(err, {
    asset: isSol ? "native" : "token",
    feeSymbol: "SOL",
  });
}
