/**
 * When a Vanish that waited for a connection is tried again:
 * only for the account signed in now, only while connected, never
 * over another teardown.
 */
import {
  runPendingVanishIfDue,
  type PendingVanishRetryDeps,
} from "@/features/auth/appLock/pendingVanishRetry";

function harness(over: Partial<PendingVanishRetryDeps> = {}) {
  const ran: Array<[string, string]> = [];
  const deps: PendingVanishRetryDeps = {
    read: async () => ({ rootId: "r1", userId: "u1", armedAt: 1 }),
    account: () => ({ rootId: "r1", userId: "u1" }),
    connected: () => true,
    busy: () => false,
    vanish: async (rootId, userId) => void ran.push([rootId, userId]),
    ...over,
  };
  return { run: () => runPendingVanishIfDue(deps), ran };
}

it("runs the pending vanish for the signed-in account while connected", async () => {
  const h = harness();
  expect(await h.run()).toBe("ran");
  expect(h.ran).toEqual([["r1", "u1"]]);
});

it("does nothing with nothing pending", async () => {
  const h = harness({ read: async () => null });
  expect(await h.run()).toBe("none");
  expect(h.ran).toEqual([]);
});

it("never runs another account's pending vanish", async () => {
  const h = harness({ account: () => ({ rootId: "r2", userId: "u2" }) });
  expect(await h.run()).toBe("not-this-account");
  expect(h.ran).toEqual([]);
});

it("waits while offline, and while another teardown runs", async () => {
  expect(await harness({ connected: () => false }).run()).toBe("offline");
  expect(await harness({ busy: () => true }).run()).toBe("busy");
});
