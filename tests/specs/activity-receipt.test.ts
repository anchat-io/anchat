/**
 * An activity row's tap opens the receipt sheet, on both detail
 * screens, in place of the system alert that carried the receipt as text. The
 * row and the sheet name the counterparty through one function, so a lookalike is a warning in both and never its own address.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  activityCounterparty,
  activityDayGroups,
  explorerLabelOf,
  networkOf,
  receiptTitle,
  signedAmountPrefix,
} from "@/features/wallet/activityReceipt";
import type { ActivityItem } from "@/features/wallet/hooks/useSolanaActivity";

const read = (rel: string) =>
  readFileSync(join(__dirname, "../../src/features/wallet", rel), "utf8");

const tx = (over: Partial<ActivityItem> = {}): ActivityItem =>
  ({
    hash: "5Hq9xR2mJ8kPqLzA3bC7dE1fG4hI6jK",
    timestamp: Date.UTC(2026, 10, 3, 12),
    direction: "out",
    counterparty: "9fQaZZZZZZZZZZZZZZZZZZZZZZZZ3kLm",
    tokenSymbol: "SOL",
    amount: "0.8",
    status: "confirmed",
    explorerUrl: "https://solscan.io/tx/5Hq9",
    signedByAccount: true,
    ...over,
  }) as ActivityItem;

describe("the sheet replaces the alert on both screens", () => {
  it.each(["screens/ChainDetailScreen.tsx", "screens/TokenDetailScreen.tsx"])("%s", rel => {
    const src = read(rel);
    // MUTATION: the receipt alert back in a row.
    expect(src).not.toContain("showAlert");
    expect(src).not.toContain('"Copy Tx"');
    expect(src).toContain("<ActivityReceiptSheet");
    expect(src).toContain("onOpen={openReceipt}");
    expect(src).toContain("onClosed={() => setReceiptTx(null)}");
    // The row names its counterparty through the shared rule.
    expect(src).toContain("activityCounterparty(tx, friends)");
  });

  it("the sheet keeps the alert's two actions and the same rule", () => {
    const sheet = read("components/ActivityReceiptSheet.tsx");
    expect(sheet).toContain("<SheetModal");
    expect(sheet).toContain('"Copy Tx"');
    expect(sheet).toContain("explorerLabelOf(tx.explorerUrl)");
    expect(sheet).toContain("activityCounterparty(tx, friends)");
    expect(sheet).not.toContain("showAlert");
  });
});

describe("what the receipt says", () => {
  it("a lookalike is named as a warning, never by its address", () => {
    const view = activityCounterparty(tx({ lookalikeOf: "9fQaYYYYYYYYYYYYYYYYYYYYYYYY3kLm" }), []);
    expect(view.suspicious).toBe(true);
    expect(view.text).toMatch(/^Suspicious: looks like/);
    expect(view.text).not.toContain("ZZZZ");
  });

  it("a friend is matched by the exact address", () => {
    const friend = {
      userId: "u1",
      displayName: "Maria",
      username: "maria",
      conversationId: "c1",
      addresses: { SOL: "9fQaZZZZZZZZZZZZZZZZZZZZZZZZ3kLm" },
    } as never;
    expect(activityCounterparty(tx(), [friend]).text).not.toBe("9fQa…3kLm");
    expect(activityCounterparty(tx(), []).text).toBe("9fQa…3kLm");
  });

  it("title, sign, network and explorer as the alert had them", () => {
    expect(receiptTitle(tx())).toBe("Sent 0.8 SOL");
    expect(receiptTitle(tx({ direction: "in" }))).toBe("Received 0.8 SOL");
    expect(signedAmountPrefix(tx())).toBe("−");
    expect(signedAmountPrefix(tx({ direction: "in" }))).toBe("+");
    expect(networkOf("https://basescan.org/tx/1")).toBe("Base");
    expect(explorerLabelOf("https://mempool.space/tx/1")).toBe("View on Mempool");
    expect(explorerLabelOf("https://etherscan.io/tx/1")).toBe("View on Etherscan");
  });
});

it("activity is grouped by day, newest first", () => {
  const now = new Date(2026, 10, 24, 15).getTime();
  const at = (d: number, h = 12) => ({ timestamp: new Date(2026, 10, d, h).getTime() });
  const groups = activityDayGroups([at(24, 14), at(24, 9), at(23), at(3), at(3, 8)], now);
  expect(groups.map(g => [g.label, g.items.length])).toEqual([
    ["Today", 2],
    ["Yesterday", 1],
    ["3 Nov", 2],
  ]);
  expect(activityDayGroups([{ timestamp: new Date(2025, 0, 5).getTime() }], now)[0].label).toBe(
    "5 Jan 2025",
  );
});
