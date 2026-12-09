/**
 * A key reaches everyone who is owed it in ONE hand-over.
 *
 * Seen on a phone, in a public group with a room: the room's archive key was
 * sealed and sent in four separate rounds (`handover_sealed` with devices 1, 2,
 * 1, 1), one outbox row, one chain read, one trust check, one sealing and one
 * RPC per member, one after the other on the flusher's lane — and a newly
 * approved member, second in line, waited more than ten seconds for the room's
 * last message. The unit of a hand-over is the KEY, so the row is: one per
 * conversation, naming every member it is owed to, sealed once for every device
 * of every one of them.
 *
 * REAL: the queueing use cases over SQLite, the outbox repository, the adapter's
 * own `prepareArchiveHandOver` and `reconcileArchive`. SCRIPTED: the chain, the
 * members' rosters and the pairwise sealing (tested on their own).
 *
 * RULE FOR THIS FILE: every case traces to the one-row end state of
 * the archive-key hand-over, or to one of the three facts a hand-over can come to — sent,
 * waiting, owed nothing — which must never share one representation.
 */
import { inSessionSendLane } from "@/data/crypto/v2/sessionSendLane";
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";
import { addGroupMembers, createGroup } from "@/core/use-cases/groups";
import { approveOpenJoinRequestWithin } from "@/core/use-cases/groups/approveJoinRequest";
import { mintArchiveKeyForState } from "@/core/use-cases/archive/sendArchiveMessage";
import {
  ARCHIVE_DISTRIBUTE_MAX_ENTRIES,
  ARCHIVE_HANDOVER_OP,
  HANDOVER_KEY,
  HANDOVER_WAIT,
  archiveHandOverDeps,
  enqueueArchiveHandOver,
  HANDOVER_UNREADABLE,
  queueArchiveHandOverRows,
  queuedHandOverCovers,
  readArchiveHandOver,
  readQueuedHandOvers,
  remainderOfArchiveHandOver,
  type ArchiveHandOverRequest,
  type QueuedHandOver,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { PUBLIC_GROUP_MAX_MEMBERS } from "@/features/subscription/constants";
import {
  LARGEST_ENVELOPE,
  WIRE_ARCHIVE_OPS_PER_ENTRY,
  WIRE_MAX_BATCH_OPS,
  WIRE_RQLITE_BODY_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const NEWCOMER = "user-newcomer";
const NEWCOMER_2 = "user-newcomer-2";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(7));

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  // The adapter and the flusher say what they do; the cases that read it spy again.
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Queued with the admission: one row per key
// ---------------------------------------------------------------------------

const txDb = () =>
  ({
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
  }) as never;

/** `txDb()` as the specs here call it. */
type TxRunner = { runInTransaction: <T>(fn: (tx: never) => Promise<T>) => Promise<T> };

function repos() {
  return {
    conversationRepo: new ConversationRepository(db),
    participantRepo: new ConversationParticipantRepository(db),
    roomRepo: new GroupRoomRepository(db),
    outbox: new OutboxRepository(db),
  };
}

/** A public group with `rooms` rooms: admission is to all of them. */
async function publicGroup(rooms: number): Promise<string> {
  const { conversationId } = await createGroup(
    { creatorUserId: ME, name: "Testpub", memberUserIds: [], isPublic: true },
    {
      db: txDb(),
      ...repos(),
      groupStateRepo: new GroupStateRepository(db),
      accountIdentity: identity,
      creatorAccountPublicKey: identity.publicKey,
      groupCrypto: {
        mintArchiveKeyForGroup: async (conversationId, genesisStateHash, nowIso, tx) => {
          await mintArchiveKeyForState(
            { conversationId, groupStateHash: genesisStateHash, nowIso },
            {
              keys: new ArchiveKeyRepository(db),
              sealKey: key => toBase64(key),
              freshBytes: n => nacl.randomBytes(n),
            },
            tx,
          );
        },
      },
    },
  );
  for (let n = 1; n <= rooms; n++) {
    db.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `room-${n}`,
        `room-conv-${n}`,
        conversationId,
        `Room ${n}`,
        ME,
        "2026-11-02T10:00:00.000Z",
      );
  }
  return conversationId;
}

const handOverRows = () =>
  db.getAll<{
    outbox_id: string;
    conversation_id: string;
    parent_outbox_id: string | null;
    payload: string;
  }>(
    `SELECT outbox_id, conversation_id, parent_outbox_id, payload FROM outbox
      WHERE op = '${ARCHIVE_HANDOVER_OP}' AND idempotency_key LIKE 'handover:%' ORDER BY conversation_id`,
  );

describe("an admission queues one row per key, however many it admits", () => {
  it("two newcomers into a group with three rooms: four rows, each naming both, behind the admission", async () => {
    const conversationId = await publicGroup(3);
    // The creation's own rows (the creator's other devices) are another action.
    await db.execute(`DELETE FROM outbox WHERE op = '${ARCHIVE_HANDOVER_OP}'`);
    await addGroupMembers(
      { conversationId, adminUserId: ME, userIdsToAdd: [NEWCOMER, NEWCOMER_2] },
      { db: txDb(), ...repos() },
    );
    const add = await db.get<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox WHERE op = 'participant.add' ORDER BY rowid DESC LIMIT 1`,
    );
    const rows = await handOverRows();
    // MUTATION: the loop over users back in `queueArchiveHandOverRows` — eight
    // rows, eight sealings, eight RPCs.
    expect(rows.map(r => r.conversation_id)).toEqual(
      [conversationId, "room-conv-1", "room-conv-2", "room-conv-3"].sort(),
    );
    for (const row of rows) {
      expect(row.parent_outbox_id).toBe(add?.outbox_id);
      const read = readArchiveHandOver(JSON.parse(row.payload));
      expect(read.request.user_ids).toEqual([NEWCOMER, NEWCOMER_2]);
      expect(read.request.group_id).toBe(conversationId);
      expect(read.request.admission).toMatchObject({ rows: 4 });
    }
  });

  it("the approval path queues the same: one row per conversation for the one it approved", async () => {
    const conversationId = await publicGroup(2);
    await db.execute(`DELETE FROM outbox WHERE op = '${ARCHIVE_HANDOVER_OP}'`);
    const outbox = new OutboxRepository(db, ME);
    await (txDb() as TxRunner).runInTransaction(async tx => {
      const approved = await outbox.enqueue(tx, {
        op: "join-request.approve",
        idempotency_key: "approve-1",
        conversation_id: conversationId,
        payload: { conversation_id: conversationId },
      });
      await enqueueArchiveHandOver(
        tx,
        {
          conversationId,
          userIds: [NEWCOMER],
          parentOutboxId: approved.outbox_id,
          startedMs: Date.now() - 5,
        },
        archiveHandOverDeps(repos()),
      );
    });
    const rows = await handOverRows();
    expect(rows).toHaveLength(3);
    const clock = readArchiveHandOver(JSON.parse(rows[0].payload)).request.admission!;
    expect(clock.rows).toBe(3);
    expect(clock.queued_after_ms).toBeGreaterThanOrEqual(5);
  });

  describe("an approval is queued once per open request", () => {
    const request = (conversationId: string) =>
      (txDb() as TxRunner).runInTransaction(tx =>
        new ConversationParticipantRepository(db).insertLocal(
          {
            participant_id: `${conversationId}:${NEWCOMER}`,
            conversation_id: conversationId,
            user_id: NEWCOMER,
            role: "MEMBER",
            acceptance_status: "PENDING",
            joined_at: "2026-11-02T10:00:00.000Z",
            left_at: null,
            invited_by: null,
            requested_by: NEWCOMER,
          } as never,
          tx,
        ),
      );
    const approve = (conversationId: string) =>
      (txDb() as TxRunner).runInTransaction(tx =>
        approveOpenJoinRequestWithin(
          tx,
          {
            conversationId,
            requesterUserId: NEWCOMER,
            at: "2026-11-02T10:01:00.000Z",
            startedMs: Date.now(),
          },
          {
            participantRepo: new ConversationParticipantRepository(db),
            outbox: new OutboxRepository(db, ME),
            handOver: archiveHandOverDeps({ ...repos(), outbox: new OutboxRepository(db, ME) }),
          },
        ),
      );
    const approvals = () =>
      db.getAll<{ outbox_id: string }>(
        `SELECT outbox_id FROM outbox WHERE op = 'join-request.approve' ORDER BY rowid`,
      );

    it("two taps on one request: one approval and one hand-over, the second tap writes nothing", async () => {
      const conversationId = await publicGroup(0);
      await db.execute(`DELETE FROM outbox WHERE op = '${ARCHIVE_HANDOVER_OP}'`);
      await request(conversationId);

      expect(await approve(conversationId)).toBe(true);
      // MUTATION: the open-request guard dropped — the second tap queues an
      // approval of a member the group already holds, which can never be signed.
      expect(await approve(conversationId)).toBe(false);

      const approved = await approvals();
      expect(approved).toHaveLength(1);
      const rows = await handOverRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].parent_outbox_id).toBe(approved[0].outbox_id);
      const row = await new ConversationParticipantRepository(db).find(conversationId, NEWCOMER);
      expect(row?.acceptance_status).toBe("ACCEPTED");
    });

    it("a request withdrawn and made again is open again: its approval is queued", async () => {
      const conversationId = await publicGroup(0);
      await request(conversationId);
      expect(await approve(conversationId)).toBe(true);
      await (txDb() as TxRunner).runInTransaction(tx =>
        new ConversationParticipantRepository(db).markLeftLocal(
          conversationId,
          NEWCOMER,
          "2026-11-02T10:02:00.000Z",
          tx,
        ),
      );
      await request(conversationId);

      // MUTATION: a fixed per-participant key, or a guard on "ever approved" —
      // the new request's approval is dropped.
      expect(await approve(conversationId)).toBe(true);
      expect(await approvals()).toHaveLength(2);
    });

    it("a request no longer open (withdrawn) is not approved", async () => {
      const conversationId = await publicGroup(0);
      await request(conversationId);
      await (txDb() as TxRunner).runInTransaction(tx =>
        new ConversationParticipantRepository(db).markLeftLocal(
          conversationId,
          NEWCOMER,
          "2026-11-02T10:02:00.000Z",
          tx,
        ),
      );
      expect(await approve(conversationId)).toBe(false);
      expect(await approvals()).toEqual([]);
    });
  });

  it("queues no row, and no clock, for nobody", async () => {
    const outbox = new OutboxRepository(db, ME);
    expect(
      await (txDb() as TxRunner).runInTransaction(tx =>
        queueArchiveHandOverRows(
          tx,
          { conversations: ["c-1"], userIds: ["", ""], parentOutboxId: "p" },
          outbox,
        ),
      ),
    ).toBe(0);
    expect(await handOverRows()).toEqual([]);
  });

  it("the remainder of a row is a row of its own: same parent, same key, only the members left", () => {
    const op = remainderOfArchiveHandOver(
      { outbox_id: "ob-1", idempotency_key: "handover:c:p", parent_outbox_id: "p" },
      "c",
      { user_ids: ["u2"], group_id: "g", minted_key_id: "k" },
    );
    expect(op).toEqual({
      op: ARCHIVE_HANDOVER_OP,
      idempotency_key: "handover:c:p:rest:ob-1",
      conversation_id: "c",
      parent_outbox_id: "p",
      payload: {
        conversation_id: "c",
        [HANDOVER_KEY]: { user_ids: ["u2"], group_id: "g", minted_key_id: "k" },
      },
    });
  });
});

// ---------------------------------------------------------------------------
// Sealed once, for every device of every member
// ---------------------------------------------------------------------------

const CONV = "room-conv-1";
const GROUP = "group-1";
const key = (n: number) => new Uint8Array(32).fill(n);
const hash = (n: number) => new Uint8Array(32).fill(100 + n);
const FUTURE = "2027-01-01T00:00:00.000Z";

interface World {
  /** Members of the head (the group's membership). */
  members: string[];
  /** Devices each member lists. */
  devices: Record<string, string[]>;
  /** Members whose roster is behind what the server announced. */
  behind?: string[];
  /** Members whose roster fetch threw, with what it threw. */
  unfetched?: Record<string, unknown>;
  /** Devices that refuse a session. */
  refuse?: string[];
  /** Members this device holds no relation with (`relationOf` answers `none`). */
  noRelation?: string[];
  /** Members whose keys the server refuses at the sealing (a prekey read), whole sealing. */
  refusedAtSeal?: string[];
  /** The server's membership, for a recipient the head does not name yet. */
  served?: { userId: string; accepted: boolean; invited: boolean }[] | null;
}

async function heldKey(conversationId = CONV): Promise<string> {
  const keys = new ArchiveKeyRepository(db);
  const raw = key(21);
  const keyId = toBase64(archiveKeyId(raw));
  await keys.save(
    {
      conversation_id: conversationId,
      key_id: keyId,
      sealed_key: toBase64(raw),
      created_at: "2026-11-02T09:00:00.000Z",
      group_state_hash: toBase64(hash(0)),
    },
    db.tx() as never,
  );
  return keyId;
}

function adapter(world: World, extra: Record<string, unknown> = {}) {
  const sealCalls: string[][] = [];
  const config = {
    selfUserId: ME,
    selfDeviceId: "me-phone",
    serverTime: { nowMs: () => Date.parse("2026-11-02T12:00:00.000Z") },
    archiveKeys: new ArchiveKeyRepository(db),
    rooms: { getParentGroupId: async (id: string) => (id === CONV ? GROUP : null) },
    archiveMessagesExist: async () => true,
    // This device's relation with each member: `none` for those it holds none with.
    relationOf: async (userId: string) => (world.noRelation?.includes(userId) ? "none" : "account"),
    openKeyBytes: (sealed: string) => fromBase64(sealed),
    db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn(db.tx() as never) },
    direct: { commitSessions: async () => async () => {} },
    // The pull's keys-pulled marker: its own spec (archive-keys-pulled-proof).
    noteKeysPulledIn: async () => {},
    sealTo: async (targets: { deviceId: string }[]) => {
      sealCalls.push(targets.map(t => t.deviceId));
      for (const t of targets as { userId: string; deviceId: string }[]) {
        // A prekey read for a member with no relation is refused as `keysByRelation` does.
        if (world.noRelation?.includes(t.userId)) {
          throw new NoSharedConversationError(t.userId, "no-relation");
        }
        if (world.refusedAtSeal?.includes(t.userId)) {
          throw new NoSharedConversationError(t.userId, "server-refused");
        }
      }
      const envelopes = new Map<string, Uint8Array>();
      const refused: { userId: string; deviceId: string; reason: string }[] = [];
      for (const t of targets as { userId: string; deviceId: string }[]) {
        if (world.refuse?.includes(t.deviceId)) {
          refused.push({ userId: t.userId, deviceId: t.deviceId, reason: "no-prekeys" });
        } else envelopes.set(t.deviceId, new Uint8Array([1, 2, 3]));
      }
      return { envelopes, sessions: [], refused };
    },
    ...extra,
  };
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const internals = crypto as unknown as Record<string, unknown>;
  internals.chainFor = async () => ({
    kind: "verified",
    head: hash(0),
    hashes: [hash(0)],
    membersAt: [world.members.map(userId => ({ userId }))],
    members: world.members.map(userId => ({ userId })),
  });
  internals.memberTrustOutcome = async (userId: string) =>
    world.unfetched && userId in world.unfetched
      ? { kind: "unfetched", error: world.unfetched[userId] }
      : world.behind?.includes(userId)
        ? { kind: "behind" }
        : {
            kind: "trust",
            trust: {
              userId,
              accountPublicKey: key(8),
              roster: {
                devices: (world.devices[userId] ?? []).map(deviceId => ({
                  deviceId,
                  credExpiresAt: FUTURE,
                })),
              },
            },
          };
  if (world.served !== undefined) {
    (internals.servedMembersByChain as Map<string, unknown>).set(GROUP, {
      startedAt: 0,
      members: world.served,
    });
  }
  return { crypto, sealCalls, config };
}

interface Stored {
  sealed: Record<string, unknown>;
  remainder: ArchiveHandOverRequest | null;
}

async function prepare(
  crypto: GroupMessageCryptoAdapter,
  request: ArchiveHandOverRequest,
): Promise<{
  prepared: Awaited<ReturnType<GroupMessageCryptoAdapter["prepareArchiveHandOver"]>>;
  stored: Stored[];
}> {
  const stored: Stored[] = [];
  const prepared = await crypto.prepareArchiveHandOver(
    { conversationId: CONV, request },
    async (_tx, sealed, remainder) => {
      stored.push({ sealed, remainder });
    },
  );
  return { prepared, stored };
}

const coveredUsers = (stored: Stored) => readArchiveHandOver(stored.sealed).request.user_ids;

describe("a hand-over row is sealed once for every device of every member", () => {
  it("two members, three devices: one sealing, one stored row, one RPC's worth of envelopes", async () => {
    const keyId = await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, NEWCOMER, NEWCOMER_2],
      devices: { [NEWCOMER]: ["n-ios", "n-pixel"], [NEWCOMER_2]: ["n2-phone"] },
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);

    const { prepared, stored } = await prepare(crypto, {
      user_ids: [NEWCOMER, NEWCOMER_2],
      group_id: GROUP,
      admission: { started_ms: Date.now() - 50, queued_after_ms: 7, rows: 2 },
    });

    // MUTATION: a pass per member again — two sealings for the same key.
    expect(sealCalls).toHaveLength(1);
    expect([...sealCalls[0]].sort()).toEqual(["n-ios", "n-pixel", "n2-phone"]);
    expect(prepared.kind).toBe("send");
    if (prepared.kind !== "send") return;
    expect(prepared.wire.key_id).toBe(keyId);
    expect(prepared.wire.entries.map(e => e.recipient_device_id).sort()).toEqual([
      "n-ios",
      "n-pixel",
      "n2-phone",
    ]);
    // Stored once, in one transaction; every member covered; nobody left over.
    expect(stored).toHaveLength(1);
    expect(stored[0].remainder).toBeNull();
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER, NEWCOMER_2]);

    // Said once for the key, with the devices it covers and nobody folded away.
    const sealedLogs = info.mock.calls.filter(c => c[0] === "archiveCrypto.handover_sealed");
    expect(sealedLogs).toHaveLength(1);
    expect(sealedLogs[0][1]).toMatchObject({
      keyId: keyId.slice(0, 8),
      devices: 3,
      for: "admission",
      users: 2,
      user_ids: `${NEWCOMER},${NEWCOMER_2}`,
      deferred: 0,
      deferred_reasons: null,
      owed_nothing: null,
    });
    // The admission's clock, as a test on a phone reads it: approve → queued → sealed.
    const timing = info.mock.calls.filter(c => c[0] === "archiveCrypto.admission_timing");
    expect(timing).toHaveLength(1);
    expect(timing[0][1]).toMatchObject({
      conversationId: CONV,
      approve_to_queued_ms: 7,
      sealed_devices: 3,
      rows: 2,
    });
    expect(
      (timing[0][1] as { approve_to_sealed_ms: number }).approve_to_sealed_ms,
    ).toBeGreaterThanOrEqual(50);
  });

  it("says nothing of an admission for a key a send minted", async () => {
    await heldKey();
    const { crypto } = adapter({ members: [ME, NEWCOMER], devices: { [NEWCOMER]: ["n-ios"] } });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const minted = toBase64(archiveKeyId(key(21)));
    await prepare(crypto, { user_ids: [NEWCOMER], minted_key_id: minted });
    expect(info.mock.calls.filter(c => c[0] === "archiveCrypto.admission_timing")).toEqual([]);
  });

  it("this account's other device is sealed to in the same sealing as the newcomer's", async () => {
    // A key a send minted is owed to every member, this account among them.
    const keyId = await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, NEWCOMER],
      devices: { [ME]: ["me-phone", "me-tablet"], [NEWCOMER]: ["n-ios", "n-pixel"] },
    });
    const { prepared } = await prepare(crypto, { user_ids: [ME, NEWCOMER], minted_key_id: keyId });
    expect(sealCalls).toHaveLength(1);
    // This device is never sealed to.
    expect([...sealCalls[0]].sort()).toEqual(["me-tablet", "n-ios", "n-pixel"]);
    expect(prepared.kind).toBe("send");
  });

  it("a member whose roster is behind does not hold the others back: they are a row of their own", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER, NEWCOMER_2],
      devices: { [NEWCOMER]: ["n-ios"], [NEWCOMER_2]: ["n2-phone"] },
      behind: [NEWCOMER_2],
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { prepared, stored } = await prepare(crypto, {
      user_ids: [NEWCOMER, NEWCOMER_2],
      group_id: GROUP,
      admission: { started_ms: 1, queued_after_ms: 1, rows: 2 },
    });
    expect(prepared.kind).toBe("send");
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER]);
    // Same group (the link release still finds it), and no clock: it is a later
    // hand-over, not the admission again.
    expect(stored[0].remainder).toEqual({ user_ids: [NEWCOMER_2], group_id: GROUP });
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed")![1]).toMatchObject({
      users: 1,
      deferred: 1,
      deferred_reasons: "roster-behind:1",
    });
  });

  it("a member none of whose devices took a session is left over; one that lost a device is covered and the device named", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER, NEWCOMER_2],
      devices: { [NEWCOMER]: ["n-ios", "n-pixel"], [NEWCOMER_2]: ["n2-phone"] },
      refuse: ["n-pixel", "n2-phone"],
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { prepared, stored } = await prepare(crypto, { user_ids: [NEWCOMER, NEWCOMER_2] });
    expect(prepared.kind).toBe("send");
    if (prepared.kind !== "send") return;
    expect(prepared.wire.entries.map(e => e.recipient_device_id)).toEqual(["n-ios"]);
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER]);
    expect(stored[0].remainder).toEqual({ user_ids: [NEWCOMER_2] });
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed")![1]).toMatchObject({
      // n-pixel and n2-phone: named, not folded into "everyone".
      unreachable: 2,
      deferred_reasons: "unreachable:1",
    });
  });

  it("is owed-nothing for a member who left or has no device, and still sends to the others", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER, "user-nodevice"],
      devices: { [NEWCOMER]: ["n-ios"], "user-nodevice": [] },
      // "user-left" is in neither the head nor the server's membership.
      served: [],
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { prepared, stored } = await prepare(crypto, {
      user_ids: [NEWCOMER, "user-left", "user-nodevice"],
    });
    expect(prepared.kind).toBe("send");
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER]);
    // Owed nothing is dropped, not carried: a row that waited for them would wait for ever.
    expect(stored[0].remainder).toBeNull();
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed")![1]).toMatchObject({
      owed_nothing: "left:1,no-devices:1",
    });
  });

  it("a recipient the head does not name yet waits for its link; the others go", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER],
      devices: { [NEWCOMER]: ["n-ios"] },
      // The server has them (the admission applied); the chain has not caught up.
      served: [{ userId: NEWCOMER_2, accepted: true, invited: false }],
    });
    const { prepared, stored } = await prepare(crypto, {
      user_ids: [NEWCOMER, NEWCOMER_2],
      group_id: GROUP,
    });
    expect(prepared.kind).toBe("send");
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER]);
    expect(stored[0].remainder).toEqual({ user_ids: [NEWCOMER_2], group_id: GROUP });
  });

  it("waits, storing nothing, when no member can be sealed to yet; is removed when none is owed", async () => {
    await heldKey();
    const waiting = adapter({
      members: [ME, NEWCOMER],
      devices: { [NEWCOMER]: ["n-ios"] },
      behind: [NEWCOMER],
    });
    expect(await prepare(waiting.crypto, { user_ids: [NEWCOMER] })).toEqual({
      prepared: { kind: "wait", reason: "roster-behind" },
      stored: [],
    });

    const refused = adapter({
      members: [ME, NEWCOMER],
      devices: { [NEWCOMER]: ["n-ios"] },
      refuse: ["n-ios"],
    });
    expect(await prepare(refused.crypto, { user_ids: [NEWCOMER] })).toEqual({
      prepared: { kind: "wait", reason: "unreachable" },
      stored: [],
    });

    const gone = adapter({ members: [ME], devices: {}, served: [] });
    expect(await prepare(gone.crypto, { user_ids: [NEWCOMER] })).toEqual({
      prepared: { kind: "moot", reason: "left" },
      stored: [],
    });

    const noDevices = adapter({ members: [ME, NEWCOMER], devices: { [NEWCOMER]: [] } });
    expect(await prepare(noDevices.crypto, { user_ids: [NEWCOMER] })).toEqual({
      prepared: { kind: "moot", reason: "no-devices" },
      stored: [],
    });
  });

  const B = ARCHIVE_DISTRIBUTE_MAX_ENTRIES;
  const many = (user: string, n: number) => Array.from({ length: n }, (_, i) => `${user}-d${i}`);

  it("sends what the server takes in one call and leaves the rest as a row of its own", async () => {
    await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, "u-a", "u-b", "u-c"],
      devices: { "u-a": many("a", B / 2), "u-b": many("b", B / 2), "u-c": many("c", 3) },
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { prepared, stored } = await prepare(crypto, { user_ids: ["u-a", "u-b", "u-c"] });
    expect(prepared.kind).toBe("send");
    if (prepared.kind !== "send") return;
    // What is past the bound is deferred BY NAME ("over-bound"), not as a member
    // that could not be sealed to. MUTATION: the bound not applied to whole
    // members — the member is "sealed" to nobody and comes back as unreachable.
    const sealedLog = info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed");
    expect(sealedLog?.[1]).toMatchObject({ devices: B, deferred: 1 });
    expect(String(sealedLog?.[1]?.deferred_reasons)).toContain("over-bound");
    expect(String(sealedLog?.[1]?.deferred_reasons)).not.toContain("unreachable");
    expect(prepared.wire.entries).toHaveLength(B);
    expect(sealCalls[0]).toHaveLength(B);
    expect(coveredUsers(stored[0])).toEqual(["u-a", "u-b"]);
    expect(stored[0].remainder).toEqual({ user_ids: ["u-c"] });
  });

  it("the bound is the server's own, and it is the derived one", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../serverless/archivekey-distribute/function.go"),
      "utf8",
    );
    // MUTATION: a hand-written number again — 200 was 400 statements, and a
    // transaction holds 100: a hand-over to more than 50 devices was refused whole.
    expect(source).toMatch(/const maxEntries = oh\.ArchiveDistributeMaxEntries\b/);
    expect(B).toBeLessThanOrEqual(Math.floor(WIRE_MAX_BATCH_OPS / WIRE_ARCHIVE_OPS_PER_ENTRY));
  });

  /**
   * A THOUSAND RECIPIENT DEVICES: a group is unlimited on the paid
   * tiers, so a hand-over is as many rows as the devices need. Every row is
   * prepared from the remainder of the one before, exactly as the outbox sends
   * them: every device receives its envelope once, and no call is over the bound
   * or over the body the database takes (envelopes at the LARGEST size).
   */
  it("a thousand devices: every one receives, once, and no call is over the bound or the body", async () => {
    await heldKey();
    // Every member at the device limit (at most 5).
    const perMember = MAX_DEVICES_PER_ACCOUNT;
    const members = Array.from({ length: 1000 / perMember }, (_, i) => `u-${i}`);
    expect(members.length * perMember).toBe(1000);
    const devices = Object.fromEntries(members.map(u => [u, many(u, perMember)]));
    const { crypto } = adapter(
      { members: [ME, ...members], devices },
      {
        sealTo: async (targets: { userId: string; deviceId: string }[]) => ({
          envelopes: new Map(targets.map(t => [t.deviceId, new Uint8Array(LARGEST_ENVELOPE)])),
          sessions: [],
          refused: [],
        }),
      },
    );
    const received = new Map<string, number>();
    const bodies: number[] = [];
    let rows = 0;
    let request: ArchiveHandOverRequest | null = { user_ids: members };
    while (request) {
      rows += 1;
      expect(rows).toBeLessThanOrEqual(1000);
      const { prepared, stored } = await prepare(crypto, request);
      expect(prepared.kind).toBe("send");
      if (prepared.kind !== "send") return;
      // The call the outbox makes for this row.
      expect(prepared.wire.entries.length).toBeLessThanOrEqual(B);
      bodies.push(JSON.stringify(prepared.wire).length);
      for (const e of prepared.wire.entries) {
        received.set(e.recipient_device_id, (received.get(e.recipient_device_id) ?? 0) + 1);
      }
      request = stored[0].remainder;
    }
    expect(received.size).toBe(1000);
    expect([...received.values()].every(n => n === 1)).toBe(true);
    // Whole members a row: 5 devices a member, 100 a call — twenty members a row,
    // ten rows.
    expect(rows).toBe(Math.ceil(members.length / Math.floor(B / perMember)));
    // MUTATION: a bound by count alone, with envelopes at their largest — a call
    // the database refuses (4 MiB) is built.
    for (const body of bodies) expect(body).toBeLessThan(WIRE_RQLITE_BODY_BYTES);
  });

  /**
   * A PUBLIC GROUP AT ITS CEILING: 1024 members, each at
   * the device limit — a key a send minted is owed to every one of them. The rows
   * the outbox sends, each prepared from the remainder of the one before: every
   * device receives once, no call is over the bound or the body, and the chain of
   * rows ends.
   */
  it("1024 members at the device limit: every device once, every call within the bound", async () => {
    await heldKey();
    const perMember = MAX_DEVICES_PER_ACCOUNT;
    const members = Array.from({ length: PUBLIC_GROUP_MAX_MEMBERS }, (_, i) => `p-${i}`);
    const devices = Object.fromEntries(members.map(u => [u, many(u, perMember)]));
    const { crypto } = adapter(
      { members: [ME, ...members], devices },
      {
        sealTo: async (targets: { userId: string; deviceId: string }[]) => ({
          envelopes: new Map(targets.map(t => [t.deviceId, new Uint8Array(LARGEST_ENVELOPE)])),
          sessions: [],
          refused: [],
        }),
      },
    );
    // Every trust read the rows make, counted.
    const internals = crypto as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const readTrust = internals.memberTrustOutcome;
    let trustReads = 0;
    internals.memberTrustOutcome = (...a: unknown[]) => {
      // The row's own reads (the sealing reads each chosen device's again, once).
      if ((a[2] as { fetchFailure?: string } | undefined)?.fetchFailure === "report")
        trustReads += 1;
      return readTrust(...a);
    };
    const received = new Map<string, number>();
    let rows = 0;
    let request: ArchiveHandOverRequest | null = { user_ids: members };
    while (request) {
      rows += 1;
      expect(rows).toBeLessThanOrEqual(members.length);
      const { prepared, stored } = await prepare(crypto, request);
      expect(prepared.kind).toBe("send");
      if (prepared.kind !== "send") return;
      expect(prepared.wire.entries.length).toBeLessThanOrEqual(B);
      expect(JSON.stringify(prepared.wire).length).toBeLessThan(WIRE_RQLITE_BODY_BYTES);
      for (const e of prepared.wire.entries) {
        received.set(e.recipient_device_id, (received.get(e.recipient_device_id) ?? 0) + 1);
      }
      request = stored[0].remainder;
    }
    expect(received.size).toBe(PUBLIC_GROUP_MAX_MEMBERS * perMember);
    expect([...received.values()].every(n => n === 1)).toBe(true);
    // Whole members a row: 100 envelopes a call, 5 devices a member — 20 members
    // a row, 52 rows for 1024.
    expect(rows).toBe(Math.ceil(members.length / Math.floor(B / perMember)));
    // MUTATION: every member still left read again by every row — 26,728 reads.
    expect(trustReads).toBe(members.length);
  });

  it("a row stops reading trust once a roster's most devices no longer fit, and nobody is lost", async () => {
    await heldKey();
    // Three devices a member: 33 fill 99 places, and the 34th is not read here.
    const members = Array.from({ length: 200 }, (_, i) => `t-${i}`);
    const { crypto } = adapter({
      members: [ME, ...members],
      devices: Object.fromEntries(members.map(u => [u, many(u, 3)])),
    });
    const internals = crypto as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const readTrust = internals.memberTrustOutcome;
    const read: string[] = [];
    internals.memberTrustOutcome = (...a: unknown[]) => {
      if ((a[2] as { fetchFailure?: string } | undefined)?.fetchFailure === "report") {
        read.push(a[0] as string);
      }
      return readTrust(...a);
    };
    const covered = new Set<string>();
    let request: ArchiveHandOverRequest | null = { user_ids: members };
    while (request) {
      const { prepared, stored } = await prepare(crypto, request);
      if (prepared.kind !== "send") throw new Error(prepared.kind);
      expect(prepared.wire.entries.length).toBeLessThanOrEqual(B);
      // A row that leaves members over is full but for fewer than a roster's most.
      if (stored[0].remainder) {
        expect(prepared.wire.entries.length).toBeGreaterThan(B - MAX_DEVICES_PER_ACCOUNT);
      }
      for (const u of coveredUsers(stored[0])) covered.add(u);
      request = stored[0].remainder;
    }
    expect(covered.size).toBe(members.length);
    // Each member read once.
    expect(read.length).toBe(members.length);
  });

  it("a roster's most devices fit one call, so a member is never split", () => {
    // The device limit is the fact that makes whole-member rows enough: a member
    // alone is at most MAX_DEVICES_PER_ACCOUNT envelopes, under what a call takes.
    // (`fanout-bounds` pins the same for every fan-out.)
    expect(MAX_DEVICES_PER_ACCOUNT).toBeLessThanOrEqual(B);
  });

  it("never swaps the key: a minted key that is not held waits, whoever else is owed", async () => {
    await heldKey();
    const { crypto } = adapter({ members: [ME, NEWCOMER], devices: { [NEWCOMER]: ["n-ios"] } });
    expect(
      (
        await prepare(crypto, {
          user_ids: [NEWCOMER],
          minted_key_id: toBase64(archiveKeyId(key(99))),
        })
      ).prepared,
    ).toEqual({ kind: "wait", reason: "no-key-held" });
  });
});

// ---------------------------------------------------------------------------
// The reconcile leaves a covered key alone
// ---------------------------------------------------------------------------

const WIRE = {
  conversation_id: CONV,
  key_id: "key-1",
  entries: [{ recipient_device_id: "n-ios", share_id: "s-1", sealed_share: "x" }],
};
const want = (over: Partial<Parameters<typeof queuedHandOverCovers>[1]> = {}) => ({
  conversationId: CONV,
  keyId: "key-1",
  requesterUserId: NEWCOMER,
  requesterDeviceId: "n-ios",
  ...over,
});
const queued = (
  request: ArchiveHandOverRequest,
  sealed: typeof WIRE | null = null,
  conversationId = CONV,
): QueuedHandOver => ({ outboxId: "ob", conversationId, request, sealed });

describe("which wants a queued hand-over already answers", () => {
  it("a sealed row covers the devices it holds an envelope for, and only those", () => {
    const rows = [queued({ user_ids: [NEWCOMER] }, WIRE)];
    expect(queuedHandOverCovers(rows, want(), null)).toBe(true);
    // A device that joined the roster after the sealing is a later hand-over.
    expect(queuedHandOverCovers(rows, want({ requesterDeviceId: "n-pixel" }), null)).toBe(false);
    // Another key is not this row's.
    expect(queuedHandOverCovers(rows, want({ keyId: "key-2" }), null)).toBe(false);
  });

  it("an unsealed admission row covers its members' want for the key it will hand", () => {
    const rows = [queued({ user_ids: [NEWCOMER], group_id: GROUP })];
    expect(queuedHandOverCovers(rows, want(), "key-1")).toBe(true);
    // The newest key held is a different one: this want is for an older key.
    expect(queuedHandOverCovers(rows, want(), "key-9")).toBe(false);
    expect(queuedHandOverCovers(rows, want(), null)).toBe(false);
    // Not a member of the row.
    expect(queuedHandOverCovers(rows, want({ requesterUserId: NEWCOMER_2 }), "key-1")).toBe(false);
  });

  it("an unsealed minted row covers the key it names, whatever the newest held is", () => {
    const rows = [queued({ user_ids: [NEWCOMER], minted_key_id: "key-1" })];
    expect(queuedHandOverCovers(rows, want(), "key-9")).toBe(true);
    expect(queuedHandOverCovers(rows, want({ keyId: "key-9" }), "key-9")).toBe(false);
  });

  it("another conversation's row covers nothing here", () => {
    expect(
      queuedHandOverCovers([queued({ user_ids: [NEWCOMER] }, WIRE, "other")], want(), "key-1"),
    ).toBe(false);
  });
});

describe("the outbox's queued hand-overs", () => {
  it("are the rows still to go, of this account and this conversation", async () => {
    const outbox = new OutboxRepository(db, ME);
    const queue = async (conv: string, key: string) =>
      (
        await outbox.enqueue(db.tx() as never, {
          op: ARCHIVE_HANDOVER_OP,
          idempotency_key: key,
          conversation_id: conv,
          payload: { conversation_id: conv, [HANDOVER_KEY]: { user_ids: [NEWCOMER] } },
        })
      ).outbox_id;
    const pending = await queue(CONV, "a");
    const synced = await queue(CONV, "b");
    const refused = await queue(CONV, "c");
    const parked = await queue(CONV, "d");
    await queue("other", "e");
    await outbox.markSynced(synced);
    await outbox.markFailed(refused, "PARENT_FAILED");
    await outbox.markParked(parked, "ran out of attempts");
    const rows = await outbox.queuedHandOvers(CONV);
    // Pending and parked go (a parked row is sent again at boot); a sent row
    // and a refused one do not.
    expect(rows.map(r => r.outbox_id).sort()).toEqual([pending, parked].sort());
  });
});

describe("a reconcile does not seal a key a queued row is about to send", () => {
  async function reconcile(options: {
    queuedRows: QueuedHandOver[];
    /** How many of the rows asked to be made due the outbox moved. */
    woken?: number;
    /** Whether this account's hand-over to its own device still carries that device's keys. */
    ownPending?: (deviceId: string) => boolean;
    wants: {
      conversation_id: string;
      key_id: string;
      requester_device_id: string;
      requester_user_id: string;
    }[];
  }) {
    const keyId = await heldKey();
    const invoked: string[] = [];
    const wakes: string[][] = [];
    const wire = options.wants.map(w => ({ ...w, key_id: w.key_id === "HELD" ? keyId : w.key_id }));
    const { crypto, sealCalls, config } = adapter(
      {
        members: [ME, NEWCOMER],
        devices: { [NEWCOMER]: ["n-ios", "n-pixel"], [ME]: ["me-tablet"] },
      },
      {
        ownHandOverPending: async (deviceId: string) => options.ownPending?.(deviceId) ?? false,
        rpc: {
          invoke: async (op: string, payload: Record<string, unknown>) => {
            invoked.push(op);
            if (op === "archivekey.fetch-shares") return { shares: [] };
            if (op === "archivekey.wants") return { wants: wire };
            if (op === "archivekey.distribute") return {};
            throw new Error(`unscripted ${op} ${JSON.stringify(payload)}`);
          },
        },
        sessions: {},
        messages: { listAwaitingGroupKey: async () => [] },
        emitter: { emitImmediate: () => {} },
        queuedHandOvers: async (conversationId: string) =>
          options.queuedRows.filter(r => r.conversationId === conversationId),
        wakeHandOvers: async (ids: readonly string[]) => {
          wakes.push([...ids]);
          return options.woken ?? ids.length;
        },
      },
    );
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    await (
      crypto as unknown as {
        reconcileArchive: (
          c: string,
          cfg: unknown,
          nowIso: string,
          nowMs: number,
        ) => Promise<number>;
      }
    ).reconcileArchive(CONV, config, new Date().toISOString(), Date.now());
    return { keyId, invoked, sealCalls, info, wakes };
  }

  const asked = (device: string, key = "HELD") => ({
    conversation_id: CONV,
    key_id: key,
    requester_device_id: device,
    requester_user_id: NEWCOMER,
  });

  it("answers nothing the row covers, and says covered_by_queued by name", async () => {
    const { invoked, sealCalls, info } = await reconcile({
      queuedRows: [queued({ user_ids: [NEWCOMER], group_id: GROUP })],
      wants: [asked("n-ios"), asked("n-pixel")],
    });
    // MUTATION: the filter removed from the reconcile — two sealings and an RPC
    // for the key the outbox row is about to send.
    expect(sealCalls).toEqual([]);
    expect(invoked).not.toContain("archivekey.distribute");
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.covered_by_queued")![1]).toMatchObject(
      {
        wants: 2,
        rows: 1,
      },
    );
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.reconciled")![1]).toMatchObject({
      wants_seen: 2,
      covered_by_queued: 2,
      answered: 0,
      not_held: 0,
    });
  });

  it("still answers a want the row does not cover: a device its sealing never reached", async () => {
    // Asked for by name: the key the row holds is the held one.
    const keyId = toBase64(archiveKeyId(key(21)));
    const { invoked, sealCalls, info } = await reconcile({
      queuedRows: [
        queued(
          { user_ids: [NEWCOMER] },
          {
            ...WIRE,
            key_id: keyId,
            entries: [{ ...WIRE.entries[0], recipient_device_id: "n-ios" }],
          },
        ),
      ],
      wants: [asked("n-ios"), asked("n-pixel")],
    });
    expect(sealCalls).toEqual([["n-pixel"]]);
    expect(invoked.filter(op => op === "archivekey.distribute")).toHaveLength(1);
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.reconciled")![1]).toMatchObject({
      wants_seen: 2,
      covered_by_queued: 1,
      answered: 1,
    });
  });

  it("a want of a new own device is left to its hand-over's package while it is pending, and sealed after", async () => {
    const own = (device: string) => ({ ...asked(device), requester_user_id: ME });
    const pending = await reconcile({
      queuedRows: [],
      wants: [own("me-tablet")],
      ownPending: deviceId => deviceId === "me-tablet",
    });
    // MUTATION (cover not asked): the package's key is sealed again, one want at a time.
    expect(pending.sealCalls).toEqual([]);
    expect(pending.invoked).not.toContain("archivekey.distribute");
    expect(
      pending.info.mock.calls.find(c => c[0] === "archiveCrypto.reconciled")![1],
    ).toMatchObject({ covered_by_queued: 1, answered: 0 });
    jest.restoreAllMocks();
    // The package sent (no debt, no unsent row): answered as anyone's want.
    const after = await reconcile({
      queuedRows: [],
      wants: [own("me-tablet")],
      ownPending: () => false,
    });
    expect(after.sealCalls).toEqual([["me-tablet"]]);
  });

  it("answers as ever when no row is queued", async () => {
    const { sealCalls, info } = await reconcile({ queuedRows: [], wants: [asked("n-ios")] });
    expect(sealCalls).toEqual([["n-ios"]]);
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.covered_by_queued")).toBeUndefined();
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.reconciled")![1]).toMatchObject({
      covered_by_queued: 0,
      answered: 1,
    });
  });
});

describe("The adapter's sealings run in the recipients' send lanes", () => {
  const holdLane = (deviceId: string) => {
    let release!: () => void;
    const held = new Promise<void>(r => {
      release = r;
    });
    // Another send step to the device (a deposit seal), between its commit and its raise.
    const other = inSessionSendLane(ME, NEWCOMER, deviceId, () => held);
    return { release, other };
  };
  const ticks = async () => {
    for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r));
  };

  it("a hand-over waits for a step on one of its devices, and does not wait on its own lanes", async () => {
    await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, NEWCOMER],
      devices: { [NEWCOMER]: ["n-ios", "n-pixel"] },
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const lane = holdLane("n-pixel");
    const prepared = prepare(crypto, { user_ids: [NEWCOMER], group_id: GROUP });
    await ticks();
    // MUTATION: no lane around the hand-over's sealing — sealed beside the other step.
    expect(sealCalls).toEqual([]);
    await new Promise(r => setTimeout(r, 20));
    lane.release();
    await lane.other;
    // MUTATION: `inSessionSendLanes` handed to `answerArchiveWants` inside the hand-over's own
    //   lanes — it waits for itself, for ever.
    const done = await Promise.race([
      prepared.then(p => p.prepared.kind),
      new Promise(r => setTimeout(() => r("waits on itself"), 1_000)),
    ]);
    expect(done).toBe("send");
    expect(sealCalls).toHaveLength(1);
    // The wait is its own step, not the sealing's.
    const line = info.mock.calls.find(c => c[0] === "archiveCrypto.handover_timing")![1] as {
      lane_wait_ms: number;
      seal_ms: number;
    };
    expect(line.lane_wait_ms).toBeGreaterThanOrEqual(15);
    expect(line.seal_ms).toBeLessThan(line.lane_wait_ms);
  });

  it("an answer to a want waits for a step on the device it seals to", async () => {
    const keyId = await heldKey();
    const { crypto, sealCalls, config } = adapter(
      { members: [ME, NEWCOMER], devices: { [NEWCOMER]: ["n-ios"] } },
      {
        rpc: {
          invoke: async (op: string) => {
            if (op === "archivekey.fetch-shares") return { shares: [] };
            if (op === "archivekey.wants") {
              return {
                wants: [
                  {
                    conversation_id: CONV,
                    key_id: keyId,
                    requester_device_id: "n-ios",
                    requester_user_id: NEWCOMER,
                  },
                ],
              };
            }
            if (op === "archivekey.distribute") return {};
            throw new Error(`unscripted ${op}`);
          },
        },
        sessions: {},
        messages: { listAwaitingGroupKey: async () => [] },
        emitter: { emitImmediate: () => {} },
        queuedHandOvers: async () => [],
        wakeHandOvers: async () => 0,
      },
    );
    const lane = holdLane("n-ios");
    const reconciled = (
      crypto as unknown as {
        reconcileArchive: (c: string, cfg: unknown, i: string, m: number) => Promise<number>;
      }
    ).reconcileArchive(CONV, config, new Date().toISOString(), Date.now());
    await ticks();
    // MUTATION: `heldSendLanes` wired for the wants — sealed beside the other step.
    expect(sealCalls).toEqual([]);
    lane.release();
    await lane.other;
    await reconciled;
    expect(sealCalls).toEqual([["n-ios"]]);
  });
});

// ---------------------------------------------------------------------------
// A want left to a queued row makes that row due now
// ---------------------------------------------------------------------------

describe("a want left to a queued row makes that row due now", () => {
  async function reconcileWith(rows: QueuedHandOver[], woken?: number) {
    const keyId = await heldKey();
    const wakes: string[][] = [];
    const { crypto, sealCalls, config } = adapter(
      { members: [ME, NEWCOMER], devices: { [NEWCOMER]: ["n-ios"] } },
      {
        rpc: {
          invoke: async (op: string) => {
            if (op === "archivekey.fetch-shares") return { shares: [] };
            if (op === "archivekey.wants")
              return {
                wants: [
                  {
                    conversation_id: CONV,
                    key_id: keyId,
                    requester_device_id: "n-ios",
                    requester_user_id: NEWCOMER,
                  },
                ],
              };
            if (op === "archivekey.distribute") return {};
            throw new Error(`unscripted ${op}`);
          },
        },
        sessions: {},
        messages: { listAwaitingGroupKey: async () => [] },
        emitter: { emitImmediate: () => {} },
        queuedHandOvers: async () => rows,
        wakeHandOvers: async (ids: readonly string[]) => {
          wakes.push([...ids]);
          return woken ?? ids.length;
        },
      },
    );
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    await (
      crypto as unknown as {
        reconcileArchive: (c: string, cfg: unknown, i: string, m: number) => Promise<number>;
      }
    ).reconcileArchive(CONV, config, new Date().toISOString(), Date.now());
    return { wakes, sealCalls, info };
  }

  it("the covering row is woken, by id, and the want is not sealed again", async () => {
    const row: QueuedHandOver = {
      outboxId: "ob-waiting",
      conversationId: CONV,
      request: { user_ids: [NEWCOMER], group_id: GROUP },
      sealed: null,
    };
    const other: QueuedHandOver = {
      outboxId: "ob-other",
      conversationId: CONV,
      request: { user_ids: [NEWCOMER_2], group_id: GROUP },
      sealed: null,
    };
    const { wakes, sealCalls, info } = await reconcileWith([other, row], 1);
    // MUTATION: the wake removed from the reconcile — the newcomer waits out the
    // row's backoff (up to 30 min) or the next boot while nothing seals for it.
    expect(wakes).toEqual([["ob-waiting"]]);
    expect(sealCalls).toEqual([]);
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.covered_by_queued")![1]).toMatchObject(
      { wants: 1, woken: 1 },
    );
  });

  it("wakes nothing when no row covers the want", async () => {
    const { wakes, sealCalls } = await reconcileWith([]);
    expect(wakes).toEqual([]);
    expect(sealCalls).toEqual([["n-ios"]]);
  });

  it("the outbox makes due a row in backoff and a parked one, and nothing else", async () => {
    const outbox = new OutboxRepository(db, ME);
    const queue = async (key: string) =>
      (
        await outbox.enqueue(db.tx() as never, {
          op: ARCHIVE_HANDOVER_OP,
          idempotency_key: key,
          conversation_id: CONV,
          payload: { conversation_id: CONV, [HANDOVER_KEY]: { user_ids: [NEWCOMER] } },
        })
      ).outbox_id;
    const backoff = await queue("a");
    const parked = await queue("b");
    const refused = await queue("c");
    const inflight = await queue("d");
    const due = await queue("e");
    await outbox.scheduleRetry(backoff, "2099-01-01T00:00:00.000Z", "link-pending");
    await outbox.markParked(parked, "ran out of attempts");
    await outbox.markFailed(refused, "PARENT_FAILED");
    await outbox.claimForStart(inflight);
    const state = (id: string) =>
      db.raw
        .prepare(`SELECT status, next_attempt_at, terminal FROM outbox WHERE outbox_id = ?`)
        .get(id) as { status: string; next_attempt_at: string | null; terminal: number };

    // MUTATION: parked rows left out of the update — the rule "a parked row is
    // put back" broken, the asker waits for the next boot.
    expect(
      await outbox.makeHandOversDue([backoff, parked, refused, inflight, due, "nope"]),
    ).toEqual({ updated: 2 });
    expect(state(backoff)).toMatchObject({ status: "PENDING", next_attempt_at: null });
    expect(state(parked)).toMatchObject({ status: "PENDING", next_attempt_at: null });
    expect(state(refused)).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(state(inflight).status).toBe("INFLIGHT");
  });
});

// ---------------------------------------------------------------------------
// One member's roster fetch fails that member, not the row
// ---------------------------------------------------------------------------

describe("one member's roster fetch that failed fails that member, not the row", () => {
  const offline = () =>
    new RpcError({ code: "NOT_CONNECTED", message: "socket closed", retryable: true });

  it("the others are sealed; the member is left over with its reason", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER, NEWCOMER_2],
      devices: { [NEWCOMER]: ["n-ios"], [NEWCOMER_2]: ["n2-phone"] },
      unfetched: { [NEWCOMER_2]: offline() },
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    // MUTATION: the failure rethrown from the member loop — the whole row backs off.
    const { prepared, stored } = await prepare(crypto, { user_ids: [NEWCOMER, NEWCOMER_2] });
    expect(prepared.kind).toBe("send");
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER]);
    expect(stored[0].remainder).toEqual({ user_ids: [NEWCOMER_2] });
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed")![1]).toMatchObject({
      users: 1,
      deferred: 1,
      deferred_reasons: "roster-unfetched:1",
    });
  });

  it("when nobody is sealable, the fetch's own error is thrown as it came", async () => {
    await heldKey();
    const err = offline();
    const { crypto } = adapter({
      members: [ME, NEWCOMER],
      devices: { [NEWCOMER]: ["n-ios"] },
      unfetched: { [NEWCOMER]: err },
    });
    await expect(prepare(crypto, { user_ids: [NEWCOMER] })).rejects.toBe(err);
  });

  it("the real trust read reports a failed fetch as its own outcome only when asked to", async () => {
    const err = offline();
    const crypto = new GroupMessageCryptoAdapter(async () => ({}) as never);
    const config = {
      selfUserId: ME,
      db: {},
      sessions: {},
      rosterRevokedIds: {},
      serverTime: { nowMs: () => Date.now(), deviceNowMs: () => Date.now() },
      peerTrust: { findAccountIdentity: async () => null, findRoster: async () => null },
      rpc: {
        invoke: async () => {
          throw err;
        },
      },
    };
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const outcome = (
      crypto as unknown as {
        memberTrustOutcome: (
          u: string,
          c: unknown,
          o?: { fetchFailure: "throw" | "report" },
        ) => Promise<unknown>;
      }
    ).memberTrustOutcome.bind(crypto);
    await expect(outcome(NEWCOMER, config, { fetchFailure: "report" })).resolves.toEqual({
      kind: "unfetched",
      error: err,
    });
    // Every other caller still sees the error, untouched.
    await expect(outcome(NEWCOMER, config)).rejects.toBe(err);
  });
});

// ---------------------------------------------------------------------------
// A member whose keys are not served is set aside, not thrown
// ---------------------------------------------------------------------------

describe("a member whose keys are not served to this device is set aside; the others get the key", () => {
  const VANISHED = "user-vanished";

  it("a minted key's row: the two reachable members in one sealing, the one with no relation left over by name", async () => {
    const keyId = await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, NEWCOMER, NEWCOMER_2, VANISHED],
      devices: { [NEWCOMER]: ["n-ios"], [NEWCOMER_2]: ["n2-phone"], [VANISHED]: ["v-phone"] },
      // The newly linked Pixel holds no relation with the vanished account.
      noRelation: [VANISHED],
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    // MUTATION: the relation not asked, or the refusal rethrown — the row fails for everyone.
    const { prepared, stored } = await prepare(crypto, {
      user_ids: [NEWCOMER, VANISHED, NEWCOMER_2],
      minted_key_id: keyId,
    });
    expect(prepared.kind).toBe("send");
    expect(sealCalls).toEqual([["n-ios", "n2-phone"]]);
    expect(stored).toHaveLength(1);
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER, NEWCOMER_2]);
    expect(stored[0].remainder).toEqual({ user_ids: [VANISHED], minted_key_id: keyId });
    expect(
      info.mock.calls.find(c => c[0] === "archiveCrypto.handover_keys_not_served")![1],
    ).toEqual({
      conversationId: CONV,
      userId: VANISHED,
      reason: "no-relation",
    });
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed")![1]).toMatchObject({
      users: 2,
      deferred: 1,
      deferred_reasons: "keys-not-served:1",
    });
  });

  it("a roster fetch the server refused is the same answer, never a failed fetch", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER, VANISHED],
      devices: { [NEWCOMER]: ["n-ios"] },
      unfetched: { [VANISHED]: new NoSharedConversationError(VANISHED) },
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { prepared, stored } = await prepare(crypto, { user_ids: [NEWCOMER, VANISHED] });
    expect(prepared.kind).toBe("send");
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER]);
    expect(stored[0].remainder).toEqual({ user_ids: [VANISHED] });
    // MUTATION: read as `roster-unfetched` — two facts under one name.
    expect(info.mock.calls.find(c => c[0] === "archiveCrypto.handover_sealed")![1]).toMatchObject({
      deferred_reasons: "keys-not-served:1",
    });
    // Alone, it waits by its name; a failed fetch alone would be thrown.
    await expect(prepare(crypto, { user_ids: [VANISHED] })).resolves.toMatchObject({
      prepared: { kind: "wait", reason: "keys-not-served" },
    });
  });

  it("a member the server refuses at the sealing is set aside and the others are sealed again without it", async () => {
    await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, NEWCOMER, NEWCOMER_2, VANISHED],
      devices: { [NEWCOMER]: ["n-ios"], [NEWCOMER_2]: ["n2-phone"], [VANISHED]: ["v-phone"] },
      refusedAtSeal: [VANISHED],
    });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    // MUTATION: the sealing's refusal rethrown — nobody gets the key.
    const { prepared, stored } = await prepare(crypto, {
      user_ids: [NEWCOMER, VANISHED, NEWCOMER_2],
    });
    expect(prepared.kind).toBe("send");
    expect(sealCalls).toEqual([
      ["n-ios", "v-phone", "n2-phone"],
      ["n-ios", "n2-phone"],
    ]);
    expect(coveredUsers(stored[0])).toEqual([NEWCOMER, NEWCOMER_2]);
    expect(stored[0].remainder).toEqual({ user_ids: [VANISHED] });
    expect(
      info.mock.calls.find(c => c[0] === "archiveCrypto.handover_keys_not_served")![1],
    ).toEqual({
      conversationId: CONV,
      userId: VANISHED,
      reason: "server-refused",
    });
  });

  it("when nobody else is owed, the row waits by its own name: nothing sealed, nothing thrown", async () => {
    await heldKey();
    const { crypto, sealCalls } = adapter({
      members: [ME, VANISHED],
      devices: { [VANISHED]: ["v-phone"] },
      noRelation: [VANISHED],
    });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { prepared, stored } = await prepare(crypto, { user_ids: [VANISHED] });
    expect(prepared).toEqual({ kind: "wait", reason: HANDOVER_WAIT.KEYS_NOT_SERVED });
    expect(sealCalls).toEqual([]);
    expect(stored).toEqual([]);
  });

  it("a member whose vanish this device verified is owed nothing: a row of only such members is removed", async () => {
    await heldKey();
    await db.execute(
      `INSERT INTO purged_users (user_id, purged_at, vanish_verified_at) VALUES (?, ?, ?)`,
      [VANISHED, "2026-11-02T10:00:00.000Z", "2026-11-02T10:00:01.000Z"],
    );
    const { crypto, sealCalls } = adapter({
      members: [ME, NEWCOMER, VANISHED],
      devices: { [NEWCOMER]: ["n-ios"], [VANISHED]: ["v-phone"] },
      noRelation: [VANISHED],
    });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    // MUTATION: the verified vanish not asked — the vanished member is a remainder for ever.
    const { prepared, stored } = await prepare(crypto, { user_ids: [NEWCOMER, VANISHED] });
    expect(prepared.kind).toBe("send");
    expect(sealCalls).toEqual([["n-ios"]]);
    expect(stored[0].remainder).toBeNull();
    // Alone, the ghost row ends instead of waiting.
    await expect(prepare(crypto, { user_ids: [VANISHED] })).resolves.toMatchObject({
      prepared: { kind: "moot", reason: "vanished" },
    });
  });

  it("the server's word alone (an unverified purge) still owes the key: the member waits", async () => {
    await heldKey();
    await db.execute(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, ?)`, [
      VANISHED,
      "2026-11-02T10:00:00.000Z",
    ]);
    const { crypto } = adapter({
      members: [ME, VANISHED],
      devices: { [VANISHED]: ["v-phone"] },
      noRelation: [VANISHED],
    });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    await expect(prepare(crypto, { user_ids: [VANISHED] })).resolves.toMatchObject({
      prepared: { kind: "wait", reason: "keys-not-served" },
    });
  });

  it("a wait some fact releases is named before keys-not-served", async () => {
    await heldKey();
    const { crypto } = adapter({
      members: [ME, NEWCOMER, VANISHED],
      devices: { [NEWCOMER]: ["n-ios"], [VANISHED]: ["v-phone"] },
      noRelation: [VANISHED],
      behind: [NEWCOMER],
    });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    // MUTATION: the first wait taken as it comes — the row sleeps on the slow recheck.
    await expect(prepare(crypto, { user_ids: [VANISHED, NEWCOMER] })).resolves.toMatchObject({
      prepared: { kind: "wait", reason: HANDOVER_WAIT.ROSTER_BEHIND },
    });
  });
});

// ---------------------------------------------------------------------------
// An unreadable queued row is closed, and the others are read
// ---------------------------------------------------------------------------

describe("an unreadable queued hand-over row is closed for good, and the others are read", () => {
  it("closes the retired per-member row and a non-JSON one, says so, and returns the rest", async () => {
    const closed: [string, string][] = [];
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const good = { conversation_id: CONV, [HANDOVER_KEY]: { user_ids: [NEWCOMER] } };
    const retired = { conversation_id: CONV, [HANDOVER_KEY]: { user_id: NEWCOMER } };
    // MUTATION: readArchiveHandOver called without the per-row catch — the
    // first bad row throws and no want of the conversation is answered.
    const rows = await readQueuedHandOvers(
      [
        { outbox_id: "ob-retired", payload: JSON.stringify(retired) },
        { outbox_id: "ob-garbage", payload: "{not json" },
        { outbox_id: "ob-good", payload: JSON.stringify(good) },
      ],
      async (id, why) => {
        closed.push([id, why]);
      },
    );
    expect(rows.map(r => r.outboxId)).toEqual(["ob-good"]);
    expect(closed.map(c => c[0])).toEqual(["ob-retired", "ob-garbage"]);
    expect(closed[0][1]).toMatch(new RegExp(`^${HANDOVER_UNREADABLE}: .*retired per-member shape`));
    expect(closed[1][1]).toMatch(/is not JSON/);
    expect(
      error.mock.calls.filter(c => c[0] === "archiveCrypto.queued_handover_unreadable"),
    ).toHaveLength(2);
  });

  it("a failure that is not a row's shape is thrown", async () => {
    await expect(
      readQueuedHandOvers(
        [
          {
            outbox_id: "ob-good",
            payload: JSON.stringify({
              conversation_id: CONV,
              [HANDOVER_KEY]: { user_ids: [NEWCOMER] },
            }),
          },
          {
            outbox_id: "ob-bad",
            payload: JSON.stringify({ conversation_id: CONV, [HANDOVER_KEY]: { user_id: "x" } }),
          },
        ],
        async () => {
          throw new Error("disk full");
        },
      ),
    ).rejects.toThrow("disk full");
  });

  it("the outbox closes such a row terminal, so it is never queued again", async () => {
    const outbox = new OutboxRepository(db, ME);
    const { outbox_id } = await outbox.enqueue(db.tx() as never, {
      op: ARCHIVE_HANDOVER_OP,
      idempotency_key: "retired",
      conversation_id: CONV,
      payload: { conversation_id: CONV, [HANDOVER_KEY]: { user_id: NEWCOMER } },
    });
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    await readQueuedHandOvers(await outbox.queuedHandOvers(CONV), async (id, why) => {
      await outbox.markFailed(id, why);
    });
    expect(await outbox.queuedHandOvers(CONV)).toEqual([]);
    expect((await outbox.findById(outbox_id))?.failed_reason).toMatch(/^handover_unreadable: /);
  });
});
