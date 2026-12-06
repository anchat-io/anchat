/**
 * The outbox SENDS once the account is live.
 *
 * Onboarding queues its writes (the profile the signup writes, the name, the
 * bio, the avatar) while the recovery words are not confirmed yet, and the
 * server refuses every write of such an account (`ACCOUNT_UNFINISHED`). The flusher started with the stack, sent each one at once, and the
 * device logged `outbox.failed … account_unfinished` for a call it knew would
 * be refused. Now the flusher starts in `goLive`, on the same chain as the sync
 * engine, and the rows go in their order once the words are confirmed.
 *
 * And a device found stopped (removed, displaced, lapsed, vanished) before the
 * account goes live is not restarted by it: `markDeviceRemoved` holds the
 * flusher as it holds the sync engine.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";

const root = fs.readFileSync(
  path.resolve(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
  "utf8",
);

describe("where the outbox starts", () => {
  it("in goLive, before the sync engine, and nowhere else", () => {
    const starts = root.match(/outboxFlusher\.start\(\)/g) ?? [];
    // MUTATION: putting `await outboxFlusher.start()` back in the bootstrap makes two.
    expect(starts).toHaveLength(1);
    const live = root.slice(root.indexOf("const goLive = "));
    const inLive = live.indexOf("await outboxFlusher.start();");
    expect(inLive).toBeGreaterThan(-1);
    expect(inLive).toBeLessThan(live.indexOf("await syncEngine.start();"));
  });

  it("a device stop marks the flusher as it marks the sync engine", () => {
    const begin = root.slice(root.indexOf("begin: () => {"), root.indexOf("stops: {"));
    expect(begin).toMatch(/syncEngine\.markDeviceRemoved\(\)/);
    expect(begin).toMatch(/outboxFlusher\.markDeviceRemoved\(\)/);
  });
});

describe("a stopped device's flusher", () => {
  it("does not start", async () => {
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const rehydrate = jest.fn(async () => undefined);
    const flusher = OutboxFlusher.create({
      outbox: {
        conversationsWithParkedCreation: async () => [],
        rehydrateInflightOnBoot: rehydrate,
      },
      // The delivery plane's scheduler: its stop is part of the flusher's.
      deliveries: { run: async () => undefined, stop: async () => undefined },
    } as never);
    flusher.markDeviceRemoved();
    await flusher.start();
    // MUTATION: dropping the `removed` check in start() rehydrates and wires the flusher.
    expect(rehydrate).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("outbox.start_after_device_stop_refused");
    await flusher.stop();
  });
});
