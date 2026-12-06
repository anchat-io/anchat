/**
 * Asks the chain where one send stands, for `decideTx` (txFinality.ts).
 *
 * Read from the chain through our own proxies — rpc-evm, rpc-solana,
 * rpc-btc-http — the same paths the wallet's activity reads, and NOT through
 * the wallet SDK: its `getTransaction` reports a native send this process made
 * as pending even after the chain dropped it, and it refuses until the wallet
 * is unlocked.
 *
 * A lookup that fails throws: "the chain could not be asked" is not "the chain
 * does not know it", and only the second may move a send toward "not sent".
 */
import { btcEsplora, evmRpc, solanaRpc, type EvmChain } from "../rpc/walletRpc";
import type { TxObservation, TxProof } from "./txFinality";

type JsonRpcReply<T> = { result?: T; error?: { code?: number; message?: string } };

async function evmCall<T>(chain: EvmChain, method: string, params: unknown[]): Promise<T | null> {
  const reply = await evmRpc<JsonRpcReply<T>>(chain, { jsonrpc: "2.0", id: 1, method, params });
  if (reply.error) throw new Error(`${method}: ${reply.error.message ?? "rpc error"}`);
  return reply.result ?? null;
}

export async function observeEvm(
  chain: EvmChain,
  hash: string,
  proof: TxProof,
): Promise<TxObservation> {
  // The sender's confirmed nonce FIRST, then the receipt and the transaction:
  // a block landing between the calls then shows as a receipt, never as a
  // spent nonce with no receipt (which would read as "replaced").
  let confirmedNonce: number | null = null;
  if (proof.from !== undefined && proof.nonce !== undefined) {
    const count = await evmCall<string>(chain, "eth_getTransactionCount", [proof.from, "latest"]);
    if (count === null) throw new Error("eth_getTransactionCount: no result");
    confirmedNonce = parseInt(count, 16);
  }
  const [receipt, tx] = await Promise.all([
    evmCall<{ status?: string }>(chain, "eth_getTransactionReceipt", [hash]),
    evmCall<{ from: string; nonce: string; blockNumber?: string | null }>(
      chain,
      "eth_getTransactionByHash",
      [hash],
    ),
  ]);
  return {
    kind: "evm",
    // A receipt without a status field says nothing about the outcome.
    receipt: receipt?.status === "0x1" ? "success" : receipt?.status === "0x0" ? "reverted" : null,
    tx: tx ? { from: tx.from, nonce: parseInt(tx.nonce, 16), mined: !!tx.blockNumber } : null,
    confirmedNonce,
  };
}

export async function observeSolana(signature: string): Promise<TxObservation> {
  const reply = await solanaRpc<
    JsonRpcReply<{ value: Array<{ err: unknown; confirmationStatus?: string } | null> }>
  >({
    jsonrpc: "2.0",
    id: 1,
    method: "getSignatureStatuses",
    params: [[signature], { searchTransactionHistory: true }],
  });
  if (reply.error) throw new Error(`getSignatureStatuses: ${reply.error.message ?? "rpc error"}`);
  const s = reply.result?.value?.[0] ?? null;
  if (!s) return { kind: "solana", status: null };
  if (s.err) return { kind: "solana", status: "failed" };
  const confirmed = s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized";
  return { kind: "solana", status: confirmed ? "confirmed" : "processed" };
}

type EsploraTx = {
  status?: { confirmed?: boolean };
  vin?: Array<{ txid: string; vout: number }>;
};

async function esploraJson<T>(path: string): Promise<T | null> {
  const res = await btcEsplora(path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`esplora ${res.status}`);
  return (await res.json()) as T;
}

export async function observeBtc(txid: string, proof: TxProof): Promise<TxObservation> {
  const tx = await esploraJson<EsploraTx>(`/tx/${txid}`);
  const inputs = tx?.vin ? tx.vin.map(v => ({ txid: v.txid, vout: v.vout })) : null;
  if (tx) {
    return {
      kind: "btc",
      status: tx.status?.confirmed ? "confirmed" : "mempool",
      inputs,
      inputSpentElsewhere: false,
    };
  }
  // Esplora no longer knows it. If a coin it spent now funds another
  // transaction, it can never confirm; otherwise there is no proof either way.
  let inputSpentElsewhere = false;
  for (const input of proof.inputs ?? []) {
    const outspends = await esploraJson<Array<{ spent: boolean; txid?: string }>>(
      `/tx/${input.txid}/outspends`,
    );
    const spend = outspends?.[input.vout];
    if (spend?.spent && spend.txid && spend.txid !== txid) {
      inputSpentElsewhere = true;
      break;
    }
  }
  return { kind: "btc", status: null, inputs: null, inputSpentElsewhere };
}
