/**
 * The phone store as the app runs it, one "launch" at a time.
 *
 * The REAL engine and the app's own platform (`nativePlatform`): the file is a real file under the
 * worker's documents directory (`nodeFs`), opened by expo-sqlite's own vendored SQLCipher in a
 * child process (`sqlcipherProbe`), keyed from the real key item over the secure-store stub. Each
 * launch is a fresh module registry, so nothing a previous launch held in memory is there, while
 * the disk, the secure store and the retired storage (the shared stubs) are.
 *
 * A spec that needs a fault wraps the connection (`wrap`) or replaces a part of the platform
 * (`platform`). Specs using this call, at the top of the file:
 *
 *   jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
 */
import { rmSync } from "node:fs";
import * as SecureStore from "expo-secure-store";
import * as retiredStorageModule from "@react-native-async-storage/async-storage";
import * as notifyStub from "anchat-notify";

import { realPath } from "./nodeFs";
import { openProbe } from "./sqlcipherProbe";
import type {
  PhoneStore,
  PhoneStoreConnection,
  PhoneStorePlatform,
} from "@/infrastructure/phoneStore/phoneStoreEngine";
import { PHONE_STORE_KEY_ITEM } from "@/infrastructure/phoneStore/phoneStoreKey";

export interface Launch {
  store: PhoneStore;
  /** The launch's own logger lines: [message, fields]. */
  lines: Array<[string, Record<string, unknown> | undefined]>;
  /** How many times this launch asked its platform for the retired storage. */
  retiredLoads: () => number;
  /** The options each connection was opened with. */
  opens: unknown[];
}

export interface LaunchOptions {
  wrap?: (conn: PhoneStoreConnection) => PhoneStoreConnection;
  platform?: Partial<PhoneStorePlatform>;
  boundMs?: number;
  /** The platform the retired storage is removed on: the iPhone's `clear`, or Android's native delete. */
  os?: "ios" | "android";
}

export function launchPhoneStore(options: LaunchOptions = {}): Launch {
  const lines: Launch["lines"] = [];
  const opens: unknown[] = [];
  let retiredLoads = 0;
  let store!: PhoneStore;
  jest.isolateModules(() => {
    jest.doMock("expo-secure-store", () => SecureStore);
    jest.doMock("@react-native-async-storage/async-storage", () => retiredStorageModule);
    jest.doMock("anchat-notify", () => notifyStub);
    if (options.os === "android") {
      jest.doMock("react-native", () => ({
        ...jest.requireActual("react-native"),
        Platform: { OS: "android" },
      }));
    }
    /* eslint-disable @typescript-eslint/no-require-imports */
    const sqlite = require("expo-sqlite");
    sqlite.__setOpen(async (name: string, opened: unknown, directory: string) => {
      opens.push(opened);
      const real = (await openProbe(realPath(directory) + name)) as unknown as PhoneStoreConnection;
      return options.wrap ? options.wrap(real) : real;
    });
    require("@/data/crypto/rng/healthCheck").runRngHealthCheck();
    const { logger } = require("@/infrastructure/logger");
    for (const level of ["info", "warn"] as const) {
      jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        lines.push([args[0] as string, args[1] as Record<string, unknown> | undefined]);
      });
    }
    jest.spyOn(logger, "error").mockImplementation((...args: unknown[]) => {
      lines.push([args[0] as string, args[2] as Record<string, unknown> | undefined]);
    });
    const engine = require("@/infrastructure/phoneStore/phoneStoreEngine");
    // Loaded here, in this launch's registry: the platform's own `import()` would run after the
    // registry is gone and load it where `react-native` is not this launch's.
    const retired = require("@/infrastructure/phoneStore/retiredAsyncStorage");
    /* eslint-enable @typescript-eslint/no-require-imports */
    const native: PhoneStorePlatform = engine.nativePlatform();
    const platform: PhoneStorePlatform = {
      ...native,
      retired: () => {
        retiredLoads += 1;
        return retired.retiredAsyncStorage();
      },
      ...options.platform,
    };
    store = engine.createPhoneStore(platform, { boundMs: options.boundMs });
  });
  return { store, lines, opens, retiredLoads: () => retiredLoads };
}

/** The store's file on disk and its write-ahead log. */
export function phoneStoreFiles(): { db: string; wal: string; dir: string } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const docs = require("expo-file-system/legacy").documentDirectory as string;
  const dir = realPath(`${docs}phone/`);
  return { dir, db: `${dir}state.db`, wal: `${dir}state.db-wal` };
}

/** A phone with nothing on it yet: no store file, no key, an empty retired storage. */
export function freshPhone(): void {
  rmSync(phoneStoreFiles().dir, { recursive: true, force: true });
  (SecureStore as unknown as { __store: Map<string, string> }).__store.delete(PHONE_STORE_KEY_ITEM);
  retiredStore().clear();
}

/** The retired storage's contents (the shared in-memory stub). */
export function retiredStore(): Map<string, string> {
  return (retiredStorageModule.default as unknown as { __store: Map<string, string> }).__store;
}
