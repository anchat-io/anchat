/**
 * Paying a quote from AnChat's own wallet, and seeing it through. Pure apart from what it is handed — tests/specs/crypto-pay-flow.test.ts.
 *
 * The order is the point:
 *   1. the wallet quotes EXACTLY the server's amount, from the account's own
 *      Solana address, to the receiving address (anything else is refused here,
 *      before anything is signed: the server would credit nothing else);
 *   2. the payment is written to the pending store (`sending`) before the wallet
 *      signs, so a payment the app dies in the middle of is looked for again;
 *   3. the wallet signs and sends at the cost it quoted; the signature is
 *      written (`sent`) the moment it comes back;
 *   4. the server is asked to credit it, and asked again until it answers for
 *      good (`settlePayment`, `resumePayments`).
 */
import type { SendQuote, SendStatus } from "@rootwallet-io/root";
import { exactAmount } from "@/features/wallet/sendAmount";
import { confirmPayment, type CryptoQuote, type CryptoRpc } from "./cryptoServer";
import type { PendingPayment, PendingPayments } from "./pendingPayments";

/** A send of the quote, as the wallet SDK takes it. */
export interface QuoteSend {
  chain: "solana";
  to: string;
  amount: string;
  token?: string;
}

/** The slice of the wallet SDK this needs (`useWalletContext().wallet`). */
export interface PayWallet {
  quoteSend(o: QuoteSend): Promise<SendQuote>;
  getSends(q: { chain: "solana" }): Promise<SendStatus[]>;
}

/** The SDK's send (`useTransaction().send`), held to the quote it signs at. */
export type WalletSend = (
  o: QuoteSend & { password: string; quote: SendQuote },
) => Promise<{ hash: string }>;

export interface PayDeps {
  wallet: PayWallet;
  send: WalletSend;
  rpc: CryptoRpc;
  pending: PendingPayments;
  now: () => number;
}

/** The wallet send that pays `q`: exactly its amount, in its asset, to its address. */
export function sendOf(q: CryptoQuote): QuoteSend {
  return {
    chain: "solana",
    to: q.recipient,
    amount: exactAmount(q.amountRaw, q.decimals),
    ...(q.mint === "SOL" ? {} : { token: q.mint }),
  };
}

/** Why the wallet's quote is not the server's: nothing may be signed. */
export type CostMismatch = "wrong_wallet" | "amount" | "recipient" | "asset" | "token_fee";

/**
 * The wallet's quote of `q`'s send, held against the server's quote. Pure.
 *
 * `token_fee`: the mint withholds a transfer fee (Token-2022, the SDK's
 * `tokenFee` since 0.9.3), so the receiving address would
 * get the amount less that fee. `subscription-crypto-confirm` credits only the
 * EXACT quoted amount arriving (AMOUNT_MISMATCH, final, no refunds), so such a
 * payment could never be credited: it is refused before signing.
 */
export function costMismatch(q: CryptoQuote, cost: SendQuote): CostMismatch | null {
  if (cost.from !== q.payer) return "wrong_wallet";
  if (cost.to !== q.recipient) return "recipient";
  if ((cost.token ?? "SOL") !== q.mint) return "asset";
  if (cost.amountRaw !== q.amountRaw) return "amount";
  if (cost.tokenFeeRaw !== undefined && cost.tokenFeeRaw !== "0") return "token_fee";
  return null;
}

export type PayResult =
  | { kind: "credited" }
  /** Sent; the server has not seen it on the chain yet. The host keeps asking. */
  | { kind: "waiting" }
  /** Sent, and refused for good. */
  | { kind: "refused"; code: string }
  /** Nothing was sent. */
  | { kind: "not_sent"; reason: "quote_expired" | CostMismatch }
  /** The wallet refused or failed; nothing was sent. `error` names why. */
  | { kind: "wallet_failed"; error: unknown };

/**
 * Pays `q` at the wallet's quote `cost` (from `quoteSend(sendOf(q))`, drawn on the
 * confirmation). `password` unlocks the wallet's key for the signature.
 */
export async function payQuote(
  deps: PayDeps,
  q: CryptoQuote,
  cost: SendQuote,
  password: string,
): Promise<PayResult> {
  const startedAt = deps.now();
  if (startedAt > q.validUntil) return { kind: "not_sent", reason: "quote_expired" };
  const mismatch = costMismatch(q, cost);
  if (mismatch) return { kind: "not_sent", reason: mismatch };

  await deps.pending.begin(q, startedAt);
  let hash: string;
  try {
    ({ hash } = await deps.send({ ...sendOf(q), password, quote: cost }));
    if (!hash) throw new Error("the wallet returned no signature");
  } catch (error) {
    // Whether it left the phone is the wallet journal's to say, not the error's.
    const sent = await journalMatch(deps.wallet, { quote: q, createdAt: startedAt });
    if (sent) {
      await deps.pending.signed(q.quoteId, sent);
      return settlePayment(deps, q.quoteId, sent);
    }
    await deps.pending.remove(q.quoteId);
    return { kind: "wallet_failed", error };
  }
  await deps.pending.signed(q.quoteId, hash);
  return settlePayment(deps, q.quoteId, hash);
}

/** Asks the server to credit a sent payment, and keeps what it said. */
export async function settlePayment(
  deps: Pick<PayDeps, "rpc" | "pending">,
  quoteId: string,
  signature: string,
): Promise<PayResult> {
  const out = await confirmPayment(deps.rpc, quoteId, signature);
  switch (out.kind) {
    case "credited":
      await deps.pending.remove(quoteId);
      return { kind: "credited" };
    case "refused":
      await deps.pending.refused(quoteId, out.code);
      return { kind: "refused", code: out.code };
    case "wait":
      return { kind: "waiting" };
  }
}

/** A send this wallet journaled that is this payment: its signature, or null. */
export async function journalMatch(
  wallet: PayWallet,
  p: Pick<PendingPayment, "quote" | "createdAt">,
): Promise<string | null> {
  const sends = await wallet.getSends({ chain: "solana" });
  const q = p.quote;
  const found = sends.find(
    s =>
      s.from === q.payer &&
      s.to === q.recipient &&
      s.amount === q.amountRaw &&
      (s.token ?? "SOL") === q.mint &&
      // The journal's clock is this phone's, the same as the record's.
      s.createdAt >= p.createdAt - 60_000 &&
      s.state !== "failed" &&
      s.state !== "dropped",
  );
  return found ? found.hash : null;
}

/**
 * A `sending` payment no journal entry answers is let go only once its quote
 * could no longer be paid, with room for a send the journal was writing.
 */
const NEVER_SENT_AFTER_MS = 2 * 60_000;

/**
 * Every payment of this account not answered for good: a `sending` one is looked
 * for in the wallet's journal (the app died between the signature and its
 * record), and every `sent` one is asked about again. Returns what changed.
 */
export async function resumePayments(deps: PayDeps): Promise<PayResult[]> {
  const out: PayResult[] = [];
  for (const p of await deps.pending.list()) {
    if (p.state === "refused") continue;
    let signature = p.signature;
    if (p.state === "sending") {
      signature = await journalMatch(deps.wallet, p);
      if (!signature) {
        if (deps.now() > p.quote.validUntil + NEVER_SENT_AFTER_MS) {
          await deps.pending.remove(p.quote.quoteId);
        }
        continue;
      }
      await deps.pending.signed(p.quote.quoteId, signature);
    }
    if (signature) out.push(await settlePayment(deps, p.quote.quoteId, signature));
  }
  return out;
}
