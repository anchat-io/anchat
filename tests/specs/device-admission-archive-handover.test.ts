/**
 * A device approved into the account is handed its history keys in ONE package, with the
 * account's hand-over to it (`queueArchiveKeyPackage`, `archive.keys`): the approval itself
 * queues no key.
 *
 * It used to queue one `archivekey.distribute` row per key held, behind the roster link, sealed
 * to the new device alone: a chain read, a trust read, a sealing and a call per key, each named
 * in the clear to the server. A row of that retired shape (`key_id`, `device_ids`,
 * `devices_listed_at`) still queued when this build arrives is refused by name and closed
 * (`handover_unreadable`), and the rows beside it are read: the new device asks for those keys.
 *
 * REAL: `approveJoinRequest` over SQLite with the outbox, the row reader and the reconcile's
 * read of the queued rows. SCRIPTED: the roster chain (its own helpers).
 */
import {
  ArchiveHandOverUnreadableError,
  HANDOVER_KEY,
  HANDOVER_UNREADABLE,
  readArchiveHandOver,
  readQueuedHandOvers,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { approveJoinRequest } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { rosterEntryFor } from "@/data/crypto/v2/roster";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, genesis, headOf, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x51);
const USER = alice.userId;
const phone = testDevice(alice, "ios-PHONE", 0xa1);
const newPhone = testDevice(alice, "android-NEW", 0xa3);
const NOW = "2026-09-25T10:01:00.000Z";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

const txDb = () => ({
  runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => {
    db.raw.exec("BEGIN");
    try {
      const result = await fn(db.tx() as never);
      db.raw.exec("COMMIT");
      return result;
    } catch (err) {
      db.raw.exec("ROLLBACK");
      throw err;
    }
  },
});

const rawKey = (n: number) => new Uint8Array(32).fill(n);

async function hold(conversationId: string, n: number): Promise<string> {
  const keyId = toBase64(archiveKeyId(rawKey(n)));
  await new ArchiveKeyRepository(db).save(
    {
      conversation_id: conversationId,
      key_id: keyId,
      sealed_key: toBase64(rawKey(n)),
      created_at: `2026-09-2${n % 10}T00:00:00.000Z`,
      group_state_hash: toBase64(new Uint8Array(32).fill(100 + n)),
    },
    db.tx() as never,
  );
  return keyId;
}

async function approve() {
  await approveJoinRequest(
    {
      userId: USER,
      deviceId: newPhone.deviceId,
      entry: rosterEntryFor(newPhone.credential),
      head: headOf(alice, [genesis(alice, phone)]),
      cosigner: cosignerOf(alice, phone),
      nowIso: NOW,
      issuedAt: "2026-09-26T00:00:00.000Z",
      rosterExpiresAt: "2026-10-26T00:00:00.000Z",
      groupsToRekey: [],
      profileAtRemoval: null,
    },
    {
      db: txDb(),
      outbox: new OutboxRepository(db, USER),
      accountIdentity: alice.identity,
      ownRoster: { acknowledgeDevice: async () => {}, contestDevice: async () => {} },
      joinRequests: new AccountJoinRequestRepository(db),
      rekeyOwed: { owe: async () => {} },
    },
  );
}

const rows = () =>
  db.getAll<{ outbox_id: string; op: string; payload: string }>(
    `SELECT outbox_id, op, payload FROM outbox ORDER BY rowid`,
  );

/** A hand-over row's payload of the retired device-admission shape. */
const retired = (keyId: string) => ({
  conversation_id: "group-1",
  [HANDOVER_KEY]: {
    user_ids: [USER],
    key_id: keyId,
    device_ids: [newPhone.deviceId],
    devices_listed_at: 2,
  },
});

describe("an approval queues the roster link alone", () => {
  it("no archivekey.distribute row, whatever keys this device holds", async () => {
    await hold("group-1", 1);
    await hold("group-1", 2);
    await hold("room-conv-1", 3);
    await approve();
    // The keys go with the account's hand-over to the device, in one package.
    expect((await rows()).map(r => r.op)).toEqual(["device.approve"]);
  });
});

describe("a row of the retired device-admission shape", () => {
  it("is refused by name, never read as a row sealed to the account's devices", () => {
    // MUTATION: the old shape read as a normal row — sealed to every device of the account.
    expect(() => readArchiveHandOver(retired("k"))).toThrow(ArchiveHandOverUnreadableError);
    expect(() => readArchiveHandOver(retired("k"))).toThrow(/retired device-admission shape/);
    // A device list alone is the same retired shape.
    expect(() =>
      readArchiveHandOver({
        conversation_id: "group-1",
        [HANDOVER_KEY]: { user_ids: [USER], device_ids: ["d"], devices_listed_at: 2 },
      }),
    ).toThrow(ArchiveHandOverUnreadableError);
  });

  it("is closed handover_unreadable by the reconcile's read, and the rows beside it are read", async () => {
    const closed: Array<{ id: string; why: string }> = [];
    const read = await readQueuedHandOvers(
      [
        { outbox_id: "old", payload: JSON.stringify(retired("k")) },
        {
          outbox_id: "minted",
          payload: JSON.stringify({
            conversation_id: "group-1",
            [HANDOVER_KEY]: { user_ids: ["bob"], minted_key_id: "m" },
          }),
        },
      ],
      async (id, why) => void closed.push({ id, why }),
    );
    expect(closed).toHaveLength(1);
    expect(closed[0].id).toBe("old");
    expect(closed[0].why).toMatch(new RegExp(`^${HANDOVER_UNREADABLE}: `));
    expect(read.map(r => [r.outboxId, r.request])).toEqual([
      ["minted", { user_ids: ["bob"], minted_key_id: "m" }],
    ]);
  });
});
