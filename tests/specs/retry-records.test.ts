/**
 * What a device remembers so it can answer a retry (migration 0117) — on real SQLite, foreign keys and all.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  GroupMessageKeyRepository,
  MessageAddressedDeviceRepository,
} from "@/data/repositories/RetryRecordRepositories";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES ('dm', 'DIRECT', 'me', 't', 't')`,
    )
    .run();
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, encryption_version, version_id)
       VALUES ('m1', 'dm', 'me', 'anc3:x', 't', 4, 'v1')`,
    )
    .run();
});
afterEach(() => f.close());

const addressedRows = () =>
  f.raw
    .prepare(
      `SELECT message_id, version_id, device_id, session_id FROM message_addressed_devices
        ORDER BY device_id`,
    )
    .all();

describe("who a version was meant for", () => {
  it("is recorded for a stored row, and keeps a session once known", async () => {
    const repo = new MessageAddressedDeviceRepository(f.db as never);
    await f.db.runInTransaction(tx =>
      repo.record(
        "m1",
        "v1",
        [
          { deviceId: "ios-bob", sessionId: "s-1" },
          { deviceId: "android-bob", sessionId: null },
        ],
        tx,
      ),
    );
    // A sibling's open later knows the list and not the sessions.
    await f.db.runInTransaction(tx =>
      repo.record("m1", "v1", [{ deviceId: "ios-bob", sessionId: null }], tx),
    );
    // MUTATION: replaced on the second record — the sealing device forgets
    // which session the message rode, and re-handshakes when it should not.
    expect(addressedRows()).toEqual([
      { message_id: "m1", version_id: "v1", device_id: "android-bob", session_id: null },
      { message_id: "m1", version_id: "v1", device_id: "ios-bob", session_id: "s-1" },
    ]);
    expect(await repo.forVersion("m1", "v1")).toEqual([
      { deviceId: "android-bob", sessionId: null },
      { deviceId: "ios-bob", sessionId: "s-1" },
    ]);
  });

  it("is never recorded for a row a writer refused", async () => {
    const repo = new MessageAddressedDeviceRepository(f.db as never);
    // MUTATION: unguarded — a foreign-key failure rolls back the whole sync
    // page, or a record outlives a row that was never stored.
    await f.db.runInTransaction(tx =>
      repo.record("not-stored", "v1", [{ deviceId: "ios-bob", sessionId: null }], tx),
    );
    expect(addressedRows()).toEqual([]);
  });

  it("goes with its message", async () => {
    const repo = new MessageAddressedDeviceRepository(f.db as never);
    await f.db.runInTransaction(tx =>
      repo.record("m1", "v1", [{ deviceId: "ios-bob", sessionId: "s-1" }], tx),
    );
    f.raw.prepare(`DELETE FROM messages WHERE message_id = 'm1'`).run();
    // MUTATION: no cascade — a wiped conversation still says who its messages
    // were for.
    expect(addressedRows()).toEqual([]);
  });
});

describe("the key of a group message this device authored", () => {
  const row = {
    message_id: "m1",
    version_id: "v1",
    conversation_id: "dm",
    epoch: 2,
    message_number: 6,
    sealed_key: "sealed",
    signing_public: "spk",
    group_state_hash: "gsh",
    log_rev: null,
    log_hash: null,
    created_at: "2026-10-01T00:00:00.000Z",
  };

  it("is kept with its message, and goes with it", async () => {
    const repo = new GroupMessageKeyRepository(f.db as never);
    await f.db.runInTransaction(tx => repo.save(row, tx));
    expect(await repo.find("m1", "v1", 2)).toEqual(row);
    f.raw.prepare(`DELETE FROM messages WHERE message_id = 'm1'`).run();
    expect(await repo.find("m1", "v1", 2)).toBeNull();
  });

  it("a message sealed again under another epoch keeps BOTH keys, each answered for its own epoch", async () => {
    const repo = new GroupMessageKeyRepository(f.db as never);
    await f.db.runInTransaction(async tx => {
      await repo.save(row, tx);
      // MUTATION: keyed by (message, version) alone — the second key is dropped on conflict.
      await repo.save({ ...row, epoch: 3, sealed_key: "sealed-3", message_number: 0 }, tx);
    });
    expect((await repo.find("m1", "v1", 2))?.sealed_key).toBe("sealed");
    expect((await repo.find("m1", "v1", 3))?.sealed_key).toBe("sealed-3");
    expect(await repo.find("m1", "v1", 4)).toBeNull();
  });

  it("is pruned past the life of a body, and not before", async () => {
    const repo = new GroupMessageKeyRepository(f.db as never);
    await f.db.runInTransaction(tx => repo.save(row, tx));
    expect(
      await f.db.runInTransaction(tx => repo.pruneBefore("2026-09-30T00:00:00.000Z", tx)),
    ).toBe(0);
    expect(
      await f.db.runInTransaction(tx => repo.pruneBefore("2026-10-02T00:00:00.000Z", tx)),
    ).toBe(1);
    expect(await repo.find("m1", "v1", 2)).toBeNull();
  });
});

describe("a message deleted for everyone", () => {
  it("forgets what it remembered to answer a retry — its row stays, as a tombstone", async () => {
    const { MessageRepository } = await import("@/data/repositories/MessageRepository");
    const addressed = new MessageAddressedDeviceRepository(f.db as never);
    const keys = new GroupMessageKeyRepository(f.db as never);
    await f.db.runInTransaction(async tx => {
      await addressed.record("m1", "v1", [{ deviceId: "ios-bob", sessionId: "s-1" }], tx);
      await keys.save(
        {
          message_id: "m1",
          version_id: "v1",
          conversation_id: "dm",
          epoch: 1,
          message_number: 0,
          sealed_key: "sealed",
          signing_public: "spk",
          group_state_hash: "gsh",
          log_rev: null,
          log_hash: null,
          created_at: "2026-10-01T00:00:00.000Z",
        },
        tx,
      );
    });
    await f.db.runInTransaction(tx =>
      new MessageRepository(f.db as never).deleteFromSync("m1", "2026-10-02T00:00:00.000Z", 9, tx),
    );
    // MUTATION: kept — the key to a deleted message, with nothing left to
    // answer, stays on the device for 30 days.
    expect(addressedRows()).toEqual([]);
    expect(await keys.find("m1", "v1", 1)).toBeNull();
  });
});
