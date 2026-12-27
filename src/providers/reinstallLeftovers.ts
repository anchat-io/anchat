/**
 * The iPhone reinstall rule: what an app deleted and installed again finds of itself in the
 * Keychain is erased.
 *
 * Deleting the app on an iPhone deletes its files and leaves its Keychain items: the seeds, the
 * keys, the profile items and the list of roots (`deviceRoots.ts`). The app installed again would
 * list those accounts, with nothing of theirs left but keys. It does not: every listed root is
 * erased as a Forget erases it, whether its account was created, typed in or linked on this
 * phone. The 12 words are the person's to keep from the day the account was made; they bring
 * each account back.
 *
 * WHAT TELLS A REINSTALL, all three:
 *   1. the phone store was made while its key item was already there (the engine's mark,
 *      `madeUnderKeptKey`): never on a first launch or the carry-over from the retired storage (no
 *      key yet), never after the reset screen (it deletes the key first);
 *   2. `Documents/profiles/` holds nothing: no account's database is on the phone (a phone store
 *      lost or made again beside the accounts' databases is NOT a reinstall);
 *   3. the list names roots.
 *
 * It runs in the launch's restore, after the session is read and before the gate settles
 * (`restoreAtLaunch`), so no sign-in is under way. In order: no mark, nothing; the list read
 * strictly, and a list that cannot be read (a phone not unlocked yet) leaves the mark for the next
 * launch; `profiles/` with any entry clears the mark and erases nothing; else every listed root
 * goes through the shared erase of a root (`eraseRootFromDevice`: its App Lock state and session
 * slot, then the durable erase, which unlists the root last); the mark is cleared last. iPhone only:
 * an Android app's secure store goes with the app. A Keychain delete the phone refuses stays owed in the purge ledger, whose
 * retry finishes it; the mark is cleared all the same. A cut anywhere runs it again from the start.
 *
 * Never throws: a launch is never held by it.
 */
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";

import { logger } from "@/infrastructure/logger";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

export interface ReinstallRuleDeps {
  /** The engine's mark: the store was made under a key that was already there. */
  marked: () => Promise<boolean>;
  clearMark: () => Promise<void>;
  /** Every listed root; throws when the list cannot be read. */
  readRoots: () => Promise<readonly string[]>;
  /** Whether `Documents/profiles/` holds any entry; throws when that cannot be told. */
  profilesHaveEntry: () => Promise<boolean>;
  /** The durable erase of one root (never throws: what it could not finish stays owed). */
  purge: (rootId: string, now: number) => Promise<void>;
  now: () => number;
}

/** What the rule came to, for the log and the specs. */
export type ReinstallRuleOutcome = "none" | "not_reinstall" | "erased" | "unread";

export async function eraseReinstallLeftovers(
  deps: ReinstallRuleDeps,
): Promise<ReinstallRuleOutcome> {
  try {
    if (!(await deps.marked())) return "none";
    let roots: readonly string[];
    let profiles: boolean;
    try {
      roots = await deps.readRoots();
      profiles = await deps.profilesHaveEntry();
    } catch (err) {
      // MUTATION: an unread list read as none — the mark cleared, the leftovers kept for good.
      logger.warn("reinstall.roots_unread", { error: errorName(err) });
      return "unread";
    }
    if (profiles) {
      // MUTATION: erased beside databases that are here — every account lost to a store remade.
      await deps.clearMark();
      logger.info("reinstall.not_reinstall", { roots: roots.length });
      return "not_reinstall";
    }
    const now = deps.now();
    for (const rootId of roots) {
      try {
        await deps.purge(rootId, now);
      } catch (err) {
        // The durable erase does not throw; said if it ever does, and the others still go.
        logger.warn("reinstall.root_not_erased", { error: errorName(err) });
      }
    }
    // Last: a cut before it runs the rule again from the start.
    await deps.clearMark();
    logger.info("reinstall.leftovers_erased", { roots: roots.length });
    return "erased";
  } catch (err) {
    logger.warn("reinstall.rule_failed", { error: errorName(err) });
    return "unread";
  }
}

function errorName(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.name : "unknown";
}

/** Whether `Documents/profiles/` (the accounts' databases) holds any entry. */
export async function profilesDirectoryHasEntry(): Promise<boolean> {
  const docs = FileSystem.documentDirectory;
  if (!docs) throw new Error("reinstall: the documents directory is unavailable");
  const dir = `${docs}profiles/`;
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) return false;
  return (await FileSystem.readDirectoryAsync(dir)).length > 0;
}

/**
 * The app's own deps. Only the mark is read on an ordinary launch (one row of the phone store,
 * already open); the registry and the erase are loaded when a mark is there.
 */
export function appReinstallRuleDeps(): ReinstallRuleDeps {
  return {
    // An iPhone only: deleting an Android app deletes its secure store with its files, so a
    // store made there under a kept key is a backup restore's, never a reinstall's leftovers.
    // MUTATION: asked on Android — a restored backup erases every account the phone holds.
    marked: async () => Platform.OS === "ios" && (await phoneStorage.madeUnderKeptKey()),
    clearMark: () => phoneStorage.clearMadeUnderKeptKey(),
    readRoots: async () =>
      (await import("@/data/crypto/mnemonic/SeedStorage")).SeedStorage.readDeviceRootsStrict(),
    profilesHaveEntry: profilesDirectoryHasEntry,
    // The shared erase of a root: its App Lock state and session slot, then the durable erase
    // that unlists it last (`eraseRoot.ts`).
    purge: async (rootId, now) =>
      (await import("@/features/settings/services/eraseRoot")).eraseRootFromDevice(rootId, now),
    now: () => Date.now(),
  };
}
