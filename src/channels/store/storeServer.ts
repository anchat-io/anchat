/**
 * The three store ops, and what each
 * answer means for the purchase in hand.
 *
 * They are ONLINE calls, not outbox rows: a purchase needs the store and the
 * network by nature, and the entitlement it buys reaches every device only by
 * sync (`subscription.updated`). Nothing local waits on these answers.
 *
 * Each refusal has its own outcome, never one "failed" (architecture: two facts
 * never share one representation). The one decision the contract leaves to the
 * client is whether to FINISH the store transaction: only after an accepted claim
 * or a refusal the contract marks "finish"; otherwise the store hands it back at
 * the next launch and it is claimed again.
 */
import { RpcError } from "@/infrastructure/sync/types";
import type { PaidTier } from "../types";
import type { StoreKind } from "./products";

export interface StoreRpc {
  invoke<Req, Res>(op: string, payload: Req): Promise<Res>;
}

export const STORE_OPS = {
  begin: "store.begin",
  claim: "store.claim",
  refresh: "store.refresh",
} as const;

export type BeginOutcome =
  | { kind: "ref"; ref: string }
  /** A renewing line from the OTHER store already covers the tier. */
  | { kind: "already_entitled"; store: StoreKind; tier: PaidTier }
  | { kind: "rate_limited" }
  /** The store, its credentials or the network: asking later may succeed. */
  | { kind: "unavailable"; code: string };

export type ClaimOutcome =
  | { kind: "accepted"; outcome: "bound" | "refreshed"; finish: true }
  | { kind: "pending"; finish: false }
  | { kind: "not_found"; finish: false }
  | { kind: "other_account"; finish: true }
  | { kind: "not_ours"; reason: "wrong_app" | "unknown_product"; finish: true }
  | { kind: "unavailable"; code: string; finish: false };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isStore(value: unknown): value is StoreKind {
  return value === "apple" || value === "google";
}

function isPaidTier(value: unknown): value is PaidTier {
  return value === "PREMIUM" || value === "VIP";
}

/** A refusal that waits on the store, the namespace or the line itself. */
function transient(err: unknown): string | null {
  if (!(err instanceof RpcError)) return null;
  if (
    err.code === "STORE_UNAVAILABLE" ||
    err.code === "NAMESPACE_MISCONFIGURED" ||
    err.code === "RATE_LIMITED" ||
    err.retryable
  ) {
    return err.code;
  }
  return null;
}

export async function beginStorePurchase(
  rpc: StoreRpc,
  store: StoreKind,
  productId: string,
): Promise<BeginOutcome> {
  try {
    const res = await rpc.invoke<{ store: StoreKind; product_id: string }, { ref?: unknown }>(
      STORE_OPS.begin,
      { store, product_id: productId },
    );
    if (typeof res?.ref !== "string" || !UUID_V4.test(res.ref)) {
      throw new Error("store.begin answered without a binding reference");
    }
    return { kind: "ref", ref: res.ref };
  } catch (err) {
    if (err instanceof RpcError && err.code === "ALREADY_ENTITLED") {
      const held = err.details?.store;
      const tier = err.details?.tier;
      if (!isStore(held) || !isPaidTier(tier)) {
        throw new Error("store.begin refused ALREADY_ENTITLED without its store and tier");
      }
      return { kind: "already_entitled", store: held, tier };
    }
    if (err instanceof RpcError && err.code === "RATE_LIMITED") return { kind: "rate_limited" };
    const code = transient(err);
    if (code) return { kind: "unavailable", code };
    // VALIDATION_FAILED (an id this build should never send) and the rest: a bug.
    throw err;
  }
}

function claimPayload(store: StoreKind, claimId: string) {
  return store === "apple"
    ? { store, transaction_id: claimId }
    : { store, purchase_token: claimId };
}

export async function claimStorePurchase(
  rpc: StoreRpc,
  store: StoreKind,
  claimId: string,
): Promise<ClaimOutcome> {
  try {
    // The answer's `tier` is the account's best line, not this purchase's: what
    // was bought is named by its product (`StoreBilling.settle`), never by it.
    const res = await rpc.invoke<ReturnType<typeof claimPayload>, { outcome?: unknown }>(
      STORE_OPS.claim,
      claimPayload(store, claimId),
    );
    if (res?.outcome !== "bound" && res?.outcome !== "refreshed") {
      throw new Error("store.claim answered without its outcome");
    }
    return { kind: "accepted", outcome: res.outcome, finish: true };
  } catch (err) {
    if (err instanceof RpcError) {
      switch (err.code) {
        case "STORE_PURCHASE_PENDING":
          return { kind: "pending", finish: false };
        case "STORE_PURCHASE_NOT_FOUND":
          return { kind: "not_found", finish: false };
        case "STORE_PURCHASE_OTHER_ACCOUNT":
          return { kind: "other_account", finish: true };
        case "STORE_WRONG_APP":
          return { kind: "not_ours", reason: "wrong_app", finish: true };
        case "STORE_UNKNOWN_PRODUCT":
          return { kind: "not_ours", reason: "unknown_product", finish: true };
      }
    }
    const code = transient(err);
    if (code) return { kind: "unavailable", code, finish: false };
    throw err;
  }
}

/** Re-reads this account's store lines from the stores; the changes arrive by sync. */
export async function refreshStoreLines(
  rpc: StoreRpc,
): Promise<{ kind: "refreshed" } | { kind: "unavailable"; code: string }> {
  try {
    await rpc.invoke<Record<string, never>, { lines?: number }>(STORE_OPS.refresh, {});
    return { kind: "refreshed" };
  } catch (err) {
    const code = transient(err);
    if (code) return { kind: "unavailable", code };
    throw err;
  }
}
