/**
 * How a stack goes live, and a push wake's way to it (`liveStart.ts`): a wake
 * holds the admission and binds, nothing else; ending it releases the hold and runs the whole
 * start, answered; a full `goLive` on a wake stack ends the wake.
 */
import { makeLiveStart, type LiveStartDeps } from "@/infrastructure/liveStart";

function stack(over: Partial<LiveStartDeps> = {}) {
  const log: string[] = [];
  let closing = false;
  let failFull: Error | null = null;
  const live = makeLiveStart({
    closing: () => closing,
    holdAdmissions: () => {
      log.push("hold");
      return () => log.push("release");
    },
    bindSession: () => log.push("bind"),
    startFull: async () => {
      log.push("full");
      if (failFull) throw failFull;
    },
    ...over,
  });
  return {
    live,
    log,
    close: () => (closing = true),
    failFull: (e: Error | null) => (failFull = e),
  };
}

it("a wake holds the admission BEFORE it binds, and starts nothing else", async () => {
  const t = stack();
  await t.live.goLive("wake");
  // MUTATION: not held — the serving run and the reconciles start beside the wake's pull.
  // MUTATION: the whole start in a wake — the catch-up competes with the pull.
  expect(t.log).toEqual(["hold", "bind"]);
  expect(t.live.current()).not.toBeNull();
  await t.live.goLive("wake");
  expect(t.log).toEqual(["hold", "bind"]);
});

it("ending the wake releases the hold, then runs the whole start, answered, once", async () => {
  const t = stack();
  await t.live.goLive("wake");
  await t.live.endWakeProfile();
  expect(t.log).toEqual(["hold", "bind", "release", "full"]);
  await t.live.endWakeProfile();
  expect(t.log).toEqual(["hold", "bind", "release", "full"]);
});

it("a full goLive on a wake stack ends the wake: the hold released and the whole start run", async () => {
  const t = stack();
  await t.live.goLive("wake");
  await t.live.goLive();
  // MUTATION: the wake's run answered — no outbox, no sync, the hold never released.
  expect(t.log).toEqual(["hold", "bind", "release", "full"]);
  await t.live.goLive();
  expect(t.log.filter(l => l === "full")).toHaveLength(1);
});

it("a full start is not a wake: no hold, and ending a wake that never was runs nothing more", async () => {
  const t = stack();
  await t.live.goLive();
  await t.live.endWakeProfile();
  expect(t.log).toEqual(["full"]);
});

it("a failed whole start is forgotten, so the next asks afresh", async () => {
  const t = stack();
  t.failFull(new Error("offline"));
  await expect(t.live.goLive()).rejects.toThrow("offline");
  expect(t.live.current()).toBeNull();
  t.failFull(null);
  await t.live.goLive();
  expect(t.log).toEqual(["full", "full"]);
});

it("a closing stack goes live in no way", async () => {
  const t = stack();
  t.close();
  await expect(t.live.goLive("wake")).rejects.toThrow("shutting down");
  await expect(t.live.goLive()).rejects.toThrow("shutting down");
  expect(t.log).toEqual([]);
});
