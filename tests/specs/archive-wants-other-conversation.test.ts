/**
 * A group's chain answers key requests for that group and its rooms only.
 *
 * The chain is what decides who may be handed a key, and it is one group's
 * chain: a request naming any other conversation is refused, counted in one log
 * line that never names that conversation, and nothing is sealed for it.
 *
 * REAL: the adapter's `reconcileArchive`, `answerArchiveWants` and the archive
 * key store over SQLite. SCRIPTED: the chain, the members' rosters, the rooms
 * this device files under a group, and the pairwise sealing.
 *
 * RULE FOR THIS FILE: every case is a request answered or refused by the
 * conversation it names, judged against the group being reconciled.
 */
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

runRngHealthCheck();
const ME = "user-me";
const MEMBER = "user-member";
const GROUP = "group-1";
const ROOM = "group-1-room";
const OTHER = "group-other";
const OTHER_ROOM = "group-other-room";
const UNFILED_ROOM = "room-not-synced";
const key = (n: number) => new Uint8Array(32).fill(n);
const hash = (n: number) => new Uint8Array(32).fill(100 + n);
const FUTURE = "2027-01-01T00:00:00.000Z";
const PARENT_OF: Record<string, string> = { [ROOM]: GROUP, [OTHER_ROOM]: OTHER };

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

/** A key this device holds for `conversationId`; its id in base64. */
async function hold(keys: ArchiveKeyRepository, conversationId: string, n: number) {
  const bytes = key(n);
  const keyId = toBase64(archiveKeyId(bytes));
  await keys.save(
    {
      conversation_id: conversationId,
      key_id: keyId,
      sealed_key: toBase64(bytes),
      created_at: "2026-11-02T09:00:00.000Z",
      group_state_hash: toBase64(hash(9)),
    },
    db.tx() as never,
  );
  return keyId;
}

/** Reconciles `reconciled` with the server naming `named` in its want rows. */
async function reconcile(
  reconciled: string,
  named: Array<{ conversationId: string; keyId: string }>,
) {
  const keys = new ArchiveKeyRepository(db);
  const sealed: string[][] = [];
  const distributed: Array<[unknown, unknown]> = [];
  const config = {
    selfUserId: ME,
    selfDeviceId: "me-phone",
    serverTime: { nowMs: () => Date.parse("2026-11-02T12:00:00.000Z") },
    archiveKeys: keys,
    rooms: { getParentGroupId: async (id: string) => PARENT_OF[id] ?? null },
    archiveMessagesExist: async () => true,
    relationOf: async () => "account",
    openKeyBytes: (sealedKey: string) => fromBase64(sealedKey),
    db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn(db.tx() as never) },
    direct: { commitSessions: async () => async () => {} },
    noteKeysPulledIn: async () => {},
    sealTo: async (targets: { deviceId: string }[]) => {
      sealed.push(targets.map(t => t.deviceId));
      const envelopes = new Map<string, Uint8Array>();
      for (const t of targets) envelopes.set(t.deviceId, new Uint8Array([1, 2, 3]));
      return { envelopes, sessions: [], refused: [] };
    },
    ownHandOverPending: async () => false,
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "archivekey.fetch-shares") return { shares: [] };
        if (op === "archivekey.wants") {
          expect(payload.conversation_id).toBe(reconciled);
          return {
            wants: named.map(n => ({
              conversation_id: n.conversationId,
              key_id: n.keyId,
              requester_device_id: "member-phone",
              requester_user_id: MEMBER,
            })),
          };
        }
        if (op === "archivekey.distribute") {
          distributed.push([payload.conversation_id, payload.key_id]);
          return {};
        }
        throw new Error(`unscripted ${op}`);
      },
    },
    sessions: {},
    messages: { listAwaitingGroupKey: async () => [] },
    emitter: { emitImmediate: () => {} },
    queuedHandOvers: async () => [],
    wakeHandOvers: async () => 0,
  };
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const internals = crypto as unknown as Record<string, unknown>;
  // The group's verified chain lists this account and MEMBER.
  internals.chainFor = async () => ({
    kind: "verified",
    head: hash(0),
    hashes: [hash(0)],
    membersAt: [[{ userId: ME }, { userId: MEMBER }]],
    members: [{ userId: ME }, { userId: MEMBER }],
  });
  internals.memberTrustOutcome = async (userId: string) => ({
    kind: "trust",
    trust: {
      userId,
      accountPublicKey: key(8),
      roster: {
        devices: [
          { deviceId: userId === MEMBER ? "member-phone" : "me-tablet", credExpiresAt: FUTURE },
        ],
      },
    },
  });
  await (
    crypto as unknown as {
      reconcileArchive: (c: string, cfg: unknown, nowIso: string, nowMs: number) => Promise<number>;
    }
  ).reconcileArchive(reconciled, config, new Date().toISOString(), Date.now());
  return { sealed, distributed };
}

const refusals = () =>
  ((logger.warn as unknown as jest.Mock).mock.calls as unknown[][]).filter(
    c => c[0] === "archiveCrypto.wants_other_conversation",
  );

describe("a key request reconciled under a group", () => {
  it("is answered for the group itself and for a room filed under it", async () => {
    const keys = new ArchiveKeyRepository(db);
    const groupKey = await hold(keys, GROUP, 31);
    const roomKey = await hold(keys, ROOM, 32);
    const out = await reconcile(GROUP, [
      { conversationId: GROUP, keyId: groupKey },
      { conversationId: ROOM, keyId: roomKey },
    ]);
    expect(out.distributed).toEqual([
      [GROUP, groupKey],
      [ROOM, roomKey],
    ]);
    expect(refusals()).toEqual([]);
  });

  it("is refused for another group, its rooms, and a room not filed here", async () => {
    const keys = new ArchiveKeyRepository(db);
    const otherKey = await hold(keys, OTHER, 33);
    const otherRoomKey = await hold(keys, OTHER_ROOM, 34);
    const unfiledKey = await hold(keys, UNFILED_ROOM, 35);
    // MUTATION: the conversation a request names not compared — another
    // conversation's key is sealed to a member of this group.
    const out = await reconcile(GROUP, [
      { conversationId: OTHER, keyId: otherKey },
      { conversationId: OTHER_ROOM, keyId: otherRoomKey },
      { conversationId: UNFILED_ROOM, keyId: unfiledKey },
    ]);
    expect(out.sealed).toEqual([]);
    expect(out.distributed).toEqual([]);
    // Named once, counted, and the conversations refused are never written.
    expect(refusals()).toEqual([
      ["archiveCrypto.wants_other_conversation", { conversationId: GROUP, refused: 3 }],
    ]);
    const everything = JSON.stringify(
      (["info", "warn", "error"] as const).flatMap(
        level => (logger[level] as unknown as jest.Mock).mock.calls,
      ),
    );
    for (const id of [OTHER, OTHER_ROOM, UNFILED_ROOM]) expect(everything).not.toContain(id);
  });

  it("is answered for its own group when reconciled from one of its rooms", async () => {
    const keys = new ArchiveKeyRepository(db);
    const groupKey = await hold(keys, GROUP, 36);
    const otherKey = await hold(keys, OTHER, 37);
    const out = await reconcile(ROOM, [
      { conversationId: GROUP, keyId: groupKey },
      { conversationId: OTHER, keyId: otherKey },
    ]);
    expect(out.distributed).toEqual([[GROUP, groupKey]]);
    expect(refusals()).toEqual([
      ["archiveCrypto.wants_other_conversation", { conversationId: ROOM, refused: 1 }],
    ]);
  });
});
