/**
 * Forget an account nobody can sign in to on this phone: its wallet is gone and only its 12 words
 * open it again (the words prompt a tap opened, `staleAccountTap.ts`), and the person does not
 * have them. Its seed goes too, when it is still here. The person confirmed it; nothing else asks
 * for it.
 *
 * The Forget of Settings and of the lock screen (`accountTeardown.ts`) needs a session: it leaves
 * push topics, revokes this device on the server and closes the account's stack. None of that can
 * run with no key, and none of it is attempted: this is local only, no network call. The erase is
 * the one written for a root nobody is signed in to (`eraseRootFromDevice`), with the account's
 * directories added, which that erase's other callers leave to the launch sweep:
 *
 *   1. the account's user id, read from its profile item strictly: a read that fails erases
 *      nothing (the person can try again);
 *   2. its directories armed as owed (`armAccountErase`) BEFORE anything is deleted, so a process
 *      killed half-way finishes them at the next launch;
 *   3. the root (`eraseRootFromDevice`): its App Lock state, its session slot, then the durable
 *      erase of its seed, keys, profile item and wallet data, unlisted LAST; a delete the phone
 *      refuses stays owed in the purge ledger;
 *   4. its database, files, sealed uploads and notification directory, the debt of step 2 settled
 *      when they are verified gone (`settleOwedAccountErase`); a refusal stays owed;
 *   5. the sweeps that key by account, run now rather than at the next launch: the picker's avatar
 *      copies and the group keys of accounts no longer here. Not the orphan-seed sweep: launch
 *      only, before anything of a run imports. Not the device-key sweep: it opens every account's
 *      names (the keys are named by address), and the erase of step 3 already removed this
 *      account's key by its own address; the launch sweep stays the backstop;
 *   6. the accounts left, from the one read the sweeps used; with none left, the last account
 *      record goes too.
 *
 * Every read of the accounts here is by their ids alone: no account's names are opened (a
 * secure-element read per account, slow on some phones), and the accounts are read once before
 * the erase and once after it.
 *
 * Every delete is keyed by this root id or this user id: every other account on the phone, and
 * the device's wallet password the other accounts' vaults open with, stay as they are. Nothing on
 * the server changes: this phone stays in the account's device list until another device of the
 * account removes it. Silent outside a development build, as every erase (`teardownLog`).
 */
import type { DeviceAccount } from "@/data/crypto/mnemonic/SeedStorage";
import type { AccountsOnDevice } from "./eraseAccountFiles";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

export interface ForgetUnsignedAccountDeps {
  /** The accounts by their ids (root id, user id); throws when they cannot be read. */
  readAccountIds: () => Promise<readonly DeviceAccount[]>;
  armDirectories: (userId: string, now: number) => Promise<void>;
  eraseRoot: (rootId: string, now: number) => Promise<void>;
  /** Erases the owed directories and settles the debt; throws when they are not all gone. */
  settleDirectories: (userId: string) => Promise<void>;
  /**
   * The accounts after the erase, by their ids, read strictly (throws when they cannot be told):
   * read once, for the sweeps and the accounts left.
   */
  readAccountsAfter: () => Promise<Pick<AccountsOnDevice, "accounts" | "rootIds">>;
  /**
   * The sweeps by account. Each is handed the read of the accounts after the erase (the first
   * call reads; a refusal erases nothing).
   */
  sweeps: readonly {
    name: string;
    run: (knownRoots: () => Promise<readonly string[]>) => Promise<unknown>;
  }[];
  forgetLastAccountIfGone: () => Promise<unknown>;
  now: () => number;
}

export type ForgetUnsignedOutcome =
  /** `remaining`: the accounts left, by their ids; null when they could not be read. */
  | { kind: "forgotten"; remaining: readonly DeviceAccount[] | null }
  /**
   * `user_id`: nothing was erased. `root`: the root's erase could not start (its ledger could not
   * be written); its directories stay owed and are finished by the retry, the root stays listed,
   * and the Forget can be asked again.
   */
  | { kind: "failed"; step: "user_id" | "root" };

/** The app's own steps, loaded when a Forget runs. */
export function appForgetUnsignedDeps(): ForgetUnsignedAccountDeps {
  return {
    readAccountIds: async () =>
      (await import("@/data/crypto/mnemonic/SeedStorage")).SeedStorage.readDeviceAccountIdsStrict(),
    armDirectories: async (userId, now) =>
      (await import("./owedAccountErase")).armAccountErase(userId, now),
    eraseRoot: async (rootId, now) =>
      (await import("./eraseRoot")).eraseRootFromDevice(rootId, now),
    settleDirectories: async userId =>
      (await import("./owedAccountErase")).settleOwedAccountErase(userId),
    readAccountsAfter: async () => (await import("./eraseAccountFiles")).readAccountIdsOnDevice(),
    sweeps: [
      {
        // First: it lists its copies BEFORE the accounts are read, as at launch.
        name: "picker-avatars",
        run: async knownRoots => {
          const { sweepPickerAvatarsOfUnknownAccounts } = await import("./eraseAccountFiles");
          return sweepPickerAvatarsOfUnknownAccounts(knownRoots);
        },
      },
      {
        name: "group-keys",
        run: async knownRoots => {
          const { keyStore } = await import("@/data/crypto/keys/KeyStore");
          return keyStore.sweepKeysForUnknownAccounts([...(await knownRoots())]);
        },
      },
    ],
    forgetLastAccountIfGone: async () =>
      (await import("@/features/auth/services/lastAccount")).forgetLastAccountIfGone(),
    now: () => Date.now(),
  };
}

export async function forgetUnsignedAccount(
  rootId: string,
  deps: ForgetUnsignedAccountDeps = appForgetUnsignedDeps(),
): Promise<ForgetUnsignedOutcome> {
  let userId: string | undefined;
  try {
    userId = (await deps.readAccountIds()).find(a => a.rootId === rootId)?.userId;
  } catch (err) {
    // MUTATION: erased without the user id — its directories never armed, left to a sweep that
    //   may never tell them apart.
    teardownLog.error("teardown.forget_unsigned_step_failed", err, { step: "user_id" });
    return { kind: "failed", step: "user_id" };
  }
  const now = deps.now();
  // An entry an older build wrote may hold no user id: its root still goes, and the launch sweep
  // keeps what it cannot name.
  // MUTATION: armed after the erase — a kill between them leaves the directories owed to nobody.
  if (userId) await deps.armDirectories(userId, now);
  try {
    await deps.eraseRoot(rootId, now);
  } catch (err) {
    teardownLog.error("teardown.forget_unsigned_step_failed", err, { step: "root" });
    return { kind: "failed", step: "root" };
  }
  if (userId) {
    try {
      await deps.settleDirectories(userId);
    } catch (err) {
      // Still owed: the launch and foreground retry finish it.
      teardownLog.error("teardown.forget_unsigned_step_failed", err, { step: "directories" });
    }
  }
  // One read of the accounts after the erase, for every sweep and the accounts left.
  // MUTATION: a read per sweep — every pass reads each account's profile item again.
  let after: ReturnType<ForgetUnsignedAccountDeps["readAccountsAfter"]> | null = null;
  const readAfter = () => (after ??= deps.readAccountsAfter());
  for (const sweep of deps.sweeps) {
    try {
      await sweep.run(async () => (await readAfter()).rootIds);
    } catch (err) {
      teardownLog.error("teardown.forget_unsigned_step_failed", err, { step: sweep.name });
    }
  }
  let remaining: readonly DeviceAccount[] | null;
  try {
    remaining = (await readAfter()).accounts;
  } catch (err) {
    // The erase is done; the accounts left are only untold, never "none".
    teardownLog.error("teardown.forget_unsigned_step_failed", err, { step: "remaining" });
    remaining = null;
  }
  if (remaining?.length === 0) {
    try {
      await deps.forgetLastAccountIfGone();
    } catch (err) {
      teardownLog.error("teardown.forget_unsigned_step_failed", err, { step: "last-account" });
    }
  }
  return { kind: "forgotten", remaining };
}
