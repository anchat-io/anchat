/**
 * A public group's message written by a member who has since left, or was banned, opens on a
 * device set up after that from the server's snapshot (a device linked later, a reinstall, a
 * restore, a newcomer).
 *
 * Such a device holds the message but no participant row of its author: the snapshot serves
 * only the members still in, and the events that once added the author are pruned. Opening the
 * message needs the author's account key, read with their roster. The roster read asks the
 * decider where to read it, and the decider answered `none`: nothing was asked, the account
 * waited for a relation that never came, and the message stayed a loading skeleton for good.
 * The message itself is the relation for that read (`planeOf.ts`, the author term).
 *
 * Here the real decider over a real laned database, the real road it chooses
 * (`rosterRefreshByRelation`), the real refresher, and the real adapter's apply and reopen.
 * Only the archive reader's crypto is stood in for (its own specs hold it), and the roster read
 * on the account plane, which pins the author's key.
 */
jest.mock("@/core/use-cases/archive/receiveArchiveMessage", () => ({
  receiveArchiveMessage: jest.fn(),
}));

import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { ARCHIVE_ENCRYPTION_VERSION } from "@/data/crypto/v2/archiveEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { bindPlaneOf, committedReadRelationOf } from "@/infrastructure/delivery/planeOf";
import { rosterRefreshByRelation } from "@/infrastructure/delivery/keysByRelation";
import { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import type { Tx } from "@/infrastructure/db";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";

const mockArchive = receiveArchiveMessage as jest.Mock;

const ME = "me";
const FORMER = "former";
const GROUP = "pub-1";
const VERSION = "0".repeat(32);
const KEY = new Uint8Array(32).fill(1);
const KEY_ID = toBase64(archiveKeyId(KEY));
const SENT_AT = "2026-11-20T10:00:00.000Z";
const SENT_MS = Date.parse(SENT_AT);

const payloadOf = (id: string, sender: string) =>
  JSON.stringify({ type: "archive", v: 7, id, sender, key: KEY_ID });

const bodyFor = (id: string, sender: string) =>
  encodeBoundBody(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: sender,
      conversationId: GROUP,
      messageId: id,
      versionId: VERSION,
      purpose: "message",
      sentAtMs: SENT_MS,
      addressed: [],
      rosterVersions: [],
    },
    { text: `words of ${id}` },
    requireKnownSuite,
  );

let db: LanedTestDb;
let unbind: () => void;
let refresher: SenderTrustRefresher | null = null;
/** The accounts whose key this device has pinned: a roster read on the account plane pins it. */
let pinned: Set<string>;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  db = await makeLanedTestDb({ separateReadConnection: true });
  unbind = bindPlaneOf({ selfUserId: ME, db: db.db, closing: () => false });
  pinned = new Set();
  // The public group as the snapshot gave it: this account is in, the author is not listed.
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
    )
    .run(GROUP);
  db.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't')`,
    )
    .run(`${GROUP}:${ME}`, GROUP, ME);
  // The reader's own steps, as `receiveArchiveMessage` takes them: the key, then the signer.
  mockArchive.mockReset();
  mockArchive.mockImplementation(
    async (
      input: { payload: string; conversationId: string },
      deps: { signerPublicKey: (u: string) => Promise<Uint8Array | null> },
    ) => {
      const p = JSON.parse(input.payload) as { id: string; sender: string };
      if (!(await deps.signerPublicKey(p.sender))) {
        return {
          ok: false,
          reason: "unknown-signer",
          senderUserId: p.sender,
          senderDeviceId: `ios-${p.sender}`,
        };
      }
      return {
        ok: true,
        plaintext: bodyFor(p.id, p.sender),
        senderUserId: p.sender,
        senderDeviceId: `ios-${p.sender}`,
        suite: CURRENT_SUITE.id,
      };
    },
  );
});

afterEach(async () => {
  await refresher?.stop();
  refresher = null;
  unbind();
  await db.close();
});

const INSERT_ROW = `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
     encryption_version, sent_at, version_id, server_seq)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1)`;
const rowArgs = (id: string, sender: string) => [
  id,
  GROUP,
  sender,
  payloadOf(id, sender),
  ARCHIVE_ENCRYPTION_VERSION,
  SENT_AT,
  VERSION,
];

/** A message of `sender`'s, stored and waiting, as the snapshot's history page leaves it. */
const stored = (id: string, sender = FORMER) =>
  db.raw.prepare(INSERT_ROW).run(...rowArgs(id, sender));

const isOpen = (id: string) =>
  (
    db.raw.prepare(`SELECT encrypted_content FROM messages WHERE message_id = ?`).get(id) as {
      encrypted_content: string;
    }
  ).encrypted_content.startsWith("anc3:");

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (done()) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/**
 * The adapter, the refresher it asks, and the road the refresher reads a roster on — wired as
 * the composition root wires them. `asked` is every roster read, by road.
 */
function wire(opts: { now?: () => number } = {}) {
  const asked: string[] = [];
  const roads = rosterRefreshByRelation({
    selfUserId: ME,
    readRelationOf: committedReadRelationOf,
    account: async userId => {
      asked.push(`account:${userId}`);
      pinned.add(userId);
      return { anchor: "pinned", roster: "accepted", rosterVersion: 1 } as never;
    },
    door: async userId => {
      asked.push(`door:${userId}`);
      throw new Error("no door in this spec");
    },
  });
  const trust = new SenderTrustRefresher({
    refresh: async userId => {
      await roads(userId);
      return { readRoster: true };
    },
    reopen: async () => undefined,
    now: opts.now,
  });
  refresher = trust;
  const messages = new MessageRepository(db as never);
  const config = {
    ownDeviceRegistration: async () => "registered",
    cryptoModelFor: async () => "archive",
    selfUserId: ME,
    selfDeviceId: "ios-me",
    db: { runInTransaction: db.runInTransaction },
    openKeyBytes: () => KEY,
    senderTrust: trust,
    archiveKeys: {
      find: async (_c: string, keyId: string) =>
        keyId === KEY_ID ? { key_id: keyId, sealed_key: "sealed", group_state_hash: null } : null,
    },
    signerPublicKey: async (userId: string) => (pinned.has(userId) ? new Uint8Array(32) : null),
    messages,
    openState: new MessageOpenStateRepository(db as never),
    attachments: { upsertFromSync: async () => undefined },
    addressedDevices: { record: async () => undefined },
    direct: {
      sealForSelf: async (text: string) => `anc3:${text}`,
      sealAttachmentKey: async (hex: string) => `anc3:${hex}`,
    },
  };
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const internals = crypto as unknown as {
    reopenWaitingArchive: (id: string, c: unknown, now: string) => Promise<number>;
  };
  /** The reopen pass of the group's waiting rows (a chat opened, a reconcile). */
  const reopenPass = () =>
    internals.reopenWaitingArchive.call(crypto, GROUP, config, new Date().toISOString());
  // A judged sender's follow-up is this conversation's reconcile, which for an archive group is
  // its reopen pass (the key is held here; the rest of a reconcile has its own specs).
  jest.spyOn(crypto, "reconcile").mockImplementation(async () => reopenPass());
  return { crypto, trust, asked, reopenPass };
}

describe("a former member's message on a device set up from the snapshot", () => {
  it("the reopen pass asks for their roster on the account plane, and the message opens", async () => {
    stored("m-1");
    const w = wire();
    // The signer is not pinned: shut, and their roster asked for.
    expect(await w.reopenPass()).toBe(0);
    // MUTATION: the author term left out of the decider — the refresh answers `no-relation`,
    //   nothing is asked, and the row stays shut for good.
    await until("the row opens", () => isOpen("m-1"));
    expect(w.asked).toEqual([`account:${FORMER}`]);
    expect(w.trust.awaitingRelationCount).toBe(0);
  });

  it("the live apply asks after the row it stored is committed", async () => {
    const w = wire();
    await db.runInTransaction(async (tx: Tx) => {
      await tx.execute(INSERT_ROW, rowArgs("m-2", FORMER) as never);
      const result = await w.crypto.open({
        payload: payloadOf("m-2", FORMER),
        conversationId: GROUP,
        senderUserId: FORMER,
        messageId: "m-2",
        versionId: VERSION,
        sentAt: SENT_AT,
        editedAt: null,
        nowIso: SENT_AT,
        nowMs: SENT_MS,
        tx,
      });
      expect(result).toMatchObject({ ok: false, reason: "unknown-signer" });
      // The refresh the open asked for runs while this transaction is still open: its relation
      // is read in its turn on the write connection, after this commit, and finds the row.
      await new Promise(r => setTimeout(r, 30));
    });
    await until("the row opens", () => isOpen("m-2"));
    expect(w.asked).toEqual([`account:${FORMER}`]);
  });

  it("an author whose roster was asked for before their message was here is asked again at the next reopen pass", async () => {
    let now = 1_000_000;
    const w = wire({ now: () => now });
    // Asked with nothing of theirs held: no relation, nothing asked of anyone.
    w.trust.request(FORMER);
    await until("the refresh answered", () => w.trust.awaitingRelationCount === 1);
    expect(w.asked).toEqual([]);
    // Their message lands; the next reopen pass (a chat opened, an app start) asks again.
    stored("m-3");
    now += 31_000;
    expect(await w.reopenPass()).toBe(0);
    await until("the row opens", () => isOpen("m-3"));
    expect(w.asked).toEqual([`account:${FORMER}`]);
  });

  it("an author held only in a private group is still asked nothing", async () => {
    db.raw.prepare(`UPDATE conversations SET crypto_model = 'sender-keys'`).run();
    stored("m-4");
    const w = wire();
    w.trust.request(FORMER);
    await until("the refresh answered", () => w.trust.awaitingRelationCount === 1);
    // MUTATION: `crypto_model = 'archive'` dropped — the private group's author is named to
    //   the server in a roster read.
    expect(w.asked).toEqual([]);
  });
});
