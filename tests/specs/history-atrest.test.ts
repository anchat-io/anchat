/**
 * At-rest keys in two tiers (`historyVault.ts`).
 *
 *  - a history value written while the device is locked takes the INBOX form, sealed to the
 *    account's inbox key; written unlocked, the history form under the history key;
 *  - a locked read fails BY NAME (`HistoryLockedError`) and waits: the outbox holds the row
 *    without spending an attempt, the own-copy opener never calls the lock "unreadable";
 *  - the unlock drain re-seals every inbox value under the history key, atomically per batch
 *    (a lock mid-batch rolls the batch back) and resumably (the next unlock finishes it);
 *  - at-rest layout 1 is refused by name: a database holding an identity and no layout row, a
 *    body under the wrap key (`anc2:`), a seed stored in the clear. Nothing is converted.
 *  - the seed opens only unlocked; what a locked phone signs with is the kept identity.
 */
import * as deviceKey from "anchat-device-key";
import * as SecureStore from "expo-secure-store";

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  HISTORY_PREFIX,
  HistoryLockedError,
  HistoryValueError,
  INBOX_PREFIX,
  forgetHistoryVault,
  type HistoryVault,
} from "@/data/crypto/v2/historyVault";
import { sealMessageContent } from "@/data/crypto/v2/secretStore";
import { openAtRestLayout, LAYOUT_UNSUPPORTED_MESSAGE } from "@/infrastructure/db/atRestLayout";
import { DbKeyError } from "@/infrastructure/db/dbKey";
import { DRAIN_BATCH, drainHistory } from "@/infrastructure/db/historyDrain";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { HISTORY_LOCKED_REASON, waitOf } from "@/infrastructure/sync/outboxWait";
import { SeedStorage, SeedLayoutUnsupportedError } from "@/data/crypto/mnemonic/SeedStorage";
import { loadAccountIdentity, loadAccountPublicKey } from "@/data/crypto/v2/accountIdentityStore";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { KeychainLockedError } from "@/shared/keychain/keychainLock";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { OwnCopyUnreadableError } from "@/infrastructure/crypto/DirectMessageCrypto";
import { encodeMessageBody } from "@/data/crypto/v2/messageBody";
import type { DirectMessageCryptoConfig } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const stub = deviceKey as unknown as {
  __setLocked: (locked: boolean) => void;
  __resetHistory: () => void;
  __historyKeys: () => Map<string, Uint8Array>;
};

const ROOT = "0123456789abcdef";

beforeAll(() => runRngHealthCheck());

let f: LocalDbFixture;
let vault: HistoryVault;

const atRestDb = (fx: LocalDbFixture) => ({
  getFresh: <T>(sql: string, args?: readonly unknown[]) =>
    fx.db.getFresh<T>(sql, (args ?? []) as never),
  execute: (sql: string, args?: readonly unknown[]) => fx.db.execute(sql, (args ?? []) as never),
});

beforeEach(async () => {
  stub.__resetHistory();
  f = await makeLocalDb();
  vault = await openAtRestLayout(atRestDb(f), ROOT, nativeHistoryKeySource);
});

afterEach(async () => {
  forgetHistoryVault(ROOT);
  await f.close();
});

function insertMessage(id: string, content: string) {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES (?, 'c1', 'me', ?, '2026-11-23T10:00:00.000Z')`,
    )
    .run(id, content);
}

const contentOf = (id: string) =>
  (
    f.raw.prepare("SELECT encrypted_content AS c FROM messages WHERE message_id = ?").get(id) as {
      c: string;
    }
  ).c;

function lockDevice() {
  stub.__setLocked(true);
  vault.lock();
}

async function unlockDevice() {
  stub.__setLocked(false);
  expect(await vault.unlock()).toBe("open");
}

describe("a new database gets layout 2, and its vault opens unlocked", () => {
  it("writes one layout row with the inbox key's public half and the secret sealed under H", () => {
    const row = f.raw.prepare("SELECT * FROM local_atrest").get() as Record<string, unknown>;
    expect(row.layout).toBe(2);
    expect(String(row.inbox_secret_sealed).startsWith(HISTORY_PREFIX)).toBe(true);
    expect(String(row.inbox_secret_sealed).startsWith(INBOX_PREFIX)).toBe(false);
    expect(stub.__historyKeys().has(ROOT)).toBe(true);
    expect(vault.isOpen()).toBe(true);
  });

  it("refuses to create a layout while the device is locked (it waits for the unlock)", async () => {
    const other = await makeLocalDb();
    stub.__setLocked(true);
    await expect(
      openAtRestLayout(atRestDb(other), "fedcba9876543210", nativeHistoryKeySource),
    ).rejects.toBeInstanceOf(HistoryLockedError);
    expect(other.raw.prepare("SELECT COUNT(*) AS n FROM local_atrest").get()).toEqual({ n: 0 });
    await other.close();
  });

  it("opens an existing layout locked, the vault closed (nothing refused)", async () => {
    forgetHistoryVault(ROOT);
    stub.__setLocked(true);
    const reopened = await openAtRestLayout(atRestDb(f), ROOT, nativeHistoryKeySource);
    expect(reopened.isOpen()).toBe(false);
  });
});

describe("a locked write takes the inbox form", () => {
  it("seals under H unlocked and to the inbox key locked; both open only unlocked", async () => {
    const unlocked = vault.sealText("written unlocked");
    expect(unlocked.startsWith(HISTORY_PREFIX)).toBe(true);
    expect(unlocked.startsWith(INBOX_PREFIX)).toBe(false);

    lockDevice();
    const locked = vault.sealText("written locked");
    expect(locked.startsWith(INBOX_PREFIX)).toBe(true);
    // MUTATION (a locked seal under a key kept in memory): the plaintext would open locked.
    expect(() => vault.openText(locked)).toThrow(HistoryLockedError);
    expect(() => vault.openText(unlocked)).toThrow(HistoryLockedError);

    await unlockDevice();
    expect(vault.openText(locked)).toBe("written locked");
    expect(vault.openText(unlocked)).toBe("written unlocked");
  });

  it("an own copy sealed by the DM adapter while locked is in the inbox form", async () => {
    const adapter = new DirectMessageCryptoAdapter(
      async () => ({ history: vault }) as unknown as DirectMessageCryptoConfig,
    );
    lockDevice();
    const sealed = await adapter.sealForSelf("hello from the lock screen");
    expect(sealed.startsWith(INBOX_PREFIX)).toBe(true);
    expect(await adapter.sealAttachmentKey("ab".repeat(32))).toMatch(/^anc3:i:/);
  });
});

describe("a locked read fails by name and waits", () => {
  it("the own copy's opener throws HistoryLockedError, never OwnCopyUnreadableError", async () => {
    const adapter = new DirectMessageCryptoAdapter(
      async () => ({ history: vault }) as unknown as DirectMessageCryptoConfig,
    );
    const own = vault.sealText(encodeMessageBody({ text: "kept" }));
    lockDevice();
    // MUTATION (the lock wrapped as unreadable): the send would be refused for good.
    await expect(adapter.openOwn(own)).rejects.toBeInstanceOf(HistoryLockedError);
    await unlockDevice();
    expect((await adapter.openOwn(own)).text).toBe("kept");
    await expect(adapter.openOwn(HISTORY_PREFIX + "AAAA")).rejects.toBeInstanceOf(
      OwnCopyUnreadableError,
    );
  });

  it("the outbox holds the row as a wait (no attempt spent), released by the unlock's reason", () => {
    const wait = waitOf(new HistoryLockedError("own copy"), { op: "message.create", sentCalls: 0 });
    expect(wait).not.toBeNull();
    expect(wait!.reason).toBe(HISTORY_LOCKED_REASON);
  });

  it("the media key is locked, not absent", () => {
    lockDevice();
    expect(() => vault.mediaKey()).toThrow(HistoryLockedError);
  });
});

describe("the unlock drain", () => {
  it("re-seals every inbox value under H, in batches, and leaves history values alone", async () => {
    lockDevice();
    const count = DRAIN_BATCH + 7;
    for (let i = 0; i < count; i++) insertMessage(`m-${i}`, vault.sealText(`body ${i}`));
    f.raw
      .prepare(
        `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encryption_key)
         VALUES ('a-1', 'm-0', 'IMAGE', ?)`,
      )
      .run(vault.sealText("cd".repeat(32)));
    await unlockDevice();
    insertMessage("m-history", vault.sealText("already history"));
    const before = contentOf("m-history");

    const outcome = await drainHistory(f.db, vault);
    expect(outcome).toEqual({ outcome: "drained", values: count + 1, batches: 3, refused: 0 });
    for (let i = 0; i < count; i++) {
      const c = contentOf(`m-${i}`);
      expect(c.startsWith(HISTORY_PREFIX) && !c.startsWith(INBOX_PREFIX)).toBe(true);
      expect(vault.openText(c)).toBe(`body ${i}`);
    }
    const key = (
      f.raw.prepare("SELECT encryption_key AS k FROM message_attachments").get() as { k: string }
    ).k;
    expect(key.startsWith(INBOX_PREFIX)).toBe(false);
    expect(vault.openText(key)).toBe("cd".repeat(32));
    expect(contentOf("m-history")).toBe(before);
    // Nothing left: a second drain finds nothing.
    expect(await drainHistory(f.db, vault)).toEqual({
      outcome: "drained",
      values: 0,
      batches: 0,
      refused: 0,
    });
  });

  it("is atomic per batch: a lock mid-batch rolls the whole batch back, and the next unlock resumes", async () => {
    lockDevice();
    for (let i = 0; i < 5; i++) insertMessage(`m-${i}`, vault.sealText(`body ${i}`));
    await unlockDevice();

    // The device locks after the third value of the batch is opened.
    const realOpen = vault.open.bind(vault);
    let opened = 0;
    const spy = jest.spyOn(vault, "open").mockImplementation((value, what) => {
      opened += 1;
      if (opened === 3) lockDevice();
      return realOpen(value, what);
    });
    const outcome = await drainHistory(f.db, vault);
    expect(outcome.outcome).toBe("locked");
    // MUTATION (an UPDATE per value outside the batch's transaction): two rows re-sealed.
    for (let i = 0; i < 5; i++) expect(contentOf(`m-${i}`).startsWith(INBOX_PREFIX)).toBe(true);
    spy.mockRestore();

    await unlockDevice();
    expect(await drainHistory(f.db, vault)).toMatchObject({ outcome: "drained", values: 5 });
    for (let i = 0; i < 5; i++) expect(vault.openText(contentOf(`m-${i}`))).toBe(`body ${i}`);
  });

  it("with nothing to move it takes no turn on the write lane: one read, no transaction", async () => {
    insertMessage("m-history", vault.sealText("already history"));
    const turns = jest.spyOn(f.db, "runInTransaction");
    const reads = jest.spyOn(f.db, "get");
    // MUTATION (every column asked in a transaction of its own): three turns for nothing.
    expect(await drainHistory(f.db, vault)).toEqual({
      outcome: "drained",
      values: 0,
      batches: 0,
      refused: 0,
    });
    expect(turns).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(1);
    turns.mockRestore();
    reads.mockRestore();
  });

  it("takes turns only for the columns that hold an inbox value", async () => {
    insertMessage("m-0", vault.sealText("history body"));
    lockDevice();
    f.raw
      .prepare(
        `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encryption_key)
         VALUES ('a-1', 'm-0', 'IMAGE', ?)`,
      )
      .run(vault.sealText("cd".repeat(32)));
    await unlockDevice();
    const turns = jest.spyOn(f.db, "runInTransaction");
    expect(await drainHistory(f.db, vault)).toMatchObject({ values: 1, batches: 1 });
    // The attachment's key column only: one batch that moved it, and none for the messages.
    expect(turns).toHaveBeenCalledTimes(1);
    turns.mockRestore();
  });

  it("an UPDATE is guarded by the value it read: a writer that changed the row wins", async () => {
    lockDevice();
    insertMessage("m-1", vault.sealText("old"));
    await unlockDevice();
    const realOpen = vault.open.bind(vault);
    const spy = jest.spyOn(vault, "open").mockImplementation((value, what) => {
      // A writer lands a newer version between the drain's read and its update.
      f.raw
        .prepare("UPDATE messages SET encrypted_content = ? WHERE message_id = 'm-1'")
        .run(vault.sealText("newer"));
      return realOpen(value, what);
    });
    await drainHistory(f.db, vault);
    spy.mockRestore();
    expect(vault.openText(contentOf("m-1"))).toBe("newer");
  });
});

describe("at-rest layout 1 is refused by name", () => {
  it("a database holding a device identity and no layout row", async () => {
    const old = await makeLocalDb();
    old.raw
      .prepare(
        `INSERT INTO device_prekey_secrets (device_id, kind, key_id, sealed_secret, created_at)
         VALUES ('d1', 'identity', 'k1', 'x', '2026-11-01T00:00:00.000Z')`,
      )
      .run();
    const refusal = await openAtRestLayout(
      atRestDb(old),
      "1111222233334444",
      nativeHistoryKeySource,
    ).catch(e => e);
    expect(refusal).toBeInstanceOf(DbKeyError);
    expect(refusal.code).toBe("atrest.layout_unsupported");
    expect(refusal.message).toContain(LAYOUT_UNSUPPORTED_MESSAGE);
    // Nothing converted: no layout row, no key minted for it.
    expect(old.raw.prepare("SELECT COUNT(*) AS n FROM local_atrest").get()).toEqual({ n: 0 });
    expect(stub.__historyKeys().has("1111222233334444")).toBe(false);
    await old.close();
  });

  it("a body sealed under the wrap key (`anc2:`)", () => {
    expect(() => vault.open("anc2:AAAA")).toThrow(HistoryValueError);
    expect(() => vault.open("anc2:AAAA")).toThrow(/layout 1/);
  });

  it("a seed stored in the clear", async () => {
    await SecureStore.setItemAsync(
      `anchat-seed-v5_${ROOT}`,
      Buffer.alloc(64, 7).toString("base64"),
    );
    await expect(SeedStorage.loadSeed(ROOT)).rejects.toBeInstanceOf(SeedLayoutUnsupportedError);
  });

  it("the history key gone under an existing layout is named, never minted again", async () => {
    forgetHistoryVault(ROOT);
    await nativeHistoryKeySource.delete(ROOT);
    const refusal = await openAtRestLayout(atRestDb(f), ROOT, nativeHistoryKeySource).catch(e => e);
    expect(refusal).toBeInstanceOf(DbKeyError);
    expect(refusal.code).toBe("atrest.history_key_lost");
    expect(stub.__historyKeys().has(ROOT)).toBe(false);
  });
});

describe("the seed opens only unlocked, and so does the account identity's secret", () => {
  const SEED_ROOT = "aaaabbbbccccdddd";
  const seed = new Uint8Array(64).map((_, i) => (i * 7 + 3) & 0xff);

  it("is stored sealed, refuses a locked read as the Keychain's lock, and seals I_acct apart", async () => {
    await SeedStorage.saveSeed(SEED_ROOT, seed.slice());
    const stored = await SecureStore.getItemAsync(`anchat-seed-v5_${SEED_ROOT}`);
    expect(stored!.startsWith("seedh1:")).toBe(true);
    // MUTATION (the seed in the clear in its item): its bytes would be readable without H.
    expect(stored).not.toContain(Buffer.from(seed).toString("base64"));
    expect(await SeedStorage.loadSeed(SEED_ROOT)).toEqual(seed);

    stub.__setLocked(true);
    await expect(SeedStorage.loadSeed(SEED_ROOT)).rejects.toBeInstanceOf(KeychainLockedError);
    expect(await SeedStorage.hasSeed(SEED_ROOT)).toBe(true);
    // MUTATION (I_acct kept after the first unlock): a locked phone would sign as the account.
    await expect(loadAccountIdentity(SEED_ROOT)).rejects.toBeInstanceOf(HistoryLockedError);
    expect(await loadAccountPublicKey(SEED_ROOT)).toEqual(deriveAccountIdentity(seed).publicKey);
    stub.__setLocked(false);
    const kept = await loadAccountIdentity(SEED_ROOT);
    expect(kept!.publicKey).toEqual(deriveAccountIdentity(seed).publicKey);
  });

  it("a body sealed with the history key opens through the vault (the SQL's own-copy prefix)", () => {
    // The render path and the SQL ask one prefix for both forms.
    expect(sealMessageContent("x", new Uint8Array(32).fill(1)).startsWith(HISTORY_PREFIX)).toBe(
      true,
    );
    expect(INBOX_PREFIX.startsWith(HISTORY_PREFIX)).toBe(true);
  });
});
