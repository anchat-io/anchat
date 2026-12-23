/**
 * The drain before the app is suspended (`OutboxFlusher.drainDue`) counts this account's own
 * copies that outlived their settled rows (`deliveries.ownCopiesGoing`): a message is SYNCED at
 * its recipient's copies, and leaving the app right after a send must not give the background
 * time back before its own copies went — the same drain covered them while they held their row.
 * A copy waiting for a door (or a backoff, or the connection) is not going, and holds nothing.
 *
 * The REAL flusher over the scripted outbox (nothing due of its own).
 *
 * MUTATION caught: the own copies not asked — drained at once with one on its way.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeDeps, makeOutbox } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function flusherWith(ownCopiesGoing: () => Promise<boolean>) {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  const withOwn = { ...deps, deliveries: { ...deps.deliveries, ownCopiesGoing } };
  const flusher = OutboxFlusher.create(withOwn as never, { kickDebounceMs: 1 });
  await flusher.start();
  return flusher;
}

describe("the drain before the app sleeps and this account's own copies", () => {
  it("is not drained while an own copy is due or in flight, and is once it landed", async () => {
    let landed = false;
    const flusher = await flusherWith(async () => !landed);
    const drained = flusher.drainDue(2_000);
    await sleep(250);
    let settled = false;
    void drained.then(() => (settled = true));
    await sleep(0);
    // MUTATION (own copies not asked): drained at once, the copy still on its way.
    expect(settled).toBe(false);
    landed = true;
    const result = await drained;
    expect(result.drained).toBe(true);
    await flusher.stop();
  });

  it("a copy waiting for a door holds nothing: drained at once", async () => {
    const flusher = await flusherWith(async () => false);
    try {
      const started = Date.now();
      const result = await flusher.drainDue(800);
      // MUTATION (a waiting copy counted): held to the window's end, every time the app leaves.
      expect(result.drained).toBe(true);
      expect(Date.now() - started).toBeLessThan(400);
    } finally {
      await flusher.stop();
    }
  });
});
