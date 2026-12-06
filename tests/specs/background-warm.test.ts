/**
 * The background warm of the Wallet and the own Profile.
 *
 * Holds: the gate that decides when a pass runs (once per start, again only on a
 * foreground past the stale window, never while one runs), the wallet pass
 * (tier, addresses, per-chain failure named and the others kept, an unchanged
 * cache not rewritten, an all-failed pass is a failure), the profile pass (the
 * tier, the avatar file through the one download path), the first-paint fields,
 * and the wiring: started only on a serving device, as a job of the stack, never
 * from a render.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createWarmGate } from "@/shared/warm/warmGate";
import { firstPaintFields } from "@/shared/warm/firstPaint";
import {
  warmWallet,
  WALLET_WARM_STALE_MS,
  type WalletWarmDeps,
} from "@/features/wallet/warm/walletWarm";
import { warmOwnProfile, type OwnProfileWarmDeps } from "@/features/settings/warm/ownProfileWarm";
import { avatarStateOf } from "@/features/settings/warm/avatarState";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the warm gate", () => {
  let t = 0;
  const gate = () => createWarmGate({ staleMs: 1000, now: () => t });
  beforeEach(() => {
    t = 0;
  });

  it("a start runs once per key, however often it is asked", () => {
    const g = gate();
    expect(g.begin("k", "start")).toBe(true);
    g.finish("k");
    expect(g.begin("k", "start")).toBe(false);
  });

  it("nothing runs while a pass is running", () => {
    const g = gate();
    expect(g.begin("k", "start")).toBe(true);
    expect(g.begin("k", "foreground")).toBe(false);
  });

  it("a foreground inside the stale window asks for nothing; past it, a pass", () => {
    const g = gate();
    g.begin("k", "start");
    g.finish("k");
    t = 999;
    expect(g.begin("k", "foreground")).toBe(false);
    t = 1000;
    expect(g.begin("k", "foreground")).toBe(true);
  });

  it("a failed pass is not warm, and the next foreground tries again at once", () => {
    const g = gate();
    g.begin("k", "start");
    g.fail("k");
    expect(g.isWarm("k")).toBe(false);
    t = 1;
    expect(g.begin("k", "foreground")).toBe(true);
  });

  it("a start that failed is not run again by another start", () => {
    const g = gate();
    g.begin("k", "start");
    g.fail("k");
    expect(g.begin("k", "start")).toBe(false);
  });

  it("isWarm is true only after a completed pass; a reset forgets the key", () => {
    const g = gate();
    g.begin("k", "start");
    expect(g.isWarm("k")).toBe(false);
    g.finish("k");
    expect(g.isWarm("k")).toBe(true);
    g.reset("k");
    expect(g.isWarm("k")).toBe(false);
    expect(g.begin("k", "start")).toBe(true);
  });

  it("keys are independent", () => {
    const g = gate();
    g.begin("a", "start");
    expect(g.begin("b", "start")).toBe(true);
  });

  it("the wallet's window is the coarsest freshness the wallet holds itself to", () => {
    expect(WALLET_WARM_STALE_MS).toBe(2 * 60 * 1000);
  });
});

const tok = (symbol: string, balance: string) =>
  ({
    symbol,
    name: symbol,
    balance,
    balanceRaw: balance,
    usdValue: null,
    iconUrl: null,
    isNative: true,
    verified: true,
    decimals: 9,
  }) as never;

function walletDeps(over: Partial<WalletWarmDeps> = {}) {
  const saved: Array<[string, string]> = [];
  const info: Array<[string, Record<string, unknown>]> = [];
  const warn: Array<[string, Record<string, unknown>]> = [];
  const deps: WalletWarmDeps = {
    tier: async () => "PREMIUM",
    cachedAddresses: async () => ({ sol: "S", evm: "E", btc: "B" }),
    fetchSol: async () => [tok("SOL", "2")],
    fetchEvm: async () => [tok("ETH", "3")],
    loadCache: async () => null,
    saveCache: async (chain, address) => {
      saved.push([chain, address]);
    },
    merge: fresh => fresh,
    equal: () => false,
    log: {
      info: (e, f) => info.push([e, f]),
      warn: (e, f) => warn.push([e, f]),
    },
    ...over,
  };
  return { deps, saved, info, warn };
}

describe("warmWallet", () => {
  it("a Free account warms Solana only; the paid chains are left alone, and said", async () => {
    const fetchEvm = jest.fn();
    const { deps, saved, info } = walletDeps({ tier: async () => "FREE", fetchEvm });
    await expect(warmWallet(deps)).resolves.toMatchObject({ kind: "warmed", chains: ["sol"] });
    // MUTATION: the tier gate dropped: EVM / Bitcoin are read for a Free account.
    expect(fetchEvm).not.toHaveBeenCalled();
    expect(saved).toEqual([["sol", "S"]]);
    expect(info.find(i => i[0] === "wallet.warm_chains_locked")?.[1]).toMatchObject({
      chains: ["evm", "base", "btc"],
      tier: "FREE",
    });
  });

  it("a Free account whose only latched addresses are locked chains' warms nothing and fails nothing", async () => {
    const { deps } = walletDeps({
      tier: async () => "FREE",
      cachedAddresses: async () => ({ sol: null, evm: "E", btc: "B" }),
    });
    await expect(warmWallet(deps)).resolves.toMatchObject({
      kind: "warmed",
      chains: [],
      failed: [],
    });
  });

  it("with no addresses latched yet there is nothing the screen would rehydrate", async () => {
    const fetchSol = jest.fn();
    const { deps } = walletDeps({ cachedAddresses: async () => null, fetchSol });
    await expect(warmWallet(deps)).resolves.toEqual({
      kind: "skipped",
      reason: "no_cached_addresses",
    });
    expect(fetchSol).not.toHaveBeenCalled();
  });

  it("fills sol, evm and base under the cache keys the screen reads", async () => {
    const { deps, saved } = walletDeps();
    const out = await warmWallet(deps);
    expect(out).toMatchObject({ kind: "warmed", failed: [] });
    expect(saved.sort()).toEqual(
      [
        ["base", "E"],
        ["evm", "E"],
        ["sol", "S"],
      ].sort(),
    );
  });

  it("a chain that fails is logged by name and the others are kept", async () => {
    const { deps, saved, warn } = walletDeps({
      fetchSol: async () => {
        throw new Error("helius 504");
      },
    });
    const out = await warmWallet(deps);
    expect(out).toMatchObject({ kind: "warmed", failed: ["sol"] });
    expect(saved.map(s => s[0])).not.toContain("sol");
    expect(saved.map(s => s[0])).toContain("evm");
    expect(warn).toEqual([["wallet.warm_chain_failed", expect.objectContaining({ chain: "sol" })]]);
  });

  it("a pass in which every chain failed is a failure, not a warm", async () => {
    const boom = async () => {
      throw new Error("down");
    };
    const { deps } = walletDeps({ fetchSol: boom, fetchEvm: boom });
    await expect(warmWallet(deps)).rejects.toThrow(/every chain failed/);
  });

  it("an unchanged cache is not rewritten", async () => {
    const { deps, saved } = walletDeps({
      loadCache: async () => [tok("X", "0")],
      equal: () => true,
    });
    await warmWallet(deps);
    expect(saved).toEqual([]);
  });

  it("Bitcoin is left to the wallet screen: its rescan never runs in a background pass", async () => {
    // On a phone, the ~21 s rescan ran in the foreground burst and slowed every
    // read and lane turn on the JS thread 3-6x. The pass has no Bitcoin read to call.
    const { deps, saved, info } = walletDeps();
    await warmWallet(deps);
    // MUTATION (walletWarm): Bitcoin warmed again — "btc" is saved here.
    expect(saved.map(s => s[0])).not.toContain("btc");
    expect(info).toContainEqual(["wallet.warm_btc_skipped", { reason: "left_to_wallet_screen" }]);
    expect(Object.keys(deps)).not.toContain("btcBalance");
  });
});

function profileDeps(over: Partial<OwnProfileWarmDeps> = {}) {
  const remembered: string[] = [];
  const download = jest.fn(async () => ({ kind: "ready", uri: "file:///a" }) as const);
  const info: Array<[string, Record<string, unknown>]> = [];
  const resolveTier = jest.fn(async () => ({}));
  const deps: OwnProfileWarmDeps = {
    userId: "u",
    resolveTier,
    ownAvatar: async () => ({ avatarUrl: "cid", avatarEncryptionKey: "key" }),
    cachedFile: async () => null,
    rememberFile: key => remembered.push(key),
    cacheKeyOf: (u, url) => `k_${u}_${url}`,
    download,
    log: { info: (e, f) => info.push([e, f]), warn: () => {} },
    ...over,
  };
  return { deps, remembered, download, info, resolveTier };
}

describe("warmOwnProfile", () => {
  it("resolves the tier, then downloads a custom avatar through the one path", async () => {
    const { deps, download, resolveTier } = profileDeps();
    await expect(warmOwnProfile(deps)).resolves.toEqual({ avatar: "downloaded" });
    expect(resolveTier).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith("cid", "key", "u");
  });

  it("a file already on disk is remembered for the first frame and not downloaded again", async () => {
    const { deps, download, remembered } = profileDeps({ cachedFile: async () => "file:///d" });
    await expect(warmOwnProfile(deps)).resolves.toEqual({ avatar: "on_disk" });
    expect(download).not.toHaveBeenCalled();
    expect(remembered).toEqual(["k_u_cid"]);
  });

  it.each([
    ["no_row", null],
    ["no_avatar", {}],
    ["external_left_to_screen", { avatarUrl: "https://x/y.png" }],
  ] as const)("%s: nothing is downloaded", async (expected, own) => {
    const { deps, download } = profileDeps({ ownAvatar: async () => own });
    await expect(warmOwnProfile(deps)).resolves.toEqual({ avatar: expected });
    expect(download).not.toHaveBeenCalled();
  });

  it("a download that did not produce the file fails the pass, named by how it ended", async () => {
    const { deps } = profileDeps({
      download: async () => ({ kind: "failed", cause: "gateway" }) as never,
    });
    await expect(warmOwnProfile(deps)).rejects.toThrow("avatar download ended failed/gateway");
    const { deps: d2 } = profileDeps({
      download: async () => ({ kind: "needs_session" }) as never,
    });
    await expect(warmOwnProfile(d2)).rejects.toThrow("ended needs_session");
  });
});

describe("the first-paint line", () => {
  it("states ms from mount to paint and whether the data was warm", () => {
    expect(firstPaintFields(100, 142.4, true)).toEqual({ ms: 42, warm: true });
  });

  it("an absent mount time is null, never 0", () => {
    expect(firstPaintFields(null, 50, false)).toEqual({ ms: null, warm: false });
  });

  it("the own avatar at the paint is one of four facts", () => {
    const key = (u: string) => `k_${u}`;
    expect(avatarStateOf({}, key, () => false)).toBe("none");
    expect(avatarStateOf({ avatarUrl: "u" }, key, () => false)).toBe("external");
    expect(avatarStateOf({ avatarUrl: "u", avatarEncryptionKey: "k" }, key, () => true)).toBe(
      "session",
    );
    expect(avatarStateOf({ avatarUrl: "u", avatarEncryptionKey: "k" }, key, () => false)).toBe(
      "pending",
    );
  });
});

describe("the wiring", () => {
  const hook = read("src/providers/useBackgroundWarm.ts");

  it("starts on a device that serves its account", () => {
    const call = read("src/providers/AuthProvider.tsx").match(
      /useBackgroundWarm\(\{[^)]*\}\)/,
    )?.[0];
    expect(call).toBeDefined();
    // MUTATION: `ready: accountLive` — a pass runs behind the recovery-words cover,
    // on a device its account has not listed yet.
    expect(call).toContain("ready: deviceServing");
  });

  it("does nothing before there is a serving account and its stack", () => {
    // MUTATION: dropping `!ready` — the effect warms from the first render.
    expect(hook).toContain("if (!userId || !ready || !infra) return;");
  });

  it("runs each pass as a job of the stack, and reports its failure by name", () => {
    expect(hook.match(/infra\.runJob\(/g)).toHaveLength(2);
    expect(hook).toContain('"wallet.warm_failed"');
    expect(hook).toContain('"profile.warm_failed"');
  });

  it("a foreground asks the gate; there is no timer", () => {
    expect(hook).toContain('if (next === "active") warm("foreground");');
    expect(hook).not.toMatch(/setInterval|setTimeout/);
  });

  it("no screen runs a warm: the screens only read its fact", () => {
    for (const path of [
      "src/features/wallet/screens/WalletScreen.tsx",
      "src/features/settings/screens/SettingsScreen.tsx",
    ]) {
      const src = read(path);
      expect(src).not.toMatch(/warmWallet\(|warmOwnProfile\(|useBackgroundWarm/);
    }
  });

  it("the first-paint line is written from an effect, once, and the warm fact is read once", () => {
    const src = read("src/shared/hooks/useFirstPaintLog.ts");
    expect(src).toContain("useState(isWarm)");
    expect(src).toMatch(/useEffect\(\(\) => \{[\s\S]*logger\.info\(event/);
  });

  it("the stack exposes the job runner the pass uses", () => {
    expect(read("src/infrastructure/CompositionRoot.ts")).toContain(
      "runJob: (label, work, onFailure) => lifetime.run(label, work, onFailure),",
    );
  });
});
