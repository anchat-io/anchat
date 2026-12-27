/**
 * The launch sweep clears an ORPHAN seed: a seed stored on
 * this phone whose root id the account registry does not list and that no
 * import in this process is writing — the leftover of an import whose sign-in
 * never landed (a typed restore left after a network failure, a QR link left
 * while its sign-in waited). Its owner holds the words, or the other phone.
 *
 * Runs the real `SeedStorage` (seed listing) over the in-memory Keychain and
 * AsyncStorage stubs, the real live-import registry, and the real sweep, with
 * the erase recorded (the erase itself is `purgeWalletArtifacts`, specified by
 * the teardown specs).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { sweepOrphanSeeds } from "@/features/settings/services/walletArtifacts";
import { holdLiveImport, isLiveImport } from "@/shared/liveImports";
import { forgetDeviceRegistry } from "../helpers/deviceRegistry";

const seed = (b: number) => new Uint8Array(64).fill(b);

beforeEach(async () => {
  await AsyncStorage.clear();
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  // The list of roots lives beside the keys; this process's copy goes with them.
  forgetDeviceRegistry();
});

async function sweep(known: string[]) {
  const purged: string[] = [];
  await sweepOrphanSeeds(async () => known, {
    listRoots: () => SeedStorage.listDeviceRoots(),
    isLive: isLiveImport,
    purge: async root => {
      purged.push(root);
      await SeedStorage.clearSeed(root);
    },
  });
  return purged;
}

describe("the launch sweep of orphan seeds", () => {
  it("(a) clears a seed no registered account owns", async () => {
    await SeedStorage.saveSeed("orphanroot", seed(1));
    expect(await SeedStorage.listSeedRootIds()).toEqual(["orphanroot"]);

    // MUTATION: the sweep not wired (or listing nothing) — the words of an
    // import that never signed in stay on the phone, and a new scan says
    // "already on this phone" with nothing in the account list.
    expect(await sweep([])).toEqual(["orphanroot"]);
    expect(await SeedStorage.hasSeed("orphanroot")).toBe(false);
  });

  it("(b) never clears a registered account's seed", async () => {
    await SeedStorage.saveSeed("registered", seed(2));
    await SeedStorage.saveSeed("orphanroot", seed(1));

    // MUTATION: the registry term dropped — every account on the phone is erased.
    expect(await sweep(["registered"])).toEqual(["orphanroot"]);
    expect(await SeedStorage.hasSeed("registered")).toBe(true);
  });

  it("(c) never clears the seed of an import running in this process", async () => {
    await SeedStorage.saveSeed("importing", seed(3));
    const release = holdLiveImport("importing");

    // MUTATION: the live-import term dropped — a seed saved moments ago, before
    // its registry entry, is erased under the import writing it.
    expect(await sweep([])).toEqual([]);
    expect(await SeedStorage.hasSeed("importing")).toBe(true);

    release();
    expect(isLiveImport("importing")).toBe(false);
    expect(await sweep([])).toEqual(["importing"]);
  });

  it("clears nothing when the registry cannot be read: could not tell is never 'orphan'", async () => {
    await SeedStorage.saveSeed("orphanroot", seed(1));
    const purged: string[] = [];
    await sweepOrphanSeeds(
      async () => {
        throw new Error("the registry does not parse");
      },
      {
        listRoots: () => SeedStorage.listDeviceRoots(),
        isLive: isLiveImport,
        purge: async root => void purged.push(root),
      },
    );
    expect(purged).toEqual([]);
    expect(await SeedStorage.hasSeed("orphanroot")).toBe(true);
  });

  it("a confirmed-only record is a candidate; a record without a seed is not", async () => {
    await SeedStorage.saveSeed("confirmed", seed(4));
    await AsyncStorage.removeItem("anchat-seed-afu-v1_confirmed");
    await SeedStorage.markSeedConfirmed("confirmed");
    await AsyncStorage.setItem("anchat-seed-afu-v1_gone", "true");
    expect((await SeedStorage.listSeedRootIds()).sort()).toEqual(["confirmed"]);
  });
});

describe("where it runs, and what it spares", () => {
  const src = (f: string) =>
    require("node:fs").readFileSync(require("node:path").join(__dirname, "../../src", f), "utf8");

  it("runs at launch against the registry's root ids, and every import marks itself live", () => {
    // MUTATION: the sweep not called at launch.
    expect(src("providers/accountSweeps.ts")).toContain(
      "await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);",
    );
    expect(src("providers/AuthProvider.tsx")).toContain("void runLaunchSweeps(accountSweepsOnce);");
    // MUTATION: the typed restore or the link session not marked live.
    expect(src("features/auth/hooks/useAuthFlow.ts")).toContain(
      "releaseLive = holdLiveImport(rootId);",
    );
    expect(src("features/deviceLink/linkSessions.ts")).toContain(
      "releaseLive ??= holdLiveImport(importedRootId);",
    );
  });
});
