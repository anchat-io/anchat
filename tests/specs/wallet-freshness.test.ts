/**
 * F18b: the wallet's chain data is read again at a FOCUS edge and at
 * a FOREGROUND edge while a wallet screen is focused — one read per edge, an edge
 * during a read in flight joins it, no timer — and each chain read is joined per
 * chain and address across every screen (`joinWalletRead`).
 */
import * as fs from "fs";
import * as path from "path";
import { WalletFreshness, type FreshnessEdge } from "@/features/wallet/walletFreshness";
import { joinWalletRead, walletReadsInFlight } from "@/features/wallet/walletReadFlight";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function harness() {
  const edges: FreshnessEdge[] = [];
  let pending = deferred();
  const log = { info: jest.fn(), warn: jest.fn() };
  const ctl = new WalletFreshness(
    "wallet",
    edge => {
      edges.push(edge);
      return pending.promise;
    },
    log,
  );
  const settle = async () => {
    pending.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    pending = deferred();
  };
  return { ctl, edges, settle, log };
}

describe("WalletFreshness: reads at focus and foreground edges", () => {
  it("the first focus is the mount's: it reads nothing (the mount reads)", () => {
    const { ctl, edges } = harness();
    expect(ctl.focus()).toBeNull();
    expect(edges).toEqual([]);
  });

  it("a focus edge reads once", async () => {
    const { ctl, edges, settle } = harness();
    ctl.focus();
    ctl.blur();
    ctl.focus();
    expect(edges).toEqual(["focus"]);
    await settle();
    ctl.blur();
    ctl.focus();
    expect(edges).toEqual(["focus", "focus"]);
  });

  it("the app coming to the front while the wallet is focused reads once", () => {
    const { ctl, edges } = harness();
    ctl.focus();
    ctl.appState("background");
    ctl.appState("active");
    expect(edges).toEqual(["foreground"]);
  });

  it("the app coming to the front while the wallet is NOT focused reads nothing", () => {
    const { ctl, edges } = harness();
    ctl.focus();
    ctl.blur();
    ctl.appState("background");
    ctl.appState("active");
    expect(edges).toEqual([]);
  });

  it("`inactive` alone is not leaving the front", () => {
    const { ctl, edges } = harness();
    ctl.focus();
    ctl.appState("inactive");
    ctl.appState("active");
    expect(edges).toEqual([]);
  });

  it("a second edge during a read in flight joins it: one read, the same promise", async () => {
    const { ctl, edges, settle, log } = harness();
    ctl.focus();
    ctl.blur();
    const first = ctl.focus();
    ctl.appState("background");
    const second = ctl.appState("active");
    expect(edges).toEqual(["focus"]);
    expect(second).toBe(first);
    expect(log.info).toHaveBeenCalledWith("wallet.fresh_joined", {
      screen: "wallet",
      edge: "foreground",
    });
    await settle();
    // Settled: the next edge reads afresh.
    ctl.appState("background");
    ctl.appState("active");
    expect(edges).toEqual(["focus", "foreground"]);
  });

  it("a read that fails is said by name and frees the next edge", async () => {
    const log = { info: jest.fn(), warn: jest.fn() };
    let calls = 0;
    const ctl = new WalletFreshness(
      "chain:sol",
      () => {
        calls++;
        return Promise.reject(new TypeError("boom"));
      },
      log,
    );
    ctl.focus();
    ctl.blur();
    await ctl.focus();
    expect(log.warn).toHaveBeenCalledWith("wallet.fresh_read_failed", {
      screen: "chain:sol",
      edge: "focus",
      error: "TypeError",
    });
    ctl.blur();
    await ctl.focus();
    expect(calls).toBe(2);
  });
});

describe("joinWalletRead: one read per chain and address in flight", () => {
  it("a read already in flight is joined; a settled one is asked afresh", async () => {
    let started = 0;
    let release!: (v: string) => void;
    const start = () => {
      started++;
      return new Promise<string>(r => {
        release = r;
      });
    };
    const a = joinWalletRead("balance:sol:A", start);
    const b = joinWalletRead("balance:sol:A", start);
    expect(started).toBe(1);
    release("x");
    await expect(a).resolves.toBe("x");
    await expect(b).resolves.toBe("x");
    expect(walletReadsInFlight()).toBe(0);
    void joinWalletRead("balance:sol:A", start);
    expect(started).toBe(2);
    release("y");
  });

  it("another chain or address is its own read", () => {
    let started = 0;
    const start = () => {
      started++;
      return new Promise<void>(() => {});
    };
    void joinWalletRead("balance:sol:A", start);
    void joinWalletRead("balance:sol:B", start);
    void joinWalletRead("nfts:solana:A", start);
    expect(started).toBe(3);
  });

  it("a failed read is dropped: the next caller reads again", async () => {
    let started = 0;
    const start = () => {
      started++;
      return Promise.reject(new Error("down"));
    };
    await expect(joinWalletRead("nfts:base:Z", start)).rejects.toThrow("down");
    await expect(joinWalletRead("nfts:base:Z", start)).rejects.toThrow("down");
    expect(started).toBe(2);
  });
});

describe("joinWalletRead: a CHANGE is never answered by a read sent before it", () => {
  function reads() {
    const started: Array<(v: string) => void> = [];
    const start = () =>
      new Promise<string>(r => {
        started.push(r);
      });
    return { started, start };
  }
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("a change signal during a flight gets a read issued after it settles", async () => {
    const { started, start } = reads();
    const edge = joinWalletRead("nfts:solana:C1", start);
    const change = joinWalletRead("nfts:solana:C1", start, "fresh");
    // MUTATION: a change joins the flight — its answer predates the change.
    expect(started).toHaveLength(1);
    started[0]("before");
    await expect(edge).resolves.toBe("before");
    await flush();
    expect(started).toHaveLength(2);
    started[1]("after");
    await expect(change).resolves.toBe("after");
    await flush();
    // Settled: the next edge reads afresh, nothing is kept.
    void joinWalletRead("nfts:solana:C1", start);
    expect(started).toHaveLength(3);
  });

  it("two change signals during one flight → one follow-up read", async () => {
    const { started, start } = reads();
    void joinWalletRead("balance:sol:C2", start);
    const a = joinWalletRead("balance:sol:C2", start, "fresh");
    const b = joinWalletRead("balance:sol:C2", start, "fresh");
    expect(b).toBe(a);
    started[0]("x");
    await flush();
    // MUTATION: a follow-up per signal — a burst of confirmations is a burst of reads.
    expect(started).toHaveLength(2);
    started[1]("y");
    await expect(a).resolves.toBe("y");
    await flush();
    expect(started).toHaveLength(2);
  });

  it("an edge still joins, during the flight and during its follow-up", async () => {
    const { started, start } = reads();
    const first = joinWalletRead("balance:evm:C3", start);
    expect(joinWalletRead("balance:evm:C3", start)).toBe(first);
    const change = joinWalletRead("balance:evm:C3", start, "fresh");
    started[0]("1");
    await flush();
    // The follow-up is now the read in flight: an edge joins it.
    const edge = joinWalletRead("balance:evm:C3", start);
    expect(started).toHaveLength(2);
    started[1]("2");
    await expect(edge).resolves.toBe("2");
    await expect(change).resolves.toBe("2");
  });

  it("a change with nothing in flight reads at once", async () => {
    const { started, start } = reads();
    const p = joinWalletRead("balance:btc:C4", start, "fresh");
    expect(started).toHaveLength(1);
    started[0]("now");
    await expect(p).resolves.toBe("now");
  });

  it("a follow-up after a failed flight still reads", async () => {
    let n = 0;
    let fail!: (e: Error) => void;
    const first = joinWalletRead(
      "nfts:base:C5",
      () =>
        new Promise<string>((_r, rej) => {
          n++;
          fail = rej;
        }),
    );
    const change = joinWalletRead(
      "nfts:base:C5",
      async () => {
        n++;
        return "ok";
      },
      "fresh",
    );
    fail(new Error("down"));
    await expect(first).rejects.toThrow("down");
    await expect(change).resolves.toBe("ok");
    expect(n).toBe(2);
  });
});

describe("the wallet screens are wired to the edges, not to a timer", () => {
  it.each([
    "src/features/wallet/screens/WalletScreen.tsx",
    "src/features/wallet/screens/ChainDetailScreen.tsx",
    "src/features/wallet/screens/TokenDetailScreen.tsx",
  ])("%s reads at its edges through useWalletFreshness", rel => {
    const src = read(rel);
    expect(src).toMatch(/useWalletFreshness\(/);
    expect(src).not.toMatch(/useRefreshOnFocus/);
  });

  it("balances and NFTs are read through the single flight; changes ask fresh, edges join", () => {
    const balance = read("src/features/wallet/hooks/useWalletBalance.ts");
    expect(balance).toMatch(
      /walletReadKey\("balance", "sol", sol\),\s*\(\) => fetchSolanaTokens\(sol\),\s*mode,/,
    );
    // MUTATION: a change signal asking "join" — an own confirmed tx shows the old balance.
    expect(balance).toMatch(/addListener\("wallet:refresh"[\s\S]{0,200}fetchAll\(false, "fresh"\)/);
    expect(balance).toMatch(/WALLET_CHAIN_RECEIVED_EVENT[\s\S]{0,200}fetchAll\(false, "fresh"\)/);
    expect(balance).toMatch(/const refresh = useCallback\(\(\) => fetchAll\(false, "join"\)/);
    const nfts = read("src/features/wallet/hooks/useCachedNFTs.ts");
    expect(nfts).toMatch(/walletReadKey\("nfts", chain, address\)/);
    expect(nfts).toMatch(
      /const bump = useCallback\(\(chain\?: unknown\) => bumpAs\(chain, "fresh"\)/,
    );
    expect(read("src/features/wallet/screens/ChainDetailScreen.tsx")).toMatch(
      /if \(nftChain\) rereadNftsOnEdge\(nftChain\);/,
    );
  });

  it.each(["src/app/wallet/chain.tsx", "src/app/wallet/token.tsx"])(
    "%s reads a paid chain only while the tier opens it",
    rel => {
      const src = read(rel);
      expect(src).toMatch(/walletChainOpen\("ethereum", lockView\)/);
      expect(src).toMatch(/walletChainOpen\("bitcoin", lockView\)/);
      expect(src).not.toMatch(/evm: activeAccount\?\.addresses\.evm \|\| null,\n/);
    },
  );
});
