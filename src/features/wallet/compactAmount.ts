/**
 * An amount as a row draws it, compact: 607.32K, 3.5M, 1.1B, 100, 0.0042.
 *
 * One function for every screen that draws a balance or an activity amount
 * this way (TokenListRow, TokenDetailScreen, ChainDetailScreen each held a copy).
 * Only the FRACTION loses its trailing zeros (`withoutFractionZeros`): the
 * integer's own digits are never touched. The common pattern,
 * `.replace(/\.?0+$/, "")`, trims "trailing zeros" off whatever string it is
 * given, so a figure with no decimal point — a 0-decimal token's "100" —
 * became "1".
 *
 * Pure — tested in tests/specs/wallet-balance-formatters.test.ts.
 */
import { withoutFractionZeros } from "./sendAmount";

/**
 * `x` with at most `digits` decimals, cut — never rounded: a
 * balance drawn is never more than is held, so 1.999 is "1.99", not
 * "2", and 999 999 is "999.99K", not "1000K". Cut from the number's shortest
 * decimal form (`String(x)`), so 0.29 stays 0.29 and is not cut from the binary
 * value just under it; an exponent form is written out first.
 */
function cutDecimals(x: number, digits: number): string {
  const [mantissa, exp] = String(x).split(/e/i);
  let [int, frac = ""] = mantissa.split(".");
  const shift = exp === undefined ? 0 : Number(exp);
  if (shift < 0) {
    const digitsAll = int.padStart(-shift + 1, "0");
    frac = digitsAll.slice(digitsAll.length + shift) + frac;
    int = digitsAll.slice(0, digitsAll.length + shift);
  } else if (shift > 0) {
    int = int + frac.slice(0, shift).padEnd(shift, "0");
    frac = frac.slice(shift);
  }
  const cut = frac.slice(0, digits);
  return cut ? `${int}.${cut}` : int;
}

export function compactAmount(value: string | number): string {
  const num = typeof value === "string" ? parseFloat(value) : value;
  if (isNaN(num)) return "0";
  if (num >= 1_000_000_000) return withoutFractionZeros(cutDecimals(num / 1_000_000_000, 2)) + "B";
  if (num >= 1_000_000) return withoutFractionZeros(cutDecimals(num / 1_000_000, 2)) + "M";
  if (num >= 1_000) return withoutFractionZeros(cutDecimals(num / 1_000, 2)) + "K";
  if (num >= 1) return withoutFractionZeros(cutDecimals(num, 2));
  if (num > 0) {
    const digits = Math.max(4, -Math.floor(Math.log10(num)) + 3);
    return withoutFractionZeros(cutDecimals(num, Math.min(digits, 12)));
  }
  return "0";
}

/**
 * The line beside a Bitcoin balance for coins not yet in a block (the change
 * of the account's own send included): "+0.00003272 BTC pending".
 */
export function pendingIncomingLabel(amount: string, symbol: string): string {
  return `+${compactAmount(amount)} ${symbol} pending`;
}
