/**
 * A Vanish that could not be sent is kept until it can be:
 * a vanish does what it says, so with no connection it waits for
 * one rather than turning into a local wipe.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  armPendingVanish,
  disarmPendingVanish,
  readPendingVanish,
  PENDING_VANISH_KEY,
} from "@/shared/pendingVanish";

beforeEach(async () => {
  await AsyncStorage.clear();
});

it("keeps the account a vanish was asked for, and forgets it once sent", async () => {
  await armPendingVanish({ rootId: "r1", userId: "u1", armedAt: 1 });
  expect(await readPendingVanish()).toEqual({ rootId: "r1", userId: "u1", armedAt: 1 });

  await disarmPendingVanish("r1");
  expect(await readPendingVanish()).toBeNull();
});

it("does not forget another account's pending vanish", async () => {
  await armPendingVanish({ rootId: "r1", userId: "u1", armedAt: 1 });
  await disarmPendingVanish("r2");
  expect((await readPendingVanish())?.rootId).toBe("r1");
});

it("keeps a disarm from overwriting a newer arm queued behind it", async () => {
  await armPendingVanish({ rootId: "r1", userId: "u1", armedAt: 1 });
  await Promise.all([
    disarmPendingVanish("r1"),
    armPendingVanish({ rootId: "r1", userId: "u1", armedAt: 2 }),
  ]);
  expect((await readPendingVanish())?.armedAt).toBe(2);
});

it("says so when the stored entry is not one it wrote", async () => {
  await AsyncStorage.setItem(PENDING_VANISH_KEY, JSON.stringify({ rootId: 7 }));
  await expect(readPendingVanish()).rejects.toThrow(/malformed/);
});
