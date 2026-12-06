/**
 * Where a send this device made stands, from what the chain says (src/features/wallet/state/txFinality.ts). "Not sent" only on the
 * chain's proof — never on elapsed time — and "not seen yet" kept apart from it.
 */
import { NONCE_TAKEN_CONFIRM_MS, decideTx, type TxProof } from "@/features/wallet/state/txFinality";

const fresh: TxProof = { seen: false };
const ME = "0x6a3561cce134e88a455e4e0789da0b20ec8dfb23";

describe("EVM", () => {
  const T = 1_000_000;
  const evm = (
    receipt: "success" | "reverted" | null,
    tx: { from: string; nonce: number; mined: boolean } | null,
    confirmedNonce: number | null,
  ) => ({ kind: "evm" as const, receipt, tx, confirmedNonce });

  it("a receipt decides it: confirmed, or failed on chain", () => {
    expect(decideTx(fresh, evm("success", null, null), T).final).toBe("confirmed");
    expect(decideTx(fresh, evm("reverted", null, null), T).final).toBe("failed");
  });

  it("learns the nonce from the node and stays pending while the node knows it", () => {
    const d = decideTx(fresh, evm(null, { from: ME, nonce: 4, mined: false }, null), T);
    expect(d.final).toBeNull();
    expect(d.proof).toEqual({ seen: true, from: ME, nonce: 4, nonceTakenAt: undefined });
    expect(d.reason).toBe("in-mempool");
  });

  it("a hash the node still knows is never 'not sent', whatever the nonce says", () => {
    // Mined, receipt not served yet; the count already past its nonce.
    // MUTATION: nonce-taken checked before the hash — a mined send read as replaced.
    const known: TxProof = { seen: true, from: ME, nonce: 4 };
    const d = decideTx(known, evm(null, { from: ME, nonce: 4, mined: true }, 5), T);
    expect(d.final).toBeNull();
    expect(d.reason).toBe("mined-receipt-pending");
  });

  it("not sent only when two lookups apart agree: hash gone, nonce taken", () => {
    const known: TxProof = { seen: true, from: ME, nonce: 4 };
    // MUTATION: one observation taken as proof — a receipt lagging the nonce on
    // another node would read as replaced.
    const first = decideTx(known, evm(null, null, 5), T);
    expect(first.final).toBeNull();
    expect(first.reason).toBe("nonce-taken-once");
    expect(first.proof.nonceTakenAt).toBe(T);
    // Too soon is not a second, independent look.
    expect(
      decideTx(first.proof, evm(null, null, 5), T + NONCE_TAKEN_CONFIRM_MS - 1).final,
    ).toBeNull();
    const second = decideTx(first.proof, evm(null, null, 5), T + NONCE_TAKEN_CONFIRM_MS);
    expect(second.final).toBe("not_sent");
    expect(second.reason).toBe("nonce-taken");
  });

  it("anything in between resets the first sighting", () => {
    const known: TxProof = { seen: true, from: ME, nonce: 4, nonceTakenAt: T };
    // MUTATION: the first sighting kept across a lookup that found the hash.
    const back = decideTx(known, evm(null, { from: ME, nonce: 4, mined: false }, 4), T + 1);
    expect(back.proof.nonceTakenAt).toBeUndefined();
    expect(
      decideTx(back.proof, evm(null, null, 5), T + 2 * NONCE_TAKEN_CONFIRM_MS).final,
    ).toBeNull();
  });

  it("never says not sent on its own nonce being next, nor without a nonce", () => {
    const known: TxProof = { seen: true, from: ME, nonce: 4, nonceTakenAt: T };
    // MUTATION: >= instead of > — the nonce still free, the tx may yet be mined.
    expect(decideTx(known, evm(null, null, 4), T + NONCE_TAKEN_CONFIRM_MS).final).toBeNull();
    // MUTATION: a nonce assumed — a hash the network never knew has no proof.
    const d = decideTx(fresh, evm(null, null, 99), T);
    expect(d.final).toBeNull();
    expect(d.reason).toBe("not-seen");
    expect(d.proof.seen).toBe(false);
  });

  it("a receipt wins over a nonce that moved on", () => {
    const known: TxProof = { seen: true, from: ME, nonce: 4, nonceTakenAt: T };
    expect(decideTx(known, evm("success", null, 5), T + NONCE_TAKEN_CONFIRM_MS).final).toBe(
      "confirmed",
    );
  });
});

describe("Bitcoin", () => {
  const inputs = [{ txid: "ab".repeat(32), vout: 1 }];

  it("confirmed, or pending in the mempool with its inputs kept", () => {
    expect(
      decideTx(fresh, { kind: "btc", status: "confirmed", inputs, inputSpentElsewhere: false }, 0)
        .final,
    ).toBe("confirmed");
    const d = decideTx(
      fresh,
      {
        kind: "btc",
        status: "mempool",
        inputs,
        inputSpentElsewhere: false,
      },
      0,
    );
    expect(d.final).toBeNull();
    expect(d.proof).toEqual({ seen: true, inputs });
  });

  it("not sent once it is gone and a coin it spent funds another transaction", () => {
    const d = decideTx(
      { seen: true, inputs },
      { kind: "btc", status: null, inputs: null, inputSpentElsewhere: true },
      0,
    );
    expect(d.final).toBe("not_sent");
    expect(d.reason).toBe("input-spent-elsewhere");
    // Its inputs stay recorded.
    expect(d.proof.inputs).toEqual(inputs);
  });

  it("gone without another spend is no proof: still pending", () => {
    // MUTATION: "gone from the mempool" read as "not sent".
    expect(
      decideTx(
        { seen: true, inputs },
        { kind: "btc", status: null, inputs: null, inputSpentElsewhere: false },
        0,
      ).final,
    ).toBeNull();
  });
});

describe("Solana", () => {
  it("confirmed, failed, or pending — never not sent without the blockhash's proof", () => {
    expect(decideTx(fresh, { kind: "solana", status: "confirmed" }, 0).final).toBe("confirmed");
    expect(decideTx(fresh, { kind: "solana", status: "failed" }, 0).final).toBe("failed");
    expect(decideTx(fresh, { kind: "solana", status: "processed" }, 0).proof.seen).toBe(true);
    const d = decideTx(fresh, { kind: "solana", status: null }, 0);
    // MUTATION: an unknown signature read as expired — the SDK gives no
    // lastValidBlockHeight to prove it.
    expect(d.final).toBeNull();
    expect(d.reason).toBe("not-seen");
  });
});
