/**
 * The pending-purge ledger.
 *
 * This is a feature whose entire value lives on a failure path, so the failure
 * path is what is covered. Two of these assertions trace to faults found in
 * an implementation that was BUILT AND REVERTED before it shipped:
 *
 *   - concurrent arm/disarm silently losing an entry, which would leave the
 *     residue on the device forever — the exact bug the ledger exists to remove
 *   - a re-imported account being wiped by the retry, because rootId is
 *     deterministic from the seed, so "Logout & Forget" then re-import gives the
 *     retry a rootId whose seed is live again
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  PENDING_PURGE_KEY,
  __resetPurgeLedgerChainForTests,
  armPendingPurge,
  cancelPendingPurge,
  disarmPendingPurge,
  listPendingPurges,
  runIfStillPending,
} from "@/shared/purgeLedger";

const A = "rootid-aaaa";
const B = "rootid-bbbb";

beforeEach(async () => {
  __resetPurgeLedgerChainForTests();
  await AsyncStorage.clear();
});

describe("arming and disarming", () => {
  it("remembers an unfinished wipe", async () => {
    await armPendingPurge(A, 1000);
    expect(await listPendingPurges()).toEqual([A]);
  });

  it("forgets it once the wipe completes", async () => {
    await armPendingPurge(A, 1000);
    await disarmPendingPurge(A);
    expect(await listPendingPurges()).toEqual([]);
  });

  it("removes the key entirely when nothing is pending", async () => {
    // An empty object left behind is a stored record that a destruction was
    // attempted — the thing the privacy note asks to keep short-lived.
    await armPendingPurge(A, 1000);
    await disarmPendingPurge(A);
    expect(await AsyncStorage.getItem(PENDING_PURGE_KEY)).toBeNull();
  });

  it("keeps the ORIGINAL timestamp when re-armed", async () => {
    // A second failed attempt must not make an old entry look fresh.
    await armPendingPurge(A, 1000);
    await armPendingPurge(A, 9999);
    await armPendingPurge(B, 5000);
    // Oldest first.
    expect(await listPendingPurges()).toEqual([A, B]);
  });

  it("tracks accounts independently", async () => {
    await armPendingPurge(A, 1000);
    await armPendingPurge(B, 2000);
    await disarmPendingPurge(A);
    expect(await listPendingPurges()).toEqual([B]);
  });
});

describe("the concurrent arm/disarm race", () => {
  it("cannot lose an entry when a disarm and an arm interleave", async () => {
    // The shipped bug this prevents: a teardown arms B while a retry disarms A.
    // Both read-modify-write the same key. Unserialized, the disarm writes back
    // a snapshot taken before the arm and B vanishes — never retried, residue
    // permanent, and nothing says so.
    await armPendingPurge(A, 1000);

    await Promise.all([disarmPendingPurge(A), armPendingPurge(B, 2000)]);

    expect(await listPendingPurges()).toEqual([B]);
  });

  it("cannot lose an entry in the opposite order either", async () => {
    await armPendingPurge(A, 1000);

    await Promise.all([armPendingPurge(B, 2000), disarmPendingPurge(A)]);

    expect(await listPendingPurges()).toEqual([B]);
  });

  it("survives many interleaved writers", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `root-${i}`);
    await Promise.all(ids.map((id, i) => armPendingPurge(id, i)));
    await Promise.all(ids.filter((_, i) => i % 2 === 0).map(id => disarmPendingPurge(id)));

    expect(await listPendingPurges()).toEqual(ids.filter((_, i) => i % 2 === 1));
  });
});

describe("a re-imported account is never wiped", () => {
  it("does not run a purge whose entry was cancelled", async () => {
    await armPendingPurge(A, 1000);
    await cancelPendingPurge(A);

    const purge = jest.fn(async () => {});
    const ran = await runIfStillPending(A, purge);

    expect(ran).toBe(false);
    expect(purge).not.toHaveBeenCalled();
  });

  it("lets a cancel that arrives DURING a purge win for the next attempt", async () => {
    // The window that made the reverted version dangerous: the retry checks,
    // starts wiping, and the user re-imports mid-wipe. The cancel queues behind
    // the running purge — so the purge finishes deleting the OLD artifacts, the
    // cancel lands, and the seed the import then writes is never touched.
    await armPendingPurge(A, 1000);

    const order: string[] = [];
    let releasePurge: () => void = () => {};
    const purgeStarted = new Promise<void>(resolve => {
      releasePurge = resolve;
    });

    const running = runIfStillPending(A, async () => {
      order.push("purge:start");
      await purgeStarted;
      order.push("purge:end");
    });

    // The import arrives while the purge is mid-flight.
    const cancelling = cancelPendingPurge(A).then(() => order.push("cancel"));

    releasePurge();
    await Promise.all([running, cancelling]);

    // The cancel did NOT interleave into the purge.
    expect(order).toEqual(["purge:start", "purge:end", "cancel"]);
    expect(await listPendingPurges()).toEqual([]);
  });

  it("runs the purge when the entry is still armed", async () => {
    await armPendingPurge(A, 1000);

    const purge = jest.fn(async () => {});
    expect(await runIfStillPending(A, purge)).toBe(true);
    expect(purge).toHaveBeenCalledTimes(1);
  });
});

describe("robustness", () => {
  it("treats a corrupt ledger as empty rather than throwing forever", async () => {
    await AsyncStorage.setItem(PENDING_PURGE_KEY, "{not json");
    expect(await listPendingPurges()).toEqual([]);
    // And it recovers: the next arm rewrites it.
    await armPendingPurge(A, 1000);
    expect(await listPendingPurges()).toEqual([A]);
  });

  it("ignores a ledger that is the wrong shape", async () => {
    await AsyncStorage.setItem(PENDING_PURGE_KEY, JSON.stringify(["not", "an", "object"]));
    expect(await listPendingPurges()).toEqual([]);
  });

  it("keeps serving later mutations after one rejects", async () => {
    // A single failed write must not deadlock the chain every later caller
    // queues on.
    const spy = jest.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("boom"));
    await expect(armPendingPurge(A, 1000)).rejects.toThrow("boom");
    spy.mockRestore();

    await armPendingPurge(B, 2000);
    expect(await listPendingPurges()).toEqual([B]);
  });
});
