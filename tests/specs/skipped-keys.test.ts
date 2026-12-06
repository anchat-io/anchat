/**
 * The skipped-key buffer.
 *
 * Two properties are load-bearing here and both are adversarial:
 *
 * 1. A header claiming an enormous counter must cost ZERO derivations, a
 *    CVE-class flag, so the over-cap vector is a test, not a
 *    comment.
 * 2. A retained key is single-use. A replayed ciphertext at the same number
 *    must not decrypt a second time — which here means the key is gone, not
 *    flagged.
 *
 * The rest is the bounding: by age, by count per chain, and by how many chains
 * are kept at all, because every retained key is an unused key on a device and
 * that is the one hole in forward secrecy.
 */
import { sha256 } from "@noble/hashes/sha256";

import { stepChain } from "@/data/crypto/v2/ratchetChain";
import {
  MAX_SKIP_JUMP,
  MAX_SKIP_CHAINS,
  MAX_SKIP_STORED,
  SKIP_TTL_MS,
  planSkip,
  prune,
  skipAhead,
  takeSkipped,
  type SkippedKey,
} from "@/data/crypto/v2/skippedKeys";
import { toHex } from "@/data/crypto/utils/encoding";

const CHAIN = sha256(new Uint8Array([9, 9, 9]));
const NOW = 1_700_000_000_000;

describe("planning a skip (the pre-check)", () => {
  it("allows a gap inside the jump bound", () => {
    expect(planSkip(4, 9)).toEqual({ ok: true, count: 5 });
    expect(planSkip(0, MAX_SKIP_JUMP)).toEqual({ ok: true, count: MAX_SKIP_JUMP });
  });

  it("refuses a header claiming an enormous counter, before deriving anything", () => {
    expect(planSkip(0, 2 ** 32)).toEqual({
      ok: false,
      reason: "jump-too-large",
      claimed: 2 ** 32,
    });
    expect(planSkip(0, MAX_SKIP_JUMP + 1)).toMatchObject({ reason: "jump-too-large" });
  });

  it("refuses a counter that went backwards", () => {
    expect(planSkip(9, 4)).toMatchObject({ reason: "not-ahead" });
    expect(planSkip(0, -1)).toMatchObject({ reason: "not-ahead" });
  });

  it("costs nothing when it refuses", () => {
    // skipAhead throws rather than deriving, so an unchecked caller cannot
    // turn a huge counter into work.
    expect(() =>
      skipAhead([], {
        chainId: "c1",
        chainKey: CHAIN,
        currentNumber: 0,
        claimedNumber: 2 ** 32,
        nowMs: NOW,
      }),
    ).toThrow(/jump-too-large/);
  });
});

describe("skipping and retaining", () => {
  it("keeps the passed keys and lands on the arriving message", () => {
    const result = skipAhead([], {
      chainId: "c1",
      chainKey: CHAIN,
      currentNumber: 0,
      claimedNumber: 3,
      nowMs: NOW,
    });

    expect(result.store).toHaveLength(3);
    expect(result.store.map(k => k.messageNumber)).toEqual([0, 1, 2]);

    // The arriving message's key is the fourth step of the chain.
    let manual = CHAIN;
    for (let i = 0; i < 3; i++) manual = stepChain(manual).nextChainKey;
    expect(toHex(result.messageKey)).toBe(toHex(stepChain(manual).messageKey));
  });

  it("gives each retained key exactly once", () => {
    const { store } = skipAhead([], {
      chainId: "c1",
      chainKey: CHAIN,
      currentNumber: 0,
      claimedNumber: 3,
      nowMs: NOW,
    });

    const first = takeSkipped(store, "c1", 1);
    expect(first).not.toBeNull();
    expect(first?.store).toHaveLength(2);

    // The replay: same chain, same number, and the key is gone.
    expect(takeSkipped(first?.store as SkippedKey[], "c1", 1)).toBeNull();
  });

  it("does not hand over another chain's key", () => {
    const { store } = skipAhead([], {
      chainId: "c1",
      chainKey: CHAIN,
      currentNumber: 0,
      claimedNumber: 2,
      nowMs: NOW,
    });
    expect(takeSkipped(store, "other-chain", 0)).toBeNull();
  });
});

describe("bounding the buffer", () => {
  function keys(chainId: string, count: number, storedAtMs = NOW): SkippedKey[] {
    return Array.from({ length: count }, (_, i) => ({
      chainId,
      messageNumber: i,
      messageKey: new Uint8Array(32).fill(i % 256),
      storedAtMs,
    }));
  }

  it("evicts by age, which a count alone never would", () => {
    const store = [...keys("quiet", 2, NOW - SKIP_TTL_MS - 1), ...keys("busy", 2, NOW - 1000)];
    const pruned = prune(store, NOW);
    expect(pruned.every(k => k.chainId === "busy")).toBe(true);
  });

  it("keeps the newest per chain when the count is exceeded", () => {
    const pruned = prune(keys("c1", MAX_SKIP_STORED + 10), NOW);
    expect(pruned).toHaveLength(MAX_SKIP_STORED);
    // Oldest go first: the surviving numbers are the tail.
    expect(pruned[0].messageNumber).toBe(10);
  });

  it("keeps only the most recently active chains", () => {
    const store: SkippedKey[] = [];
    for (let c = 0; c < MAX_SKIP_CHAINS + 3; c++) {
      store.push(...keys(`chain-${c}`, 2, NOW - (MAX_SKIP_CHAINS + 3 - c) * 1000));
    }
    const pruned = prune(store, NOW);
    const chains = new Set(pruned.map(k => k.chainId));
    expect(chains.size).toBe(MAX_SKIP_CHAINS);
    // The oldest chains are the ones dropped.
    expect(chains.has("chain-0")).toBe(false);
    expect(chains.has(`chain-${MAX_SKIP_CHAINS + 2}`)).toBe(true);
  });

  it("on a tie of time, evicts the chain stored first and keeps the newest", () => {
    // Six chains whose keys were all stored in one millisecond (a caller passing one
    // clock for a batch): the store's order is the order they came.
    const store: SkippedKey[] = [];
    for (let c = 0; c <= MAX_SKIP_CHAINS; c++) store.push(...keys(`chain-${c}`, 1, NOW - 5));
    const chains = new Set(prune(store, NOW).map(k => k.chainId));
    // MUTATION: the tie left to a stable sort — the newest chain, the current one, is cut.
    expect(chains.has("chain-0")).toBe(false);
    expect(chains.has(`chain-${MAX_SKIP_CHAINS}`)).toBe(true);
    expect(chains.size).toBe(MAX_SKIP_CHAINS);
  });

  it("prunes as part of skipping, so the buffer cannot grow unbounded", () => {
    const stale = keys("old-chain", 3, NOW - SKIP_TTL_MS - 1);
    const result = skipAhead(stale, {
      chainId: "c1",
      chainKey: CHAIN,
      currentNumber: 0,
      claimedNumber: 2,
      nowMs: NOW,
    });
    expect(result.store.every(k => k.chainId === "c1")).toBe(true);
  });
});
