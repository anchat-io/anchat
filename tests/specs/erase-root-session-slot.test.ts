/**
 * The shared erase of a root (`eraseRootFromDevice`), its session-slot step on the app's own
 * adapter: the root's rows in the phone store (`@network/sdk:acct:<rootId>:...`) are removed, not
 * written empty, and its refresh token leaves the secure store. Every other root's rows, a root
 * whose id begins with the erased one included, and the namespace-level rows stay as they were.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

import { appEraseRootDeps, eraseRootFromDevice } from "@/features/settings/services/eraseRoot";

const phone = AsyncStorage as unknown as { __store: Map<string, string> };
const secure = SecureStore as unknown as { __store: Map<string, string> };

const ERASED = "aaaa000000000001";
const OTHER = "bbbb000000000002";
// Begins with the erased root's id: a match that does not end at the `:` would take it too.
const NEIGHBOUR = `${ERASED}7`;

const slotRows = (root: string) =>
  [...phone.__store.keys()].filter(k => k.startsWith(`@network/sdk:acct:${root}:`));

/** The real session step; the lock and the durable purge are other specs' to hold. */
const deps = () => ({
  ...appEraseRootDeps(),
  clearLock: async () => undefined,
  purge: async () => undefined,
});

beforeEach(() => {
  phone.__store.clear();
  secure.__store.clear();
  for (const [root, n] of [
    [ERASED, 1],
    [OTHER, 2],
    [NEIGHBOUR, 3],
  ] as const) {
    phone.__store.set(`@network/sdk:acct:${root}:jwt`, `jwt-${n}`);
    phone.__store.set(`@network/sdk:acct:${root}:deviceId`, `device-${n}`);
    secure.__store.set(`net_sdk_${root}_refreshToken`, `refresh-${n}`);
  }
  // A row an older build kept in the slot, blank since its token moved to the secure store.
  phone.__store.set(`@network/sdk:acct:${ERASED}:refreshToken`, "");
  phone.__store.set("@network/sdk:apiKey", "namespace-key");
  phone.__store.set("@network/sdk:namespace", "anchat");
});

it("removes the erased root's rows, blank or not, and leaves every other row as it was", async () => {
  // The control: the erased root's slot is there to be removed.
  expect(slotRows(ERASED)).toHaveLength(3);
  const before = new Map(phone.__store);

  await eraseRootFromDevice(ERASED, 1, deps());

  // MUTATION: the rows written empty, not removed — their names keep the erased root's id.
  expect(slotRows(ERASED)).toEqual([]);
  expect(secure.__store.has(`net_sdk_${ERASED}_refreshToken`)).toBe(false);
  // MUTATION: a match by the bare root id — the neighbour's session goes with it.
  const kept = new Map([...before].filter(([k]) => !k.startsWith(`@network/sdk:acct:${ERASED}:`)));
  expect(new Map(phone.__store)).toEqual(kept);
  expect(slotRows(OTHER)).toHaveLength(2);
  expect(slotRows(NEIGHBOUR)).toHaveLength(2);
  expect(secure.__store.get(`net_sdk_${OTHER}_refreshToken`)).toBe("refresh-2");
  expect(secure.__store.get(`net_sdk_${NEIGHBOUR}_refreshToken`)).toBe("refresh-3");
});

it("a root with no slot left: nothing is written", async () => {
  phone.__store.clear();
  await eraseRootFromDevice(ERASED, 1, deps());
  // MUTATION: a blank written for each session key — rows made for a root that had none.
  expect([...phone.__store.keys()]).toEqual([]);
});
