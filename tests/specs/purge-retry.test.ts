/**
 * Making a device wipe durable.
 *
 * These are the ticket's acceptance criteria, and they are the ones the device
 * could NOT verify: every purge on the device succeeded, so the ledger never
 * held an entry and the interesting paths never ran. The wipe is injected here,
 * so a failure is producible on demand — which a locked Keychain is not.
 */
import {
  __resetPurgeLedgerChainForTests,
  armPendingPurge,
  cancelPendingPurge,
  listPendingPurges,
} from "@/shared/purgeLedger";
import { retryPending, runDurablePurge } from "@/features/settings/services/purgeRetry";
import AsyncStorage from "@react-native-async-storage/async-storage";

const A = "rootid-aaaa";
const B = "rootid-bbbb";

beforeEach(async () => {
  __resetPurgeLedgerChainForTests();
  await AsyncStorage.clear();
});

describe("runDurablePurge", () => {
  it("leaves nothing behind when the wipe succeeds", async () => {
    await runDurablePurge(A, 1000, async () => {});
    expect(await listPendingPurges()).toEqual([]);
  });

  it("KEEPS the entry when a step fails, so a later launch finishes it", async () => {
    // The whole feature. A Keychain refusing a delete on a locked device used
    // to make the residue permanent — silently, by design.
    await runDurablePurge(A, 1000, async () => {
      throw new Error("errSecInteractionNotAllowed");
    });
    expect(await listPendingPurges()).toEqual([A]);
  });

  it("does not throw when the wipe fails", async () => {
    // Callers are mid-teardown. An aborted wipe strands more than a partial one.
    await expect(
      runDurablePurge(A, 1000, async () => {
        throw new Error("boom");
      }),
    ).resolves.toBeUndefined();
  });

  it("arms BEFORE the wipe, so a process killed mid-wipe is still retried", async () => {
    // Arming on failure would lose exactly the case that leaves the most
    // behind: a crash produces no failure to observe.
    let armedDuringPurge: string[] = [];
    await runDurablePurge(A, 1000, async () => {
      armedDuringPurge = await listPendingPurges();
    });
    expect(armedDuringPurge).toEqual([A]);
  });
});

describe("retryPending", () => {
  it("does nothing when the ledger is empty", async () => {
    const purge = jest.fn(async () => {});
    await retryPending(purge);
    expect(purge).not.toHaveBeenCalled();
  });

  it("finishes an interrupted wipe and clears the entry", async () => {
    await runDurablePurge(A, 1000, async () => {
      throw new Error("locked");
    });
    expect(await listPendingPurges()).toEqual([A]);

    const purge = jest.fn(async () => {});
    await retryPending(purge);

    expect(purge).toHaveBeenCalledWith(A);
    expect(await listPendingPurges()).toEqual([]);
  });

  it("keeps the entry when the retry fails too", async () => {
    // A device that stays locked can legitimately fail this many times.
    await armPendingPurge(A, 1000);
    await retryPending(async () => {
      throw new Error("still locked");
    });
    expect(await listPendingPurges()).toEqual([A]);
  });

  it("does not start a wipe that was already cancelled", async () => {
    await armPendingPurge(A, 1000);
    await cancelPendingPurge(A); // what saveSeed does on re-import

    const purge = jest.fn(async () => {});
    await retryPending(purge);

    expect(purge).not.toHaveBeenCalled();
  });

  it("DOES NOT wipe an account re-imported AFTER the retry already listed it", async () => {
    // The trap that got the first implementation reverted, in the shape that
    // actually bites. rootId is deterministic from the seed, so Forget → failed
    // step → re-import hands the retry a rootId whose seed is live again — and
    // the re-import can land after the retry has taken its snapshot of pending
    // accounts. Only the per-account re-check under the ledger lock catches it.
    //
    // Staged from OUTSIDE the purge, which is where a real import comes from:
    // `runIfStillPending` holds the ledger lock for the whole wipe, so a cancel
    // issued from inside it would wait on the wipe that is waiting on it.
    // Two independent call stacks, as on a device.
    await armPendingPurge(A, 1000);
    await armPendingPurge(B, 2000);

    const wiped: string[] = [];
    let aInFlight: () => void = () => {};
    let letAFinish: () => void = () => {};
    const aStarted = new Promise<void>(r => {
      aInFlight = r;
    });
    const aBlocked = new Promise<void>(r => {
      letAFinish = r;
    });

    const running = retryPending(async rootId => {
      wiped.push(rootId);
      if (rootId === A) {
        aInFlight();
        await aBlocked;
      }
    });

    await aStarted; // A's wipe is in flight and the ledger lock is held
    const cancelling = cancelPendingPurge(B); // the re-import, queued behind it
    letAFinish();
    await Promise.all([running, cancelling]);

    // B was in the snapshot, and must NOT have been wiped.
    expect(wiped).toEqual([A]);
    expect(await listPendingPurges()).toEqual([]);
  });

  it("carries on to the next account when one fails", async () => {
    await armPendingPurge(A, 1000);
    await armPendingPurge(B, 2000);

    const attempted: string[] = [];
    await retryPending(async rootId => {
      attempted.push(rootId);
      if (rootId === A) throw new Error("locked");
    });

    // Both attempted; only the one that succeeded is cleared.
    expect(attempted).toEqual([A, B]);
    expect(await listPendingPurges()).toEqual([A]);
  });

  it("survives a ledger read that throws", async () => {
    const spy = jest.spyOn(AsyncStorage, "getItem").mockRejectedValue(new Error("nope"));
    const purge = jest.fn(async () => {});
    await expect(retryPending(purge)).resolves.toBeUndefined();
    expect(purge).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
