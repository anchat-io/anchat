/**
 * PendingTxWatcher
 *
 * Renders nothing. Follows every send this device made (pendingTxStore) until
 * the chain says where it ended — confirmed, failed on chain, or not sent —
 * by asking the chain directly (txChainLookup.ts) and deciding from what it
 * says (txFinality.ts). "Not sent" needs the chain's proof, never elapsed time.
 *
 * It asked the wallet SDK's `waitForConfirmation` before, which only ever
 * resolves or times out — so a send the network had dropped stayed "pending"
 * with a loader forever — and which refuses until the wallet is unlocked, so at
 * boot every record failed with "chain 1 is not registered". The chain needs
 * no key; this works from the moment the app is up.
 *
 * Each pending send is looked up every POLL_MS while the app is in front, on
 * every return to the foreground, and as soon as it is recorded. Its own
 * updates do not trigger another lookup, so it never loops.
 */
import { useEffect } from "react";
import { AppState, DeviceEventEmitter } from "react-native";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { reconcileNftTier } from "@/core/use-cases/settings";
import { evmChainName } from "../rpc/walletRpc";
import { pendingTxStore, type PendingTxRecord } from "../state/pendingTxStore";
import { decideTx, type TxObservation, type TxProof } from "../state/txFinality";
import { observeBtc, observeEvm, observeSolana } from "../state/txChainLookup";
import { reconcileAfterNftTransfer, type TierNftTransferDeps } from "../state/tierNftTransfer";

const POLL_MS = 15_000;
/** How long after a send a lookup that finds no trace of it says so. */
const UNSEEN_AFTER_MS = 60_000;

function observe(r: PendingTxRecord, proof: TxProof): Promise<TxObservation> {
  if (r.chain === "solana") return observeSolana(r.hash);
  if (r.chain === "bitcoin") return observeBtc(r.hash, proof);
  const evm = typeof r.chain === "number" ? evmChainName(r.chain) : null;
  if (!evm) throw new Error(`no chain lookup for ${String(r.chain)}`);
  return observeEvm(evm, r.hash, proof);
}

/**
 * The reconcile of the signed-in account's tier after its own confirmed NFT send
 * (cause `own-send`): the ordinary `nft.reconcile` op,
 * coalesced into one still waiting. Throws without an account or an infra, which
 * leaves the record pending to be looked at again.
 */
const tierReconcileDeps: TierNftTransferDeps = {
  reconcile: async () => {
    const { userId, rootId } = authStore.getState();
    if (!userId) throw new Error("no signed-in account to reconcile the tier of");
    // The record belongs to the account whose list the store holds; during a
    // switch the signed-in account can already be another one.
    if (rootId !== pendingTxStore.account()) {
      throw new Error("the signed-in account is not the one that made the send");
    }
    const infra = getLocalFirstInfra();
    await reconcileNftTier(
      { userId, cause: "own-send" },
      { db: infra.db, outbox: infra.outboxRepo },
    );
  },
};

export function PendingTxWatcher() {
  useEffect(() => {
    let stopped = false;
    const inFlight = new Set<string>();
    const looked = new Set<string>();
    // The last failure per record, so a lookup that keeps failing (offline,
    // signed out) is logged when it changes, not every POLL_MS.
    const lastFailure = new Map<string, string>();

    const check = async (r: PendingTxRecord) => {
      if (inFlight.has(r.id)) return;
      inFlight.add(r.id);
      looked.add(r.id);
      const chain = String(r.chain);
      try {
        const proof: TxProof = r.proof ?? { seen: false };
        const d = decideTx(proof, await observe(r, proof), Date.now());
        if (stopped) return;
        lastFailure.delete(r.id);
        if (d.final) {
          // Before the record is marked final: a final record is not looked at
          // again, so the ask is made exactly once, and a failure to make it
          // leaves the record pending.
          try {
            await reconcileAfterNftTransfer(r, d.final, tierReconcileDeps);
          } catch (err) {
            // Named for what failed — the chain lookup above did not. The record
            // stays pending and the next look at it asks again; a reconcile that
            // was never enqueued is not lost.
            logger.warn("wallet.tier_reconcile_enqueue_failed", {
              chain,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          // Not guarded by `stopped`: the ask is made, and the record has to say
          // so, or the next watcher would ask for it again.
          pendingTxStore.update(r.id, d.final, { proof: d.proof, unseen: false });
          logger.info("wallet.tx_final", { chain, status: d.final, reason: d.reason });
          if (d.final === "confirmed") DeviceEventEmitter.emit("wallet:refresh");
          return;
        }
        const unseen = !d.proof.seen && Date.now() - r.createdAt >= UNSEEN_AFTER_MS;
        if (unseen !== !!r.unseen || JSON.stringify(d.proof) !== JSON.stringify(proof)) {
          pendingTxStore.update(r.id, "pending", { proof: d.proof, unseen });
          if (unseen && !r.unseen) {
            logger.info("wallet.tx_unseen", { chain, ageMs: Date.now() - r.createdAt });
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (lastFailure.get(r.id) !== message) {
          lastFailure.set(r.id, message);
          logger.warn("wallet.tx_lookup_failed", { chain, error: message });
        }
      } finally {
        inFlight.delete(r.id);
      }
    };

    const checkAll = () => {
      for (const r of pendingTxStore.getState()) if (r.status === "pending") void check(r);
    };
    const checkNew = () => {
      for (const r of pendingTxStore.getState()) {
        if (r.status === "pending" && !looked.has(r.id)) void check(r);
      }
    };

    // The signed-in account's records, and only its: a switch loads the other
    // account's list (the store emits when it is read back).
    const follow = () => {
      const rootId = authStore.getState().rootId ?? null;
      if (rootId !== pendingTxStore.account()) {
        // Another account's records: none of them has been looked at yet.
        looked.clear();
        lastFailure.clear();
      }
      pendingTxStore
        .setAccount(rootId)
        .catch(err => logger.warn("wallet.pending_load_failed", { error: String(err) }));
    };
    follow();
    const unsubAuth = authStore.subscribe(follow);
    checkAll();
    const unsub = pendingTxStore.subscribe(checkNew);
    const timer = setInterval(() => {
      if (AppState.currentState === "active") checkAll();
    }, POLL_MS);
    // The user's return (`onAppStanding`): a photo picked reads no chain.
    const offStanding = onAppStanding(edge => {
      if (edge === "return") checkAll();
    });

    return () => {
      stopped = true;
      unsubAuth();
      unsub();
      clearInterval(timer);
      offStanding();
    };
  }, []);

  return null;
}
