/**
 * A device approved into the account is handed every public-group key by the device that
 * approved it (option B).
 *
 * A device that joined an account waited for a public group's key until
 * another member's app came to the front. A device's admission (by code, or by a QR link, which
 * ends in the same approval) is an admission into every public group the account is in, and the
 * rule for a member's admission holds for it: "a key hand-over is a write". The approving device,
 * online by definition at the approval, queues in the approval's own transaction one
 * `archivekey.distribute` row per archive key it holds, children of the roster link's row, sealed
 * to the NEW device alone.
 *
 * REAL: `approveJoinRequest` over SQLite with the outbox and archive-key repositories, the row
 * reader, the coverage judgement and the adapter's own `prepareArchiveHandOver`. SCRIPTED: the
 * group chain, the account's roster as trust, and the pairwise sealing (tested on their own).
 */
import {
  ARCHIVE_HANDOVER_OP,
  ArchiveHandOverUnreadableError,
  archiveHandOverDeviceLimit,
  queuedHandOverCovers,
  readArchiveHandOver,
  releaseHandOversOnOwnRoster,
  HANDOVER_WAIT,
  type ArchiveHandOverRequest,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { OWN_ROSTER_RECORDED } from "@/data/crypto/v2/ownRosterDiff";
import { approveJoinRequest } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { rosterEntryFor } from "@/data/crypto/v2/roster";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, genesis, headOf, next, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x51);
const USER = alice.userId;
const phone = testDevice(alice, "ios-PHONE", 0xa1);
const tablet = testDevice(alice, "android-TABLET", 0xa2);
const newPhone = testDevice(alice, "android-NEW", 0xa3);
const NOW = "2026-09-25T10:01:00.000Z";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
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

async function approve(head = headOf(alice, [genesis(alice, phone)])) {
  await approveJoinRequest(
    {
      userId: USER,
      deviceId: newPhone.deviceId,
      entry: rosterEntryFor(newPhone.credential),
      head,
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
      archiveKeys: new ArchiveKeyRepository(db),
    },
  );
}

const rows = () =>
  db.getAll<{
    outbox_id: string;
    op: string;
    conversation_id: string | null;
    parent_outbox_id: string | null;
    payload: string;
  }>(`SELECT outbox_id, op, conversation_id, parent_outbox_id, payload FROM outbox ORDER BY rowid`);

describe("the approval queues the new device's keys in its own transaction", () => {
  it("one row per key held, every era of every conversation, behind the link, for the new device alone", async () => {
    const g1 = await hold("group-1", 1);
    const g2 = await hold("group-1", 2);
    const room = await hold("room-conv-1", 3);

    await approve();

    const all = await rows();
    const link = all.find(r => r.op === "device.approve");
    expect(link).toBeDefined();
    const handOvers = all.filter(r => r.op === ARCHIVE_HANDOVER_OP);
    // MUTATION: the approval queues the link alone (the bug) — no row; or the newest key per
    // conversation only — two rows, and the older era of group-1 stays shut on the new device.
    expect(
      handOvers.map(r => [
        r.conversation_id,
        readArchiveHandOver(JSON.parse(r.payload)).request.key_id,
      ]),
    ).toEqual([
      ["group-1", g1],
      ["group-1", g2],
      ["room-conv-1", room],
    ]);
    const linkVersion = (JSON.parse(link!.payload) as { roster_version: number }).roster_version;
    for (const row of handOvers) {
      // MUTATION: no parent — a row sent before the link lands seals to a device no roster lists.
      expect(row.parent_outbox_id).toBe(link!.outbox_id);
      const { request } = readArchiveHandOver(JSON.parse(row.payload));
      // MUTATION: no device limit — every sibling, which holds the key, sealed to again.
      expect(request).toEqual({
        user_ids: [USER],
        key_id: request.key_id,
        device_ids: [newPhone.deviceId],
        devices_listed_at: linkVersion,
      });
      // Never a minted key: the link's refusal must take no key back.
      expect(request.minted_key_id).toBeUndefined();
    }
  });

  it("a device the head already lists queues no link and no hand-over: its own approver handed it", async () => {
    await hold("group-1", 1);
    const g = genesis(alice, phone);
    const listed = next(alice, g, { add: [newPhone], by: phone });
    await approve(headOf(alice, [g, listed]));
    expect(await rows()).toEqual([]);
  });

  it("holding no key queues the link alone", async () => {
    await approve();
    expect((await rows()).map(r => r.op)).toEqual(["device.approve"]);
  });
});

describe("a row limited to devices", () => {
  const request: ArchiveHandOverRequest = {
    user_ids: [USER],
    key_id: "k",
    device_ids: ["new"],
    devices_listed_at: 4,
  };
  const roster = (version: number, devices: string[]) => ({
    rosterVersion: version,
    devices: devices.map(deviceId => ({ deviceId })),
  });

  it("is sealed to the named devices the roster lists, waits for an older roster, and ends for a newer", () => {
    expect(archiveHandOverDeviceLimit({}, roster(1, ["a"]))).toEqual({
      kind: "all",
    });
    expect(archiveHandOverDeviceLimit(request, roster(4, ["old", "new"]))).toEqual({
      kind: "only",
      deviceIds: new Set(["new"]),
    });
    // MUTATION: `>` for `>=` — the link's own version not listing the device reads as behind,
    // and the row waits for a roster that will never list it.
    expect(archiveHandOverDeviceLimit(request, roster(3, ["old"]))).toEqual({
      kind: "not-listed-yet",
    });
    expect(archiveHandOverDeviceLimit(request, roster(4, ["old"]))).toEqual({ kind: "removed" });
    expect(archiveHandOverDeviceLimit(request, null)).toEqual({ kind: "not-listed-yet" });
  });

  it("is read back whole, and refused without the version that lists its devices", () => {
    const payload = { conversation_id: "c", archive_handover: request };
    expect(readArchiveHandOver(payload).request).toEqual(request);
    const { devices_listed_at: _omit, ...noVersion } = request;
    expect(() =>
      readArchiveHandOver({ conversation_id: "c", archive_handover: noVersion }),
    ).toThrow(ArchiveHandOverUnreadableError);
    expect(() =>
      readArchiveHandOver({
        conversation_id: "c",
        archive_handover: { ...request, minted_key_id: "m" },
      }),
    ).toThrow(ArchiveHandOverUnreadableError);
  });

  it("covers a want of the device it names for the key it names, and no other device's", () => {
    const queued = [{ outboxId: "o", conversationId: "c", request, sealed: null }];
    const want = {
      conversationId: "c",
      keyId: "k",
      requesterUserId: USER,
      requesterDeviceId: "new",
    };
    // MUTATION: `key_id` ignored — the admission's newest key is compared, and the reconcile
    // seals a second envelope the queued row is about to send.
    expect(queuedHandOverCovers(queued, want, "newest")).toBe(true);
    // A sibling's want is not this row's: it is answered as any.
    expect(queuedHandOverCovers(queued, { ...want, requesterDeviceId: "old" }, "k")).toBe(false);
    expect(queuedHandOverCovers(queued, { ...want, keyId: "other" }, "other")).toBe(false);
  });
});

describe("the sealing of a device admission's row", () => {
  const CONV = "group-1";

  function adapter(rosterVersion: number, devices: string[]) {
    const sealCalls: string[][] = [];
    const config = {
      selfUserId: USER,
      selfDeviceId: phone.deviceId,
      serverTime: { nowMs: () => Date.parse("2026-09-26T12:00:00.000Z") },
      archiveKeys: new ArchiveKeyRepository(db),
      rooms: { getParentGroupId: async () => null },
      archiveMessagesExist: async () => true,
      relationOf: async () => "account",
      openKeyBytes: (sealed: string) => fromBase64(sealed),
      db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn(db.tx() as never) },
      direct: { commitSessions: async () => async () => {} },
      noteKeysPulledIn: async () => {},
      sealTo: async (targets: { userId: string; deviceId: string }[]) => {
        sealCalls.push(targets.map(t => t.deviceId));
        return {
          envelopes: new Map(targets.map(t => [t.deviceId, new Uint8Array([1])])),
          sessions: [],
          refused: [],
        };
      },
    };
    const crypto = new GroupMessageCryptoAdapter(async () => config as never);
    const internals = crypto as unknown as Record<string, unknown>;
    // Two eras: the keys held here are of 101 (older) and 102 (newest).
    const head = new Uint8Array(32).fill(102);
    internals.chainFor = async () => ({
      kind: "verified",
      head,
      hashes: [new Uint8Array(32).fill(101), head],
      membersAt: [[{ userId: USER }]],
      members: [{ userId: USER }],
    });
    internals.memberTrustOutcome = async (userId: string) => ({
      kind: "trust",
      trust: {
        userId,
        accountPublicKey: rawKey(8),
        roster: {
          rosterVersion,
          devices: devices.map(deviceId => ({
            deviceId,
            credExpiresAt: "2027-01-01T00:00:00.000Z",
          })),
        },
      },
    });
    return { crypto, sealCalls };
  }

  async function prepare(crypto: GroupMessageCryptoAdapter, request: ArchiveHandOverRequest) {
    return crypto.prepareArchiveHandOver({ conversationId: CONV, request }, async () => {});
  }

  it("seals the named key to the new device and not to the account's other devices", async () => {
    const older = await hold(CONV, 1);
    await hold(CONV, 2);
    const { crypto, sealCalls } = adapter(2, [phone.deviceId, tablet.deviceId, newPhone.deviceId]);
    const prepared = await prepare(crypto, {
      user_ids: [USER],
      key_id: older,
      device_ids: [newPhone.deviceId],
      devices_listed_at: 2,
    });
    // MUTATION: the named key ignored — the newest is sealed, and the older era stays shut.
    expect(prepared).toMatchObject({ kind: "send", wire: { key_id: older } });
    // MUTATION: the device limit ignored — the tablet, which holds the key, is sealed to again.
    expect(sealCalls).toEqual([[newPhone.deviceId]]);
  });

  it("waits for a roster that has not caught up with the link, and ends for a device removed since", async () => {
    const keyId = await hold(CONV, 1);
    const request = {
      user_ids: [USER],
      key_id: keyId,
      device_ids: [newPhone.deviceId],
      devices_listed_at: 2,
    };
    expect(await prepare(adapter(1, [phone.deviceId]).crypto, request)).toEqual({
      kind: "wait",
      reason: "roster-behind",
    });
    expect(await prepare(adapter(3, [phone.deviceId]).crypto, request)).toEqual({
      kind: "moot",
      reason: "devices-removed",
    });
  });

  it("a named key no longer held is owed to nobody, never swapped for another", async () => {
    await hold(CONV, 2);
    const { crypto, sealCalls } = adapter(2, [newPhone.deviceId]);
    expect(
      await prepare(crypto, {
        user_ids: [USER],
        key_id: "gone",
        device_ids: [newPhone.deviceId],
        devices_listed_at: 2,
      }),
    ).toEqual({ kind: "moot", reason: "key-gone" });
    expect(sealCalls).toEqual([]);
  });
});

describe("the account's own roster recorded frees the rows that found the device not listed", () => {
  it("releases the roster-behind hand-overs on OWN_ROSTER_RECORDED, and nothing else", () => {
    const handlers = new Map<string, () => void>();
    const released: Array<{ reason: readonly string[]; op: string }> = [];
    const off = releaseHandOversOnOwnRoster(
      {
        on: (topic, fn) => {
          handlers.set(topic, fn);
          return () => handlers.delete(topic);
        },
      },
      { releaseOnNextPass: match => released.push(match) },
    );
    // MUTATION: no listener — the rows freed at the link's SYNCED find the device not listed
    // (the own roster is re-read after), and wait out the floor with nothing to free them.
    expect([...handlers.keys()]).toEqual([OWN_ROSTER_RECORDED]);
    handlers.get(OWN_ROSTER_RECORDED)!();
    expect(released).toEqual([
      {
        reason: [HANDOVER_WAIT.ROSTER_BEHIND, HANDOVER_WAIT.ROSTER_UNFETCHED],
        op: ARCHIVE_HANDOVER_OP,
      },
    ]);
    off();
    expect(handlers.size).toBe(0);
  });
});
