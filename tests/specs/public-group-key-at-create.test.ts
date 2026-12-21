/**
 * A public group's archive key is minted WITH the group.
 *
 * A public group created with a member invited, the
 * creator wrote, and that device was closed. The invitee accepted and could read
 * nothing — the push that hands a newcomer the current key had run while no key
 * existed, the first send then minted one that only the writing device held,
 * and nobody else could answer for it until that device was opened again.
 *
 * RULE FOR THIS FILE: every assertion traces to that failure or to the
 * invariant the change rests on — the key is bound to the state the genesis
 * records, and stays the group's across its first admission, which only adds
 * the members chosen with it. These run the real use case against
 * the real schema.
 */
import nacl from "tweetnacl";
import { createGroup } from "@/core/use-cases/groups";
import { mintArchiveKeyForState } from "@/core/use-cases/archive/sendArchiveMessage";
import { rollbackFailedGroupConversation } from "@/core/use-cases/conversations/rollbackFailedGroupConversation";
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
import { parseGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { verifyGroupStateChain } from "@/data/crypto/v2/groupState";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { writableArchiveEras } from "@/core/use-cases/archive/writableArchiveEras";
import {
  GroupFlowsNotWiredError,
  installGroupFlows,
} from "@/core/use-cases/groups/groupFlowsRuntime";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { party, TIER_KEY } from "../helpers/groupFixtures";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const FRIEND = "user-friend";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(7));
const friendKey = new Uint8Array(32).fill(3);

let db: TestDb;
let outbox: OutboxRepository;
let groupState: GroupStateRepository;

beforeEach(() => {
  db = makeTestDb();
  outbox = new OutboxRepository(db);
  groupState = new GroupStateRepository(db);
});
afterEach(() => db.close());

/** The test database, with transactions as the app's LocalDb runs them. */
const txDb = () =>
  ({
    runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never),
  }) as never;

function create(isPublic: boolean) {
  return createGroup(
    { creatorUserId: ME, name: "Testpub", memberUserIds: [FRIEND], isPublic },
    {
      db: txDb(),
      conversationRepo: new ConversationRepository(db),
      participantRepo: new ConversationParticipantRepository(db),
      roomRepo: new GroupRoomRepository(db),
      outbox,
      groupStateRepo: groupState,
      accountIdentity: identity,
      creatorAccountPublicKey: identity.publicKey,
      groupCrypto: {
        // The real mint, with an identity wrap: what is stored and bound is
        // what this file is about, not how the key is sealed at rest.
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
}

/** The hand-over rows queued for a conversation, with the members each names. */
async function handOvers(
  conversationId: string,
): Promise<Array<{ user_ids: string[]; parent_outbox_id: string | null }>> {
  const rows = await db.getAll<{ payload: string; parent_outbox_id: string | null }>(
    `SELECT payload, parent_outbox_id FROM outbox
      WHERE op = 'archivekey.distribute' AND conversation_id = ?
      ORDER BY enqueued_at, idempotency_key`,
    [conversationId],
  );
  return rows
    .map(r => ({
      user_ids: (JSON.parse(r.payload) as { archive_handover: { user_ids: string[] } })
        .archive_handover.user_ids,
      parent_outbox_id: r.parent_outbox_id,
    }))
    .sort((a, b) => (a.user_ids.includes(ME) ? -1 : b.user_ids.includes(ME) ? 1 : 0));
}

/** The head the group's own chain verifies to — what a send binds its key to. */
async function headOf(conversationId: string): Promise<string> {
  const rows = await groupState.findChain(conversationId);
  const verdict = verifyGroupStateChain(
    conversationId,
    rows.map(r => parseGroupStateLinkBlob(r.link_blob, r.author_sig)),
    userId => (userId === ME ? identity.publicKey : null),
  );
  if (verdict.kind !== "verified") throw new Error(`chain did not verify: ${verdict.kind}`);
  return toBase64(verdict.head);
}

describe("a public group's archive key", () => {
  it("exists the moment the group does, bound to the head the genesis records", async () => {
    const { conversationId } = await create(true);
    const keys = await db.getAll<{ key_id: string; group_state_hash: string }>(
      `SELECT key_id, group_state_hash FROM archive_keys WHERE conversation_id = ?`,
      [conversationId],
    );
    const binding = await db.getAll<{ key_id: string; group_state_hash: string }>(
      `SELECT key_id, group_state_hash FROM archive_key_binding WHERE conversation_id = ?`,
      [conversationId],
    );
    expect(keys).toHaveLength(1);
    // The head the first send will verify — so it adopts this key, and no
    // second key exists that only the sending device would hold.
    const head = await headOf(conversationId);
    expect(keys[0].group_state_hash).toBe(head);
    expect(binding).toEqual([{ key_id: keys[0].key_id, group_state_hash: head }]);
  });

  it("is owed to the creator's other devices behind the create, and to the invitees behind their admission", async () => {
    // Queued in the creation's own transaction: sent once the server has what
    // each row waits for, and still sent if this device is put down the moment
    // after. The invitees' rows follow the same
    // hand-over path as any admission's: behind the admission that
    // is the creation's child, waiting for the link that admits them.
    const { conversationId } = await create(true);
    const created = await db.get<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox WHERE op = 'conversation.create-group' AND conversation_id = ?`,
      [conversationId],
    );
    const admission = await db.get<{ outbox_id: string; parent_outbox_id: string | null }>(
      `SELECT outbox_id, parent_outbox_id FROM outbox WHERE op = 'participant.add' AND conversation_id = ?`,
      [conversationId],
    );
    expect(admission?.parent_outbox_id).toBe(created?.outbox_id);
    // MUTATION: the invitees' hand-over queued behind the create, as before —
    // sent before the link that admits them, and waiting on nothing that does.
    expect(await handOvers(conversationId)).toEqual([
      { user_ids: [ME], parent_outbox_id: created?.outbox_id },
      { user_ids: [FRIEND], parent_outbox_id: admission?.outbox_id },
    ]);
  });

  it("stays the group's key across the first admission, which only adds", async () => {
    // The admission's link, as the outbox signs it on the genesis head: the
    // creator and the member chosen with the group. A key from before a JOIN is
    // the current key (writableArchiveEras), so the first send adopts the key
    // the invitees were handed rather than minting one only its device holds.
    const { conversationId } = await create(true);
    const [genesisRow] = await groupState.findChain(conversationId);
    const genesis = parseGroupStateLinkBlob(genesisRow.link_blob, genesisRow.author_sig);
    const genesisHash = fromBase64(await headOf(conversationId));
    const admission = buildGroupStateLink(
      {
        conversationId,
        seq: 1,
        prevStateHash: genesisHash,
        members: [
          ...genesis.members,
          { userId: FRIEND, accountPublicKey: friendKey, role: "MEMBER" },
        ],
        authorUserId: ME,
        nowIso: "2026-11-01T10:00:01.000Z",
      },
      identity,
    );
    const verdict = verifyGroupStateChain(
      conversationId,
      [genesis, parseGroupStateLinkBlob(admission.row.link_blob, admission.row.author_sig)],
      userId => (userId === ME ? identity.publicKey : userId === FRIEND ? friendKey : null),
    );
    if (verdict.kind !== "verified") throw new Error(`chain did not verify: ${verdict.kind}`);
    const [key] = await db.getAll<{ group_state_hash: string }>(
      `SELECT group_state_hash FROM archive_keys WHERE conversation_id = ?`,
      [conversationId],
    );
    expect(writableArchiveEras(verdict)).toContain(key.group_state_hash);
  });

  it("is not minted for a private group, which keeps its sender keys — and is not even asked for (the log, no archive)", async () => {
    // A private group is its log: its create goes to the flows runtime, which here
    // has no log stack wired, so it refuses by name; the archive path is the public group's
    // alone and is never reached.
    installGroupFlows({
      db: txDb(),
      selfUserId: ME,
      accountPublicKey: party(ME).publicKey,
      store: new GroupLogStore(),
      outbox,
      log: async () => {
        throw new GroupFlowsNotWiredError();
      },
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      accountKeyOf: async u => party(u).publicKey,
      verifiedRosterHead: async () => ({ version: 1, hash: new Uint8Array(32) }),
      certOf: async () => null,
      records: {} as never,
    });
    try {
      const mint = jest.fn(async () => {});
      await expect(
        createGroup(
          { creatorUserId: ME, name: "Testpriv", memberUserIds: [FRIEND], isPublic: false },
          {
            db: txDb(),
            conversationRepo: new ConversationRepository(db),
            participantRepo: new ConversationParticipantRepository(db),
            roomRepo: new GroupRoomRepository(db),
            outbox,
            groupStateRepo: groupState,
            accountIdentity: identity,
            creatorAccountPublicKey: identity.publicKey,
            groupCrypto: { mintArchiveKeyForGroup: mint },
          },
        ),
      ).rejects.toBeInstanceOf(GroupFlowsNotWiredError);
      // MUTATION: a private group minted an archive key — anyone holding it reads for ever, which a
      // sender-key group's forward secrecy exists to refuse.
      expect(mint).not.toHaveBeenCalled();
      expect(await db.getAll(`SELECT 1 FROM archive_keys`)).toHaveLength(0);
    } finally {
      installGroupFlows(null);
    }
  });

  it("goes with the group when the server refuses the create", async () => {
    const { conversationId } = await create(true);
    // What this device settled for its own card there, and for another group.
    for (const id of [conversationId, "another-group"]) {
      await db.execute(
        `INSERT INTO group_cards_out (conversation_id, visible, profile_epoch, newest_key_id)
         VALUES (?, 1, 3, 'key')`,
        [id],
      );
      // A link between two of its keys this device knew stood on the server.
      await db.execute(
        `INSERT INTO archive_key_links_out (conversation_id, key_id, prev_key_id)
         VALUES (?, 'newer', 'older')`,
        [id],
      );
    }
    await rollbackFailedGroupConversation(conversationId, {
      db: txDb(),
      outbox,
      groupLog: new GroupLogStore(),
    });
    // MUTATION: `group_cards_out` left — a group created again under the same id
    // reads as settled, and its card is never written.
    // MUTATION: `archive_key_links_out` left — a group created again under the same
    // id is believed linked by pairs of keys that went with the first one.
    for (const table of [
      "archive_keys",
      "archive_key_binding",
      "archive_key_links_out",
      "group_cards_out",
    ]) {
      expect(
        await db.getAll(`SELECT 1 FROM ${table} WHERE conversation_id = ?`, [conversationId]),
      ).toHaveLength(0);
    }
    expect(await db.getAll(`SELECT 1 FROM group_cards_out`)).toHaveLength(1);
    expect(await db.getAll(`SELECT 1 FROM archive_key_links_out`)).toHaveLength(1);
  });
});
