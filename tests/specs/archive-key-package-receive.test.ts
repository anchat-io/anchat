/**
 * The new device's side of the history-key package (`archiveKeysDelivery.ts`, and the era
 * claims and owed opens `reconcileArchive` settles).
 *
 *   1. a part from this account's own device stores every key readable with its era unknown,
 *      writes a claim per era and owes each conversation one reconcile, in the deposit's
 *      transaction; from another account nothing; a key whose id is not its hash is dropped
 *      alone;
 *   2. the reconcile vouches a claim against this device's own chain (era written, claim
 *      gone), drops a claim no verified chain vouches (the key stays readable only), and keeps
 *      a claim while the chain is not verified;
 *   3. the reconcile settles the owed open after its reopen step, rows still shut or not, and
 *      keeps it when it threw before;
 *   4. the owed opens are queued in the order the chat list shows them, at every boot too.
 */
jest.mock("@/core/use-cases/archive/receiveArchiveMessage", () => ({
  receiveArchiveMessage: jest.fn(),
}));

import { randomBytes } from "node:crypto";

import { cutArchiveKeyPackage, type PackagedKey } from "@/data/crypto/v2/archiveKeyPackage";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";
import {
  ARCHIVE_PACKAGE_APPLIED,
  applyArchiveKeysPart,
  queueOwedArchiveOpens,
} from "@/infrastructure/delivery/archiveKeysDelivery";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  GROUP,
  ME,
  archiveReconcileHarness,
  installReader,
  storeWaiting,
} from "../helpers/archiveReconcileHarness";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const OTHER = "other-account";
const PACKAGE = new Uint8Array(16).fill(9);
const hash = (n: number) => new Uint8Array(32).fill(100 + n);

const newKey = (era: Uint8Array | null): PackagedKey => {
  const key = new Uint8Array(randomBytes(32));
  return { keyId: toBase64(archiveKeyId(key)), key, groupStateHash: era ? toBase64(era) : null };
};

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("1. a part applied", () => {
  let f: LocalDbFixture;
  let repo: ArchiveKeyRepository;
  beforeEach(async () => {
    f = await makeLocalDb();
    repo = new ArchiveKeyRepository(f.db as never);
  });
  afterEach(() => f.close());

  const apply = (from: string, part: Uint8Array) =>
    f.db.runInTransaction(tx =>
      applyArchiveKeysPart(
        { sender: { userId: from, deviceId: "old-phone" }, body: { inner: part } as never },
        tx,
        {
          selfUserId: ME,
          archiveKeys: repo,
          handover: new OwnHandoverRepository(f.db as never),
          sealKey: async key => `sealed:${toBase64(key)}`,
          now: () => new Date("2026-12-09T10:00:00.000Z"),
        },
      ),
    );
  const stored = () =>
    f.raw
      .prepare(
        `SELECT conversation_id, key_id, group_state_hash FROM archive_keys ORDER BY conversation_id, key_id`,
      )
      .all();
  const claims = () =>
    f.raw
      .prepare(
        `SELECT conversation_id, key_id, group_state_hash, claimed_by_user_id FROM archive_key_era_claims ORDER BY conversation_id, key_id`,
      )
      .all();
  const owed = () =>
    (
      f.raw
        .prepare(`SELECT conversation_id FROM archive_open_owed ORDER BY conversation_id`)
        .all() as Array<{
        conversation_id: string;
      }>
    ).map(r => r.conversation_id);

  it("from this account's own device: keys stored readable with no era, claims kept, each conversation owed", async () => {
    const a1 = newKey(hash(1));
    const a2 = newKey(null);
    const b1 = newKey(hash(2));
    const [part] = cutArchiveKeyPackage(
      [
        { conversationId: "g-a", keys: [a1, a2] },
        { conversationId: "g-b", keys: [b1] },
      ],
      PACKAGE,
    );
    const told: string[] = [];
    f.emitter.on(ARCHIVE_PACKAGE_APPLIED, () => void told.push(ARCHIVE_PACKAGE_APPLIED));
    expect(await apply(ME, part)).toMatchObject({
      kind: "applied",
      keys: 3,
      conversations: 2,
      claims: 2,
    });
    expect(stored()).toEqual(
      [
        { conversation_id: "g-a", key_id: a1.keyId, group_state_hash: null },
        { conversation_id: "g-a", key_id: a2.keyId, group_state_hash: null },
        { conversation_id: "g-b", key_id: b1.keyId, group_state_hash: null },
      ].sort((x, y) => (x.conversation_id + x.key_id).localeCompare(y.conversation_id + y.key_id)),
    );
    expect(claims()).toEqual([
      {
        conversation_id: "g-a",
        key_id: a1.keyId,
        group_state_hash: a1.groupStateHash,
        claimed_by_user_id: ME,
      },
      {
        conversation_id: "g-b",
        key_id: b1.keyId,
        group_state_hash: b1.groupStateHash,
        claimed_by_user_id: ME,
      },
    ]);
    expect(owed()).toEqual(["g-a", "g-b"]);
    await new Promise(r => setTimeout(r, 0));
    expect(told).toEqual([ARCHIVE_PACKAGE_APPLIED]);
  });

  it("from another account: nothing stored, nothing claimed, nothing owed", async () => {
    const [part] = cutArchiveKeyPackage(
      [{ conversationId: "g-a", keys: [newKey(hash(1))] }],
      PACKAGE,
    );
    // MUTATION (sender rule `contact-or-own`, or the check removed): a contact plants keys.
    expect(await apply(OTHER, part)).toEqual({ kind: "not-own" });
    expect([stored(), claims(), owed()]).toEqual([[], [], []]);
  });

  it("a key whose id is not its hash is dropped alone", async () => {
    const good = newKey(hash(1));
    const bad = { ...newKey(hash(1)), keyId: newKey(null).keyId };
    const [part] = cutArchiveKeyPackage([{ conversationId: "g-a", keys: [good, bad] }], PACKAGE);
    expect(await apply(ME, part)).toMatchObject({ kind: "applied", keys: 1, refused: 1 });
    expect(stored()).toEqual([
      { conversation_id: "g-a", key_id: good.keyId, group_state_hash: null },
    ]);
  });

  it("each part applied is recorded in its own transaction; a second package is counted apart", async () => {
    const parts = cutArchiveKeyPackage(
      [{ conversationId: "g-a", keys: [newKey(hash(1))] }],
      new Uint8Array(16).fill(1),
    );
    const handover = new OwnHandoverRepository(f.db as never);
    const partRows = () =>
      f.raw
        .prepare(
          `SELECT package_id, part_index, part_count FROM own_handover_key_parts ORDER BY package_id`,
        )
        .all();
    // A part whose transaction rolls back leaves no part row behind, and no owed open.
    await expect(
      f.db.runInTransaction(async tx => {
        await applyArchiveKeysPart(
          { sender: { userId: ME, deviceId: "old-phone" }, body: { inner: parts[0] } as never },
          tx,
          {
            selfUserId: ME,
            archiveKeys: repo,
            handover,
            sealKey: async key => `sealed:${toBase64(key)}`,
            now: () => new Date(),
          },
        );
        throw new Error("the page failed after the part");
      }),
    ).rejects.toThrow("the page failed after the part");
    // MUTATION (recorded after the commit): a part counted that was never stored.
    expect([partRows(), owed()]).toEqual([[], []]);
    await apply(ME, parts[0]);
    // A second package (the primary's, after the admitter's) is its own id.
    const [other] = cutArchiveKeyPackage(
      [{ conversationId: "g-b", keys: [newKey(null)] }],
      new Uint8Array(16).fill(2),
    );
    await apply(ME, other);
    expect(partRows()).toEqual([
      { package_id: "01".repeat(16), part_index: 1, part_count: 1 },
      { package_id: "02".repeat(16), part_index: 1, part_count: 1 },
    ]);
    expect(owed()).toEqual(["g-a", "g-b"]);
  });

  it("a part of a format this build does not read is dropped by name", async () => {
    expect(await apply(ME, new Uint8Array([0, 0, 0, 1, 0x39]))).toEqual({
      kind: "unreadable",
      reason: "format-unknown",
    });
    expect(stored()).toEqual([]);
  });
});

describe("2-3. the reconcile settles what the package left", () => {
  let db: TestDb;
  let repo: ArchiveKeyRepository;
  const rowNumber = new Map<string, number>();
  beforeEach(() => {
    db = makeTestDb();
    repo = new ArchiveKeyRepository(db as never);
    rowNumber.clear();
    installReader(rowNumber);
  });
  afterEach(() => db.close());

  /** A key the package stored (no era), with the era it claimed, and the conversation owed. */
  async function fromPackage(era: Uint8Array): Promise<string> {
    const k = newKey(era);
    await db.runInTransaction(async tx => {
      await repo.save(
        {
          conversation_id: GROUP,
          key_id: k.keyId,
          sealed_key: "sealed",
          created_at: "2026-12-09T10:00:00.000Z",
          group_state_hash: null,
        },
        tx as never,
      );
      await repo.saveEraClaim(
        {
          conversation_id: GROUP,
          key_id: k.keyId,
          group_state_hash: k.groupStateHash!,
          claimed_by_user_id: ME,
          created_at: "2026-12-09T10:00:00.000Z",
        },
        tx as never,
      );
      await repo.oweOpen(GROUP, "2026-12-09T10:00:00.000Z", tx as never);
    });
    return k.keyId;
  }

  function reconciler(chain: unknown) {
    const h = archiveReconcileHarness(db, new Set(["a", "b", ME]));
    const internals = h.crypto as unknown as { config: () => Promise<Record<string, unknown>> };
    const loaded = internals.config.bind(h.crypto);
    internals.config = async () => ({ ...(await loaded()), archiveKeys: repo });
    jest
      .spyOn(GroupMessageCryptoAdapter.prototype as never, "chainFor")
      .mockResolvedValue(chain as never);
    return h;
  }
  const verified = {
    kind: "verified",
    head: hash(1),
    hashes: [hash(0), hash(1)],
    membersAt: [[{ userId: "a" }], [{ userId: "a" }, { userId: ME }]],
    members: [{ userId: "a" }, { userId: ME }],
  };
  const eraOf = (keyId: string) =>
    (
      db.raw
        .prepare(`SELECT group_state_hash AS h FROM archive_keys WHERE key_id = ?`)
        .get(keyId) as { h: string | null }
    ).h;
  const claimOf = (keyId: string) =>
    db.raw.prepare(`SELECT key_id FROM archive_key_era_claims WHERE key_id = ?`).get(keyId);
  const owedRows = () => db.raw.prepare(`SELECT conversation_id FROM archive_open_owed`).all();

  it("vouches a claim of an era this account was in: the era written, the claim gone", async () => {
    const keyId = await fromPackage(hash(1));
    await reconciler(verified).crypto.reconcile(GROUP);
    // MUTATION (era written without vouching): see the next case, which then turns writable.
    expect(eraOf(keyId)).toBe(toBase64(hash(1)));
    expect(claimOf(keyId)).toBeUndefined();
  });

  it("an era this account was not in: the key stays readable only and the claim goes", async () => {
    // A state this device's chain never held: no state of it vouches this account.
    const keyId = await fromPackage(hash(7));
    await reconciler(verified).crypto.reconcile(GROUP);
    // MUTATION (era written without vouching): the key becomes writable past a removal.
    expect(eraOf(keyId)).toBeNull();
    expect(claimOf(keyId)).toBeUndefined();
  });

  it("a chain not verified yet keeps the claim", async () => {
    const keyId = await fromPackage(hash(1));
    await reconciler({ kind: "empty" }).crypto.reconcile(GROUP);
    // MUTATION (an unverified chain read as a refusal): the claim is lost, and the key never
    //   becomes writable — the first send mints in every group.
    expect(eraOf(keyId)).toBeNull();
    expect(claimOf(keyId)).toEqual({ key_id: keyId });
  });

  it("settles the owed open after the reopen step even with rows still shut", async () => {
    await fromPackage(hash(1));
    // A row whose key is in no package: it stays shut.
    storeWaiting(db, rowNumber, ["a"]);
    await reconciler(verified).crypto.reconcile(GROUP);
    // MUTATION (settled only when nothing is shut): the arrival waits on a key nobody holds.
    expect(owedRows()).toEqual([]);
  });

  it("keeps the owed open when the reconcile threw before its reopen", async () => {
    await fromPackage(hash(1));
    const h = reconciler(verified);
    const internals = h.crypto as unknown as { config: () => Promise<Record<string, unknown>> };
    const loaded = internals.config.bind(h.crypto);
    internals.config = async () => ({
      ...(await loaded()),
      rpc: {
        invoke: async () => {
          throw new Error("the socket closed");
        },
      },
    });
    await expect(h.crypto.reconcile(GROUP)).rejects.toThrow("the socket closed");
    expect(owedRows()).toEqual([{ conversation_id: GROUP }]);
  });
});

describe("4. the owed opens, in the order the chat list shows them", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(() => f.close());

  const conv = (id: string, at: string | null) =>
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, last_message_at)
         VALUES (?, 'GROUP', 'ACTIVE', 'x', 't', 't', ?)`,
      )
      .run(id, at);
  const owe = (id: string) =>
    f.raw
      .prepare(`INSERT INTO archive_open_owed (conversation_id, created_at) VALUES (?, 't')`)
      .run(id);

  it("pinned first, then the newest activity, a room right after its group by its own order", async () => {
    conv("old", "2026-12-01T00:00:00.000Z");
    conv("new", "2026-12-08T00:00:00.000Z");
    conv("pinned", "2026-11-01T00:00:00.000Z");
    conv("quiet", null);
    conv("room-2", "2026-12-09T00:00:00.000Z");
    conv("room-1", null);
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, sort_order, created_by, created_at)
         VALUES ('r1', 'room-1', 'old', 'one', 1, 'x', 't'), ('r2', 'room-2', 'old', 'two', 2, 'x', 't')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO conversation_pins (pin_id, conversation_id, user_id, pinned_at) VALUES ('p', 'pinned', ?, 't')`,
      )
      .run(ME);
    for (const id of ["room-2", "quiet", "room-1", "old", "pinned", "new"]) owe(id);
    const repo = new ArchiveKeyRepository(f.db as never);
    // MUTATION (by conversation id): the chats on the screen open last.
    expect(await repo.listOpenOwed(ME)).toEqual([
      "pinned",
      "new",
      "old",
      "room-1",
      "room-2",
      "quiet",
    ]);
  });

  it("queued in that order at boot, and told their key arrived when a part lands", async () => {
    const requested: string[] = [];
    const arrived: string[] = [];
    const deps = {
      listOwed: async () => ["pinned", "new", "old"],
      requestReconcile: (id: string) => void requested.push(id),
      keyArrived: (id: string) => void arrived.push(id),
    };
    // MUTATION (not re-queued at boot): a kill between the package and the reconciles leaves
    //   the arrival waiting for ever.
    expect(await queueOwedArchiveOpens("boot", deps)).toBe(3);
    expect(requested).toEqual(["pinned", "new", "old"]);
    expect(arrived).toEqual([]);
    await queueOwedArchiveOpens("package", deps);
    expect(arrived).toEqual(["pinned", "new", "old"]);
  });
});
