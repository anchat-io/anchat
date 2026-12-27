/**
 * The root ids with material on this phone: ONE secure-store item, beside the keys it lists.
 *
 * The secure store cannot be listed, so the app keeps its own list of the roots whose seed, keys
 * or profile item it may hold. It lives in the secure store itself, next to what it lists, so a
 * phone store that is lost, reset or made again never loses it: membership survives wherever the
 * keys survive, and goes where they go.
 *
 * Only `SeedStorage` imports this module (a spec holds it): every reader of the account registry
 * goes through SeedStorage, and SeedStorage is the one writer.
 *
 *   - ADD comes first: a root is listed BEFORE the first key of it is written (`saveSeed`).
 *   - REMOVE comes last: a root is unlisted only after the erase of everything of it has finished
 *     (`purgeWalletArtifacts`).
 *
 * So a root that holds anything on this phone is always listed. A listed root that is no account
 * (an import cut short, an erase cut short: some of its keys or none) is a candidate of the
 * orphan-seed sweep, seed or no seed, which erases what is left of it and unlists it.
 *
 * The item holds a JSON list of root ids: about 19 bytes a root, far under the iPhone's ~2048
 * bytes an item (`secureStoreWrite.ts`). After the first unlock, this device only, as the seed.
 *
 * READ ONCE PER PROCESS: the first read is kept in memory and every write here updates it, so the
 * launch's many registry reads ask the secure store once. A read that fails is not kept (the next
 * read asks again). Writes run one at a time, each read back before it is kept.
 */
import * as SecureStore from "expo-secure-store";

import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";

/** The item's name: fixed, no root in it. */
export const DEVICE_ROOTS_ITEM = "anchat-device-roots-v1";

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/** The list as read: `written` is false when the item was never written. */
export interface DeviceRoots {
  roots: readonly string[];
  written: boolean;
}

let held: DeviceRoots | null = null;
let lane: Promise<unknown> = Promise.resolve();

/** The item was read and is not a list of root ids. Never a read failure: those pass unchanged. */
export class DeviceRootsUnparseableError extends Error {
  readonly code = "device_roots.unparseable" as const;
  constructor() {
    super("device_roots.unparseable: the item is not a list of root ids");
    this.name = "DeviceRootsUnparseableError";
  }
}

function parse(raw: string | null): DeviceRoots {
  if (raw === null) return { roots: [], written: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DeviceRootsUnparseableError();
  }
  if (!Array.isArray(parsed) || parsed.some(r => typeof r !== "string" || r.length === 0)) {
    throw new DeviceRootsUnparseableError();
  }
  return { roots: [...new Set(parsed as string[])], written: true };
}

/** The listed roots. Throws when the item cannot be read or is not a list ("unreadable" is never "none"). */
export async function readDeviceRoots(): Promise<DeviceRoots> {
  if (held) return held;
  const read = parse(await SecureStore.getItemAsync(DEVICE_ROOTS_ITEM, OPTIONS));
  held = read;
  return read;
}

/** Whether this process holds the list in memory (the timing log says so). */
export function deviceRootsHeld(): boolean {
  return held !== null;
}

/** Drops this process's copy: the next read asks the secure store. */
export function forgetDeviceRootsCopy(): void {
  held = null;
}

async function write(next: readonly string[]): Promise<void> {
  const text = JSON.stringify(next);
  try {
    await secureStoreSetItem(DEVICE_ROOTS_ITEM, text, OPTIONS);
    // A list the store did not keep is no list: the copy in memory would vouch for it.
    if ((await SecureStore.getItemAsync(DEVICE_ROOTS_ITEM, OPTIONS)) !== text) {
      throw new Error("device roots: the list just written did not read back");
    }
  } catch (err) {
    held = null;
    throw err;
  }
  held = { roots: [...next], written: true };
}

function inLane<T>(work: () => Promise<T>): Promise<T> {
  const run = lane.then(work);
  lane = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Lists the roots not listed yet (written only when one is new). */
export function addDeviceRoots(rootIds: readonly string[]): Promise<void> {
  return inLane(async () => {
    const { roots } = await readDeviceRoots();
    const added = rootIds.filter(r => !roots.includes(r));
    if (added.length === 0) return;
    await write([...roots, ...new Set(added)]);
  });
}

/**
 * Replaces an item that is not a list with `rootIds` (the registry's repair, `SeedStorage`, after
 * each root was proved to hold something here). Refuses when the item reads as a list now.
 */
export function replaceUnparseableDeviceRoots(rootIds: readonly string[]): Promise<void> {
  return inLane(async () => {
    try {
      await readDeviceRoots();
    } catch (err) {
      if (!(err instanceof DeviceRootsUnparseableError)) throw err;
      await write([...new Set(rootIds)]);
      return;
    }
    throw new Error("device roots: the item is a list; nothing replaced");
  });
}

/** Unlists a root (written only when it was listed). */
export function removeDeviceRoot(rootId: string): Promise<void> {
  return inLane(async () => {
    const { roots, written } = await readDeviceRoots();
    if (!written || !roots.includes(rootId)) return;
    await write(roots.filter(r => r !== rootId));
  });
}
