/**
 * An erased account's wallet was auto-unlocked after its device was
 * removed. The login screen's auto-unlock was held back by a module-level
 * one-shot flag that the first mounted screen consumed, so the second mount (the
 * login screen mounts twice after a teardown) asked the SDK for a wallet that
 * had just been erased.
 *
 * It now decides on a fact: the active-wallet pointer (the account signed in
 * here, cleared by every sign-out) must name an account the device registry
 * still lists.
 *
 * Real AsyncStorage stub and real SeedStorage; the sign-out sweep is the real
 * `keptBySignOut` filter `clearAllCaches` applies.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { autoUnlockTarget } from "@/features/auth/services/autoUnlockTarget";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";
import { forgetDeviceRegistry } from "../helpers/deviceRegistry";

const ROOT = join(__dirname, "..", "..");
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");

const register = (rootId: string) =>
  SeedStorage.registerDeviceAccount({ rootId, userId: `u-${rootId}`, username: rootId });

/** What `clearAllCaches` does to AsyncStorage on any sign-out. */
async function signOutSweep(): Promise<void> {
  const keys = (await AsyncStorage.getAllKeys()).filter(key => !keptBySignOut(key));
  await AsyncStorage.multiRemove(keys);
}

beforeEach(async () => {
  await AsyncStorage.clear();
  forgetDeviceRegistry();
});

describe("auto-unlock needs a registered, signed-in account", () => {
  it("unlocks nothing when no account is registered", async () => {
    expect(await autoUnlockTarget()).toBeNull();
  });

  it("unlocks nothing for a pointer to a root the registry no longer lists", async () => {
    await register("r1");
    await SeedStorage.setActiveWallet("r-erased");

    // MUTATION: the registry not consulted — the pointer alone decides.
    expect(await autoUnlockTarget()).toBeNull();
  });

  it("unlocks a registered pointer", async () => {
    await register("r1");
    await SeedStorage.setActiveWallet("r1");

    expect(await autoUnlockTarget()).toBe("r1");
  });

  it("a plain logout signs out: the account stays registered for the picker, nothing unlocks", async () => {
    await register("r1");
    await register("r2");
    await SeedStorage.setActiveWallet("r1");

    await signOutSweep();

    // MUTATION: the pointer back in the kept list — the logout bounces back in.
    expect(await autoUnlockTarget()).toBeNull();
    expect((await SeedStorage.readDeviceAccountsStrict()).map(a => a.rootId).sort()).toEqual([
      "r1",
      "r2",
    ]);
  });

  it("a Forget or removal leaves a pointer to nothing, and nothing unlocks", async () => {
    await register("r1");
    await SeedStorage.setActiveWallet("r1");

    await SeedStorage.removeDeviceAccount("r1");

    expect(await autoUnlockTarget()).toBeNull();
  });

  it("an interrupted import leaves a pointer to an unregistered root: nothing unlocks, the picker follows", async () => {
    // The import sets the pointer BEFORE it registers the account (useAuthFlow
    // handleImportWallet); a kill in between leaves the pointer alone.
    await register("r1");
    await SeedStorage.setActiveWallet("r-half-imported");

    expect(await autoUnlockTarget()).toBeNull();
    expect((await SeedStorage.readDeviceAccountsStrict()).map(a => a.rootId)).toEqual(["r1"]);
  });

  it("two login screens mounting after a teardown both find nothing to unlock", async () => {
    await register("r1");
    await SeedStorage.setActiveWallet("r1");
    await signOutSweep();

    // MUTATION: a one-shot flag — the first mount consumes it, the second unlocks.
    expect(await autoUnlockTarget()).toBeNull();
    expect(await autoUnlockTarget()).toBeNull();
  });

  it("signing in again sets the pointer, and the account unlocks", async () => {
    await register("r1");
    await SeedStorage.setActiveWallet("r1");
    await signOutSweep();

    await SeedStorage.setActiveWallet("r1");

    expect(await autoUnlockTarget()).toBe("r1");
  });

  it("the one-shot flag is gone from the store and the teardown", () => {
    for (const file of [
      "src/state/stores/authStore.ts",
      "src/features/settings/services/accountTeardown.ts",
      "src/features/auth/hooks/useAuthFlow.ts",
    ]) {
      expect(source(file)).not.toMatch(/SuppressAutoUnlock/);
    }
  });
});
