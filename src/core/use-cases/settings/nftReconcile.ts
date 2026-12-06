/**
 * Asking the server to reconcile the account's NFT tier.
 *
 * The tier an NFT grants is the SERVER's to decide (Apple App Store 3.1.1: "NFT
 * ownership does not unlock features or functionality within the app"):
 * `nft-reconcile` reads the sign-in wallet on the chain, decides the tier from the
 * namespace's secret list of collections, and writes it; the app reflects the
 * synced result and never learns the collections. The client only ASKS, by the
 * ordinary `nft.reconcile` outbox op, at three facts, each named on the row
 * (`cause`):
 *
 *  - `boot`: the account went live on this device and the server has not acked a
 *    reconcile of this device for 12 hours (`nft_reconcile_state.acked_at`, stamped
 *    at the ACK, in the transaction that marks the row SYNCED — never at the
 *    enqueue, and never a device-global key: the row is the account's, erased with
 *    it);
 *  - `holdings-changed`: a SETTLED LIVE read of the sign-in wallet's Solana NFTs
 *    found a set (the raw DAS item ids) other than the one last recorded for that
 *    account and address — an asset gained or lost. The set is recorded in the
 *    transaction that enqueues, so the same set never asks twice;
 *  - `own-send`: this device's own Solana NFT send was confirmed.
 *
 * The server bounds it by the account's own budget (`nft_reconcile_budget`); the
 * client never throttles by a guess. A burst coalesces by the outbox's state, in
 * the enqueue's transaction:
 *
 *  - the newest unsettled `nft.reconcile` of the account is PENDING: it reads the
 *    chain when it runs, so it already answers the new ask — nothing is added;
 *  - it is INFLIGHT: its read may predate the change, so ONE more is queued behind
 *    it (a later ask then finds that one PENDING);
 *  - it is parked (out of attempts, sent again only at the next boot): it is
 *    replaced by a new row, due now;
 *  - there is none: one is queued.
 */
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { generateUUID } from "@/shared/uuid";
import { sha256 } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";

export const NFT_RECONCILE_OP = "nft.reconcile";

/** Why a reconcile is asked: named on the row and in the log. */
export type NftReconcileCause = "boot" | "holdings-changed" | "own-send";

/**
 * How long a boot leaves a reconcile the server acked alone. The grant the server
 * writes counts 8 days from its proof (oh.NftTierAt) and the hourly sweep re-reads
 * every holder whose proof is older than 20 h, so a boot inside 12 h of an ack
 * adds nothing a change of the set would not ask itself.
 */
export const NFT_RECONCILE_BOOT_EVERY_MS = 12 * 60 * 60 * 1000;

/** What an enqueue did with the account's queued reconciles. */
export type NftReconcileEnqueue =
  "queued" | "coalesced" | "queued-behind-inflight" | "replaced-parked";

export type NftReconcileOutbox = Pick<
  OutboxRepository,
  "enqueue" | "newestUnsettledOfOp" | "discard" | "ownerUserId"
>;

export interface NftReconcileDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: NftReconcileOutbox;
  now?: () => number;
}

/** The outbox is another account's: never enqueue there (the infra changed under the caller). */
export class NftReconcileAccountMismatchError extends Error {
  constructor(userId: string) {
    super(`nft.reconcile for ${userId} asked on another account's outbox`);
    this.name = "NftReconcileAccountMismatchError";
  }
}

function isParked(row: OutboxRow): boolean {
  return row.status === "FAILED" && row.terminal === 0;
}

/** Ask one reconcile of `userId` for `cause`, coalesced in `tx` (see the file header). */
export async function enqueueNftReconcile(
  tx: Tx,
  userId: string,
  cause: NftReconcileCause,
  outbox: NftReconcileOutbox,
  nowMs: number,
): Promise<NftReconcileEnqueue> {
  if (outbox.ownerUserId() !== userId) throw new NftReconcileAccountMismatchError(userId);
  const newest = await outbox.newestUnsettledOfOp(NFT_RECONCILE_OP, userId, tx);
  let outcome: NftReconcileEnqueue;
  if (newest && newest.status === "PENDING") {
    outcome = "coalesced";
  } else {
    if (newest && isParked(newest)) {
      await outbox.discard(newest.outbox_id, tx);
      outcome = "replaced-parked";
    } else {
      outcome = newest ? "queued-behind-inflight" : "queued";
    }
    await outbox.enqueue(tx, {
      op: NFT_RECONCILE_OP,
      idempotency_key: `${userId}:nft-reconcile:${generateUUID()}`,
      payload: { user_id: userId, updated_at: new Date(nowMs).toISOString(), cause },
    });
  }
  logger.info("nft.reconcile.asked", { cause, outcome });
  return outcome;
}

/** Ask one reconcile now (the own confirmed NFT send). */
export async function reconcileNftTier(
  input: { userId: string; cause: NftReconcileCause },
  deps: NftReconcileDeps,
): Promise<NftReconcileEnqueue> {
  const nowMs = (deps.now ?? Date.now)();
  return deps.db.runInTransaction(tx =>
    enqueueNftReconcile(tx, input.userId, input.cause, deps.outbox, nowMs),
  );
}

interface StateRow {
  acked_at: number | null;
  holdings_address: string | null;
  holdings_digest: string | null;
}

async function readState(tx: Tx, userId: string): Promise<StateRow | null> {
  return tx.get<StateRow>(
    `SELECT acked_at, holdings_address, holdings_digest FROM nft_reconcile_state WHERE user_id = ?`,
    [userId],
  );
}

/**
 * The boot's ask: one reconcile unless the server acked one of this device within
 * `NFT_RECONCILE_BOOT_EVERY_MS`. "fresh" when it asked nothing.
 */
export async function reconcileNftTierAtBoot(
  input: { userId: string },
  deps: NftReconcileDeps,
): Promise<NftReconcileEnqueue | "fresh"> {
  const nowMs = (deps.now ?? Date.now)();
  return deps.db.runInTransaction(async tx => {
    const state = await readState(tx, input.userId);
    const acked = state?.acked_at ?? null;
    if (acked !== null && nowMs - acked < NFT_RECONCILE_BOOT_EVERY_MS) {
      logger.info("nft.reconcile.boot_fresh", { acked_ago_ms: nowMs - acked });
      return "fresh";
    }
    return enqueueNftReconcile(tx, input.userId, "boot", deps.outbox, nowMs);
  });
}

/** The digest of an NFT set: SHA-256 (hex) of its distinct raw ids, sorted. */
export function nftSetDigest(rawIds: readonly string[]): string {
  const ids = [...new Set(rawIds)].sort();
  return toHex(sha256(new TextEncoder().encode(ids.join("\n"))));
}

/**
 * A settled live read of the sign-in wallet's Solana NFTs (`rawIds`: every DAS
 * item id it answered). A set other than the one recorded for this account and
 * address asks one reconcile and records the set, in one transaction; the same
 * set asks nothing ("unchanged").
 */
export async function noteNftHoldings(
  input: { userId: string; address: string; rawIds: readonly string[] },
  deps: NftReconcileDeps,
): Promise<NftReconcileEnqueue | "unchanged"> {
  const nowMs = (deps.now ?? Date.now)();
  const digest = nftSetDigest(input.rawIds);
  return deps.db.runInTransaction(async tx => {
    const state = await readState(tx, input.userId);
    if (state?.holdings_address === input.address && state.holdings_digest === digest) {
      return "unchanged";
    }
    await tx.execute(
      `INSERT INTO nft_reconcile_state (user_id, holdings_address, holdings_digest, holdings_read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         holdings_address = excluded.holdings_address,
         holdings_digest = excluded.holdings_digest,
         holdings_read_at = excluded.holdings_read_at`,
      [input.userId, input.address, digest, nowMs],
    );
    return enqueueNftReconcile(tx, input.userId, "holdings-changed", deps.outbox, nowMs);
  });
}

/**
 * The server acked an `nft.reconcile` of `userId`: stamped in the transaction that
 * marks the row SYNCED (OutboxFlusher), so the boot's 12 hours run from an answer,
 * never from an ask that may not have reached the server.
 */
export async function stampNftReconcileAcked(tx: Tx, userId: string, nowMs: number): Promise<void> {
  await tx.execute(
    `INSERT INTO nft_reconcile_state (user_id, acked_at) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET acked_at = excluded.acked_at`,
    [userId, nowMs],
  );
}
