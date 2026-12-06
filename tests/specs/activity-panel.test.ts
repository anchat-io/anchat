/**
 * A failed Recent Activity read is an error with
 * Retry, never "No activity yet"; a failed on-chain send stays in the list.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activityPanelState } from "@/features/wallet/activityPanel";
import { activityStatusView } from "@/features/wallet/activityStatus";
import { walletActivityLoadFailed, formatUserError } from "@/shared/errorMessages";

describe("activityPanelState", () => {
  it("an RPC error with nothing to show is an error, not empty", () => {
    // MUTATION: the error branch dropped — the failure reads as "No activity yet".
    expect(
      activityPanelState({ rowCount: 0, loading: false, error: "boom", pausedUntil: null }),
    ).toBe("error");
  });
  it("only a settled read that returned nothing is empty", () => {
    expect(
      activityPanelState({ rowCount: 0, loading: false, error: null, pausedUntil: null }),
    ).toBe("empty");
  });
  it("a read in flight is loading, even after an earlier error", () => {
    expect(activityPanelState({ rowCount: 0, loading: true, error: null, pausedUntil: null })).toBe(
      "loading",
    );
    expect(
      activityPanelState({ rowCount: 0, loading: true, error: "boom", pausedUntil: null }),
    ).toBe("loading");
  });
  it("rows win over everything: a cached list whose refresh failed keeps its rows", () => {
    expect(
      activityPanelState({ rowCount: 3, loading: false, error: "boom", pausedUntil: null }),
    ).toBe("rows");
    expect(activityPanelState({ rowCount: 3, loading: true, error: null, pausedUntil: null })).toBe(
      "rows",
    );
  });
});

it("the error says what failed, with a support code", () => {
  expect(formatUserError(walletActivityLoadFailed)).toBe("Couldn't load activity. (WALLET-012)");
  expect(walletActivityLoadFailed.retryable).toBe(true);
});

it("a failed send has its own label and is struck through", () => {
  expect(activityStatusView("failed")).toMatchObject({ label: "Failed", struck: true });
});

describe("the wiring (source readings)", () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, "../../src/features/wallet", rel), "utf8");
  const screens = ["screens/ChainDetailScreen.tsx", "screens/TokenDetailScreen.tsx"];

  it.each(screens)("%s keeps failed rows and draws the panel state with Retry", rel => {
    const src = read(rel);
    // MUTATION: the failed filter back.
    expect(src).not.toMatch(/status\s*!==\s*"failed"/);
    expect(src).not.toMatch(/status\s*===\s*"failed"\)\s*return false/);
    expect(src).toContain("activityPanelState(");
    expect(src).toContain('activityPanel === "error"');
    expect(src).toContain("Retry");
  });

  it.each(["hooks/useEvmActivity.ts", "hooks/useSolanaActivity.ts"])(
    "%s does not answer an RPC failure as an empty page",
    rel => {
      const src = read(rel);
      // MUTATION: the swallow back.
      expect(src).not.toMatch(/\.catch\(\(\)\s*=>\s*(\(\{\s*transfers|\[\] as SigEntry)/);
      expect(src).not.toContain("fetchTokenAccounts failed");
    },
  );
});
