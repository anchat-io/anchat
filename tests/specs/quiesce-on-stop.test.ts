/**
 * What the infra does when this device's own roster says it can no longer act
 * (CompositionRoot `quiesceIfRemoved` → `makeQuiesceOnStop`).
 *
 * The quiesce is once per session; the end of the CONNECTION for a removed
 * device is not — it follows the fact, whenever it is read.
 */
import { makeQuiesceOnStop } from "@/infrastructure/sync/quiesceOnStop";
import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";

function harness(userId: string | null = "u1") {
  let current: ThisDeviceStop | null = null;
  const log: string[] = [];
  const run = makeQuiesceOnStop({
    userId: () => userId,
    stop: async () => current,
    endConnection: () => void log.push("connection.end"),
    quiesce: async stop => void log.push(`quiesce:${stop.kind}`),
  });
  return {
    run,
    log,
    stopIs: (s: ThisDeviceStop | null) => (current = s),
  };
}

it("quiesces once, for the first stop it reads", async () => {
  const h = harness();
  h.stopIs({ kind: "lapsed", at: "t" });

  await h.run();
  await h.run();

  expect(h.log).toEqual(["quiesce:lapsed"]);
});

it("ends the connection of a removed device, and quiesces it", async () => {
  const h = harness();
  h.stopIs({ kind: "removed", at: "t" });

  await h.run();

  expect(h.log).toEqual(["connection.end", "quiesce:removed"]);
});

it("ends the connection when a device first read as lapsed is read as removed", async () => {
  const h = harness();
  h.stopIs({ kind: "lapsed", at: "t" });
  await h.run();

  h.stopIs({ kind: "removed", at: "t2" });
  await h.run();

  // MUTATION: the latch checked before the connection is ended — a
  // device read as displaced or lapsed first keeps reconnecting after its
  // account removed it. The quiesce itself is not run again.
  expect(h.log).toEqual(["quiesce:lapsed", "connection.end"]);
});

it.each(["lapsed", "displaced", "vanished"] as const)(
  "does not end the connection for a %s device",
  async kind => {
    const h = harness();
    h.stopIs({ kind, at: "t" });

    await h.run();

    expect(h.log).toEqual([`quiesce:${kind}`]);
  },
);

it("does nothing without a stop, or without an account", async () => {
  const none = harness();
  await none.run();
  const signedOut = harness(null);
  signedOut.stopIs({ kind: "removed", at: "t" });
  await signedOut.run();

  expect(none.log).toEqual([]);
  expect(signedOut.log).toEqual([]);
});
