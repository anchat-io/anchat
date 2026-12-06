/**
 * Rpc-evm's TIER_GATE is the locked state, never a generic error.
 * Every rpc.evm call of walletRpc goes through the one wrapper that maps it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockInvoke = jest.fn();
// The suite's react-native is a stylesheet stub: the emitter is a node one.
jest.mock("react-native", () => {
  const { EventEmitter } = require("node:events");
  const emitter = new EventEmitter();
  return {
    DeviceEventEmitter: {
      emit: (e: string, ...a: unknown[]) => emitter.emit(e, ...a),
      addListener: (e: string, f: (...a: unknown[]) => void) => {
        emitter.on(e, f);
        return { remove: () => emitter.off(e, f) };
      },
    },
  };
});
import { DeviceEventEmitter } from "react-native";
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({ rpc: { invoke: mockInvoke } }),
}));
jest.mock("@/config/env", () => ({ ENV: { NAMESPACE: "ns" } }));
jest.mock("@/infrastructure/sdk/config", () => ({ SDK_CONFIG: { gatewayURLs: ["https://gw"] } }));
jest.mock("@/infrastructure/sdk/gatewayFetch", () => ({ gatewayFetch: jest.fn() }));

import { RpcError } from "@/infrastructure/sync/types";
import {
  evmRpc,
  isRawTierGate,
  lockedFromRawTierGate,
  surfaceRawTierGate,
  fetchEvmTokensByOwner,
  WALLET_CHAIN_LOCKED_EVENT,
  WalletChainLockedError,
} from "@/features/wallet/rpc/walletRpc";

beforeEach(() => mockInvoke.mockReset());

it("a TIER_GATE refusal becomes the locked error and the locked event", async () => {
  mockInvoke.mockRejectedValue(new RpcError({ code: "TIER_GATE", message: "needs Premium" }));
  const seen: unknown[] = [];
  const sub = DeviceEventEmitter.addListener(WALLET_CHAIN_LOCKED_EVENT, c => seen.push(c));
  // MUTATION: the mapping dropped — the refusal surfaces as the raw RpcError.
  await expect(evmRpc("base", { method: "eth_getBalance" })).rejects.toBeInstanceOf(
    WalletChainLockedError,
  );
  await expect(fetchEvmTokensByOwner("0x1", "ethereum")).rejects.toBeInstanceOf(
    WalletChainLockedError,
  );
  expect(seen).toEqual(["base", "ethereum"]);
  sub.remove();
});

it("any other failure passes through unchanged and does not lock a chain", async () => {
  const boom = new RpcError({ code: "SERVER_ERROR", message: "upstream" });
  mockInvoke.mockRejectedValue(boom);
  const seen: unknown[] = [];
  const sub = DeviceEventEmitter.addListener(WALLET_CHAIN_LOCKED_EVENT, c => seen.push(c));
  await expect(evmRpc("ethereum", {})).rejects.toBe(boom);
  expect(seen).toEqual([]);
  sub.remove();
});

it("no rpc.evm call bypasses the wrapper", () => {
  const src = readFileSync(join(__dirname, "../../src/features/wallet/rpc/walletRpc.ts"), "utf8");
  expect(src.match(/"rpc\.evm"/g)).toHaveLength(1);
});

const gateBody = JSON.stringify({
  jsonrpc: "2.0",
  id: null,
  error: { code: -32600, message: "x", data: { code: "TIER_GATE" } },
});

describe("the SDK path (rpc-evm-http, rpc-btc-http)", () => {
  it("only a 403 whose JSON names TIER_GATE is the tier refusal", () => {
    expect(isRawTierGate(403, gateBody)).toBe(true);
    // MUTATION: any 403, or the code unchecked.
    expect(isRawTierGate(403, "forbidden")).toBe(false);
    expect(isRawTierGate(403, gateBody.replace("TIER_GATE", "ACCOUNT_UNFINISHED"))).toBe(false);
    expect(isRawTierGate(200, gateBody)).toBe(false);
  });

  it("surfaces the locked state and hands the response back readable", async () => {
    const seen: unknown[] = [];
    const sub = DeviceEventEmitter.addListener(WALLET_CHAIN_LOCKED_EVENT, c => seen.push(c));
    const res = await surfaceRawTierGate(new Response(gateBody, { status: 403 }), "bitcoin");
    expect(seen).toEqual(["bitcoin"]);
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(gateBody);
    await surfaceRawTierGate(new Response("{}", { status: 200 }), "base");
    expect(seen).toEqual(["bitcoin"]);
    sub.remove();
  });

  it("every SDK-path call of the app goes through it", () => {
    const app = readFileSync(join(__dirname, "../../src/providers/AppProviders.tsx"), "utf8");
    expect(app.match(/surfaceRawTierGate\(/g)).toHaveLength(2);
    const rpc = readFileSync(join(__dirname, "../../src/features/wallet/rpc/walletRpc.ts"), "utf8");
    // Inside the relay gate (relayPause.ts), which hands the response back as it came.
    expect(rpc).toContain(
      'await relayedFetch("esplora", () => gatewayFetch(...btcRpcRequest("GET", path, ""))),',
    );
    expect(rpc).toMatch(/return surfaceRawTierGate\(\s*await relayedFetch\("esplora"/);
  });
});

describe("a tier gate through the SDK's error (shown as a network error)", () => {
  const httpError = (status: number, responseBody: string) =>
    Object.assign(new Error("Bitcoin API error"), {
      name: "BitcoinHttpError",
      status,
      responseBody,
    });

  it("BitcoinHttpError 403 TIER_GATE is the locked error", () => {
    // MUTATION: the classifier dropped — the gate stays a generic RPC_ERROR.
    const locked = lockedFromRawTierGate(httpError(403, gateBody), "bitcoin");
    expect(locked).toBeInstanceOf(WalletChainLockedError);
    expect(locked?.chain).toBe("bitcoin");
  });

  it("is found through a wrapping error's cause", () => {
    const wrapped = new Error("scan failed", { cause: httpError(403, gateBody) });
    expect(lockedFromRawTierGate(wrapped, "bitcoin")).toBeInstanceOf(WalletChainLockedError);
  });

  it("any other failure stays an error: other 403, other status, other error, not an Error", () => {
    expect(lockedFromRawTierGate(httpError(403, "forbidden"), "bitcoin")).toBeNull();
    expect(lockedFromRawTierGate(httpError(502, gateBody), "bitcoin")).toBeNull();
    expect(lockedFromRawTierGate(new Error("network request failed"), "bitcoin")).toBeNull();
    expect(lockedFromRawTierGate("TIER_GATE", "bitcoin")).toBeNull();
  });

  it("the Bitcoin scan maps it before it logs a failure; the EVM balance path has no SDK read", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useWalletBalance.ts"),
      "utf8",
    );
    // The hook hands the scanner the tier gate's mapping (the scan lives in
    // btcLedgerScan.ts), and the scanner maps a failure before it logs one.
    expect(hook).toMatch(/mapError: err => lockedFromRawTierGate\(err, "bitcoin"\) \?\? err/);
    const scanner = readFileSync(
      join(__dirname, "../../src/features/wallet/btcLedgerScan.ts"),
      "utf8",
    );
    const scan = scanner.slice(scanner.indexOf(".rescan(accountId)"));
    expect(scan.indexOf("deps.mapError(err)")).toBeGreaterThan(-1);
    expect(scan.indexOf("deps.mapError(err)")).toBeLessThan(scan.indexOf("btc_scan_failed"));
    // EVM balances go through the rpc.evm wrapper (mapped above), never the SDK's fetch.
    expect(hook).not.toContain("rpc-evm-http");
  });
});
