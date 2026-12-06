/**
 * The sign-in wallet's Solana NFT set, as a fact that asks for a tier reconcile.
 *
 * The server decides the NFT tier from what the account's SIGN-IN wallet holds
 * (`nft-reconcile` reads that wallet alone; Apple 3.1.1). An NFT received into it
 * changed nothing until the next boot or a Settings visit (Pixel). Now every
 * SETTLED LIVE read of that wallet's Solana NFTs — the chain screen's list, the
 * profile's picker, the boot's one read — hands its RAW DAS item ids to
 * `noteNftHoldings`: a set other than the one recorded for the account and address
 * (an asset gained or lost) asks ONE reconcile, the same set none.
 *
 * Only the sign-in wallet counts: the read's address must be the address the
 * account signs in with (`authStore`: a Solana sign-in), else nothing is asked —
 * another account of the wallet, or an imported key, holds no tier. The ask goes
 * on the signed-in account's own infra; an outbox of another account refuses it
 * (`NftReconcileAccountMismatchError`).
 *
 * A read is noted once, where it settles: `readSolanaNfts` is the one Solana NFT
 * read (one per address in flight, `joinWalletRead`: an edge joins it, a change
 * gets one read sent after it), so a read two screens share is noted once. A
 * cache, a failed read, or a FULL page (the set may be partial:
 * `nft.holdings_read_truncated`) is never noted. The incoming-transfer signal
 * (`wallet:chain-received`) only re-reads the list; the settled read decides.
 */
import { authStore } from "@/state/stores/authStore";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import {
  noteNftHoldings,
  reconcileNftTierAtBoot,
  type NftReconcileDeps,
  type NftReconcileEnqueue,
} from "@/core/use-cases/settings/nftReconcile";
import { fetchSolanaNftsByOwner, type SolanaNftRead } from "./rpc/walletRpc";
import { joinWalletRead, walletReadKey, type WalletReadMode } from "./walletReadFlight";

export interface NftHoldingsWatchDeps {
  /** The signed-in account: its id, whether it is signed in, and its sign-in wallet. */
  auth: () => {
    status: string;
    userId: string | null;
    walletAddress: string | null;
    chainType: string | null;
  };
  /** The signed-in account's infra, or null when there is none. */
  infra: () => NftReconcileDeps | null;
}

const defaultDeps: NftHoldingsWatchDeps = {
  auth: () => authStore.getState(),
  infra: () => {
    const infra = tryGetLocalFirstInfra();
    return infra ? { db: infra.db, outbox: infra.outboxRepo } : null;
  },
};

export type NftHoldingsNote =
  | NftReconcileEnqueue
  | "unchanged"
  | "truncated"
  | "not-signed-in"
  | "not-sign-in-wallet"
  | "no-infra";

/**
 * A settled live read of `address`'s Solana NFTs (`rawIds`: its DAS item ids, or
 * null for a full page): ask a reconcile if it is the sign-in wallet's and its
 * set changed. A full page is never judged: its set may be partial.
 */
export async function noteSolanaNftRead(
  address: string,
  rawIds: readonly string[] | null,
  deps: NftHoldingsWatchDeps = defaultDeps,
): Promise<NftHoldingsNote> {
  const auth = deps.auth();
  if (auth.status !== "authenticated" || !auth.userId) return "not-signed-in";
  if (auth.chainType !== "solana" || auth.walletAddress !== address) return "not-sign-in-wallet";
  if (rawIds === null) {
    logger.warn("nft.holdings_read_truncated", {});
    return "truncated";
  }
  const infra = deps.infra();
  if (!infra) {
    logger.warn("nft.holdings.no_infra", {});
    return "no-infra";
  }
  return noteNftHoldings({ userId: auth.userId, address, rawIds }, infra);
}

/** A Solana NFT read and what its note did ("note-failed": said by name, the read stands). */
export interface NotedSolanaNftRead {
  read: SolanaNftRead;
  note: NftHoldingsNote | "note-failed";
}

/**
 * The one Solana NFT read, noted (above) once when it settles — the note is
 * awaited inside the read, so a caller that waits for the read knows whether it
 * asked. `mode`: an edge joins a read in flight, a change gets one sent after it.
 */
export function readAndNoteSolanaNfts(
  address: string,
  mode: WalletReadMode,
  deps: NftHoldingsWatchDeps = defaultDeps,
): Promise<NotedSolanaNftRead> {
  return joinWalletRead(
    walletReadKey("nfts", "solana", address),
    async (): Promise<NotedSolanaNftRead> => {
      const read = await fetchSolanaNftsByOwner(address);
      try {
        return { read, note: await noteSolanaNftRead(address, read.rawIds, deps) };
      } catch (err) {
        logger.warn("nft.holdings.note_failed", {
          error: err instanceof Error ? err.name : typeof err,
        });
        return { read, note: "note-failed" };
      }
    },
    mode,
  );
}

/** The wallet list's Solana read: {@link readAndNoteSolanaNfts}, the read alone. */
export async function readSolanaNfts(
  address: string,
  mode: WalletReadMode,
): Promise<SolanaNftRead> {
  return (await readAndNoteSolanaNfts(address, mode)).read;
}

/** What the boot did about the NFT tier. */
export interface NftBootOutcome {
  holdings: NftHoldingsNote | "note-failed" | "read-failed" | "skipped";
  /** "covered": the holdings note's reconcile answers the boot's. */
  boot: NftReconcileEnqueue | "fresh" | "covered";
}

/** A note that queued or joined a reconcile: the boot's ask is answered by it. */
function asked(note: NftHoldingsNote | "note-failed" | "read-failed" | "skipped"): boolean {
  return (
    note === "queued" ||
    note === "coalesced" ||
    note === "queued-behind-inflight" ||
    note === "replaced-parked"
  );
}

/**
 * The boot's half, in one order: the sign-in wallet's NFTs are read
 * FIRST and noted; if that note asked a reconcile (a set never recorded, or one
 * that changed while the app was closed), that row IS the boot's reconcile and the
 * boot asks nothing more — a first boot is one scan, never two. Otherwise the boot
 * asks unless the server acked one of this device within 12 hours. A failed read
 * is said by name and the boot asks as usual. A thrown boot ask reaches the caller.
 */
export async function bootNftTier(
  userId: string,
  deps: NftHoldingsWatchDeps & {
    readHoldings: (address: string) => Promise<NotedSolanaNftRead>;
  },
): Promise<NftBootOutcome> {
  const auth = deps.auth();
  let holdings: NftHoldingsNote | "note-failed" | "read-failed" | "skipped" = "skipped";
  if (auth.userId === userId && auth.chainType === "solana" && auth.walletAddress) {
    try {
      holdings = (await deps.readHoldings(auth.walletAddress)).note;
    } catch (err) {
      logger.warn("nft.holdings.boot_read_failed", {
        error: err instanceof Error ? err.name : typeof err,
      });
      holdings = "read-failed";
    }
  } else {
    logger.info("nft.holdings.boot_read_skipped", {
      reason: auth.userId !== userId ? "account_changed" : "no_solana_sign_in",
    });
  }
  if (asked(holdings)) {
    logger.info("nft.reconcile.boot_covered", { holdings });
    return { holdings, boot: "covered" };
  }
  const infra = deps.infra();
  if (!infra) throw new Error("no infra to ask the boot's nft.reconcile on");
  return { holdings, boot: await reconcileNftTierAtBoot({ userId }, infra) };
}

/** {@link bootNftTier} on the signed-in account's own auth, infra and read. */
export function bootNftTierNow(userId: string): Promise<NftBootOutcome> {
  return bootNftTier(userId, {
    ...defaultDeps,
    readHoldings: address => readAndNoteSolanaNfts(address, "join"),
  });
}
