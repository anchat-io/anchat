/**
 * A key a send mints reaches EVERY member, and a member with no key does not
 * mint one.
 *
 * Seen on a phone, in a public group: a member admitted minutes before sent its
 * first message under an archive key it had minted itself, because the group's
 * had not reached it. That key was handed only to the sender's own devices, so
 * every other member had to ask for it (`archivekey.want`) and only the sender
 * could answer. The sender had closed the app: three messages stayed on the
 * skeleton, and the Pixel's want repeated, answered by nobody.
 *
 * The cases here run the adapter's own `encrypt` (the decision which key a send
 * writes under, and to whom a minted one is owed) and `prepareArchiveHandOver`
 * (which key a row hands over) against the real key repository and the real
 * outbox; the chain, the pairwise sealing and the network are stood in for, and
 * are tested on their own (archive-key-handover, group-reconcile-gate).
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
import nacl from "tweetnacl";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import {
  ARCHIVE_HANDOVER_OP,
  HANDOVER_KEY,
  queueMintedKeyHandOver,
  readArchiveHandOver,
  sealedArchiveHandOver,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { ArchiveKeyAwaitedError } from "@/core/use-cases/archive/sendArchiveMessage";
import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(5));

const GROUP = "group-1";
const ROOM = "room-1";
const key = (n: number) => new Uint8Array(32).fill(n);
const member = (userId: string, n = 1) => ({ userId, accountPublicKey: key(n) });
const hash = (n: number) => new Uint8Array(32).fill(100 + n);
const ALICE = member("alice");
const BOB = member("bob");
const CAROL = member("carol");
const NEWCOMER = member("newcomer");

/** A verified chain from its membership at each link, oldest first. */
function verified(...membersAt: ReturnType<typeof member>[][]) {
  const members = membersAt[membersAt.length - 1];
  return {
    kind: "verified" as const,
    head: hash(membersAt.length - 1),
    hashes: membersAt.map((_, at) => hash(at)),
    membersAt,
    members,
  };
}

let db: TestDb;
let keys: ArchiveKeyRepository;
beforeEach(() => {
  db = makeTestDb();
  keys = new ArchiveKeyRepository(db);
});
afterEach(() => db.close());

const sealKey = (k: Uint8Array) => toBase64(k);
const openKey = (sealed: string) => fromBase64(sealed);

/**
 * The adapter as `encrypt` and `prepareArchiveHandOver` read it. `parentOf`
 * says which conversations are rooms; `written` is whether this device has seen
 * a message in each.
 */
function adapter(opts: {
  chain: ReturnType<typeof verified>;
  parentOf?: Record<string, string>;
  written?: Record<string, boolean>;
  trust?: "behind";
}) {
  const config = {
    selfUserId: "alice",
    selfDeviceId: "alice-phone",
    ownRoster: { find: async () => null },
    cryptoModelFor: async () => "archive",
    archiveKeys: keys,
    rooms: { getParentGroupId: async (id: string) => opts.parentOf?.[id] ?? null },
    archiveMessagesExist: async (id: string) => opts.written?.[id] ?? false,
    relationOf: async () => "account",
    accountSigningSecretKey: async () => identity.secretKey.slice(),
    openKeyBytes: openKey,
    sealKeyBytes: sealKey,
    freshBytes: (n: number) => nacl.randomBytes(n),
    direct: { sealForSelf: async (text: string) => `anc3:${text}` },
    db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn(db.tx() as never) },
  };
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const internals = crypto as unknown as Record<string, unknown>;
  internals.chainFor = async () => opts.chain;
  internals.memberTrustOutcome = async () => ({ kind: "behind" });
  return crypto;
}

const encrypt = (crypto: GroupMessageCryptoAdapter, conversationId = GROUP) =>
  crypto.encrypt({
    conversationId,
    messageId: "m-1",
    versionId: "a".repeat(32),
    purpose: "message",
    text: "hello",
    sentAtMs: Date.parse("2026-10-31T11:44:00.000Z"),
    nowIso: "2026-10-31T11:44:00.000Z",
    nowMs: Date.parse("2026-10-31T11:44:00.000Z"),
  });

async function hold(conversationId: string, n: number, era: Uint8Array | null) {
  const raw = key(n);
  const keyId = toBase64(archiveKeyId(raw));
  await keys.save(
    {
      conversation_id: conversationId,
      key_id: keyId,
      sealed_key: sealKey(raw),
      created_at: "2026-10-31T09:00:00.000Z",
      group_state_hash: era ? toBase64(era) : null,
    },
    db.tx() as never,
  );
  return keyId;
}

describe("a send that mints owes the key to every member", () => {
  it("names the key and all of the head's members, this account among them", async () => {
    // A key from before a removal: held, so a current member mints the next era's.
    await hold(GROUP, 8, hash(0));
    const chain = verified([ALICE, BOB, CAROL], [ALICE, BOB]);
    const sent = await encrypt(adapter({ chain }));

    expect(sent.archiveKeyMinted).not.toBeNull();
    expect(sent.archiveKeyMinted!.memberUserIds).toEqual(["alice", "bob"]);
    // The key the message was written under is stored by the send's commit, not before.
    expect(await keys.listForConversation(GROUP)).toHaveLength(1);
    await sent.commit(db.tx() as never, { enqueue: async () => ({ outbox_id: "x" }) });
    expect(await keys.listForConversation(GROUP)).toHaveLength(2);
    const minted = (await keys.listForConversation(GROUP)).find(
      k => k.key_id === sent.archiveKeyMinted!.keyId,
    );
    expect(minted).toBeDefined();
    // A removed member is not in the head, so is owed nothing.
    expect(sent.archiveKeyMinted!.memberUserIds).not.toContain("carol");
  });

  it("owes nothing when the send used a key already held (the common case)", async () => {
    await hold(GROUP, 9, hash(0));
    // Alice's group only gained a member since: the key still writes.
    const chain = verified([ALICE, BOB], [ALICE, BOB, NEWCOMER]);
    const sent = await encrypt(adapter({ chain }));
    expect(sent.archiveKeyMinted).toBeNull();
  });
});

describe("a member with no key waits for the group's, and never mints", () => {
  it("a newly admitted member's first send does not make a key of its own", async () => {
    const chain = verified([ALICE, BOB], [ALICE, BOB, NEWCOMER]);
    const crypto = adapter({ chain });
    await expect(encrypt(crypto)).rejects.toBeInstanceOf(ArchiveKeyAwaitedError);
    expect(await keys.listForConversation(GROUP)).toHaveLength(0);
    expect(await keys.findBinding(GROUP)).toBeNull();
  });

  it("uses the group's key as soon as the hand-over has landed, and mints nothing", async () => {
    const chain = verified([ALICE, BOB], [ALICE, BOB, NEWCOMER]);
    const crypto = adapter({ chain });
    await expect(encrypt(crypto)).rejects.toBeInstanceOf(ArchiveKeyAwaitedError);
    const handed = await hold(GROUP, 10, hash(0));

    const sent = await encrypt(crypto);
    expect(sent.archiveKeyMinted).toBeNull();
    expect(await keys.listForConversation(GROUP)).toHaveLength(1);
    expect((await keys.listForConversation(GROUP))[0].key_id).toBe(handed);
  });

  it("a room is waited for once a message has been seen in it, and minted by its first", async () => {
    const chain = verified([ALICE, BOB]);
    const parentOf = { [ROOM]: GROUP };
    // Nothing written in the room yet: no key exists, the first message makes it.
    const first = await encrypt(adapter({ chain, parentOf, written: {} }), ROOM);
    expect(first.archiveKeyMinted).not.toBeNull();

    // A message was seen there: its key exists, this device just lacks it.
    await expect(
      encrypt(adapter({ chain, parentOf, written: { [ROOM]: true } }), ROOM),
    ).rejects.toBeInstanceOf(ArchiveKeyAwaitedError);
  });
});

describe("the sender going offline does not stop a member opening the message", () => {
  it("the key is queued for the member in the send's transaction, and opens the message without the sender", async () => {
    // SENDER: holds a key from before a removal, so it mints and writes.
    await hold(GROUP, 11, hash(0));
    const chain = verified([ALICE, BOB, CAROL], [ALICE, BOB]);
    const senderOutbox = new OutboxRepository(db, "alice");
    const sent = await encrypt(adapter({ chain }));
    const mintedId = sent.archiveKeyMinted!.keyId;

    await db.runInTransaction(async tx => {
      await sent.commit(tx, senderOutbox);
      const { outbox_id } = await senderOutbox.enqueue(tx, {
        op: "message.create",
        idempotency_key: "m-1",
        conversation_id: GROUP,
        payload: { message_id: "m-1" },
      });
      await queueMintedKeyHandOver(
        tx,
        sent.archiveKeyMinted!,
        { conversationId: GROUP, parentOutboxId: outbox_id },
        senderOutbox,
      );
    });

    // ONE row on the sender's outbox names the minted key and every member it is
    // owed to, Bob among them. That row is all the sender owes: the outbox sends
    // it (sealing to Bob's devices) whether or not the app is open when Bob looks.
    const rows = await db.getAll<{ payload: string; parent_outbox_id: string }>(
      `SELECT payload, parent_outbox_id FROM outbox WHERE op = '${ARCHIVE_HANDOVER_OP}'`,
    );
    expect(rows).toHaveLength(1); // alice's other devices and bob, together
    const owed = readArchiveHandOver(JSON.parse(rows[0].payload));
    expect([...owed.request.user_ids].sort()).toEqual(["alice", "bob"]);
    expect(owed.request.minted_key_id).toBe(mintedId);
    expect(JSON.parse(rows[0].payload)[HANDOVER_KEY]).toBeDefined();

    // BOB, on another phone, before the key: the message is shut and names it.
    const bobDb = makeTestDb();
    try {
      const bobKeys = new ArchiveKeyRepository(bobDb);
      const signer = nacl.sign.keyPair.fromSecretKey(identity.secretKey);
      const bobReceives = () =>
        receiveArchiveMessage(
          { conversationId: GROUP, payload: sent.payload, rowSenderUserId: "alice" },
          { keys: bobKeys, openSealedKey: openKey, signerPublicKey: async () => signer.publicKey },
        );
      const before = await bobReceives();
      expect(before.ok).toBe(false);
      if (!before.ok) expect(before.reason).toBe("awaiting-key");

      // The hand-over row is sent and Bob collects it: his store holds the
      // key, from the server, with the sender nowhere in the exchange.
      const minted = (await keys.listForConversation(GROUP)).find(k => k.key_id === mintedId)!;
      await bobKeys.save(
        {
          conversation_id: GROUP,
          key_id: minted.key_id,
          sealed_key: minted.sealed_key,
          created_at: "2026-10-31T11:45:00.000Z",
          group_state_hash: minted.group_state_hash,
        },
        bobDb.tx() as never,
      );
      const after = await bobReceives();
      expect(after.ok).toBe(true);
    } finally {
      bobDb.close();
    }
  });

  it("rolls back with the send: no message, no key, no hand-over", async () => {
    await hold(GROUP, 12, hash(0));
    const chain = verified([ALICE, BOB, CAROL], [ALICE, BOB]);
    const outbox = new OutboxRepository(db, "alice");
    const sent = await encrypt(adapter({ chain }));
    db.raw.exec("BEGIN");
    const tx = db.tx() as never;
    try {
      await sent.commit(tx, outbox);
      await queueMintedKeyHandOver(
        tx,
        sent.archiveKeyMinted!,
        { conversationId: GROUP, parentOutboxId: "p" },
        outbox,
      );
      throw new Error("the send's transaction did not commit");
    } catch {
      db.raw.exec("ROLLBACK");
    }
    expect(await keys.listForConversation(GROUP)).toHaveLength(1);
    expect(
      await db.getAll(`SELECT 1 FROM outbox WHERE op = '${ARCHIVE_HANDOVER_OP}'`),
    ).toHaveLength(0);
  });
});

describe("a hand-over row hands the key it names", () => {
  const prepare = (crypto: GroupMessageCryptoAdapter, minted_key_id?: string) =>
    crypto.prepareArchiveHandOver(
      {
        conversationId: GROUP,
        request: { user_ids: ["bob"], ...(minted_key_id ? { minted_key_id } : {}) },
      },
      async () => {},
    );

  it("waits, and swaps nothing, when the named key is not held but another is", async () => {
    await hold(GROUP, 13, hash(1));
    const crypto = adapter({ chain: verified([ALICE, BOB], [ALICE, BOB]) });
    const prepared = await prepare(crypto, toBase64(archiveKeyId(key(99))));
    expect(prepared).toEqual({ kind: "wait", reason: "no-key-held" });
  });

  it("goes on to the member's devices when the named key is held", async () => {
    const named = await hold(GROUP, 14, hash(0));
    // A NEWER era's key landed here meanwhile; the row still hands the named one.
    await hold(GROUP, 15, hash(1));
    const crypto = adapter({ chain: verified([ALICE, BOB], [ALICE, BOB]) });
    // The member's roster is still behind, which is a later step: reaching it
    // means the key stage accepted the named key.
    expect(await prepare(crypto, named)).toEqual({ kind: "wait", reason: "roster-behind" });
  });
});

describe("the row and the words around it", () => {
  it("keeps the named key through sealing, and sends none of it", () => {
    const request = { user_ids: ["bob"], minted_key_id: "k1" };
    const wire = { conversation_id: GROUP, key_id: "k1", entries: [] };
    const stored = sealedArchiveHandOver(request, wire);
    const read = readArchiveHandOver(stored as unknown as Record<string, unknown>);
    expect(read.request).toEqual(request);
    expect(read.sealed).toEqual(wire);
  });
});
