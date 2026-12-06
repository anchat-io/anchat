/**
 * F18 extension: ANCHAT received on the Pixel did not show until a
 * pull. A chain's activity read that finds a new confirmed INCOMING transfer says
 * so on `wallet:chain-received`, and the balances are read again — through the
 * REAL `useMultiChainBalance`, rendered with its effects (react-dom/client on a
 * stub container). The event is its own: `wallet:refresh` is what the activity
 * hooks answer, so the balance hook must never turn this event into that one.
 */
import * as React from "react";

type Listener = (payload?: unknown) => void;
const mockListeners = new Map<string, Set<Listener>>();
const mockEmitted: string[] = [];
jest.mock("react-native", () => ({
  DeviceEventEmitter: {
    addListener: (name: string, l: Listener) => {
      if (!mockListeners.has(name)) mockListeners.set(name, new Set());
      mockListeners.get(name)!.add(l);
      return { remove: () => mockListeners.get(name)!.delete(l) };
    },
    emit: (name: string, payload?: unknown) => {
      mockEmitted.push(name);
      for (const l of [...(mockListeners.get(name) ?? [])]) l(payload);
    },
  },
}));
jest.mock("@rootwallet-io/root/react", () => ({
  useAccount: () => ({ activeAccount: null }),
  useWallet: () => ({ isUnlocked: false }),
  useWalletContext: () => ({ wallet: null }),
}));
jest.mock("@/shared/proxyClient", () => ({
  proxyFetch: jest.fn(),
  proxyFetchImage: async () => null,
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
}));
const mockSolanaRpc = jest.fn();
jest.mock("@/features/wallet/rpc/walletRpc", () => {
  class WalletChainLockedError extends Error {}
  return {
    solanaRpc: (...a: unknown[]) => mockSolanaRpc(...a),
    evmRpc: jest.fn(),
    evmChainName: jest.fn(),
    lockedFromRawTierGate: () => null,
    fetchEvmTokensByOwner: jest.fn(),
    fetchSolanaTokenPrices: async () => ({}),
    fetchBtcPrice: jest.fn(),
    fetchEvmTokenPrices: async () => ({}),
    WalletChainLockedError,
  };
});

import { DeviceEventEmitter } from "react-native";
import { useMultiChainBalance } from "@/features/wallet/hooks/useWalletBalance";
import { WALLET_CHAIN_RECEIVED_EVENT } from "@/features/wallet/nftChains";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

let tokens: { symbol: string }[] = [];
function Probe(): null {
  tokens = useMultiChainBalance({ sol: "SolA", evm: null, btc: null }).tokens;
  return null;
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

/** getBalance answers 1 SOL; getAssetsByOwner answers what `held` holds. */
let held: unknown[] = [];
function answer(body: { method?: string }) {
  if (body.method === "getBalance") return Promise.resolve({ result: { value: 1_000_000_000 } });
  return Promise.resolve({ result: { items: held } });
}
const anchat = {
  id: "AnchatMint",
  interface: "FungibleToken",
  content: { metadata: { name: "ANCHAT", symbol: "ANCHAT" }, links: { image: "x" } },
  token_info: { balance: 5_000_000, decimals: 6, symbol: "ANCHAT" },
};

beforeAll(() => {
  (globalThis as any).window = { event: undefined, HTMLIFrameElement: class {} };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

it("a new incoming transfer on a chain's activity reads the balances again, never through wallet:refresh", async () => {
  mockSolanaRpc.mockImplementation(answer);
  const root = createRoot(fakeContainer());
  await act(async () => root.render(React.createElement(Probe)));
  await flush();
  expect(tokens.map(t => t.symbol)).toEqual(["SOL"]);
  const before = mockSolanaRpc.mock.calls.length;

  // The ANCHAT transfer lands; the activity read says so.
  held = [anchat];
  await act(async () => DeviceEventEmitter.emit(WALLET_CHAIN_RECEIVED_EVENT, "solana"));
  await flush();

  // MUTATION: the balance hook not listening → no read, no ANCHAT.
  expect(mockSolanaRpc.mock.calls.length).toBeGreaterThan(before);
  expect(tokens.map(t => t.symbol)).toContain("ANCHAT");
  // MUTATION: answered by emitting wallet:refresh → the activity reads loop.
  expect(mockEmitted).not.toContain("wallet:refresh");
  await act(async () => root.unmount());
});
