/**
 * The wallet relay budget's refusal is a pause with an end, never a failed read.
 *
 * rpc-solana(-http), rpc-evm(-http) and rpc-btc-http answer an account over its
 * provider's budget RATE_LIMITED `wallet_relay_budget` with `retry_after`
 * (oramahost/relaybudget.go). What must hold: the wallet names it ("Wallet data
 * paused. Retry in N min") in the balance and activity states, and nothing is
 * sent to that provider before `retry_after` — a user's Retry included.
 *
 * RULE FOR THIS FILE: every case traces to `relayPause.ts`, `chainBalanceState.ts`,
 * `activityPanel.ts` or the server's two refusal shapes.
 */
const mockInvoke = jest.fn();
jest.mock("react-native", () => ({
  DeviceEventEmitter: { emit: () => true, addListener: () => ({ remove: () => {} }) },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({ rpc: { invoke: mockInvoke } }),
}));
jest.mock("@/config/env", () => ({ ENV: { NAMESPACE: "ns" } }));
jest.mock("@/infrastructure/sdk/config", () => ({ SDK_CONFIG: { gatewayURLs: ["https://gw"] } }));
const mockGatewayFetch = jest.fn();
jest.mock("@/infrastructure/sdk/gatewayFetch", () => ({
  gatewayFetch: (...a: unknown[]) => mockGatewayFetch(...a),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "@/infrastructure/sync/types";
import {
  pauseMinutesLeft,
  pauseRelay,
  relayPausedUntil,
  relayRetryAfterOfRawBody,
  relayRetryAfterOfRpcError,
  resetRelayPauses,
  clearRelayPauses,
  RELAY_PAUSE_MAX_SEC,
  WalletRelayPausedError,
} from "@/features/wallet/relayPause";
import { authStore } from "@/state/stores/authStore";
import {
  btcEsplora,
  evmRpc,
  fetchEvmTokenPrices,
  fetchSolanaTokenPrices,
  solanaRpc,
} from "@/features/wallet/rpc/walletRpc";
import {
  failureOf,
  recordFailure,
  recordPaused,
  resetChainBalanceState,
  shouldAsk,
} from "@/features/wallet/chainBalanceState";
import { activityPanelState } from "@/features/wallet/activityPanel";
import { formatUserError, walletPricesPaused, walletRelayPaused } from "@/shared/errorMessages";

/** The socket refusal, as oh.AckRelayBudgetSpent writes it. */
const budgetRefusal = (retryAfter: unknown) =>
  new RpcError({
    code: "RATE_LIMITED",
    message: "wallet_relay_budget",
    retryable: true,
    details: { reason: "wallet_relay_budget", retry_after: retryAfter },
  });
/** The raw doors' refusal, as oh.rawBudgetAnswer writes it. */
const rawBody = (retryAfter: number) =>
  `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"rate limited",` +
  `"data":{"code":"RATE_LIMITED","retry_after":${retryAfter}}}}`;

let now = 1_800_000_000_000;
beforeEach(() => {
  now = 1_800_000_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  resetRelayPauses();
  resetChainBalanceState();
  mockInvoke.mockReset();
  mockGatewayFetch.mockReset();
});
afterEach(() => jest.restoreAllMocks());
// A pause holds a timer to its end; none outlives the file.
afterAll(() => resetRelayPauses());

/** The signed-in account a relay is sent for (`authStore.userId`). */
function signedIn(userId: string | null): void {
  jest.spyOn(authStore, "getState").mockReturnValue({ ...authStore.getState(), userId });
}

describe("reading the server's refusal", () => {
  it("the socket's RATE_LIMITED wallet_relay_budget gives its retry_after", () => {
    expect(relayRetryAfterOfRpcError(budgetRefusal(120))).toBe(120);
    // Another budget's refusal, another code, no retry_after: not this pause.
    expect(
      relayRetryAfterOfRpcError(
        new RpcError({ code: "RATE_LIMITED", message: "x", details: { reason: "relay_budget" } }),
      ),
    ).toBeNull();
    expect(
      relayRetryAfterOfRpcError(new RpcError({ code: "SERVER_ERROR", message: "x" })),
    ).toBeNull();
    expect(relayRetryAfterOfRpcError(budgetRefusal(undefined))).toBeNull();
    expect(relayRetryAfterOfRpcError(budgetRefusal(0))).toBeNull();
    expect(relayRetryAfterOfRpcError(new Error("RATE_LIMITED"))).toBeNull();
  });

  it("a raw door's 429 with the budget's JSON gives its retry_after; the gateway's own 429 does not", () => {
    expect(relayRetryAfterOfRawBody(429, rawBody(300))).toBe(300);
    expect(relayRetryAfterOfRawBody(429, "Too Many Requests")).toBeNull();
    expect(
      relayRetryAfterOfRawBody(429, rawBody(300).replace("RATE_LIMITED", "TIER_GATE")),
    ).toBeNull();
    expect(relayRetryAfterOfRawBody(200, rawBody(300))).toBeNull();
  });
});

describe("no relay before retry_after", () => {
  it("a socket refusal is the pause: thrown by name, and nothing is sent until it ends", async () => {
    mockInvoke.mockRejectedValueOnce(budgetRefusal(120));
    const err = await solanaRpc({ method: "getBalance" }).catch(e => e);
    // MUTATION: the refusal passed through as the RpcError — a generic failure.
    expect(err).toBeInstanceOf(WalletRelayPausedError);
    expect(err).toMatchObject({ provider: "helius", resumeAt: now + 120_000 });
    expect(mockInvoke).toHaveBeenCalledTimes(1);

    // MUTATION: no gate before the send — the next call reaches the server.
    now += 119_000;
    await expect(solanaRpc({ method: "getBalance" })).rejects.toBeInstanceOf(
      WalletRelayPausedError,
    );
    expect(mockInvoke).toHaveBeenCalledTimes(1);

    now += 1_000;
    mockInvoke.mockResolvedValueOnce({ result: { value: 1 } });
    await expect(solanaRpc({ method: "getBalance" })).resolves.toEqual({ result: { value: 1 } });
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("one provider's pause holds only that provider; prices are their own budget, apart from Alchemy", async () => {
    mockInvoke.mockRejectedValueOnce(budgetRefusal(60));
    await expect(evmRpc("base", {})).rejects.toBeInstanceOf(WalletRelayPausedError);
    expect(relayPausedUntil("alchemy", now)).toBe(now + 60_000);
    expect(relayPausedUntil("helius", now)).toBeNull();
    // MUTATION: prices relayed as "alchemy" — Alchemy's pause holds prices too.
    mockInvoke.mockResolvedValue({ prices: {} });
    await fetchEvmTokenPrices("base", ["0xabc"]);
    await solanaRpc({ method: "getBalance" });
    expect(mockInvoke).toHaveBeenCalledTimes(3);
  });

  it("the prices budget's refusal is a pause of prices alone, and no price is asked before its end (oh.RelayPrices)", async () => {
    // MUTATION: prices outside the gate — the refusal reaches the balance as a
    //   failed fetch and every token row is drawn without its price, unsaid.
    mockInvoke.mockRejectedValueOnce(budgetRefusal(120));
    await expect(fetchSolanaTokenPrices(["mintA"])).rejects.toMatchObject({
      name: "WalletRelayPausedError",
      provider: "prices",
      resumeAt: now + 120_000,
    });
    await expect(fetchEvmTokenPrices("ethereum", ["0xabc"])).rejects.toBeInstanceOf(
      WalletRelayPausedError,
    );
    await expect(fetchSolanaTokenPrices(["mintA"])).rejects.toBeInstanceOf(WalletRelayPausedError);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    // The balances' providers are not held by it.
    expect(relayPausedUntil("helius", now)).toBeNull();
    expect(relayPausedUntil("alchemy", now)).toBeNull();
    mockInvoke.mockResolvedValueOnce({ result: { value: 1 } });
    await expect(solanaRpc({ method: "getBalance" })).resolves.toEqual({ result: { value: 1 } });
    // At its end prices are asked again.
    now += 120_000;
    mockInvoke.mockResolvedValueOnce({ prices: { mintA: { price_usd: 1, price_change_24h: 0 } } });
    await expect(fetchSolanaTokenPrices(["mintA"])).resolves.toHaveProperty("mintA");
  });

  it("a raw door's refusal is the pause too, and the next request is never sent", async () => {
    mockGatewayFetch.mockResolvedValueOnce(new Response(rawBody(90), { status: 429 }));
    await expect(btcEsplora("/address/x/txs")).rejects.toMatchObject({
      name: "WalletRelayPausedError",
      provider: "esplora",
      resumeAt: now + 90_000,
    });
    await expect(btcEsplora("/address/x/txs")).rejects.toBeInstanceOf(WalletRelayPausedError);
    expect(mockGatewayFetch).toHaveBeenCalledTimes(1);
  });

  it("a pause is the account's that spent the budget, never another's", async () => {
    signedIn("A");
    mockInvoke.mockRejectedValueOnce(budgetRefusal(600));
    await expect(solanaRpc({ method: "getBalance" })).rejects.toBeInstanceOf(
      WalletRelayPausedError,
    );
    // MUTATION: one record per provider — B inherits a budget it never touched.
    signedIn("B");
    expect(relayPausedUntil("helius", now)).toBeNull();
    mockInvoke.mockResolvedValueOnce({ result: { value: 1 } });
    await expect(solanaRpc({ method: "getBalance" })).resolves.toEqual({ result: { value: 1 } });
    expect(relayPausedUntil("helius", now, "A")).toBe(now + 600_000);
  });

  it("a refusal that lands after a switch pauses the account that sent the relay", async () => {
    signedIn("A");
    let answer: (err: unknown) => void = () => {};
    mockInvoke.mockReturnValueOnce(new Promise((_, reject) => (answer = reject)));
    const sent = solanaRpc({ method: "getBalance" });
    signedIn("B");
    answer(budgetRefusal(60));
    await expect(sent).rejects.toBeInstanceOf(WalletRelayPausedError);
    expect(relayPausedUntil("helius", now, "A")).toBe(now + 60_000);
    expect(relayPausedUntil("helius", now, "B")).toBeNull();
  });

  it("a pause ends with its account's stack", () => {
    pauseRelay("helius", 600, now, "A");
    pauseRelay("alchemy", 600, now, "B");
    clearRelayPauses("A");
    expect(relayPausedUntil("helius", now, "A")).toBeNull();
    expect(relayPausedUntil("alchemy", now, "B")).toBe(now + 600_000);
  });

  it("the server's retry_after is bounded by its longest window, a day", () => {
    // MUTATION: no bound — a wrong unit pauses the wallet until a restart.
    expect(pauseRelay("esplora", 10 ** 9, now, "A")).toBe(now + RELAY_PAUSE_MAX_SEC * 1000);
    expect(RELAY_PAUSE_MAX_SEC).toBe(86_400);
  });

  it("an earlier end never shortens a pause", () => {
    pauseRelay("helius", 600, now);
    pauseRelay("helius", 60, now);
    expect(relayPausedUntil("helius", now)).toBe(now + 600_000);
  });

  it("every door of the app goes through the gate", () => {
    const read = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");
    const app = read("providers/AppProviders.tsx");
    // MUTATION: an SDK door sent straight — a raw 429 the wallet never names.
    expect(app.match(/relayedFetch\("esplora"/g)).toHaveLength(1);
    expect(app.match(/relayedFetch\("alchemy"/g)).toHaveLength(1);
    const rpc = read("features/wallet/rpc/walletRpc.ts");
    expect(rpc.match(/relayed\("helius"/g)).toHaveLength(2);
    // The three Alchemy calls (evmRpc, nftsByOwner, tokensByOwner); prices their own budget.
    expect(rpc.match(/,\s*"alchemy",?\s*\)/g)).toHaveLength(3);
    expect(rpc.match(/relayed\("prices"/g)).toHaveLength(1);
    expect(rpc.match(/,\s*"prices"\);/g)).toHaveLength(1);
  });
});

describe("the balance's state", () => {
  it("a paused chain is not asked before its end, not even by the user's Retry", () => {
    recordFailure("sol", "A", "balance", now);
    recordPaused("sol", "A", now + 300_000);
    // MUTATION: `force` asks a paused chain — the Retry sends what the server refuses.
    expect(shouldAsk("sol", "A", now, true)).toBe(false);
    expect(shouldAsk("sol", "A", now + 299_999, false)).toBe(false);
    expect(shouldAsk("sol", "A", now + 300_000, false)).toBe(true);
    // Named as the pause, its end kept; the backoff's count untouched.
    expect(failureOf("sol", "A")).toMatchObject({
      kind: "paused",
      attempt: 1,
      nextAllowedAt: now + 300_000,
    });
  });

  it("the balance hook names a read that failed under a pause as the pause", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useWalletBalance.ts"),
      "utf8",
    );
    // MUTATION: the rejection recorded as a failed read before the pause is asked.
    const rejected = hook.slice(hook.indexOf("(e: unknown) => {"));
    expect(rejected.indexOf("if (pausedFor()) return;")).toBeGreaterThan(-1);
    expect(rejected.indexOf("if (pausedFor()) return;")).toBeLessThan(
      rejected.indexOf('recordFailure(chain, address, "balance"'),
    );
  });
});

describe("the activity's state", () => {
  it("a paused read with nothing to show is paused, not an error and not empty", () => {
    // MUTATION: the paused branch dropped — "Couldn't load activity" with a Retry.
    expect(
      activityPanelState({ rowCount: 0, loading: false, error: null, pausedUntil: now + 1 }),
    ).toBe("paused");
    expect(
      activityPanelState({ rowCount: 2, loading: false, error: null, pausedUntil: now + 1 }),
    ).toBe("rows");
  });

  it.each(["useSolanaActivity", "useEvmActivity", "useBtcActivity"])(
    "%s answers the pause as pausedUntil, never as its error",
    name => {
      const src = readFileSync(
        join(__dirname, `../../src/features/wallet/hooks/${name}.ts`),
        "utf8",
      );
      expect(src).toContain("err instanceof WalletRelayPausedError");
      expect(src).toContain("setPausedUntil(err.resumeAt)");
      // A pause that ended is asked again.
      expect(src).toContain("const pauseVersion = useRelayPauseVersion();");
      expect(src).toMatch(/return \{[^}]*pausedUntil \};/);
    },
  );
});

describe("the prices' state", () => {
  it("the balance names a pause of prices, never a silent missing price", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useWalletBalance.ts"),
      "utf8",
    );
    // MUTATION: the pause swallowed as a failed fetch — rows without prices, unsaid.
    expect(
      hook.match(
        /if \(err instanceof WalletRelayPausedError\) \{\s*logger\.info\("wallet\.prices_paused"/g,
      ),
    ).toHaveLength(2);
    expect(hook).toContain('relayPausedUntil("prices", Date.now())');
    expect(hook).toMatch(/chainErrors,\s*pricesPausedUntil,/);
    // At its end the balances are asked again.
    expect(hook).toContain("if (pricesWerePaused.current && !paused) void refresh();");
    for (const screen of ["screens/WalletScreen.tsx", "screens/ChainDetailScreen.tsx"]) {
      const src = readFileSync(join(__dirname, "../../src/features/wallet", screen), "utf8");
      expect({
        screen,
        notice: src.includes("<PricesPausedNotice pausedUntil={pricesPausedUntil}"),
      }).toEqual({
        screen,
        notice: true,
      });
    }
    expect(formatUserError(walletPricesPaused(3))).toBe(
      "Prices paused. Updated again in 3 min. (WALLET-036)",
    );
  });
});

it("says when, in whole minutes, with its code", () => {
  expect(pauseMinutesLeft(now + 61_000, now)).toBe(2);
  expect(pauseMinutesLeft(now + 1_000, now)).toBe(1);
  expect(formatUserError(walletRelayPaused(4))).toBe(
    "Wallet data paused. Retry in 4 min. (WALLET-035)",
  );
  expect(formatUserError(walletRelayPaused(null))).toBe(
    "Wallet data was paused. Retry now. (WALLET-035)",
  );
});
