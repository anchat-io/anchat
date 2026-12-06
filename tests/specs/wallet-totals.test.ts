/**
 * An unknown wallet total is "—", never $0.00, and the
 * total's 24h chip is derived from the rows and drawn only when EVERY row has its
 * 24h change (all rows or nothing).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  UNKNOWN_TOTAL,
  change24hText,
  holdingChange,
  splitCents,
  signedPercent,
  totalChange24h,
  showChangeChip,
  totalChipChange,
  valueChange24h,
  walletTotalView,
} from "@/features/wallet/walletTotals";

const screen = readFileSync(
  join(__dirname, "../../src/features/wallet/screens/WalletScreen.tsx"),
  "utf8",
);

describe("the total's state", () => {
  it("no row with a value is unknown, not zero", () => {
    // MUTATION: `totalUsdValue ?? 0` — an unpriced wallet reads as worth nothing.
    expect(walletTotalView(null, false, 3)).toEqual({ kind: "unknown" });
    expect(UNKNOWN_TOTAL).toBe("—");
  });
  it("a real zero is a value", () => {
    expect(walletTotalView(0, false, 2)).toEqual({ kind: "value", value: 0 });
  });
  it("the first read in flight with nothing to show is loading", () => {
    expect(walletTotalView(null, true, 0)).toEqual({ kind: "loading" });
    // A refresh over rows already shown keeps showing what it has.
    expect(walletTotalView(12, true, 4)).toEqual({ kind: "value", value: 12 });
    expect(walletTotalView(null, true, 4)).toEqual({ kind: "unknown" });
  });

  it('the screen draws the unknown total as "—" and never $0.00', () => {
    // MUTATION: the old `$0.00` branch back.
    expect(screen).not.toContain("$0.00");
    expect(screen).toContain("walletTotalView(totalUsdValue, balanceLoading, tokens.length)");
    expect(screen).toContain("{UNKNOWN_TOTAL}");
    expect(screen).toContain("Balance unavailable");
  });
});

describe("the 24h chip on the total: all rows or nothing", () => {
  it("is derived from each row's value and 24h change", () => {
    // 110 now after +10 % (100 before), 90 now after −10 % (100 before).
    const flat = totalChange24h([
      { usdValue: 110, priceChange24h: 10 },
      { usdValue: 90, priceChange24h: -10 },
    ]);
    expect(flat).not.toBeNull();
    expect(flat!.usd).toBeCloseTo(0, 9);
    expect(flat!.percent).toBeCloseTo(0, 9);

    const up = totalChange24h([
      { usdValue: 110, priceChange24h: 10 },
      { usdValue: 50, priceChange24h: 0 },
    ]);
    expect(up!.usd).toBeCloseTo(10, 9);
    expect(up!.percent).toBeCloseTo((10 / 150) * 100, 9);
  });

  it("one row without its 24h change hides the chip", () => {
    // MUTATION: skipping the row instead — a change of part of the wallet shown as the whole.
    expect(
      totalChange24h([
        { usdValue: 110, priceChange24h: 10 },
        { usdValue: 5, priceChange24h: null },
      ]),
    ).toBeNull();
    expect(totalChange24h([{ usdValue: 110, priceChange24h: 10 }, { usdValue: 5 }])).toBeNull();
  });

  it("one row without a value hides the chip too, and no rows draw none", () => {
    expect(
      totalChange24h([
        { usdValue: 110, priceChange24h: 10 },
        { usdValue: null, priceChange24h: 3 },
      ]),
    ).toBeNull();
    expect(totalChange24h([])).toBeNull();
  });

  it("a single holding's change", () => {
    expect(valueChange24h(110, 10)!.usd).toBeCloseTo(10, 9);
    expect(valueChange24h(null, 10)).toBeNull();
    expect(valueChange24h(110, null)).toBeNull();
    expect(valueChange24h(110, -100)).toBeNull();
  });

  it("nothing while a chain is still loading, or any chain failed", () => {
    const rows = [{ usdValue: 110, priceChange24h: 10 }];
    // MUTATION: drawn before every chain answered — a loading chain's holdings left out.
    expect(totalChipChange(rows, false, 0)).toBeNull();
    // MUTATION: drawn with a failed chain (its rows absent, or stale).
    expect(totalChipChange(rows, true, 1)).toBeNull();
    expect(totalChipChange(rows, true, 0)!.usd).toBeCloseTo(10, 9);
    expect(totalChipChange([...rows, { usdValue: 3, priceChange24h: null }], true, 0)).toBeNull();
  });

  it("the screen draws the chip only from totalChipChange, and hides it with the balances", () => {
    expect(screen).toContain("totalChipChange(tokens, chainsShown, failedChains)");
    expect(screen).toContain("const failedChains = Object.keys(chainErrors).length;");
    expect(screen).not.toContain("totalChange24h(tokens)");
    // An unknown change or a zero total draws no chip at all, and it hides with
    // the balances.
    expect(screen).toContain("change24hText(totalChange,");
    expect(screen).toContain(
      "{!balancesHidden && showChangeChip(totalChange, totalView.value) && (",
    );
  });
});

describe("the chip is not drawn for an unknown change or a zero value", () => {
  it("shows only a known change on a value that is not zero", () => {
    // MUTATION: drawing the dash — a lone grey pill under $0.00.
    expect(showChangeChip(null, 100)).toBe(false);
    expect(showChangeChip({ usd: 0, percent: 0 }, 0)).toBe(false);
    expect(showChangeChip({ usd: 1, percent: 1 }, 100)).toBe(true);
    expect(showChangeChip({ usd: null, percent: 2 }, null)).toBe(true);
  });
});

describe("the one wording of a 24h change", () => {
  const usd = (n: number) => `$${n.toFixed(2)}`;

  it("says amount, percent and the period, signed", () => {
    expect(change24hText({ usd: 1.21, percent: 3.5 }, usd)).toBe("+$1.21 (+3.50%) · 24h");
    expect(change24hText({ usd: -2, percent: -1 }, usd)).toBe("−$2.00 (−1.00%) · 24h");
  });

  it("says the percent alone when only it is known, and a dash when nothing is", () => {
    expect(change24hText({ usd: null, percent: 2 }, usd)).toBe("+2.00% · 24h");
    // MUTATION: unknown drawn as "+$0.00 (+0.00%)".
    expect(change24hText(null, usd)).toBe(UNKNOWN_TOTAL);
    expect(holdingChange(null, null)).toBeNull();
    expect(holdingChange(null, 4)).toEqual({ usd: null, percent: 4 });
    expect(holdingChange(104, 4)!.usd).toBeCloseTo(4, 9);
  });
});

describe("formatting", () => {
  it("signs a percent with a true minus", () => {
    expect(signedPercent(2.314)).toBe("+2.31%");
    expect(signedPercent(-2.314)).toBe("−2.31%");
  });
  it("splits the cents off a formatted amount", () => {
    expect(splitCents("$12,480.22")).toEqual({ whole: "$12,480", cents: ".22" });
    expect(splitCents("$1.23B")).toEqual({ whole: "$1.23B", cents: "" });
  });
});

it("the 600-dot pattern is gone from the balance card", () => {
  // MUTATION: DotPattern back — 600 native views on every open.
  expect(screen).not.toContain("DotPattern");
  expect(screen).not.toContain("DOT_COUNT");
});
