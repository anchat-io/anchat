/**
 * What the wallet's totals say, and when they say nothing.
 *
 * - An unknown total is "—", never `$0.00`: no row has a value yet is a
 *   different fact from a wallet worth nothing (architecture: absent is never
 *   zero). `walletTotalView` names the three states the balance card draws.
 * - The 24h change of the total is derived from the rows, never fetched: each
 *   row's value today and its 24h change give its value a day ago. It is drawn
 *   ONLY when every row has both; a single row without its change would make the
 *   figure a change of part of the wallet presented as the whole.
 *
 * Pure — tested in tests/specs/wallet-totals.test.ts.
 */

export type WalletTotalView =
  { kind: "loading" } | { kind: "unknown" } | { kind: "value"; value: number };

/**
 * The balance card's state: the first read in flight with nothing to show,
 * a known total, or no total (no row carries a value).
 */
export function walletTotalView(
  totalUsdValue: number | null,
  loading: boolean,
  rowCount: number,
): WalletTotalView {
  if (loading && rowCount === 0) return { kind: "loading" };
  if (totalUsdValue == null) return { kind: "unknown" };
  return { kind: "value", value: totalUsdValue };
}

/** The text an unknown total shows, in place of a number. */
export const UNKNOWN_TOTAL = "—";

export interface Change24h {
  /** The change in value over 24 h, in USD (signed). */
  usd: number;
  /** The change in percent of the value 24 h ago (signed). */
  percent: number;
}

interface ChangeRow {
  usdValue: number | null;
  priceChange24h?: number | null;
}

/** One holding's change over 24 h, or null when its value or its change is unknown. */
export function valueChange24h(
  usdValue: number | null | undefined,
  priceChange24h: number | null | undefined,
): Change24h | null {
  if (usdValue == null || priceChange24h == null) return null;
  if (!Number.isFinite(usdValue) || !Number.isFinite(priceChange24h)) return null;
  // -100 % would mean it was worth nothing a day ago: no base to compare with.
  if (priceChange24h <= -100) return null;
  const before = usdValue / (1 + priceChange24h / 100);
  return { usd: usdValue - before, percent: priceChange24h };
}

/**
 * The total's change over 24 h, derived from the rows: null unless EVERY row has
 * its value and its 24h change (all rows or nothing), and null for no rows.
 */
export function totalChange24h(rows: readonly ChangeRow[]): Change24h | null {
  if (rows.length === 0) return null;
  let now = 0;
  let before = 0;
  for (const row of rows) {
    const change = valueChange24h(row.usdValue, row.priceChange24h);
    if (change == null) return null;
    now += row.usdValue as number;
    before += (row.usdValue as number) - change.usd;
  }
  if (before <= 0) return null;
  return { usd: now - before, percent: ((now - before) / before) * 100 };
}

/**
 * The total's 24h chip, or null: drawn only once every chain has answered
 * (`chainsShown`), with no chain failed, and every row of them has its value
 * and its 24h change. A chain still loading or failed would leave its holdings
 * out of a figure presented as the whole wallet's.
 */
export function totalChipChange(
  rows: readonly ChangeRow[],
  chainsShown: boolean,
  failedChains: number,
): Change24h | null {
  if (!chainsShown || failedChains > 0) return null;
  return totalChange24h(rows);
}

/** A change as it is worded: the USD part is null when only the percent is known. */
export interface ChangeView {
  usd: number | null;
  percent: number;
}

/**
 * One holding's change as the screens say it: its USD value change when its value is
 * known, else the percent alone, else null (unknown, drawn as a dash).
 */
export function holdingChange(
  usdValue: number | null | undefined,
  priceChange24h: number | null | undefined,
): ChangeView | null {
  const full = valueChange24h(usdValue, priceChange24h);
  if (full) return full;
  if (priceChange24h == null || !Number.isFinite(priceChange24h)) return null;
  return { usd: null, percent: priceChange24h };
}

/**
 * The one wording of a 24 h change, on the total, the rows and the detail screens:
 * "+$1.21 (+3.5%) · 24h", "+3.5% · 24h" when only the percent is known, and an em
 * dash (never a zero) when nothing is. `formatAbs` formats an absolute USD amount.
 */
export function change24hText(
  change: ChangeView | null,
  formatAbs: (absoluteUsd: number) => string,
): string {
  if (change == null) return UNKNOWN_TOTAL;
  if (change.usd == null) return `${signedPercent(change.percent)} · 24h`;
  const sign = change.usd >= 0 ? "+" : "−";
  return `${sign}${formatAbs(Math.abs(change.usd))} (${signedPercent(change.percent)}) · 24h`;
}

/**
 * Whether a total's (or a holding's) 24h chip is drawn at all: not when the
 * change is unknown, not when the value is zero (an unknown value with a known percent is drawn). Nothing is shown then, never a dash and
 * never a zero.
 */
export function showChangeChip(
  change: ChangeView | null,
  value: number | null | undefined,
): change is ChangeView {
  return change != null && value !== 0;
}

/** "up" for a rise or no change, "down" for a fall. */
export function changeDirection(change: number): "up" | "down" {
  return change >= 0 ? "up" : "down";
}

/** A signed percent: "+2.31%" / "−2.31%" (a true minus sign). */
export function signedPercent(percent: number): string {
  return `${percent >= 0 ? "+" : "−"}${Math.abs(percent).toFixed(2)}%`;
}

/** Splits a formatted fiat amount into its whole part and its cents (".90"), when it has them. */
export function splitCents(formatted: string): { whole: string; cents: string } {
  const match = /^(.*)(\.\d{2})$/.exec(formatted);
  return match ? { whole: match[1], cents: match[2] } : { whole: formatted, cents: "" };
}
