/**
 * Every message and every edit sealed into a PUBLIC group's archive carries its
 * sender's card key, and every path that opens one — the live apply, a history
 * page and the backfill (one function), and both reopens — stores it as the key
 * of the account whose signature the message verified.
 *
 * The archive crypto is the real one: the adapter's own `encrypt` seals and signs
 * under a real archive key and account identity, and the reader verifies and opens
 * it. The profile side is the real `ProfileDistribution` over real SQLite. Only a
 * sender-key row's chain is stood in for (its own specs hold it).
 */
jest.mock("@/core/use-cases/groups/receiveGroupMessage", () => ({
  receiveGroupMessage: jest.fn(),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";
import { receiveGroupMessage } from "@/core/use-cases/groups/receiveGroupMessage";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { ARCHIVE_ENCRYPTION_VERSION } from "@/data/crypto/v2/archiveEnvelope";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { openIncomingDirect } from "@/infrastructure/sync/applyHandlers/messages";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { makeLanedTestDb } from "../helpers/localDb";
import { cardKeyOf, fullKeyOf, makeOwner, type Owner } from "../helpers/profileFixture";

runRngHealthCheck();

const mockSenderKeyOpen = receiveGroupMessage as jest.Mock;

const GROUP = "group-public-1";
const SENT_AT = "2026-11-12T10:00:00.000Z";
const SENT_MS = Date.parse(SENT_AT);
const RAW_KEY = new Uint8Array(32).fill(9);
const KEY_ID = toBase64(archiveKeyId(RAW_KEY));
const ERA = new Uint8Array(32).fill(100);
const versionOf = (n: number) => n.toString(16).padStart(32, "0");

/** A member that writes: its profile root and its account's signing identity. */
interface Author extends Owner {
  identity: ReturnType<typeof deriveAccountIdentity>;
}
const author = (userId: string, n: number): Author => ({
  ...makeOwner(userId, 20 + n),
  identity: deriveAccountIdentity(new Uint8Array(32).fill(40 + n)),
});
const bob = author("bob", 1);
const cat = author("cat", 2);
const dan = author("dan", 3);
const authors = [bob, cat, dan];
const selfIdentity = deriveAccountIdentity(new Uint8Array(32).fill(5));

let h: Harness;
let keys: ArchiveKeyRepository;
let messages: MessageRepository;
let openState: MessageOpenStateRepository;
/** What was handed to the store, per opened message. */
let handed: Array<{ owner: string; epoch: number; stored: boolean }>;
let afters: Array<() => void>;

beforeEach(async () => {
  for (const m of ["log", "info", "debug", "warn", "error"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  for (const m of ["info", "debug", "warn", "error"] as const) {
    jest.spyOn(logger, m).mockImplementation(() => undefined);
  }
  mockSenderKeyOpen.mockReset();
  // A read connection of its own, as on a device: the archive reader looks its key
  // up beside the sync's open transaction, never through it.
  h = await makeHarness({ db: await makeLanedTestDb({ separateReadConnection: true }) });
  keys = new ArchiveKeyRepository(h.db as never);
  messages = new MessageRepository(h.db as never);
  openState = new MessageOpenStateRepository(h.db as never);
  handed = [];
  afters = [];
  conversation(h, GROUP, "GROUP", "bob", { isPublic: true, cryptoModel: "archive" });
  for (const id of [SELF, ...authors.map(a => a.userId)]) member(h, GROUP, id);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await h.db.close();
});

/** The port as the composition root builds it, the after-commit work kept for the spec to run. */
const storeMessageCardKey = async (
  senderUserId: string,
  key: { epoch: number; key: Uint8Array },
  tx: Tx,
): Promise<void> => {
  const outcome = await h.dist.receiveMessageCardKey(senderUserId, key, tx);
  handed.push({ owner: senderUserId, epoch: key.epoch, stored: outcome.stored });
  if (outcome.stored) afters.push(outcome.after);
};

/** Make this device hold the group's archive key. */
async function holdArchiveKey(): Promise<void> {
  await h.db.runInTransaction(tx =>
    keys.save(
      {
        conversation_id: GROUP,
        key_id: KEY_ID,
        sealed_key: toBase64(RAW_KEY),
        created_at: "2026-11-01T09:00:00.000Z",
        group_state_hash: toBase64(ERA),
      },
      tx as never,
    ),
  );
}

const direct = {
  sealForSelf: async (text: string) => `anc3:${text}`,
  sealAttachmentKey: async (hex: string) => `anc3:${hex}`,
};

/**
 * The adapter of one account over the harness's database: its `encrypt` seals as
 * that account, its opens verify against the pinned account keys of the authors.
 */
function adapterOf(
  who: { userId: string; identity: ReturnType<typeof deriveAccountIdentity> },
  ownCardKey: (() => Promise<{ epoch: number; key: Uint8Array } | null>) | undefined,
): GroupMessageCryptoAdapter {
  const pinned = new Map<string, Uint8Array>([
    [SELF, selfIdentity.publicKey],
    ...authors.map(a => [a.userId, a.identity.publicKey] as [string, Uint8Array]),
  ]);
  const config = {
    selfUserId: who.userId,
    selfDeviceId: `${who.userId}-phone`,
    ownRoster: { find: async () => null },
    cryptoModelFor: async () => "archive",
    archiveKeys: keys,
    rooms: { getParentGroupId: async () => null },
    archiveMessagesExist: async () => true,
    relationOf: async () => "account",
    accountSigningSecretKey: async () => who.identity.secretKey.slice(),
    openKeyBytes: (sealed: string) => fromBase64(sealed),
    sealKeyBytes: (k: Uint8Array) => toBase64(k),
    freshBytes: (n: number) => nacl.randomBytes(n),
    signerPublicKey: async (userId: string) => pinned.get(userId) ?? null,
    senderTrust: { after: () => undefined, request: () => undefined },
    senderKeys: {},
    direct,
    messages,
    openState,
    attachments: { upsertFromSync: async () => undefined },
    addressedDevices: { record: async () => undefined },
    db: h.db,
    ...(ownCardKey ? { ownCardKey } : {}),
    onMessageCardKey: storeMessageCardKey,
  };
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const members = [SELF, ...authors.map(a => a.userId)].map(userId => ({
    userId,
    accountPublicKey: pinned.get(userId)!,
  }));
  (crypto as unknown as Record<string, unknown>).chainFor = async () => ({
    kind: "verified",
    head: ERA,
    hashes: [ERA],
    membersAt: [members],
    members,
  });
  (crypto as unknown as Record<string, unknown>).retryAfterSenderRefresh = () => undefined;
  return crypto;
}

/** `who` writes message `n` (or edits it) into the group, carrying its card key of `epoch`. */
async function sealAs(
  who: Author,
  n: number,
  epoch: number | null,
  purpose: "message" | "edit" = "message",
): Promise<string> {
  const crypto = adapterOf(
    who,
    epoch === null ? async () => null : async () => ({ epoch, key: cardKeyOf(who, epoch) }),
  );
  const sent = await crypto.encrypt({
    conversationId: GROUP,
    messageId: `m-${n}`,
    versionId: versionOf(n),
    purpose,
    text: `words of m-${n}`,
    sentAtMs: SENT_MS + n * 1000,
    nowIso: SENT_AT,
    nowMs: SENT_MS,
  });
  return sent.payload;
}

const sentAtOf = (n: number) => new Date(SENT_MS + n * 1000).toISOString();
const bytes = (b: Uint8Array | undefined | null) => (b ? Array.from(b) : null);
const heldCard = (owner: string) => h.keys.getInboundFresh(owner, PROFILE_TIER_CARD);
const heldFull = (owner: string) => h.keys.getInboundFresh(owner, PROFILE_TIER_FULL);
const reader = () => adapterOf({ userId: SELF, identity: selfIdentity }, undefined);

const openAs = (
  crypto: GroupMessageCryptoAdapter,
  payload: string,
  n: number,
  filedUnder: string,
  edited = false,
) =>
  crypto.open({
    payload,
    conversationId: GROUP,
    senderUserId: filedUnder,
    messageId: `m-${n}`,
    versionId: versionOf(n),
    sentAt: sentAtOf(n),
    editedAt: edited ? sentAtOf(n) : null,
    nowIso: SENT_AT,
    nowMs: SENT_MS,
    tx: {} as Tx,
  });

describe("sending into a public group", () => {
  beforeEach(holdArchiveKey);

  /** This account seals with the real `ownCardKey`, as the composition root wires it. */
  const self = () => adapterOf({ userId: SELF, identity: selfIdentity }, () => h.dist.ownCardKey());
  const sendSelf = (crypto: GroupMessageCryptoAdapter, purpose: "message" | "edit" = "message") =>
    crypto.encrypt({
      conversationId: GROUP,
      messageId: "m-1",
      versionId: versionOf(1),
      purpose,
      text: "hello",
      sentAtMs: SENT_MS + 1000,
      nowIso: SENT_AT,
      nowMs: SENT_MS,
    });

  it("the archive message carries the sender's CARD key of its current epoch: not the full key, not the root", async () => {
    const root = await h.giveRoot(4);
    const crypto = self();
    const sent = await sendSelf(crypto);
    expect(sent.encryptionVersion).toBe(ARCHIVE_ENCRYPTION_VERSION);
    // Opened with the real archive key and the real signature check.
    const opened = await openAs(crypto, sent.payload, 1, SELF);
    if (!opened.ok) throw new Error(`the message did not open: ${opened.reason}`);
    expect(opened.text).toBe("hello");
    // MUTATION: left out of the body `encrypt` seals — nothing is carried.
    expect(opened.profileKey?.epoch).toBe(4);
    expect(bytes(opened.profileKey?.key)).toEqual(
      bytes(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 4)),
    );
    expect(bytes(opened.profileKey?.key)).not.toEqual(
      bytes(deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 4)),
    );
    expect(bytes(opened.profileKey?.key)).not.toEqual(bytes(root));
    // The key travels inside the ciphertext, nowhere beside it.
    expect(sent.payload).not.toContain(toBase64(opened.profileKey!.key));
    expect(sent.payload).not.toContain("profile_key");
  });

  it("an edit carries it too", async () => {
    const root = await h.giveRoot(6);
    const crypto = self();
    const sent = await sendSelf(crypto, "edit");
    const opened = await openAs(crypto, sent.payload, 1, SELF, true);
    if (!opened.ok) throw new Error(`the edit did not open: ${opened.reason}`);
    expect(opened.profileKey?.epoch).toBe(6);
    expect(bytes(opened.profileKey?.key)).toEqual(
      bytes(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 6)),
    );
  });

  it("a device that holds no profile root sends the message without one", async () => {
    const crypto = self();
    const opened = await openAs(crypto, (await sendSelf(crypto)).payload, 1, SELF);
    if (!opened.ok) throw new Error(`the message did not open: ${opened.reason}`);
    expect(opened.text).toBe("hello");
    expect("profileKey" in opened).toBe(false);
  });

  it("under Ghost Trail the message still carries it, and nothing on the way asks the flag", async () => {
    const root = await h.giveRoot(2);
    h.incognito.value = true;
    const crypto = self();
    const opened = await openAs(crypto, (await sendSelf(crypto)).payload, 1, SELF);
    if (!opened.ok) throw new Error(`the message did not open: ${opened.reason}`);
    // MUTATION: withheld while Ghost Trail is on — the message opens with no key.
    expect(bytes(opened.profileKey?.key)).toEqual(
      bytes(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 2)),
    );
    expect(h.incognitoReads).toEqual([]);
  });
});

// ── the sync's open: the live apply, a history page, the backfill ───────────

/** A message event as the server hands it, for the one function every sync path opens through. */
const eventOf = (n: number, filedUnder: string, payload: string, edited = false) => ({
  message_id: `m-${n}`,
  conversation_id: GROUP,
  sender_id: filedUnder,
  encrypted_content: payload,
  encryption_version: ARCHIVE_ENCRYPTION_VERSION,
  content_type: "TEXT",
  sent_at: sentAtOf(n),
  edited_at: edited ? sentAtOf(n) : null,
  version_id: versionOf(n),
});

async function syncOpen(
  n: number,
  filedUnder: string,
  payload: string,
  over: { fail?: boolean; edited?: boolean } = {},
) {
  const deps = {
    messageRepo: messages,
    messageOpenStateRepo: openState,
    directCrypto: direct,
    groupCrypto: reader(),
    enqueueSenderKeyPull: () => undefined,
    onMessageCardKey: storeMessageCardKey,
  };
  return h.db.runInTransaction(async tx => {
    const out = await openIncomingDirect(
      deps as never,
      eventOf(n, filedUnder, payload, over.edited),
      tx,
      n,
    );
    if (over.fail) throw new Error("the row's write failed");
    return out;
  });
}

describe("opening a public group's message from the sync", () => {
  beforeEach(async () => {
    await h.giveRoot(1);
    await holdArchiveKey();
  });

  it("stores the key as the CARD key of the account whose signature it verified", async () => {
    const out = await syncOpen(1, "bob", await sealAs(bob, 1, 3));
    expect(out.content).toBe("anc3:words of m-1");
    const held = await heldCard("bob");
    // MUTATION: not handed over on the open — nothing is held.
    expect(held?.epoch).toBe(3);
    expect(bytes(held?.key)).toEqual(bytes(cardKeyOf(bob, 3)));
    expect(await heldFull("bob")).toBeNull();
    expect(handed).toEqual([{ owner: "bob", epoch: 3, stored: true }]);
    for (const after of afters) after();
    expect(h.profileReads).toEqual([{ ids: ["bob"], reason: "grant-stored" }]);
  });

  it("an edit that opens hands over its key as the message does", async () => {
    await syncOpen(1, "bob", await sealAs(bob, 1, 3, "edit"), { edited: true });
    expect((await heldCard("bob"))?.epoch).toBe(3);
  });

  it("the key is in the message's transaction: a write that fails keeps neither", async () => {
    await expect(syncOpen(1, "bob", await sealAs(bob, 1, 3), { fail: true })).rejects.toThrow(
      "the row's write failed",
    );
    expect(await heldCard("bob")).toBeNull();
  });

  it("a message the server files under another member is refused, and its key stored for nobody", async () => {
    // Bob's real message — Bob's signature, Bob's key inside — filed under Cat.
    const out = await syncOpen(1, "cat", await sealAs(bob, 1, 3));
    expect(out.content.startsWith("anc3:")).toBe(false);
    // MUTATION: the owner taken from the row — Cat is drawn with Bob's card.
    expect(await heldCard("cat")).toBeNull();
    expect(await heldCard("bob")).toBeNull();
    expect(handed).toEqual([]);
  });

  it("the owner is the account the open proved, never the one the server's row names", async () => {
    // A reader that does NOT hold the two equal (the real one does: the case above):
    // what it proved is Bob, what the row says is Cat.
    const proved = {
      open: async () => ({
        ok: true as const,
        text: "words of m-1",
        profileKey: { epoch: 3, key: cardKeyOf(bob, 3) },
        senderUserId: "bob",
        senderDeviceId: "bob-phone",
        commit: async () => undefined,
      }),
    };
    await h.db.runInTransaction(tx =>
      openIncomingDirect(
        {
          messageRepo: messages,
          messageOpenStateRepo: openState,
          directCrypto: direct,
          groupCrypto: proved,
          onMessageCardKey: storeMessageCardKey,
        } as never,
        eventOf(1, "cat", JSON.stringify({ type: "archive", v: 7, id: "m-1" })),
        tx,
        1,
      ),
    );
    // MUTATION: `data.sender_id` as the owner — the key is stored for Cat.
    expect(await heldCard("cat")).toBeNull();
    expect((await heldCard("bob"))?.epoch).toBe(3);
  });

  it("a key a member seals under its own signature can only ever be its own", async () => {
    // Bob puts CAT's key material in his own message: it is stored as BOB's card
    // key, where it opens nothing, and Cat's row is untouched.
    const crypto = adapterOf(bob, async () => ({ epoch: 8, key: cardKeyOf(cat, 8) }));
    const sent = await crypto.encrypt({
      conversationId: GROUP,
      messageId: "m-1",
      versionId: versionOf(1),
      purpose: "message",
      text: "words of m-1",
      sentAtMs: SENT_MS + 1000,
      nowIso: SENT_AT,
      nowMs: SENT_MS,
    });
    await syncOpen(1, "bob", sent.payload);
    expect(await heldCard("cat")).toBeNull();
    expect((await heldCard("bob"))?.epoch).toBe(8);
  });

  it("a held FULL key of that sender is untouched, and a higher card epoch held is not lowered", async () => {
    await h.db.runInTransaction(async tx => {
      await h.keys.storeInbound(
        { ownerUserId: "bob", tier: PROFILE_TIER_FULL, epoch: 2, key: fullKeyOf(bob, 2) },
        "t",
        tx,
      );
    });
    await syncOpen(2, "bob", await sealAs(bob, 2, 5));
    // The history, read backwards: the older message after the newer one.
    await syncOpen(1, "bob", await sealAs(bob, 1, 3));
    const full = await heldFull("bob");
    expect(full?.epoch).toBe(2);
    expect(bytes(full?.key)).toEqual(bytes(fullKeyOf(bob, 2)));
    const card = await heldCard("bob");
    // MUTATION: the newest OPENED wins — reading back through the history puts
    // an author's retired key over its current one.
    expect(card?.epoch).toBe(5);
    expect(bytes(card?.key)).toEqual(bytes(cardKeyOf(bob, 5)));
    expect(handed.map(x => x.stored)).toEqual([true, false]);
  });

  it("this account's own message opened here stores nothing", async () => {
    const mine = adapterOf({ userId: SELF, identity: selfIdentity }, async () => ({
      epoch: 1,
      key: new Uint8Array(32).fill(3),
    }));
    const sent = await mine.encrypt({
      conversationId: GROUP,
      messageId: "m-1",
      versionId: versionOf(1),
      purpose: "message",
      text: "words of m-1",
      sentAtMs: SENT_MS + 1000,
      nowIso: SENT_AT,
      nowMs: SENT_MS,
    });
    await syncOpen(1, SELF, sent.payload);
    expect(await heldCard(SELF)).toBeNull();
    expect(handed).toEqual([{ owner: SELF, epoch: 1, stored: false }]);
  });

  it.each([
    ["oldest first", [0, 1, 2, 3, 4, 5]],
    ["newest first", [5, 4, 3, 2, 1, 0]],
    ["interleaved", [2, 5, 0, 4, 1, 3]],
  ])("a history of three authors opened %s leaves all three keys held", async (_o, order) => {
    const history = [
      { who: bob, epoch: 1 },
      { who: cat, epoch: 4 },
      { who: dan, epoch: 2 },
      { who: bob, epoch: 2 },
      { who: cat, epoch: 6 },
      { who: dan, epoch: 3 },
    ];
    for (const at of order) {
      const m = history[at];
      await syncOpen(at + 1, m.who.userId, await sealAs(m.who, at + 1, m.epoch));
    }
    for (const [who, epoch] of [
      [bob, 2],
      [cat, 6],
      [dan, 3],
    ] as const) {
      const held = await heldCard(who.userId);
      expect(held?.epoch).toBe(epoch);
      expect(bytes(held?.key)).toEqual(bytes(cardKeyOf(who, epoch)));
    }
  });

  it("a failure inside the key's store does not cost the message", async () => {
    jest.spyOn(h.keys, "storeInbound").mockRejectedValue(new Error("the key store is broken"));
    const out = await syncOpen(1, "bob", await sealAs(bob, 1, 3));
    // MUTATION: rethrown — a history page stops at the first message whose key
    // could not be stored.
    expect(out.content).toBe("anc3:words of m-1");
    expect(await heldCard("bob")).toBeNull();
  });

  it("the backfill and a history page open through this same function, with the infra's port", () => {
    const src = (p: string) =>
      readFileSync(join(__dirname, "..", "..", "src", ...p.split("/")), "utf8").replace(
        /\s+/g,
        " ",
      );
    expect(src("infrastructure/sync/backfillSnapshot.ts")).toContain(
      "const opened = await openIncomingDirect( infra,",
    );
    // The port is the infra's own, so a writer that holds only the infra has it.
    expect(src("infrastructure/CompositionRoot.ts")).toContain(
      "enqueueSenderKeyPull: (conversationId: string) => senderKeyPullQueue.enqueue(conversationId), onMessageCardKey: (senderUserId, key, tx) => storeMessageCardKey(senderUserId, key, tx),",
    );
    expect(src("infrastructure/sync/applyHandlers/messages.ts")).toContain(
      '| "onMessageCardKey" >;',
    );
  });
});

// ── the reopens ────────────────────────────────────────────────────────────

function storeWaiting(n: number, filedUnder: string, payload: string, version: number): void {
  h.db.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         encryption_version, sent_at, version_id, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(`m-${n}`, GROUP, filedUnder, payload, version, sentAtOf(n), versionOf(n), n);
}
const contentOf = (n: number) =>
  (
    h.db.raw
      .prepare(`SELECT encrypted_content FROM messages WHERE message_id = ?`)
      .get(`m-${n}`) as { encrypted_content: string }
  ).encrypted_content;

async function reopenArchive(crypto = reader()): Promise<number> {
  const internals = crypto as unknown as {
    config: () => Promise<unknown>;
    reopenWaitingArchive: (id: string, c: unknown, now: string) => Promise<number>;
  };
  return internals.reopenWaitingArchive.call(
    crypto,
    GROUP,
    await internals.config.call(crypto),
    SENT_AT,
  );
}

describe("reopening a public group's rows once the archive key is held", () => {
  beforeEach(async () => {
    await h.giveRoot(1);
  });

  it("rows that waited for the key open with their authors' keys stored, in any order of authors", async () => {
    // Sealed while the authors held the key; stored here before this device did.
    await holdArchiveKey();
    const rows: Array<[number, Author, number]> = [
      [1, cat, 6],
      [2, bob, 2],
      [3, dan, 3],
      [4, bob, 1],
      [5, cat, 4],
    ];
    for (const [n, who, epoch] of rows) {
      storeWaiting(n, who.userId, await sealAs(who, n, epoch), ARCHIVE_ENCRYPTION_VERSION);
    }
    expect(await reopenArchive()).toBe(5);
    for (const [n] of rows) expect(contentOf(n)).toBe(`anc3:words of m-${n}`);
    // MUTATION: the key not carried from the open to the write — a newcomer's first
    // read opens every message with no name on it.
    expect((await heldCard("bob"))?.epoch).toBe(2);
    expect((await heldCard("cat"))?.epoch).toBe(6);
    expect((await heldCard("dan"))?.epoch).toBe(3);
    expect(bytes((await heldCard("cat"))?.key)).toEqual(bytes(cardKeyOf(cat, 6)));
    for (const after of afters) after();
    expect(h.profileReads.map(r => r.ids[0]).sort()).toEqual(["bob", "cat", "dan"]);
  });

  it("a row that moved to another version before its write hands over nothing", async () => {
    await holdArchiveKey();
    storeWaiting(1, "bob", await sealAs(bob, 1, 3), ARCHIVE_ENCRYPTION_VERSION);
    const crypto = reader();
    // An edit lands on the row between the open and the write turn.
    const config = (await (
      crypto as unknown as { config: () => Promise<{ db: Harness["db"] }> }
    ).config.call(crypto)) as { db: Harness["db"] };
    const run = config.db.runInTransaction;
    (config as { db: unknown }).db = {
      ...config.db,
      runInTransaction: (async (fn: Parameters<Harness["db"]["runInTransaction"]>[0]) => {
        h.db.raw
          .prepare(`UPDATE messages SET version_id = ?, encrypted_content = ? WHERE message_id = ?`)
          .run("e".repeat(32), "the edit's own bytes", "m-1");
        return run(fn);
      }) as Harness["db"]["runInTransaction"],
    };
    expect(await reopenArchive(crypto)).toBe(0);
    expect(contentOf(1)).toBe("the edit's own bytes");
    // MUTATION: handed over whether or not the row was written.
    expect(handed).toEqual([]);
    expect(await heldCard("bob")).toBeNull();
  });

  it("a row filed under another member than its signer stays shut and stores no key", async () => {
    await holdArchiveKey();
    storeWaiting(1, "cat", await sealAs(bob, 1, 3), ARCHIVE_ENCRYPTION_VERSION);
    expect(await reopenArchive()).toBe(0);
    expect(await heldCard("cat")).toBeNull();
    expect(await heldCard("bob")).toBeNull();
  });
});

describe("reopening a sender-key row once its key is held", () => {
  it("hands over the key the body carried, as the account the chain's signature proved", async () => {
    await h.giveRoot(1);
    const body = encodeBoundBody(
      {
        suite: CURRENT_SUITE.id,
        senderUserId: "bob",
        conversationId: GROUP,
        messageId: "m-1",
        versionId: versionOf(1),
        purpose: "message",
        sentAtMs: SENT_MS + 1000,
        addressed: [],
        rosterVersions: [],
      },
      { text: "words of m-1", profileKey: { epoch: 4, key: cardKeyOf(bob, 4) } },
      requireKnownSuite,
    );
    let committed = 0;
    mockSenderKeyOpen.mockResolvedValue({
      ok: true,
      plaintext: body,
      senderUserId: "bob",
      senderDeviceId: "bob-phone",
      suite: CURRENT_SUITE.id,
      commit: async () => {
        committed += 1;
      },
    });
    storeWaiting(
      1,
      "bob",
      JSON.stringify({ type: "group", v: 6, id: "m-1" }),
      GROUP_V2_ENCRYPTION_VERSION,
    );
    const crypto = reader();
    const internals = crypto as unknown as {
      config: () => Promise<unknown>;
      reopenWaiting: (id: string, c: unknown, now: string) => Promise<number>;
    };
    expect(
      await internals.reopenWaiting.call(
        crypto,
        GROUP,
        await internals.config.call(crypto),
        SENT_AT,
      ),
    ).toBe(1);
    expect(contentOf(1)).toBe("anc3:words of m-1");
    expect(committed).toBe(1);
    const held = await heldCard("bob");
    // MUTATION: not handed over by this reopen — the row opens with no name on it.
    expect(held?.epoch).toBe(4);
    expect(bytes(held?.key)).toEqual(bytes(cardKeyOf(bob, 4)));
    expect(await heldFull("bob")).toBeNull();
  });
});
