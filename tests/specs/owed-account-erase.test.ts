/**
 * A Forget whose wipe did not finish is a debt the account carries, and the
 * account cannot be added again until it is paid.
 *
 * The failure: a delete the file system refuses is silent, and the
 * launch sweep deletes the leftover directories of an account that is no longer
 * on the device. An account added again BEFORE that launch is on the device, so
 * the sweep spared its directories and the half-erased database opened as the
 * new account's, beside a wrap key that no longer opens it. And the re-import
 * cancelled the keys' ledger (to protect the seed it was about to write), which
 * kept whatever that wipe had left alive under the new account.
 *
 * The end state, held here on the real ledger over an in-memory file system:
 *   - the erase is verified by looking, and a directory still there is an error
 *     that names it (never "done");
 *   - an account that owes nothing loses nothing;
 *   - an account that owes the erase cannot be built until it is paid, and a
 *     re-import does not cancel it;
 *   - the retry pays what nobody settled, and never while a Forget is running;
 *   - the keys' ledger is paid before the new account writes (a re-import no
 *     longer cancels it), and a purge that cannot finish stops the add.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
jest.mock("expo-image", () => ({
  Image: { clearDiskCache: async () => true, clearMemoryCache: async () => true },
}));
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryFs } from "../helpers/memoryFs";

import {
  PENDING_ERASE_KEY,
  __resetPurgeLedgerChainForTests,
  armPendingErase,
  armPendingPurge,
  cancelPendingPurge,
  finishPendingErase,
  listPendingErases,
  listPendingPurges,
} from "@/shared/purgeLedger";
import {
  armAccountErase,
  eraseAccountDirectories,
  retryPendingAccountErases,
  settleOwedAccountErase,
} from "@/features/settings/services/owedAccountErase";
import { settlePendingPurge } from "@/features/settings/services/purgeRetry";
import { resolveProfileDirectory } from "@/infrastructure/db/LocalDb";
import { mediaRootFor, outgoingRootFor } from "@/shared/mediaPaths";

const fs = FileSystem as unknown as MemoryFs;
const USER = "user-1";
const OTHER = "user-2";
const ROOT = "root-1";

/** What an account leaves: its database, a decrypted file, a sealed upload. */
async function leave(userId: string): Promise<string[]> {
  const places = [
    `${resolveProfileDirectory(userId)}db.sqlite`,
    `${mediaRootFor(userId)}attachments/a.jpg`,
    `${outgoingRootFor(userId)}att-1.bin`,
  ];
  for (const path of places) {
    await FileSystem.makeDirectoryAsync(path.slice(0, path.lastIndexOf("/") + 1), {
      intermediates: true,
    });
    await FileSystem.writeAsStringAsync(path, "AA==");
  }
  return places;
}
const present = (path: string) => fs.__files.has(path);

beforeEach(async () => {
  fs.__reset();
  __resetPurgeLedgerChainForTests();
  await AsyncStorage.clear();
});

describe("the erase is verified by looking", () => {
  it("deletes the database, the files and the sealed uploads of the account, and no other's", async () => {
    const mine = await leave(USER);
    const theirs = await leave(OTHER);
    await eraseAccountDirectories(USER);
    expect(mine.some(present)).toBe(false);
    expect(theirs.every(present)).toBe(true);
  });

  it("a directory the file system refuses to delete is an error that names it", async () => {
    await leave(USER);
    fs.__refuseDelete.add(resolveProfileDirectory(USER));

    // MUTATION: no look afterwards — a refusal is silent and the
    // erase reports done over a database that is still there.
    await expect(eraseAccountDirectories(USER)).rejects.toThrow(/database/);
    fs.__refuseDelete.clear();
    await expect(eraseAccountDirectories(USER)).resolves.toBeUndefined();
  });

  it("a look that cannot be made is not 'gone'", async () => {
    await leave(USER);
    fs.__unreadable.prefix = resolveProfileDirectory(USER);
    await expect(eraseAccountDirectories(USER)).rejects.toThrow();
  });
});

describe("the debt of an account whose directories survived a Forget", () => {
  it("an account that owes nothing loses nothing", async () => {
    const live = await leave(USER);

    // MUTATION: the settle erases without asking the ledger — every build of
    // every account would delete its own database.
    await settleOwedAccountErase(USER);

    expect(live.every(present)).toBe(true);
  });

  it("an account added again over a refused delete is not built until the erase is paid", async () => {
    // The Forget: armed before the wipe, the delete refused, left owed.
    const before = await leave(USER);
    await armAccountErase(USER, 1000);
    fs.__refuseDelete.add(resolveProfileDirectory(USER));
    await expect(settleOwedAccountErase(USER)).rejects.toThrow(/database/);
    expect(await listPendingErases()).toEqual([USER]);
    expect(before.some(present)).toBe(true);

    // The re-add: the keys' ledger is cancelled by the re-import's seed save,
    // the debt of the directories is not.
    await armPendingPurge(ROOT, 1000);
    await cancelPendingPurge(ROOT);
    expect(await listPendingErases()).toEqual([USER]);

    // The build is refused while the delete is refused ...
    await expect(settleOwedAccountErase(USER)).rejects.toThrow(/database/);
    // ... and pays the debt when it is not: nothing of the old account is left
    // for the new one to open, and the debt is gone.
    fs.__refuseDelete.clear();
    await settleOwedAccountErase(USER);
    expect(before.some(present)).toBe(false);
    expect(await listPendingErases()).toEqual([]);
    expect(await AsyncStorage.getItem(PENDING_ERASE_KEY)).toBeNull();
    // Paid once: the next build deletes nothing.
    const fresh = await leave(USER);
    await settleOwedAccountErase(USER);
    expect(fresh.every(present)).toBe(true);
  });

  it("a ledger that cannot be written does not stop the erase it was to record", async () => {
    const places = await leave(USER);
    const set = jest.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("disk full"));
    await expect(armAccountErase(USER, 1)).resolves.toBeUndefined();
    set.mockRestore();
    await eraseAccountDirectories(USER);
    expect(places.some(present)).toBe(false);
  });

  it("the erase and the debt are one turn on the ledger: a build waits for a retry that runs", async () => {
    await armPendingErase(USER, 1);
    const order: string[] = [];
    const first = finishPendingErase(USER, async () => {
      order.push("retry:start");
      await new Promise(resolve => setImmediate(resolve));
      order.push("retry:end");
    });
    const second = finishPendingErase(USER, async () => {
      order.push("build:erase");
    });
    expect([await first, await second]).toEqual([true, false]);
    // The second found it paid: it did not erase again under the first.
    expect(order).toEqual(["retry:start", "retry:end"]);
  });
});

describe("the retry at launch and at the foreground", () => {
  it("pays what nobody settled, for every account that owes it", async () => {
    const a = await leave(USER);
    const b = await leave(OTHER);
    await armPendingErase(USER, 1);
    await armPendingErase(OTHER, 2);

    await retryPendingAccountErases(() => false);

    expect([...a, ...b].some(present)).toBe(false);
    expect(await listPendingErases()).toEqual([]);
  });

  it("does nothing while a Forget is running: it is erasing the same directories", async () => {
    const live = await leave(USER);
    await armPendingErase(USER, 1);

    // MUTATION: the guard dropped — the database is deleted under writers that
    // have not stopped yet.
    await retryPendingAccountErases(() => true);

    expect(live.every(present)).toBe(true);
    expect(await listPendingErases()).toEqual([USER]);
  });

  it("an account whose erase still fails stays owed and does not stop the others", async () => {
    await leave(USER);
    const b = await leave(OTHER);
    await armPendingErase(USER, 1);
    await armPendingErase(OTHER, 2);
    fs.__refuseDelete.add(resolveProfileDirectory(USER));

    await expect(retryPendingAccountErases(() => false)).resolves.toBeUndefined();

    expect(b.some(present)).toBe(false);
    expect(await listPendingErases()).toEqual([USER]);
  });
});

describe("the keys' debt is paid before an account is added over it", () => {
  it("runs the purge, then clears the debt; nothing owed runs nothing", async () => {
    const purge = jest.fn(async () => undefined);
    await settlePendingPurge(ROOT, purge);
    expect(purge).not.toHaveBeenCalled();

    await armPendingPurge(ROOT, 1);
    await settlePendingPurge(ROOT, purge);
    expect(purge).toHaveBeenCalledWith(ROOT);
    expect(await listPendingPurges()).toEqual([]);
  });

  it("a purge that cannot finish stops the add and keeps the debt", async () => {
    await armPendingPurge(ROOT, 1);
    // MUTATION: the failure swallowed — the account is added over a wrap key
    // and anchors the Forget meant to bury.
    await expect(
      settlePendingPurge(ROOT, async () => {
        throw new Error("keychain locked");
      }),
    ).rejects.toThrow("keychain locked");
    expect(await listPendingPurges()).toEqual([ROOT]);
  });
});

describe("where it is paid", () => {
  const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

  it("an account is built only after its debt: before the media binding and the database", () => {
    const source = read("src/infrastructure/CompositionRoot.ts");
    const settle = source.indexOf("await settleOwedAccountErase(opts.currentUserId)");
    // MUTATION: the call moved below the database or the media binding — the
    // account would open, or write into, what the Forget left.
    expect(settle).toBeGreaterThan(-1);
    expect(settle).toBeLessThan(source.indexOf("setMediaAccount(opts.currentUserId"));
    expect(settle).toBeLessThan(source.indexOf("new LocalDb(emitter"));
  });

  it("a Forget arms the debt before the wipe and settles it after the files", () => {
    const source = read("src/features/settings/services/accountTeardown.ts");
    const arm = source.indexOf("armAccountErase(userId");
    const wipe = source.indexOf("await infra.db.wipeAccount()");
    const settle = source.indexOf("await settleOwedAccountErase(userId)");
    const files = source.indexOf("await eraseAccountFiles(userId)");
    expect(arm).toBeGreaterThan(-1);
    expect(arm).toBeLessThan(wipe);
    expect(files).toBeLessThan(settle);
  });

  it("both import paths pay the keys' debt first", () => {
    const source = read("src/features/auth/hooks/useAuthFlow.ts");
    // Create, and the phrase import. The phrase import's writes are one body,
    // `restoreFromPhrase`, which the typed restore and a QR
    // link's grant both call; the order is held there by behaviour too
    // (device-bound-session-restore.test.ts runs the hook on both paths).
    expect(source.match(/await settleOwedPurgeBeforeAdd\(rootId\)/g)).toHaveLength(2);
    const body = source.slice(source.indexOf("const restoreFromPhrase = useCallback"));
    const settle = body.indexOf("await settleOwedPurgeBeforeAdd(rootId);");
    expect(settle).toBeGreaterThan(-1);
    expect(settle).toBeLessThan(body.indexOf("holdLinkedDeviceKeys(rootId"));
    expect(settle).toBeLessThan(body.indexOf("walletStorage.setPrefix(rootId);"));
    // The typed restore is that body with no link inputs.
    const typed = source.slice(source.indexOf("const handleRestoreMnemonic = useCallback"));
    expect(typed.slice(0, typed.indexOf("\n  );\n"))).toContain(
      "await restoreFromPhrase(mnemonic);",
    );
  });

  it("the plain logout no longer deletes SYNCED outbox rows on its own", () => {
    const source = read("src/features/settings/services/accountTeardown.ts");
    expect(source).not.toMatch(/DELETE FROM outbox WHERE status = 'SYNCED'/);
  });
});

describe("the notification directory is part of the debt", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const notify = require("anchat-notify") as {
    __directories: Map<string, string>;
    __failNext: (message: string) => void;
    __reset: () => void;
  };
  beforeEach(() => notify.__reset());

  it("an erase the keystore refused is an error that names it, so the debt stays owed", async () => {
    notify.__directories.set(USER, "{}");
    notify.__failNext("keystore refused");
    await expect(eraseAccountDirectories(USER)).rejects.toThrow(/notification directory/);
    expect(notify.__directories.has(USER)).toBe(true);
  });

  it("a look the keystore cannot answer is an error too: could not tell is not gone", async () => {
    const holds = jest
      .spyOn(
        notify as unknown as { hasNotificationDirectory: () => Promise<boolean> },
        "hasNotificationDirectory",
      )
      .mockRejectedValueOnce(new Error("keystore busy"));
    // MUTATION: a failed look read as "not there" — the debt is paid while the directory may stay.
    await expect(eraseAccountDirectories(USER)).rejects.toThrow("keystore busy");
    holds.mockRestore();
  });

  it("is paid on the retry, and another account's directory is untouched", async () => {
    notify.__directories.set(USER, "{}");
    notify.__directories.set(OTHER, "{}");
    await expect(eraseAccountDirectories(USER)).resolves.toBeUndefined();
    expect([...notify.__directories.keys()]).toEqual([OTHER]);
  });
});
