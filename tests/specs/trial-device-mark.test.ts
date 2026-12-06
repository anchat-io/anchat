/**
 * The mark of this phone the welcome trial is limited by (one trial
 * per device): what it is on each platform, what ends it, what must never end
 * it, and what leaves the phone.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// The iOS value's randomness is the app's one source (the crypto core's, through
// aesGcm.randomBytes) and is scripted below.
const mockRandom = jest.fn();
jest.mock("@/data/crypto/utils/aesGcm", () => ({ randomBytes: (n: number) => mockRandom(n) }));

import * as SecureStore from "expo-secure-store";
import {
  TRIAL_DEVICE_KEYCHAIN_NAME,
  TRIAL_DEVICE_KEYCHAIN_OPTS,
  TrialDeviceMarkError,
  markOf,
  readTrialDeviceMark,
  trialDeviceMark,
  type TrialDeviceMarkDeps,
} from "@/infrastructure/auth/trialDeviceMark";
import {
  dismissWelcome,
  readPendingWelcome,
  tellDeviceUsedOnce,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import { forgetDeviceKey } from "@/infrastructure/auth/deviceSessionKey";
import { ERROR_CODES, formatUserError, trialDeviceUsed } from "@/shared/errorMessages";
import { ENV } from "@/config/env";

const store = (SecureStore as unknown as { __store: Map<string, string> }).__store;

function parts(over: Partial<TrialDeviceMarkDeps> = {}) {
  const keychain = { value: null as string | null };
  const deps: TrialDeviceMarkDeps = {
    platform: "android",
    namespace: "example-ns",
    androidId: () => "9774d56d682e549c",
    readKeychain: async () => keychain.value,
    writeKeychain: async v => {
      keychain.value = v;
    },
    random: async n => new Uint8Array(n).fill(7),
    ...over,
  };
  return { deps, keychain };
}

beforeEach(() => {
  store.clear();
  mockRandom.mockReset();
});

describe("Android: the platform's own device id", () => {
  it("is 64 lowercase hex, the same on every ask, and not the id", async () => {
    const { deps } = parts();
    const a = await readTrialDeviceMark(deps);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await readTrialDeviceMark(deps)).toBe(a);
    // MUTATION: the raw id sent — it leaves the phone and links to every other app that reads it.
    expect(a).not.toContain("9774d56d682e549c");
  });

  it("differs by phone and by namespace, and never by account", async () => {
    const one = await readTrialDeviceMark(parts().deps);
    const another = await readTrialDeviceMark(parts({ androidId: () => "0123456789abcdef" }).deps);
    const elsewhere = await readTrialDeviceMark(parts({ namespace: "anchat-prod" }).deps);
    // MUTATION: no id in the hash — one mark for every phone.
    expect(another).not.toBe(one);
    // MUTATION: no namespace in the hash — two namespaces' marks link to each other.
    expect(elsewhere).not.toBe(one);
  });

  it("a platform that gives no id makes no mark", async () => {
    // MUTATION: "" hashed — every such phone shares one mark and the second is refused for the first.
    await expect(readTrialDeviceMark(parts({ androidId: () => "" }).deps)).rejects.toBeInstanceOf(
      TrialDeviceMarkError,
    );
    await expect(readTrialDeviceMark(parts({ androidId: () => null }).deps)).rejects.toThrow(
      /no device id/,
    );
  });

  it("a platform that is neither is an error, not a mark", async () => {
    await expect(readTrialDeviceMark(parts({ platform: "web" }).deps)).rejects.toThrow(/web/);
  });
});

describe("iOS: a value kept in the Keychain", () => {
  it("is made once, then read: the same mark on every ask", async () => {
    const { deps, keychain } = parts({ platform: "ios" });
    const a = await readTrialDeviceMark(deps);
    expect(keychain.value).toBe("07".repeat(32));
    // MUTATION: a new value on every ask — each claim is a new phone.
    expect(await readTrialDeviceMark(deps)).toBe(a);
    expect(a).not.toContain("0707");
    expect(a).toBe(markOf("example-ns", "ios_keychain", "07".repeat(32)));
  });

  it("a value that is there and damaged is an error, and is not replaced", async () => {
    const { deps, keychain } = parts({ platform: "ios" });
    keychain.value = "not a value";
    // MUTATION: replaced — a phone becomes a new one by damaging a Keychain item.
    await expect(readTrialDeviceMark(deps)).rejects.toThrow(/damaged/);
    expect(keychain.value).toBe("not a value");
  });

  it("an iOS mark and an Android mark of one text are not the same", () => {
    // MUTATION: no platform in the hash.
    expect(markOf("n", "ios_keychain", "x")).not.toBe(markOf("n", "android_id", "x"));
  });
});

describe("the real parts (Platform.OS is ios in this suite)", () => {
  it("keeps the value on this phone only, named by no account", () => {
    // MUTATION: a shared-with-backup item — a restored backup gives a new phone the old one's mark.
    expect(TRIAL_DEVICE_KEYCHAIN_OPTS.keychainAccessible).toBe(
      SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    );
    expect(TRIAL_DEVICE_KEYCHAIN_NAME).not.toMatch(/0x|[0-9a-f]{40}/);
  });

  it("two asks racing a first claim make ONE value", async () => {
    let n = 0;
    mockRandom.mockImplementation(async (len: number) => new Uint8Array(len).fill(++n));
    const [a, b] = await Promise.all([trialDeviceMark(), trialDeviceMark()]);
    // MUTATION: no single flight — two Keychain values, and the phone has been two.
    expect(a).toBe(b);
    expect(mockRandom).toHaveBeenCalledTimes(1);
    expect(store.get(TRIAL_DEVICE_KEYCHAIN_NAME)).toBe("01".repeat(32));
    expect(a).toBe(markOf(ENV.NAMESPACE, "ios_keychain", "01".repeat(32)));
  });

  it("outlives the account: forgetting an account's keys does not touch it", async () => {
    mockRandom.mockImplementation(async (len: number) => new Uint8Array(len).fill(9));
    const before = await trialDeviceMark();
    await forgetDeviceKey("SoLaNaAddReSs");
    // MUTATION: the value deleted with the account's keys — sign out, forget or
    // vanish, sign up again: a new phone, a new trial.
    expect(store.get(TRIAL_DEVICE_KEYCHAIN_NAME)).toBe("09".repeat(32));
    expect(await trialDeviceMark()).toBe(before);
  });
});

describe("what the user is told", () => {
  const memory = () => {
    const items = new Map<string, string>();
    return {
      items,
      storage: {
        getItem: async (k: string) => items.get(k) ?? null,
        setItem: async (k: string, v: string) => void items.set(k, v),
        removeItem: async (k: string) => void items.delete(k),
      },
    };
  };

  it("once per account on this install, whatever the server answers every session", async () => {
    const { storage } = memory();
    // Queued, not shown: the sheet is the chat list's.
    expect(await tellDeviceUsedOnce("u1", { storage })).toBe(true);
    await dismissWelcome("u1", { kind: "device_used" }, storage);
    // MUTATION: no memory — the notice on every launch of an account that will never get a trial here.
    expect(await tellDeviceUsedOnce("u1", { storage })).toBe(false);
    expect(await readPendingWelcome("u1", storage)).toBeNull();
    // MUTATION: one memory for every account — the second account on this phone is never told.
    expect(await tellDeviceUsedOnce("u2", { storage })).toBe(true);
    expect(await readPendingWelcome("u2", storage)).toEqual({ kind: "device_used" });
  });

  it("is not told until the sheet is dismissed: a notice nobody saw is asked again", async () => {
    const { storage } = memory();
    await tellDeviceUsedOnce("u1", { storage });
    // MUTATION: the mark written when queued — a notice the app was killed over is never shown.
    expect(await tellDeviceUsedOnce("u1", { storage })).toBe(true);
    expect(await readPendingWelcome("u1", storage)).toEqual({ kind: "device_used" });
  });

  it("a storage that fails is an error, never a quiet skip", async () => {
    const { storage } = memory();
    const failing = {
      ...storage,
      setItem: async () => {
        throw new Error("disk full");
      },
    };
    await expect(tellDeviceUsedOnce("u1", { storage: failing })).rejects.toThrow("disk full");
    expect(await readPendingWelcome("u1", storage)).toBeNull();
  });

  it("is plain, coded, and registered for support", () => {
    expect(ERROR_CODES[trialDeviceUsed.code]).toBeDefined();
    const shown = formatUserError(trialDeviceUsed);
    expect(shown).toContain("(PREM-001)");
    // MUTATION: the server's words or an op name on screen.
    expect(shown).not.toMatch(/TRIAL_|rpc|subscription\.|device_mark|attest/i);
  });
});
