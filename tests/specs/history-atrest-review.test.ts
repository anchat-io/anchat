/**
 * At-rest keys (`historyVault.ts`,
 * `accountIdentityStore.ts`, `plainMedia.ts`, `SeedStorage.ts`, `historyDrain.ts`).
 *
 *  1. The account identity's SECRET opens only while the device is unlocked (it cannot
 *     rotate); its public half stays readable locked. Every signer meets the lock by name
 *     (`AccountIdentityLockedError`, a `HistoryLockedError`: the outbox holds the row
 *     `HISTORY_LOCKED`), and a departure is never sent "unsigned" for it.
 *  2. The media key is handed out as copies: the vault's lock never zeroes a key in use, a
 *     lock before a read is `media.locked` (never a file that does not open), and a key of
 *     all zeros is refused by name.
 *  3. A device account's sealed names survive a locked write: a write that would rewrite
 *     them is refused by name, a tier alone touches only the shell; the registry move reads
 *     its item back before the shell loses the names.
 *  Nits: a value the drain cannot open is named once and stepped over; a history key gone
 *  at an unlock reaches the refusal route; a refused unlock leaves no key in memory.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());

import * as deviceKey from "anchat-device-key";
import { mkdirSync } from "node:fs";
import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  HISTORY_UNLOCKED,
  HistoryKeyError,
  HistoryLockedError,
  HistoryVault,
  INBOX_PREFIX,
  forgetHistoryVault,
  type HistoryKeySource,
} from "@/data/crypto/v2/historyVault";
import {
  AccountIdentityLockedError,
  accountSignerOf,
  destroySeedDerivedKeys,
  hasAccountIdentity,
  loadAccountIdentity,
  loadAccountPublicKey,
} from "@/data/crypto/v2/accountIdentityStore";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { DeviceAccountNamesLockedError, SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { openAtRestLayout } from "@/infrastructure/db/atRestLayout";
import {
  drainHistory,
  unlockRegisteredVaults,
  wireHistoryVault,
} from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { HISTORY_LOCKED_REASON, waitOf } from "@/infrastructure/sync/outboxWait";
import { GroupLogBuilder } from "@/infrastructure/grouplog/GroupLogBuilder";
import { logger } from "@/infrastructure/logger";
import {
  dropMediaKey,
  holdDerivedMediaKey,
  holdMediaKeyLocked,
  readSealedMedia,
  sealAccountBytes,
  writeSealedMedia,
} from "@/shared/plainMedia";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";

const stub = deviceKey as unknown as {
  __setLocked: (locked: boolean) => void;
  __resetHistory: () => void;
  __historyKeys: () => Map<string, Uint8Array>;
};

const SEED_ROOT = "1111222233334444";
const seed = new Uint8Array(64).map((_, i) => (i * 13 + 5) & 0xff);

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());
beforeEach(() => stub.__resetHistory());
afterEach(() => {
  stub.__setLocked(false);
  clearReopenWork();
});

describe("1. the account identity's secret opens only unlocked", () => {
  beforeEach(async () => {
    await SeedStorage.saveSeed(SEED_ROOT, seed.slice());
  });
  afterEach(async () => {
    await SeedStorage.clearSeed(SEED_ROOT);
  });

  it("keeps the public half readable locked and the secret sealed, never in the clear", async () => {
    const expected = deriveAccountIdentity(seed);
    const sealed = await SecureStore.getItemAsync(`anchat-account-identity-v2_${SEED_ROOT}`);
    expect(sealed!.startsWith("idh1:")).toBe(true);
    // MUTATION (the identity's seed stored as base64): its 32 bytes readable without H.
    expect(await SecureStore.getItemAsync(`anchat-account-identity-v1_${SEED_ROOT}`)).toBeNull();

    stub.__setLocked(true);
    expect(await loadAccountPublicKey(SEED_ROOT)).toEqual(expected.publicKey);
    expect(await hasAccountIdentity(SEED_ROOT)).toBe(true);
    const locked = loadAccountIdentity(SEED_ROOT);
    await expect(locked).rejects.toBeInstanceOf(AccountIdentityLockedError);
    await expect(loadAccountIdentity(SEED_ROOT)).rejects.toBeInstanceOf(HistoryLockedError);

    stub.__setLocked(false);
    const opened = await loadAccountIdentity(SEED_ROOT);
    expect(opened!.secretKey).toEqual(expected.secretKey);
  });

  it("a locked signer's refusal is the outbox's HISTORY_LOCKED wait, never a failure", async () => {
    stub.__setLocked(true);
    const err = await loadAccountIdentity(SEED_ROOT).catch(e => e);
    const wait = waitOf(err, { op: "participant.remove", sentCalls: 0 } as never);
    expect(wait?.reason).toBe(HISTORY_LOCKED_REASON);
  });

  it("a signer holds the public half and unseals the secret at each use", async () => {
    const signer = await accountSignerOf(SEED_ROOT);
    expect(signer!.publicKey).toEqual(deriveAccountIdentity(seed).publicKey);
    const first = await signer!.unseal();
    first.secretKey.fill(0);
    // The caller's zeroing never reaches the next use: each unseal is a fresh copy.
    const second = await signer!.unseal();
    expect(second.secretKey).toEqual(deriveAccountIdentity(seed).secretKey);
    stub.__setLocked(true);
    await expect(signer!.unseal()).rejects.toBeInstanceOf(AccountIdentityLockedError);
  });

  it("a group-log build meets the lock before it reads or signs anything", async () => {
    const signer = await accountSignerOf(SEED_ROOT);
    const store = { load: jest.fn() };
    const builder = new GroupLogBuilder({ identity: signer, store } as never);
    stub.__setLocked(true);
    await expect(
      builder.build("conv", { kind: "leave" } as never, "intent", {} as never),
    ).rejects.toBeInstanceOf(AccountIdentityLockedError);
    expect(store.load).not.toHaveBeenCalled();
  });

  it("is destroyed with the seed", async () => {
    await destroySeedDerivedKeys(SEED_ROOT);
    expect(await loadAccountPublicKey(SEED_ROOT)).toBeNull();
    expect(await loadAccountIdentity(SEED_ROOT)).toBeNull();
  });
});

describe("1b. a departure is never sent unsigned because the device is locked", () => {
  it("signDepartureAsThisAccount goes up as the lock, signAdmission too", async () => {
    await SeedStorage.saveSeed(SEED_ROOT, seed.slice());
    const { authStore } = await import("@/state/stores/authStore");
    const { signDepartureAsThisAccount, signAdmissionAsThisAccount } =
      await import("@/infrastructure/crypto/groupStateSigning");
    const before = authStore.getState();
    authStore.setState({ ...before, userId: "u1", rootId: SEED_ROOT } as never);
    try {
      stub.__setLocked(true);
      // MUTATION (the lock read as "cannot sign"): the departure would go unsigned.
      await expect(signDepartureAsThisAccount("conv", {} as never)).rejects.toBeInstanceOf(
        AccountIdentityLockedError,
      );
      await expect(signAdmissionAsThisAccount("conv", ["u2"], {} as never)).rejects.toBeInstanceOf(
        AccountIdentityLockedError,
      );
    } finally {
      authStore.setState(before);
      await SeedStorage.clearSeed(SEED_ROOT);
    }
  });
});

describe("2. the media key is handed out as copies", () => {
  const ACCOUNT = "media-acct";

  beforeEach(() => setMediaAccount(ACCOUNT));
  afterEach(() => dropMediaKey(ACCOUNT));

  it("the vault answers a copy: its lock never zeroes a key already handed out", async () => {
    const f = await makeLocalDb();
    try {
      const vault = await openAtRestLayout(
        {
          getFresh: (sql, args) => f.db.getFresh(sql, (args ?? []) as never),
          execute: (sql, args) => f.db.execute(sql, (args ?? []) as never),
        },
        "aaaa000011112222",
        nativeHistoryKeySource,
      );
      const handed = vault.mediaKey();
      const kept = handed.slice();
      vault.lock();
      // MUTATION (the vault's own array handed out): zeroed in place by the lock.
      expect(handed).toEqual(kept);
      expect(handed.some(b => b !== 0)).toBe(true);
    } finally {
      forgetHistoryVault("aaaa000011112222");
      await f.close();
    }
  });

  it("a lock before a read takes its key is `media.locked`, never a file that does not open", async () => {
    holdDerivedMediaKey(ACCOUNT, new Uint8Array(32).fill(9));
    mkdirSync(realPath(mediaRootFor(ACCOUNT)), { recursive: true });
    const uri = `${mediaRootFor(ACCOUNT)}lock-race.bin`;
    await writeSealedMedia(uri, new TextEncoder().encode("a small picture"));
    const reading = readSealedMedia(uri);
    holdMediaKeyLocked(ACCOUNT);
    await expect(reading).rejects.toMatchObject({ code: "media.locked" });
  });

  it("the held key is the module's own, zeroed at the lock; every use took a copy", () => {
    const key = new Uint8Array(32).fill(3);
    holdDerivedMediaKey(ACCOUNT, key);
    const sealed = sealAccountBytes(ACCOUNT, new TextEncoder().encode("index"));
    expect(sealed.length).toBeGreaterThan(0);
    // The seal zeroed its copy, never the held key.
    expect(key.every(b => b === 3)).toBe(true);
    holdMediaKeyLocked(ACCOUNT);
    expect(key.every(b => b === 0)).toBe(true);
  });

  it("a key of all zeros is refused by name before anything is sealed", () => {
    holdDerivedMediaKey(ACCOUNT, new Uint8Array(32));
    expect(() => sealAccountBytes(ACCOUNT, new TextEncoder().encode("x"))).toThrow(
      expect.objectContaining({ code: "media.key_zeroed" }),
    );
  });
});

describe("3. a device account's sealed names survive a locked write", () => {
  const ROOT = "5555666677778888";

  afterEach(async () => {
    await SeedStorage.removeDeviceAccount(ROOT);
    await AsyncStorage.removeItem("anchat-device-accounts-v5");
  });

  it("refuses a name write locked, writes a tier alone, and keeps the names", async () => {
    await SeedStorage.registerDeviceAccount({
      rootId: ROOT,
      userId: "u-5",
      username: "alice",
      displayName: "Alice",
    });
    stub.__setLocked(true);
    // MUTATION (rewriting the item without the names it cannot read): alice is gone.
    await expect(
      SeedStorage.updateDeviceAccount({ rootId: ROOT, username: "alice2" }),
    ).rejects.toBeInstanceOf(DeviceAccountNamesLockedError);
    await SeedStorage.registerDeviceAccount({ rootId: ROOT, userId: "u-5", tier: "VIP" });
    const locked = await SeedStorage.readDeviceAccountsStrict();
    expect(locked[0]).toMatchObject({
      rootId: ROOT,
      userId: "u-5",
      namesLocked: true,
      tier: "VIP",
    });

    stub.__setLocked(false);
    const [account] = await SeedStorage.readDeviceAccountsStrict();
    expect(account).toMatchObject({ username: "alice", displayName: "Alice", tier: "VIP" });
  });

  it("moves a legacy shell's names into the item, read back, before rewriting the shell", async () => {
    const legacy = [{ rootId: ROOT, userId: "u-5", username: "bob", tier: "FREE" }];
    await AsyncStorage.setItem("anchat-device-accounts-v5", JSON.stringify(legacy));
    stub.__setLocked(true);
    // Locked: the names cannot be sealed; the shell keeps them (never in neither place).
    await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow();
    expect(JSON.parse((await AsyncStorage.getItem("anchat-device-accounts-v5"))!)).toEqual(legacy);

    stub.__setLocked(false);
    const [moved] = await SeedStorage.readDeviceAccountsStrict();
    expect(moved).toMatchObject({ rootId: ROOT, userId: "u-5", username: "bob", tier: "FREE" });
    // The old list goes once the names are in the item; the phone store keeps the attributes.
    expect(await AsyncStorage.getItem("anchat-device-accounts-v5")).toBeNull();
    expect(JSON.parse((await AsyncStorage.getItem("anchat-device-attributes-v1"))!)).toEqual({
      [ROOT]: { tier: "FREE" },
    });
  });
});

describe("the drain and the unlock, the nits", () => {
  const ROOT = "9999aaaabbbbcccc";
  let f: LocalDbFixture;
  let vault: HistoryVault;

  beforeEach(async () => {
    f = await makeLocalDb();
    vault = await openAtRestLayout(
      {
        getFresh: (sql, args) => f.db.getFresh(sql, (args ?? []) as never),
        execute: (sql, args) => f.db.execute(sql, (args ?? []) as never),
      },
      ROOT,
      nativeHistoryKeySource,
    );
  });
  afterEach(async () => {
    forgetHistoryVault(ROOT);
    await f.close();
  });

  const insert = (id: string, content: string) =>
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES (?, 'c1', 'me', ?, '2026-11-23T10:00:00.000Z')`,
      )
      .run(id, content);

  it("names a value that does not open once, steps over it, and drains the rest", async () => {
    const errors = jest.spyOn(logger, "error");
    vault.lock();
    insert("m-good", vault.sealText("a body"));
    insert("m-bad", INBOX_PREFIX + Buffer.from("not a seal of this inbox").toString("base64"));
    insert("m-good-2", vault.sealText("another body"));
    stub.__setLocked(false);
    expect(await vault.unlock()).toBe("open");

    const first = await drainHistory(f.db, vault);
    expect(first).toMatchObject({ outcome: "drained", values: 2, refused: 1 });
    // MUTATION (the refusal thrown): the drain fails at every unlock and the rest stays inbox.
    // The value set aside is not asked for again: the next drain takes no turn on the lane.
    const turns = jest.spyOn(f.db, "runInTransaction");
    const second = await drainHistory(f.db, vault);
    expect(second).toEqual({ outcome: "drained", values: 0, batches: 0, refused: 0 });
    expect(turns).not.toHaveBeenCalled();
    turns.mockRestore();
    const named = errors.mock.calls.filter(c => c[0] === "atrest.drain_value_refused");
    expect(named).toHaveLength(1);
    // The row and the column, never the value.
    expect(JSON.stringify(named[0][1])).not.toContain("not a seal");
    errors.mockRestore();
  });

  it("a history key gone at an unlock reaches the refusal route, not only the log", async () => {
    const keyRefused = jest.fn();
    const unwire = wireHistoryVault(vault, {
      holdMediaKey: () => undefined,
      mediaLocked: () => undefined,
      drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
      keyRefused,
    });
    try {
      vault.lock();
      stub.__historyKeys().delete(ROOT);
      unlockRegisteredVaults("test");
      await new Promise(r => setTimeout(r, 0));
      await new Promise(r => setTimeout(r, 0));
      expect(keyRefused).toHaveBeenCalledTimes(1);
      expect((keyRefused.mock.calls[0][0] as HistoryKeyError).code).toBe("atrest.history_key_lost");
    } finally {
      unwire();
    }
  });

  it("a refused unlock leaves no key in memory: the read key is zeroed", async () => {
    const read: Uint8Array[] = [];
    const wrong: HistoryKeySource = {
      read: async () => {
        const key = new Uint8Array(32).fill(7);
        read.push(key);
        return key;
      },
      store: async () => undefined,
      delete: async () => undefined,
    };
    const row = f.raw
      .prepare("SELECT inbox_x25519_pub, inbox_mlkem_pub, inbox_secret_sealed FROM local_atrest")
      .get() as { inbox_x25519_pub: string; inbox_mlkem_pub: string; inbox_secret_sealed: string };
    const { decodeInboxPublic } = await import("@/data/crypto/v2/historyVault");
    const other = new HistoryVault(
      "deadbeefdeadbeef",
      decodeInboxPublic(row.inbox_x25519_pub, row.inbox_mlkem_pub),
      row.inbox_secret_sealed,
      wrong,
    );
    await expect(other.unlock()).rejects.toMatchObject({ code: "atrest.history_key_wrong" });
    expect(read).toHaveLength(1);
    expect(read[0].every(b => b === 0)).toBe(true);
  });

  it("the infra's unlock event is named `history_unlocked`", () => {
    expect(HISTORY_UNLOCKED).toBe("history_unlocked");
  });
});

describe("the render side meets the lock as a wait", () => {
  it("the vault's event and the render hooks' topic are one name", async () => {
    const { HISTORY_UNLOCKED_TOPIC } = await import("@/presentation/hooks/historyLocked");
    expect(HISTORY_UNLOCKED_TOPIC).toBe(HISTORY_UNLOCKED);
  });

  it("a locked media load is `locked`, re-armed by the unlock alone", async () => {
    const { classifyMediaLoadFailure, rearms } = await import("@/shared/mediaLoadFailure");
    const { PlainMediaError } = await import("@/shared/plainMedia");
    // MUTATION (read as `no_connection`): a reconnect downloads it again, locked, for ever.
    expect(classifyMediaLoadFailure(new HistoryLockedError("the file key")).kind).toBe("locked");
    expect(classifyMediaLoadFailure(new PlainMediaError("media.locked", "locked")).kind).toBe(
      "locked",
    );
    expect(rearms("locked", "history_unlocked")).toBe(true);
    expect(rearms("locked", "reconnected")).toBe(false);
    expect(rearms("no_connection", "history_unlocked")).toBe(false);
  });

  it("a search scan stops by the lock's name, never counting rows as unsearchable", async () => {
    const { scanConversation } = await import("@/features/chats/search/conversationSearch");
    const progress = jest.fn();
    await expect(
      scanConversation({
        conversationId: "c1",
        foldedQuery: "hello",
        deps: {
          listPage: async () =>
            [{ message_id: "m1", version_id: null, sender_id: "u", sent_at: "x" }] as never,
          cached: () => undefined,
          open: async () => {
            throw new HistoryLockedError("a body");
          },
        },
        isCancelled: () => false,
        onProgress: progress,
      }),
    ).rejects.toBeInstanceOf(HistoryLockedError);
    expect(progress).not.toHaveBeenCalled();
  });
});
