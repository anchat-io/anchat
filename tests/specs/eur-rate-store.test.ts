/**
 * The EUR rate comes from our server (`fx.rate`), says WHY it failed,
 * asks once, and is never guessed.
 *
 * History: the rate used to be asked of CoinGecko through the shared ANyONe exit
 * IP, whose keyless quota a shared IP cannot stay inside (permanent 429), so every
 * user who chose EUR saw dollars. The server now resolves it from the ECB, once
 * per window for the namespace.
 */
const mockWarn = jest.fn();
const mockFetch = jest.fn();
let mockStored: string | null = null;
const mockSet = jest.fn(async (..._a: unknown[]) => {});
jest.mock("@/infrastructure/logger", () => ({
  logger: { warn: (...a: unknown[]) => mockWarn(...a), info: jest.fn() },
}));
jest.mock("@/features/wallet/rpc/walletRpc", () => ({
  fetchEurRate: (...a: unknown[]) => mockFetch(...a),
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: async () => mockStored,
    setItem: (...a: unknown[]) => mockSet(...a),
  },
}));

type Store = typeof import("@/features/wallet/state/eurRateStore");
const HOUR = 60 * 60 * 1000;

async function load(stored: { rate: number; at: number } | null = null): Promise<Store> {
  mockStored = stored ? JSON.stringify(stored) : null;
  let mod!: Store;
  await jest.isolateModulesAsync(async () => {
    mod = await import("@/features/wallet/state/eurRateStore");
    RpcErrorClass = (await import("@/infrastructure/sync/types")).RpcError;
  });
  await new Promise(r => setTimeout(r, 0)); // the hydrate
  return mod;
}

const answer = (usdToEur: number, ageMs = 0) => ({
  usd_to_eur: usdToEur,
  ecb_date: "2026-11-04",
  fetched_at: Math.floor((Date.now() - ageMs) / 1000),
});
// The store is loaded in an isolated module registry, so its `instanceof RpcError`
// is against the isolated class: build the error from the same registry.
let RpcErrorClass!: typeof import("@/infrastructure/sync/types").RpcError;
const rpcError = (code: string) =>
  new RpcErrorClass({
    code: code as import("@/infrastructure/sync/types").RpcErrorCode,
    message: "m",
    retryable: true,
  });

const settle = () => new Promise(r => setTimeout(r, 5));

beforeEach(() => {
  mockFetch.mockReset();
  mockWarn.mockReset();
  mockSet.mockClear();
});

function mount(store: Store) {
  store.ensureEurRate();
  return {
    get seen() {
      return { rate: store.getEurRate(), unavailable: store.isEurRateUnavailable() };
    },
  };
}

it("a fresh answer becomes the rate and is stored with the server's fetch time", async () => {
  mockFetch.mockResolvedValue(answer(0.8));
  const store = await load();
  const m = mount(store);
  await settle();
  expect(m.seen.rate).toBe(0.8);
  expect(m.seen.unavailable).toBe(false);
  expect(mockSet).toHaveBeenCalledTimes(1);
});

it("a stored rate older than 72 h is discarded at hydrate", async () => {
  // MUTATION: a 24 h-or-longer window (e.g. 96 h) keeps this 80 h rate.
  mockFetch.mockImplementation(async () => {
    throw rpcError("UPSTREAM_STATUS");
  });
  const store = await load({ rate: 0.9, at: Date.now() - 80 * HOUR });
  const m = mount(store);
  await settle();
  expect(m.seen.rate).toBeNull();
});

it("a stored rate inside 72 h is shown at once and refreshed behind it when older than 6 h", async () => {
  mockFetch.mockResolvedValue(answer(0.81));
  const store = await load({ rate: 0.9, at: Date.now() - 60 * HOUR });
  const m = mount(store);
  expect(m.seen.rate).toBe(0.9);
  await settle();
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(m.seen.rate).toBe(0.81);
});

it("a stored rate younger than the server's cache window is not asked for again", async () => {
  const store = await load({ rate: 0.9, at: Date.now() - 1 * HOUR });
  mount(store);
  await settle();
  // MUTATION: refreshing anything off disk makes one request.
  expect(mockFetch).not.toHaveBeenCalled();
});

it("an unknown rate stays null, flags 'unavailable', and logs the server's code", async () => {
  mockFetch.mockImplementation(async () => {
    throw rpcError("UPSTREAM_RATE_LIMITED");
  });
  const store = await load();
  const m = mount(store);
  expect(m.seen.unavailable).toBe(false); // not asked yet is not "unavailable"
  await settle();
  // MUTATION: substituting a default rate makes seen.rate non-null.
  expect(m.seen.rate).toBeNull();
  expect(m.seen.unavailable).toBe(true);
  expect(mockWarn).toHaveBeenCalledWith("wallet.eur_rate_unavailable", {
    reason: "UPSTREAM_RATE_LIMITED",
    retryable: true,
  });
});

it("an answer that is not a rate is bad_response, not a rate", async () => {
  mockFetch.mockResolvedValue({ usd_to_eur: 0, ecb_date: "x", fetched_at: 1 });
  const store = await load();
  const m = mount(store);
  await settle();
  expect(m.seen.rate).toBeNull();
  expect(mockWarn).toHaveBeenCalledWith(
    "wallet.eur_rate_unavailable",
    expect.objectContaining({ reason: "bad_response" }),
  );
});

it("an answer the server fetched more than 72 h ago is refused", async () => {
  mockFetch.mockResolvedValue(answer(0.8, 80 * HOUR));
  const store = await load();
  const m = mount(store);
  await settle();
  expect(m.seen.rate).toBeNull();
  expect(m.seen.unavailable).toBe(true);
});

it("a request that never left the device is 'transport'", async () => {
  mockFetch.mockRejectedValue(new Error("no connection"));
  const store = await load();
  mount(store);
  await settle();
  expect(mockWarn).toHaveBeenCalledWith(
    "wallet.eur_rate_unavailable",
    expect.objectContaining({ reason: "transport" }),
  );
});

it("concurrent callers share one request, and a failure is not asked again inside its cool-down", async () => {
  mockFetch.mockImplementation(async () => {
    throw rpcError("UPSTREAM_STATUS");
  });
  const store = await load();
  store.ensureEurRate();
  store.ensureEurRate();
  store.ensureEurRate();
  await settle();
  expect(mockFetch).toHaveBeenCalledTimes(1);
  // MUTATION: without the cool-down each mount retries at once and this is 2.
  store.ensureEurRate();
  await settle();
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("a success clears 'unavailable'", async () => {
  mockFetch
    .mockImplementationOnce(async () => {
      throw rpcError("UPSTREAM_STATUS");
    })
    .mockResolvedValue(answer(0.8));
  const store = await load();
  const m = mount(store);
  await settle();
  expect(m.seen.unavailable).toBe(true);
  jest.useFakeTimers({ now: Date.now() + 2 * 60 * 1000 });
  store.ensureEurRate();
  jest.useRealTimers();
  await settle();
  expect(m.seen.rate).toBe(0.8);
  expect(m.seen.unavailable).toBe(false);
});
