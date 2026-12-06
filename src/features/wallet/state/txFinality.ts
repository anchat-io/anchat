/**
 * Where a send this device made stands, decided from what the chain says about
 * it.
 *
 * A send ends in one of: confirmed, failed on chain, or not sent — and "not
 * sent" is said only on the chain's proof, never on elapsed time:
 *   - EVM: the account's confirmed nonce has passed this transaction's nonce
 *     and this hash has no receipt — another transaction took the nonce
 *     (replaced, or dropped and the nonce reused);
 *   - Bitcoin: an input of this transaction was spent by another transaction.
 * Until then it is pending. "The network has not seen it" is a different fact
 * from "it will never land" and is kept apart: `seen` records whether any
 * lookup has found the transaction at all.
 *
 * Solana has no "not sent" here: the proof is the blockhash's
 * `lastValidBlockHeight`, which the wallet SDK does not hand back — and the SDK returns a Solana send only once it is confirmed.
 *
 * This adapter goes once Root Wallet's SDK owns a send's
 * lifecycle and its proof. Pure — tested in tests/specs/tx-finality.test.ts.
 */

export type TxFinalStatus = "confirmed" | "failed" | "not_sent";

/** What the record keeps between lookups — the facts the proof needs. */
export interface TxProof {
  /** Whether any lookup has found the transaction (mempool or chain). */
  seen: boolean;
  /** EVM: the sender and the nonce the transaction was signed with. */
  from?: string;
  nonce?: number;
  /** Bitcoin: the outpoints the transaction spends. */
  inputs?: { txid: string; vout: number }[];
  /** EVM: when a lookup first saw the nonce taken with the hash gone. One such
   *  lookup is not proof — a receipt can lag the nonce by a block on another
   *  node — so a second one at least NONCE_TAKEN_CONFIRM_MS later (over two Ethereum blocks) is needed. */
  nonceTakenAt?: number;
}

/** How far apart the two "nonce taken, hash gone" lookups must be. */
export const NONCE_TAKEN_CONFIRM_MS = 30_000;

/** One lookup's answer, per chain. `null` fields: the chain does not know it. */
export type TxObservation =
  | {
      kind: "evm";
      /** The receipt's outcome, or null when there is no receipt. */
      receipt: "success" | "reverted" | null;
      /** The transaction as the node knows it, or null when it does not;
       *  `mined` when the node places it in a block. */
      tx: { from: string; nonce: number; mined: boolean } | null;
      /** The sender's confirmed ("latest") nonce, when it was asked for. */
      confirmedNonce: number | null;
    }
  | {
      kind: "solana";
      status: "confirmed" | "failed" | "processed" | null;
    }
  | {
      kind: "btc";
      /** null: Esplora does not know the transaction. */
      status: "confirmed" | "mempool" | null;
      inputs: { txid: string; vout: number }[] | null;
      /** An input of this transaction was spent by a different transaction. */
      inputSpentElsewhere: boolean;
    };

interface TxDecision {
  /** A final status, or null: still pending. */
  final: TxFinalStatus | null;
  proof: TxProof;
  /** Why — for the log; names the evidence. */
  reason:
    | "receipt-success"
    | "receipt-reverted"
    | "nonce-taken"
    | "nonce-taken-once"
    | "mined-receipt-pending"
    | "input-spent-elsewhere"
    | "solana-confirmed"
    | "solana-error"
    | "in-mempool"
    | "not-seen";
}

export function decideTx(proof: TxProof, obs: TxObservation, nowMs: number): TxDecision {
  switch (obs.kind) {
    case "evm": {
      if (obs.receipt === "success") {
        return {
          final: "confirmed",
          proof: { ...proof, seen: true, nonceTakenAt: undefined },
          reason: "receipt-success",
        };
      }
      if (obs.receipt === "reverted") {
        return {
          final: "failed",
          proof: { ...proof, seen: true, nonceTakenAt: undefined },
          reason: "receipt-reverted",
        };
      }
      if (obs.tx) {
        // The node knows the hash: it is in the mempool, or mined and its
        // receipt not yet served. Either way it is not gone — never "not sent".
        return {
          final: null,
          proof: {
            ...proof,
            seen: true,
            from: obs.tx.from,
            nonce: obs.tx.nonce,
            nonceTakenAt: undefined,
          },
          reason: obs.tx.mined ? "mined-receipt-pending" : "in-mempool",
        };
      }
      const nonceTaken =
        proof.nonce !== undefined &&
        obs.confirmedNonce !== null &&
        obs.confirmedNonce > proof.nonce;
      if (!nonceTaken) {
        return { final: null, proof: { ...proof, nonceTakenAt: undefined }, reason: "not-seen" };
      }
      // The hash is gone and the nonce it was signed with is spent: another
      // transaction took it. Proof only once a second lookup agrees, apart in
      // time, so a receipt lagging the nonce on another node is not misread.
      if (
        proof.nonceTakenAt !== undefined &&
        nowMs - proof.nonceTakenAt >= NONCE_TAKEN_CONFIRM_MS
      ) {
        return { final: "not_sent", proof, reason: "nonce-taken" };
      }
      return {
        final: null,
        proof: { ...proof, nonceTakenAt: proof.nonceTakenAt ?? nowMs },
        reason: "nonce-taken-once",
      };
    }
    case "solana": {
      if (obs.status === "confirmed") {
        return { final: "confirmed", proof: { ...proof, seen: true }, reason: "solana-confirmed" };
      }
      if (obs.status === "failed") {
        return { final: "failed", proof: { ...proof, seen: true }, reason: "solana-error" };
      }
      return obs.status === "processed"
        ? { final: null, proof: { ...proof, seen: true }, reason: "in-mempool" }
        : { final: null, proof, reason: "not-seen" };
    }
    case "btc": {
      if (obs.status === "confirmed") {
        return { final: "confirmed", proof: { ...proof, seen: true }, reason: "receipt-success" };
      }
      const next: TxProof = obs.inputs ? { ...proof, seen: true, inputs: obs.inputs } : proof;
      if (obs.status === null && obs.inputSpentElsewhere) {
        // Gone from the mempool, and a coin it spent now funds another
        // transaction: this one can never confirm.
        return { final: "not_sent", proof: next, reason: "input-spent-elsewhere" };
      }
      return {
        final: null,
        proof: next,
        reason: obs.status === "mempool" ? "in-mempool" : "not-seen",
      };
    }
  }
}
