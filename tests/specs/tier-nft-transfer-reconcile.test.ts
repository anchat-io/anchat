/**
 * A Solana NFT sent from inside the app asks the server to reconcile
 * the sender's tier the moment the chain confirms the send. The
 * app does not know which collections grant a tier (the server's secret), so
 * every confirmed Solana NFT send asks; the server answers from the chain.
 *
 * Until then the server was asked at boot only, so the profile and the chat list's banner kept the old tier after the
 * very step the ticket describes. The ask is tied to that one event, with no
 * polling, and it is the ordinary `nft.reconcile` outbox op, so it is durable.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reconcileNftTier } from "@/core/use-cases/settings";
import {
  isSolanaNftTransfer,
  reconcileAfterNftTransfer,
} from "@/features/wallet/state/tierNftTransfer";

const tierNft = (over: Record<string, unknown> = {}) =>
  ({
    kind: "send-nft",
    chain: "solana",
    ...over,
  }) as never;

function counting() {
  let calls = 0;
  return {
    deps: {
      reconcile: async () => {
        calls++;
      },
    },
    calls: () => calls,
  };
}

describe("which transfers ask for a reconcile", () => {
  it("a confirmed send of any Solana NFT enqueues ONE reconcile (the app knows no tier collection)", async () => {
    const run = counting();
    // MUTATION: the reconcile never asked for — the ticket's own steps fail.
    await expect(reconcileAfterNftTransfer(tierNft(), "confirmed", run.deps)).resolves.toBe(true);
    expect(run.calls()).toBe(1);
  });

  it("a send that failed on chain, or was never sent, enqueues none", async () => {
    for (const final of ["failed", "not_sent"] as const) {
      const run = counting();
      // MUTATION: the final status not looked at — a send that did not move the
      // NFT asks the server about a tier that has not changed.
      await expect(reconcileAfterNftTransfer(tierNft(), final, run.deps)).resolves.toBe(false);
      expect(run.calls()).toBe(0);
    }
  });

  it("a send that is not a Solana NFT enqueues none", async () => {
    const cases = [
      tierNft({ kind: "send" }),
      // The tier collections are Solana's and the server reads the sign-in wallet alone.
      tierNft({ chain: 1 }),
    ];
    for (const record of cases) {
      const run = counting();
      await expect(reconcileAfterNftTransfer(record, "confirmed", run.deps)).resolves.toBe(false);
      expect(run.calls()).toBe(0);
      expect(isSolanaNftTransfer(record)).toBe(false);
    }
  });

  it("when the ask cannot be made, the failure reaches the caller", async () => {
    // The watcher leaves the record pending on a rejection, so it is asked again.
    await expect(
      reconcileAfterNftTransfer(tierNft(), "confirmed", {
        reconcile: async () => {
          throw new Error("infra not initialized");
        },
      }),
    ).rejects.toThrow("infra not initialized");
  });
});

describe("the ask is the ordinary nft.reconcile op, cause own-send", () => {
  function fakeUseCaseDeps() {
    const enqueued: Array<{ op: string; payload: Record<string, unknown> }> = [];
    return {
      enqueued,
      deps: {
        db: {
          runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
        },
        outbox: {
          ownerUserId: () => "user-1",
          newestUnsettledOfOp: async () => null,
          discard: async () => {},
          enqueue: async (_tx: unknown, row: { op: string; payload: Record<string, unknown> }) => {
            enqueued.push(row);
            return { outbox_id: "o-1" };
          },
        },
      } as never,
    };
  }

  it("a confirmed Solana NFT transfer puts exactly one nft.reconcile in the outbox, named own-send", async () => {
    const usecase = fakeUseCaseDeps();
    const asked = await reconcileAfterNftTransfer(tierNft(), "confirmed", {
      reconcile: async () => {
        await reconcileNftTier({ userId: "user-1", cause: "own-send" }, usecase.deps);
      },
    });
    expect(asked).toBe(true);
    expect(usecase.enqueued).toHaveLength(1);
    expect(usecase.enqueued[0].op).toBe("nft.reconcile");
    expect(usecase.enqueued[0].payload.user_id).toBe("user-1");
    expect(usecase.enqueued[0].payload.cause).toBe("own-send");
  });

  it("a failed transfer enqueues no outbox row", async () => {
    const usecase = fakeUseCaseDeps();
    await reconcileAfterNftTransfer(tierNft(), "failed", {
      reconcile: async () => {
        await reconcileNftTier({ userId: "user-1", cause: "own-send" }, usecase.deps);
      },
    });
    expect(usecase.enqueued).toHaveLength(0);
  });
});

describe("the wiring, read from the source", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "..", "..", "src", rel), "utf8");

  it("the watcher asks BEFORE it marks the record final, naming its cause", () => {
    const src = read("features/wallet/components/PendingTxWatcher.tsx");
    const ask = src.indexOf("reconcileAfterNftTransfer(r, d.final");
    const mark = src.indexOf("pendingTxStore.update(r.id, d.final");
    expect(ask).toBeGreaterThan(-1);
    // A final record is never looked at again: asked after, a failed ask is lost.
    expect(ask).toBeLessThan(mark);
    expect(src).toMatch(/reconcileNftTier\(\s*\{ userId, cause: "own-send" \}/);
  });
});
