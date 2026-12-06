/**
 * The wallet's fiat formatters — one implementation, used everywhere.
 *
 * These lived in three separate copies (WalletScreen's row, TokenDetailScreen,
 * ChainDetailScreen) and had already drifted: the row compacted billions to
 * `1.23B` and dropped trailing cents via `toLocaleString`, while the two detail
 * screens rendered `1000.00M` and always showed cents. Same number, three
 * spellings. The unified version keeps the better half of each — compact `B`/`M`
 * above a million, grouped digits with cents below it.
 *
 * `formatPrice` used to hardcode `$` and ignore the currency entirely, so a token
 * screen in EUR showed `≈ €41.20` on the balance line and `$1.23 / SOL` directly
 * underneath. Both functions now take the same (currency, rate) pair.
 *
 * A null rate means the USD→EUR rate has not been fetched yet, or the fetch
 * failed. In that case the amount is rendered as the USD figure it actually is,
 * labelled `$`. It is NOT converted with an invented rate: a number that is
 * wrong is worse than a number that is honest about which currency it is in, and
 * a stale hardcoded rate is precisely what made this ticket. `eurRateStore`
 * surfaces the failure in the log and retries.
 */

import type { Currency } from "../state/currencyStore";

/** True only when we can honestly render EUR — the user asked for it AND we know the rate. */
function resolve(
  value: number,
  currency: Currency,
  rate: number | null,
): { amount: number; symbol: string } {
  const asEur = currency === "eur" && rate != null;
  return { amount: asEur ? value * rate : value, symbol: asEur ? "€" : "$" };
}

/**
 * Thousands separators, hand-rolled on purpose.
 *
 * `toLocaleString` is NOT usable here: Hermes on Android ships limited ICU, so
 * the options object can be ignored and the grouping silently disappears. That
 * is why the detail screens and the send sheet each hand-rolled this — the only
 * copy that reached for `toLocaleString` was the wallet list row, which means
 * the list and the detail screen could already print the same balance
 * differently on Android. One implementation, no locale dependency, identical
 * output on both platforms.
 */
function group(fixed: string): string {
  const [whole, dec] = fixed.split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + dec;
}

/** A fiat balance: `$1,234.00`, `€2.50M`, `$1.23B`. */
export function formatCurrency(value: number, currency: Currency, rate: number | null): string {
  const { amount, symbol } = resolve(value, currency, rate);
  if (amount >= 1_000_000_000) return symbol + (amount / 1_000_000_000).toFixed(2) + "B";
  if (amount >= 1_000_000) return symbol + (amount / 1_000_000).toFixed(2) + "M";
  return symbol + group(amount.toFixed(2));
}

/**
 * A unit price: `$1.23`, `$78,210.00`, `€0.00004821`.
 *
 * Prices run far below one, so sub-1 values keep enough significant digits to
 * stay meaningful instead of collapsing to `0.00`.
 *
 * The >= 1 branch groups its thousands, for the same reason `formatCurrency`
 * does — they are printed one line apart. It did not, and nobody saw it,
 * because until the chain screen started showing a price per unit this function
 * had never rendered a number above 1000: every other token in the wallet is
 * priced below a dollar. The three coins a holder actually watches were the
 * only ones with four digits, and the only ones whose unit price was never
 * displayed. So `≈ $78,210.00` sat directly above `$78210.00 / BTC` — the same
 * number, spelled two ways, which is the exact defect this module was written
 * to end.
 */
export function formatPrice(price: number, currency: Currency, rate: number | null): string {
  const { amount, symbol } = resolve(price, currency, rate);
  if (amount >= 1) return symbol + group(amount.toFixed(2));
  if (amount > 0) {
    const digits = Math.max(4, -Math.floor(Math.log10(amount)) + 3);
    return symbol + amount.toFixed(Math.min(digits, 10));
  }
  return symbol + "0";
}
