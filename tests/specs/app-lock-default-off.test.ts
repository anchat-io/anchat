/**
 * App Lock is OFF for every new account; the owner turns it on in
 * Settings → App Lock and nothing else does.
 *
 * `getAppLockSettings` used to run a one-time migration first. For an account
 * with nothing stored it read the device-global `@biometric_enabled` flag and
 * mapped "absent" to "biometric" — so a brand-new account came up locked behind
 * Face ID right after the password step of signup (`appLock.migrated_legacy_
 * biometric {"method":"biometric"}`), and wrote that choice down as if the owner
 * had made it. The migration, its marker and the legacy flag's readers are gone.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import {
  DEFAULT_APP_LOCK_SETTINGS,
  clearAppLockSettings,
  getAppLockSettings,
  updateAppLockSettings,
} from "@/features/auth/appLock/appLockSettings";

const store = (SecureStore as unknown as { __store: Map<string, string> }).__store;

beforeEach(async () => {
  store.clear();
  await AsyncStorage.clear();
});

describe("a new account starts with App Lock off", () => {
  it("an account with nothing stored reads the defaults, method off", async () => {
    const settings = await getAppLockSettings("root-new");
    expect(settings).toEqual(DEFAULT_APP_LOCK_SETTINGS);
    expect(settings.method).toBe("off");
  });

  it("the old device-global flag, set or absent, no longer decides anything", async () => {
    // Absent was the trigger of the bug ("default-on when biometric is available").
    expect((await getAppLockSettings("root-flag-absent")).method).toBe("off");
    await AsyncStorage.setItem("@biometric_enabled", "true");
    expect((await getAppLockSettings("root-flag-true")).method).toBe("off");
    await AsyncStorage.setItem("@biometric_enabled", "false");
    expect((await getAppLockSettings("root-flag-false")).method).toBe("off");
  });

  it("reading the settings of a new account writes nothing", async () => {
    await getAppLockSettings("root-new");
    expect([...store.keys()]).toEqual([]);
  });
});

describe("an account with stored settings keeps them", () => {
  it("a stored biometric choice survives a read, with its timing and destruct config", async () => {
    await updateAppLockSettings("root-chosen", {
      method: "biometric",
      requireUnlock: "5min",
      destruct: {
        onFails: { enabled: true, after: 5, action: "vanish" },
        duress: { enabled: false, action: "forgetDevice" },
      },
    });
    const settings = await getAppLockSettings("root-chosen");
    expect(settings.method).toBe("biometric");
    expect(settings.requireUnlock).toBe("5min");
    expect(settings.destruct.onFails).toEqual({ enabled: true, after: 5, action: "vanish" });
  });

  it("one account's choice does not reach another account", async () => {
    await updateAppLockSettings("root-a", { method: "pin" });
    expect((await getAppLockSettings("root-a")).method).toBe("pin");
    expect((await getAppLockSettings("root-b")).method).toBe("off");
  });

  it("clearing an account's settings returns it to off", async () => {
    await updateAppLockSettings("root-a", { method: "pin" });
    await clearAppLockSettings("root-a");
    expect((await getAppLockSettings("root-a")).method).toBe("off");
  });
});
