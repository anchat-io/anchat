/**
 * The wallet's Solana NFTs read live without a wallet screen open (testnet, 1.0.0 (105)).
 *
 * A Solana NFT received while no NFT list was mounted showed in Settings → profile
 * photo → "Choose an NFT" only after a restart, and the NFT tier waited as long:
 * the lists read on their own mount and edges (F18b), the incoming-transfer signal
 * (`wallet:chain-received`) reached only a mounted list, and the tier is asked only
 * by a settled LIVE read (`noteSolanaNftRead`, cause `holdings-changed`). Nothing
 * read the wallet between the boot and the next wallet screen.
 *
 * One app-level owner, mounted once while the device serves the account
 * (`useNftLiveReread`, AuthProvider), at two FACTS, never on a timer:
 *
 *  - the app comes to the FRONT from the background: the wallet's Solana
 *    addresses are read ("join": a read in flight answers it) and every mounted
 *    NFT list is told it is an edge (`WALLET_NFTS_EDGE_EVENT` → `rereadOnEdge`,
 *    each list keeps its own chain gates: a locked chain is not read), so a list
 *    and this read share one request per chain and address (`joinWalletRead`);
 *  - an activity read saw a new confirmed incoming Solana transfer, on whatever
 *    screen it ran: read "fresh" — unless an NFT list is mounted, for that list
 *    already reads fresh on the same signal and its read notes the tier; a second
 *    fresh asker would only queue a second request behind the first.
 *
 * Every read here is `readAndNoteSolanaNfts`, the one Solana NFT read, so a
 * settled read of the sign-in wallet with a new set asks the reconcile by itself.
 * A paused Helius budget reads nothing (the doors would refuse it). Pure: the
 * hook feeds it AppState and the signal.
 */
import type { WalletReadMode } from "./walletReadFlight";
import type { AppStateValue, WalletFreshnessLog } from "./walletFreshness";

let listsMounted = 0;

/** An NFT list (`useCachedNFTs`) mounted; the return unmounts it, once. */
export function nftListMounted(): () => void {
  listsMounted += 1;
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    listsMounted -= 1;
  };
}

/** How many NFT lists are mounted now. */
export function nftListsMounted(): number {
  return listsMounted;
}

export interface NftLiveRereadDeps {
  /** The Solana addresses to read: the active account's and the sign-in wallet's. */
  addresses: () => readonly string[];
  read: (address: string, mode: WalletReadMode) => Promise<unknown>;
  /** The Helius budget is paused now. */
  paused: () => boolean;
  listsMounted: () => number;
  /** Tell the mounted NFT lists it is an edge. */
  edge: () => void;
  log: WalletFreshnessLog;
}

export type NftLiveRereadCause = "foreground" | "received";

export class NftLiveReread {
  private wentBackground = false;

  constructor(private readonly deps: NftLiveRereadDeps) {}

  /**
   * AppState changed. Back to `active` after the background is the foreground
   * edge; `inactive` alone (a system sheet over the app) is not leaving the front.
   */
  appState(next: AppStateValue): Promise<void> | null {
    if (next === "background") {
      this.wentBackground = true;
      return null;
    }
    if (next !== "active" || !this.wentBackground) return null;
    this.wentBackground = false;
    // The read first, so the lists' edge reads (after their render) join it.
    const run = this.readAll("foreground", "join");
    this.deps.edge();
    return run;
  }

  /** `wallet:chain-received`: an activity read saw a new confirmed incoming transfer. */
  received(chain: unknown): Promise<void> | null {
    if (chain !== "solana") return null;
    if (this.deps.listsMounted() > 0) {
      this.deps.log.info("nft.live_reread_by_list", { cause: "received" });
      return null;
    }
    return this.readAll("received", "fresh");
  }

  private readAll(cause: NftLiveRereadCause, mode: WalletReadMode): Promise<void> | null {
    const addresses = [...new Set(this.deps.addresses().filter(a => !!a))];
    if (addresses.length === 0) return null;
    if (this.deps.paused()) {
      this.deps.log.info("nft.live_reread_paused", { cause });
      return null;
    }
    this.deps.log.info("nft.live_reread", { cause, mode, addresses: addresses.length });
    return Promise.all(
      addresses.map(address => {
        let p: Promise<unknown>;
        try {
          p = this.deps.read(address, mode);
        } catch (err) {
          p = Promise.reject(err);
        }
        return p.catch((err: unknown) => {
          // The list that draws it names its own failure; this says only that it failed.
          this.deps.log.warn("nft.live_reread_failed", {
            cause,
            error: err instanceof Error ? err.name : typeof err,
          });
        });
      }),
    ).then(() => undefined);
  }
}
