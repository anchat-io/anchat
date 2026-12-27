/**
 * The APK's crypto payments not yet answered for good, one
 * list per account, on this phone.
 *
 * A payment is written here BEFORE the wallet signs it (`sending`, the quote
 * alone), and again with its signature the moment the wallet returns it (`sent`):
 * the confirm is then asked until the server answers for good, at once, at every
 * reconnect and at every launch (`DirectPaymentsHost`). A payment the app was
 * killed in the middle of is found again in the wallet's own send journal
 * (`resumePayments`). A final refusal is kept (`refused`) until the person has
 * read it; a credit removes the entry (the line arrives by sync).
 *
 * Kept in the phone store under the account's WALLET namespace
 * (`wallet_<rootId>:`), which `PrefixedWalletStorage.clearForRootId` erases with
 * the account (Forget, Vanish): a payment's record is the wallet's, and goes with
 * it, without shared code naming anything of the APK's payments. Not the local
 * database: its migrations are in every build's bundle, and this is the APK's
 * alone.
 */
import type { CryptoQuote } from "./cryptoServer";

export interface PendingPayment {
  quote: CryptoQuote;
  /** `sending`: written before the wallet signed; `sent`: signed, the confirm owed; `refused`: final. */
  state: "sending" | "sent" | "refused";
  signature: string | null;
  /** The server's final refusal, for `refused`. */
  refusal: string | null;
  createdAt: number;
}

/** The slice of the phone store this needs (injected in specs). */
export interface KeyValue {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Under the wallet's namespace for `rootId`, so the account's erase takes it. */
export function pendingPaymentsKey(rootId: string): string {
  if (!rootId) throw new Error("pending payments need the account's root id");
  return `wallet_${rootId}:anchat_plan_payments_v1`;
}

function isPending(v: unknown): v is PendingPayment {
  const p = v as PendingPayment;
  return (
    !!p &&
    typeof p.quote?.quoteId === "string" &&
    (p.state === "sending" || p.state === "sent" || p.state === "refused") &&
    (p.signature === null || typeof p.signature === "string") &&
    typeof p.createdAt === "number"
  );
}

/**
 * One account's list. Reads and writes are serialized per instance, so the
 * Plans screen and the host never write over each other's change.
 */
export class PendingPayments {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: KeyValue,
    private readonly rootId: string,
    /** Told after every write: the Plans screen redraws the list. */
    private readonly changed: () => void = () => {},
  ) {}

  private turn<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<PendingPayment[]> {
    const raw = await this.storage.getItem(pendingPaymentsKey(this.rootId));
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(isPending)) {
      // Never dropped quietly: a payment in it may be owed a credit.
      throw new Error("the pending crypto payments could not be read");
    }
    return parsed;
  }

  private async write(list: PendingPayment[]): Promise<void> {
    const key = pendingPaymentsKey(this.rootId);
    if (list.length === 0) await this.storage.removeItem(key);
    else await this.storage.setItem(key, JSON.stringify(list));
    this.changed();
  }

  list(): Promise<PendingPayment[]> {
    return this.turn(() => this.read());
  }

  /** Before the wallet signs: the quote, and nothing sent yet. */
  begin(quote: CryptoQuote, now: number): Promise<void> {
    return this.turn(async () => {
      const list = await this.read();
      if (list.some(p => p.quote.quoteId === quote.quoteId)) {
        throw new Error("this quote is being paid already");
      }
      list.push({ quote, state: "sending", signature: null, refusal: null, createdAt: now });
      await this.write(list);
    });
  }

  /** The wallet returned the transaction's signature. */
  signed(quoteId: string, signature: string): Promise<void> {
    return this.update(quoteId, p => ({ ...p, state: "sent", signature }));
  }

  /** The server refused it for good: kept until read. */
  refused(quoteId: string, code: string): Promise<void> {
    return this.update(quoteId, p => ({ ...p, state: "refused", refusal: code }));
  }

  /** Credited, read, or never sent: gone. */
  remove(quoteId: string): Promise<void> {
    return this.turn(async () => {
      const list = await this.read();
      await this.write(list.filter(p => p.quote.quoteId !== quoteId));
    });
  }

  private update(quoteId: string, fn: (p: PendingPayment) => PendingPayment): Promise<void> {
    return this.turn(async () => {
      const list = await this.read();
      const i = list.findIndex(p => p.quote.quoteId === quoteId);
      if (i < 0) throw new Error("no pending payment for this quote");
      list[i] = fn(list[i]);
      await this.write(list);
    });
  }
}
