/**
 * The Bitcoin spot price comes from the server (`fx.rate` btc-usd: Coinbase
 * Exchange), and an answer that is not a positive price throws
 * instead of becoming 0 or a default.
 */
const mockInvoke = jest.fn();
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({ rpc: { invoke: (...a: unknown[]) => mockInvoke(...a) } }),
}));
jest.mock("@/config/env", () => ({ ENV: { NAMESPACE: "ns" } }));
jest.mock("@/infrastructure/sdk/config", () => ({ SDK_CONFIG: { gatewayURLs: ["https://gw"] } }));
jest.mock("@/infrastructure/sdk/gatewayFetch", () => ({ gatewayFetch: jest.fn() }));

import { fetchBtcPrice, fetchEurRate } from "@/features/wallet/rpc/walletRpc";

beforeEach(() => mockInvoke.mockReset());

it("asks fx.rate for btc-usd and returns price and 24h change", async () => {
  mockInvoke.mockResolvedValue({ btc_usd: 75864.87, btc_change_24h: -5.2, fetched_at: 1 });
  expect(await fetchBtcPrice()).toEqual({ priceUsd: 75864.87, priceChange24h: -5.2 });
  // MUTATION: asking another endpoint (or op) fails this.
  expect(mockInvoke).toHaveBeenCalledWith("fx.rate", { endpoint: "btc-usd" }, expect.anything());
});

it("the EUR rate asks the eur-rate endpoint", async () => {
  mockInvoke.mockResolvedValue({ usd_to_eur: 0.8, ecb_date: "d", fetched_at: 1 });
  await fetchEurRate();
  expect(mockInvoke).toHaveBeenCalledWith("fx.rate", { endpoint: "eur-rate" }, expect.anything());
});

it("an answer that is not a positive price throws, never 0", async () => {
  // MUTATION: dropping the positive check returns {priceUsd: 0} and fails these.
  for (const bad of [
    {},
    { btc_usd: 0, btc_change_24h: 1 },
    { btc_usd: -1, btc_change_24h: 1 },
    null,
  ]) {
    mockInvoke.mockResolvedValue(bad);
    await expect(fetchBtcPrice()).rejects.toThrow("btc_usd");
  }
  mockInvoke.mockResolvedValue({ btc_usd: 5, btc_change_24h: "x" });
  await expect(fetchBtcPrice()).rejects.toThrow("btc_change_24h");
});

it("a failed call throws with the server's error", async () => {
  mockInvoke.mockRejectedValue(new Error("UPSTREAM_RATE_LIMITED"));
  await expect(fetchBtcPrice()).rejects.toThrow("UPSTREAM_RATE_LIMITED");
});
