/**
 * How the teardown stops the writers ahead of the wipe.
 *
 * `stopWriters` is the one place a logout and both erase paths stop the rpc, the
 * outbox flusher and the sync engine. These specs hold what its comment says:
 * the rpc stop is begun first (it rejects every pending request at once, which
 * is what lets the other two drain in milliseconds), and every stop is begun
 * before any is waited for.
 */
import { QUIESCE_BUDGET_MS } from "@/infrastructure/infraLifetime";
import { stopWriters } from "@/features/settings/services/quiesceBackground";

function writers(started: string[], over: { flusher?: () => Promise<void> } = {}) {
  return {
    rpc: { stop: async () => void started.push("rpc") },
    outboxFlusher: { stop: over.flusher ?? (async () => void started.push("outbox flusher")) },
    syncEngine: { stop: async () => void started.push("sync engine") },
  };
}

afterEach(() => {
  jest.useRealTimers();
});

describe("stopWriters", () => {
  it("begins the rpc stop first, then the flusher's, then the engine's", async () => {
    const started: string[] = [];

    await stopWriters(writers(started));

    // MUTATION: the pieces reordered — the flusher drains behind 30 s of
    // requests that the rpc stop would have rejected at once.
    expect(started).toEqual(["rpc", "outbox flusher", "sync engine"]);
  });

  it("begins every stop before any is waited for", async () => {
    const started: string[] = [];
    const stuck = writers(started, {
      flusher: () => {
        started.push("outbox flusher");
        return new Promise<void>(() => undefined);
      },
    });
    jest.useFakeTimers({ doNotFake: ["nextTick"] });

    const stopping = stopWriters(stuck);
    // The engine's stop began although the flusher's has not returned.
    expect(started).toEqual(["rpc", "outbox flusher", "sync engine"]);

    await jest.advanceTimersByTimeAsync(QUIESCE_BUDGET_MS);
    await stopping;
  });
});
