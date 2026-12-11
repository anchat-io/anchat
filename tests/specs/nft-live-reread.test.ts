/**
 * Seen on a phone: a Solana NFT received while no NFT
 * list was mounted reached "Choose an NFT" and the tier only after a restart. The
 * app now reads the wallet's Solana NFTs live at its foreground edge and at an
 * incoming transfer seen on any screen (`NftLiveReread`), mounted once; Settings'
 * list reads again at its focus/foreground edges and when the photo menu opens.
 */
import * as fs from "fs";
import * as path from "path";
import {
  NftLiveReread,
  nftListMounted,
  nftListsMounted,
  type NftLiveRereadDeps,
} from "@/features/wallet/nftLiveReread";
import { joinWalletRead, walletReadKey } from "@/features/wallet/walletReadFlight";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function harness(over: Partial<NftLiveRereadDeps> = {}) {
  const reads: Array<[string, string]> = [];
  const edges: number[] = [];
  const log = { info: jest.fn(), warn: jest.fn() };
  const deps: NftLiveRereadDeps = {
    addresses: () => ["SOL1"],
    read: async (address, mode) => {
      reads.push([address, mode]);
    },
    paused: () => false,
    listsMounted: () => 0,
    edge: () => edges.push(1),
    log,
    ...over,
  };
  return { ctl: new NftLiveReread(deps), reads, edges, log };
}

describe("the app's foreground edge reads the wallet's NFTs live", () => {
  it("back from the background: one joining read per address, and the mounted lists are told", () => {
    const { ctl, reads, edges } = harness({ addresses: () => ["SOL1", "SIGNIN", "SOL1"] });
    ctl.appState("background");
    expect(reads).toEqual([]);
    ctl.appState("active");
    // MUTATION: reading only while the wallet screen is focused (the bug), or "fresh"
    // on an edge (a second request behind a list's read in flight).
    expect(reads).toEqual([
      ["SOL1", "join"],
      ["SIGNIN", "join"],
    ]);
    expect(edges).toEqual([1]);
  });

  it("`inactive` alone (a system sheet) or an `active` without a background reads nothing", () => {
    const { ctl, reads, edges } = harness();
    ctl.appState("active");
    ctl.appState("inactive");
    ctl.appState("active");
    // MUTATION: every `active` taken as a foreground edge.
    expect(reads).toEqual([]);
    expect(edges).toEqual([]);
  });

  it("a paused Helius budget reads nothing; the lists are still told (each keeps its pause)", () => {
    const { ctl, reads, edges, log } = harness({ paused: () => true });
    ctl.appState("background");
    ctl.appState("active");
    // MUTATION: the pause check dropped — a request the door would only refuse.
    expect(reads).toEqual([]);
    expect(edges).toEqual([1]);
    expect(log.info).toHaveBeenCalledWith("nft.live_reread_paused", { cause: "foreground" });
  });

  it("a failed read is said by name and resolves", async () => {
    const { ctl, log } = harness({
      read: () => Promise.reject(Object.assign(new Error("x"), { name: "WalletRelayPausedError" })),
    });
    ctl.appState("background");
    await ctl.appState("active");
    expect(log.warn).toHaveBeenCalledWith("nft.live_reread_failed", {
      cause: "foreground",
      error: "WalletRelayPausedError",
    });
  });

  it("the edge read and a list's edge read share one request (joinWalletRead)", async () => {
    let requests = 0;
    let release!: () => void;
    const start = () => {
      requests += 1;
      return new Promise<void>(r => {
        release = r;
      });
    };
    const key = walletReadKey("nfts", "solana", "SOL1");
    const { ctl } = harness({ read: (_a, mode) => joinWalletRead(key, start, mode) });
    ctl.appState("background");
    const run = ctl.appState("active");
    // The list's rereadOnEdge after its render: "join".
    const list = joinWalletRead(key, start, "join");
    // MUTATION: the live read sent as "fresh", or a list edge read as a change.
    expect(requests).toBe(1);
    release();
    await Promise.all([run, list]);
  });
});

describe("an incoming Solana transfer seen on any screen reads the NFTs live", () => {
  it("no list mounted: one fresh read (the activity's signal reaches no list)", () => {
    const { ctl, reads } = harness();
    ctl.received("solana");
    // MUTATION: the signal left to a mounted list alone (the bug: none was mounted).
    expect(reads).toEqual([["SOL1", "fresh"]]);
  });

  it("a list mounted: left to it (it reads fresh on the same signal), no second request", () => {
    const { ctl, reads } = harness({ listsMounted: () => 1 });
    ctl.received("solana");
    // MUTATION: the count check dropped — a second fresh read queued behind the list's.
    expect(reads).toEqual([]);
  });

  it("another chain reads nothing here (no tier, and a mounted list reads its own)", () => {
    const { ctl, reads } = harness();
    ctl.received("ethereum");
    ctl.received(1);
    expect(reads).toEqual([]);
  });

  it("the mounted-list count goes up and comes down once per list", () => {
    const before = nftListsMounted();
    const a = nftListMounted();
    const b = nftListMounted();
    expect(nftListsMounted()).toBe(before + 2);
    a();
    a(); // MUTATION: an unmount counted twice.
    expect(nftListsMounted()).toBe(before + 1);
    b();
    expect(nftListsMounted()).toBe(before);
  });
});

describe("the wiring, read from the source", () => {
  it("the live read is mounted once, while the device serves the account", () => {
    const src = read("src/providers/AuthProvider.tsx");
    // MUTATION: the hook not mounted — nothing reads outside a wallet screen.
    expect(src).toContain("useNftLiveReread({ ready: nftChecksReady });");
    const hook = read("src/features/wallet/hooks/useNftLiveReread.ts");
    // The user's leave and return, not a photo picked (`onAppStanding`).
    expect(hook).toContain("onAppStanding(edge =>");
    expect(hook).toMatch(/DeviceEventEmitter\.addListener\(\s*WALLET_CHAIN_RECEIVED_EVENT/);
    // The one Solana NFT read, which notes the tier's set when it settles.
    expect(hook).toContain("readAndNoteSolanaNfts(address, mode)");
    expect(hook).toContain('relayPausedUntil("helius", Date.now()) !== null');
    // MUTATION: a polling timer.
    expect(hook).not.toMatch(/setInterval|setTimeout/);
  });

  it("every mounted NFT list rereads at the app's foreground edge and is counted", () => {
    const src = read("src/features/wallet/hooks/useCachedNFTs.ts");
    expect(src).toContain(
      "DeviceEventEmitter.addListener(WALLET_NFTS_EDGE_EVENT, () => rereadOnEdge())",
    );
    expect(src).toContain("const unmount = nftListMounted();");
  });

  it("Settings' list rereads at its focus/foreground edges and when the photo menu opens", () => {
    const src = read("src/features/settings/components/ProfileHero/ProfileHero.tsx");
    // MUTATION: the edges not wired — the picker shows what was read at mount.
    expect(src).toContain("rereadOnEdge: rereadNftsOnEdge");
    expect(src).toContain('useWalletFreshness("settings:profile", () => rereadNftsOnEdge())');
    expect(src).toMatch(/handleChangeAvatar = useCallback\(\(\) => \{\s*rereadNftsOnEdge\(\);/);
  });
});
