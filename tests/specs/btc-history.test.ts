/**
 * Bitcoin activity from the wallet SDK's ledger-wide history: a send's change
 * is never counted as sent, and the history hook reads the SDK, not one address's explorer page.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { btcRowOfHistory } from "@/features/wallet/btcHistory";

const row = (over: Partial<Parameters<typeof btcRowOfHistory>[0]>) =>
  btcRowOfHistory({
    hash: "h",
    type: "send",
    status: "confirmed",
    from: "bc1qme",
    to: "bc1qfriend",
    // As core writes it: what left the account (amount + fee), the block time in seconds.
    value: "25180",
    fee: "180",
    timestamp: 1_700_000_000,
    ...over,
  });

describe("a Bitcoin row from the ledger's history", () => {
  it("a send shows what reached the recipient and the fee, never the change", () => {
    // 25% of the balance sent; the Sent row showed the whole spent input.
    expect(row({})).toMatchObject({
      direction: "out",
      amount: "0.00025",
      fee: "0.0000018",
      counterparty: "bc1qfriend",
      signedByAccount: true,
      recipientUnproven: true,
    });
  });

  it("a transfer to the account's own addresses is its fee alone, drawn as self", () => {
    expect(row({ value: "180", to: "bc1qmine" })).toMatchObject({
      direction: "self",
      amount: "0",
      fee: "0.0000018",
    });
  });

  it("the block time in seconds is drawn in ms; a journaled send's ms stays", () => {
    expect(row({})?.timestamp).toBe(1_700_000_000_000);
    expect(row({ timestamp: 1_700_000_000_123 })?.timestamp).toBe(1_700_000_000_123);
  });

  it("a receive names its sender; pending and failed are said as such", () => {
    expect(row({ type: "receive", value: "100000000" })).toMatchObject({
      direction: "in",
      amount: "1",
      counterparty: "bc1qme",
    });
    expect(row({ status: "pending" })?.status).toBe("pending");
    expect(row({ status: "failed" })?.status).toBe("failed");
  });

  it("a kind Bitcoin activity does not draw is no row", () => {
    expect(row({ type: "unknown" })).toBeNull();
  });

  it("the hook reads the SDK's ledger history and the shared scan, never an address's page", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useBtcActivity.ts"),
      "utf8",
    );
    expect(hook).toMatch(/getTransactionHistoryReport\(accountId, \{ chain: "bitcoin", limit \}\)/);
    expect(hook).toMatch(/await scanBtcLedger\(wallet, accountId\)/);
    // MUTATION: back to Esplora for the anchor — the change counts as sent again.
    expect(hook).not.toMatch(/btcEsplora|\/address\/\$\{/);
    // A partly scanned ledger is said, never passed off as the whole history.
    expect(hook).toMatch(/setPartial\(!complete\)/);
  });
});
