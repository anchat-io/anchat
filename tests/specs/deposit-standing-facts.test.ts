/**
 * Inside ONE deposit's transaction each standing fact of its subject — the conversation closed
 * (erased from this device) or not, the sender purged or not — is read once and handed down to
 * every check of the open and the write; and never carried into the next deposit's transaction,
 * where a wipe or a purge committed in between must be seen. On real SQLite, real sessions and
 * the real DM message applier and writer.
 */
import * as SecureStore from "expo-secure-store";

import { encryptDirectMessage } from "@/core/use-cases/messages/encryptDirectMessage";
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { getWrapKey, withWrapKeyHeld } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { decodeDmEvent, encodeDmMessage } from "@/data/crypto/v2/dmEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { armConversationWipe } from "@/data/repositories/conversationWipes";
import { tombstoneUser } from "@/data/repositories/purgedUsers";
import { DepositStanding } from "@/data/repositories/depositStanding";
import { makeDepositOpener } from "@/infrastructure/delivery/deliveryPorts";
import { encodeDmReceipt, withSenderExtensions } from "@/data/crypto/v2/dmEvent";
import { mintSenderCert } from "@/data/crypto/v2/senderCert";
import { makeSendingDeviceJudge } from "@/infrastructure/crypto/initiatorAuthenticator";
import { wireOf } from "../helpers/rosterChain";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { logger } from "@/infrastructure/logger";
import type { ReadVia, Tx } from "@/infrastructure/db";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import {
  ALICE,
  ALICE_DEVICE,
  BOB,
  freshKeys,
  judge,
  judgeDevice,
  party,
  prekeyStore,
  type Party,
} from "../helpers/v2Party";

jest.setTimeout(60_000);

const NOW_MS = Date.parse("2026-09-20T12:00:00.000Z");
const SERVER_TIME = { nowMs: () => NOW_MS };
const MAILBOX = "0123456789abcdef0123456789abcdef";
const DM = "33333333-3333-4333-8333-333333333333";
const DEPOSITED_MIN = Math.floor(NOW_MS / 60_000);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const delivery = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const keys = freshKeys();
const utf8 = (t: string) => new TextEncoder().encode(t);

/** The two standing facts, by the statements that ask them. */
const CLOSED_SQL = /FROM conversation_wipes w/;
const PURGED_SQL = /FROM purged_users WHERE user_id = \?/;

let alice: Party;
let bob: Party;
let aliceDb: LocalDbFixture;
let bobDb: LocalDbFixture;
let aliceStore: RatchetSessionStore;
let bobStore: RatchetSessionStore;
let bobWrap: Uint8Array;
let bobPrekeys: ReturnType<typeof prekeyStore>;
/** Every statement of each of Bob's transactions, in order. */
let txs: string[][];
/** Run before Bob's next transaction begins, once (a wipe or a purge committing between two). */
let beforeNextTx: Array<() => Promise<void>>;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(async () => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  __resetSendHighwaterCache();
  alice = party(ALICE, ALICE_DEVICE, 0x10);
  bob = party(BOB, "android-bob", 0x40);
  aliceDb = await makeLocalDb();
  bobDb = await makeLocalDb();
  bobWrap = await getWrapKey("bob-root");
  bobPrekeys = prekeyStore(bob, bobWrap, "msg");
  aliceStore = new RatchetSessionStore(
    new RatchetSessionRepository(aliceDb.db as never),
    "alice-root",
    new SuiteFloorRepository(aliceDb.db as never),
  );
  bobStore = new RatchetSessionStore(
    new RatchetSessionRepository(bobDb.db as never),
    "bob-root",
    new SuiteFloorRepository(bobDb.db as never),
  );
  // Bob holds the DM with Alice.
  bobDb.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(DM, BOB);
  for (const user of [BOB, ALICE]) {
    bobDb.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`p-${user}`, DM, user);
  }
  txs = [];
  beforeNextTx = [];
  const run = bobDb.db.runInTransaction.bind(bobDb.db);
  jest.spyOn(bobDb.db, "runInTransaction").mockImplementation((async (
    fn: (tx: Tx) => Promise<unknown>,
    opts?: never,
  ) => {
    const before = beforeNextTx.shift();
    if (before) await before();
    return run((tx: Tx) => {
      const said: string[] = [];
      txs.push(said);
      const counted: Tx = {
        get: (sql, args) => (said.push(sql), tx.get(sql, args)),
        getAll: (sql, args) => (said.push(sql), tx.getAll(sql, args)),
        execute: (sql, args) => (said.push(sql), tx.execute(sql, args)),
        emit: (topic, payload) => tx.emit(topic, payload),
      };
      return fn(counted);
    }, opts);
  }) as never);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  resetDeliveryRegistry();
  const own = {
    sealForSelf: async (text: string) => `self:${Buffer.from(text).toString("base64")}`,
    sealAttachmentKey: async (hex: string) => `sealed-${hex}`,
  };
  const infra = {
    messageRepo: new MessageRepository(bobDb.db as never),
    attachmentRepo: new AttachmentRepository(bobDb.db as never),
    directCrypto: own,
  };
  const appliers = dmContentAppliers({ infra: () => infra as never, selfUserId: () => BOB });
  for (const [type, applier] of appliers) registerDmEvent(type, applier);
});

afterEach(async () => {
  jest.restoreAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  resetDeliveryRegistry();
  await aliceDb.close();
  await bobDb.close();
});

/** Alice seals `n` envelopes to Bob, each committed as a send commits it. */
async function aliceSeals(n: number): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const run = async (sessionsVia: ReadVia) =>
      encryptDirectMessage(
        {
          plaintext: utf8(`m${i}`),
          targets: [
            {
              userId: bob.userId,
              deviceId: bob.deviceId,
              accountPublicKey: bob.account.publicKey,
              roster: bob.roster(),
            },
          ],
          nowIso: new Date(NOW_MS).toISOString(),
          nowMs: NOW_MS,
        },
        {
          prekeyBundle: rpcPrekeyBundle({
            invoke: jest.fn().mockResolvedValue(bob.bundle()),
          } as never),
          sessionsVia,
          selfDeviceId: alice.deviceId,
          selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
          selfCredential: async () => encodeCredential(alice.signedCredential),
          installSalt: deriveInstallSalt(await getWrapKey("alice-root")),
          freshRatchetKeys: keys.ratchet,
          freshRatchetKeysS2,
          freshEphemeralKeys: keys.ephemeral,
          freshOuterSealKeys: keys.outer,
          serverTime: SERVER_TIME,
          servedSignedPrekeyId: async () => ({ kind: "unknown", detail: "not asked" }),
          domain: "msg",
          sessions: aliceStore,
        },
      );
    let raise: () => Promise<void> = async () => {};
    const result = await aliceDb.db.runInTransaction(async (tx: Tx) => {
      const sealed = await run(tx);
      const adapter = new DirectMessageCryptoAdapter(
        async () => ({ sessions: aliceStore }) as never,
      );
      raise = await adapter.commitSessions(tx, sealed.sessions, new Date(NOW_MS).toISOString());
      return sealed;
    });
    await raise();
    const envelope = result.envelopes.get(bob.deviceId);
    if (!envelope) throw new Error(`not sealed: ${JSON.stringify(result.refused)}`);
    out.push(envelope);
  }
  return out;
}

/** The message.new Alice's deposit `seq` carries: a text of the DM at its author's position. */
const position = (seq: number) => NOW_MS * POSITION_PER_MS + seq;
const messageOf = (seq: number) =>
  decodeDmEvent(
    encodeDmMessage(
      {
        suite: CURRENT_SUITE.id,
        senderUserId: ALICE,
        conversationId: DM,
        messageId: `m-${seq}`,
        versionId: seq.toString(16).padStart(32, "0"),
        purpose: "message",
        sentAtMs: Math.floor(position(seq) / POSITION_PER_MS),
        addressed: [],
        rosterVersions: [],
      },
      {
        text: `hello ${seq}`,
        position: position(seq),
        meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
      },
    ),
    1,
  );

const served = (seq: number, envelope: Uint8Array): ServedDeposit =>
  ({
    seq,
    blob: toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: delivery.x25519Pub,
          mlkemPub: delivery.mlkemPub,
          deliveryKeysHash: delivery.hash,
        },
        kind: DEPOSIT_KIND.HANDSHAKE,
        senderUserId: ALICE,
        senderDeviceId: ALICE_DEVICE,
        body: envelope,
        tell: DEPOSIT_TELL.NOTHING,
      }),
    ),
    deposited_min: DEPOSITED_MIN,
    door_kind: "contact",
  }) as ServedDeposit;

/** Bob's pipeline: the real open and its commit in each deposit's transaction, the real applier. */
function bobPipeline(how: { waitFirst?: boolean } = {}) {
  const waited = new Set<number>();
  const adapter = new DirectMessageCryptoAdapter(
    async () =>
      ({
        sessions: bobStore,
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
        prekeySecrets: {
          ...bobPrekeys,
          deleteOneTimePrekey: async (_deviceId: string, keyId: string) =>
            void bobPrekeys.consume(keyId),
        },
        selfDeviceId: bob.deviceId,
        wrapKey: bobWrap,
        installSalt: deriveInstallSalt(bobWrap),
      }) as never,
  );
  const server = new FakeMailboxServer(MAILBOX);
  const pipeline = new DepositPipeline({
    db: bobDb.db,
    holdWrapKey: work => withWrapKeyHeld("bob-root", work),
    // The production opener's shape (`makeDepositOpener`), the event its judge decodes.
    opener: {
      open: async (
        { mailboxSeq, depositedMin, deposit, held, standing },
        tx,
      ): Promise<OpenOutcome> => {
        // The first open of a deposit waits for its sender, when asked: the retry pass opens it.
        if (how.waitFirst && !waited.has(mailboxSeq)) {
          waited.add(mailboxSeq);
          return { kind: "wait", reason: "sender-unverified", senderUserId: ALICE };
        }
        const opened = await adapter.openEnvelopeRaw({
          envelope: deposit.body,
          senderUserId: deposit.senderUserId,
          nowMs: NOW_MS,
          tx,
          ...(held ? { held } : {}),
          ...(standing ? { standing } : {}),
        });
        if (!opened.ok) return { kind: "refused", reason: `open:${opened.reason}` };
        await opened.commit(tx);
        return {
          kind: "event",
          event: {
            type: "message.new",
            eventId: mailboxSeq.toString(16).padStart(32, "e"),
            conversationId: DM,
            position: position(mailboxSeq),
            body: messageOf(mailboxSeq),
            sender: { userId: ALICE, deviceId: ALICE_DEVICE },
            depositedMin,
            mailboxSeq,
            depositKind: deposit.kind,
          },
        };
      },
      reverify: async () => {
        throw new Error("nothing was kept opened");
      },
    },
    senderUnknown: () => {
      throw new Error("the sender's roster is held");
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => true,
      readReplyDoor: async () => ({ userId: ALICE, rosterCurrent: true }),
    },
    waiting: new DepositWaitingRepository(bobDb.db as never),
    seen: new DmEventsSeenRepository(bobDb.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: delivery, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
  });
  return { pipeline, server };
}

async function page(seqs: number[], envelopes: Uint8Array[]) {
  const { pipeline, server } = bobPipeline();
  const deposits = seqs.map((seq, i) => served(seq, envelopes[i]));
  server.deposits.push(...deposits);
  return pipeline.processPage(MAILBOX, deposits as never);
}

const messages = () =>
  (
    bobDb.raw.prepare(`SELECT message_id FROM messages ORDER BY message_id`).all() as Array<{
      message_id: string;
    }>
  ).map(r => r.message_id);

describe("one text deposit's transaction", () => {
  it("asks whether its conversation is closed once, and whether its sender is purged once", async () => {
    const envelopes = await aliceSeals(2);
    // The first deposit starts the session; the second is a text on a standing session.
    expect(await page([10], [envelopes[0]])).toBe(10);
    txs = [];
    expect(await page([11], [envelopes[1]])).toBe(11);
    expect(messages()).toEqual(["m-10", "m-11"]);
    const [deposit] = txs;
    // MUTATION (no standing handed down): closed 5 times, purged 4.
    expect(deposit.filter(sql => CLOSED_SQL.test(sql))).toHaveLength(1);
    expect(deposit.filter(sql => PURGED_SQL.test(sql))).toHaveLength(1);
    // Seven reads fewer than the same deposit read every fact at every layer.
    expect(deposit.length).toBeLessThanOrEqual(STATEMENTS_PER_TEXT_DEPOSIT);
  });
});

describe("the sender's roster", () => {
  it("is read once for the judge of the sending device and the certificate's version", async () => {
    let reads = 0;
    const roster = { ...wireOf(alice.roster()), roster_version: alice.roster().rosterVersion };
    const findRoster = async () => {
      reads += 1;
      return roster;
    };
    const judge = makeSendingDeviceJudge({
      selfUserId: BOB,
      selfAccountPublicKey: bob.account.publicKey,
      peerTrust: {
        findAccountIdentity: async () =>
          ({ account_public_key: toBase64(alice.account.publicKey) }) as never,
        findRoster: findRoster as never,
      },
      ownRoster: { find: async () => null },
      senderTrust: {} as never,
      serverTime: SERVER_TIME,
      revokedIds: { revokedRecord: async () => null },
    });
    await bobDb.db.runInTransaction(async tx => {
      const standing = new DepositStanding(tx);
      expect(await judge(ALICE, ALICE_DEVICE, tx, standing)).toEqual({ ok: true });
      // The opener's read of the version the certificate is compared with (`heldRosterVersion`).
      const held = await standing.heldRoster(tx, "peer", ALICE, findRoster);
      expect(held.roster_version).toBe(roster.roster_version);
    });
    // MUTATION (the judge not handed the standing): read twice in one transaction.
    expect(reads).toBe(1);
  });
});

describe("the retry pass", () => {
  it("reads a held deposit's standing facts once in its transaction", async () => {
    const envelopes = await aliceSeals(2);
    expect(await page([10], [envelopes[0]])).toBe(10);
    const { pipeline, server } = bobPipeline({ waitFirst: true });
    const held = [served(11, envelopes[1])];
    server.deposits.push(...held);
    expect(await pipeline.processPage(MAILBOX, held as never)).toBe(11);
    expect(messages()).toEqual(["m-10"]);
    await new DepositWaitingRepository(bobDb.db as never).makeDueFor(ALICE, Date.now());
    txs = [];
    await pipeline.retryWaiting();
    expect(messages()).toEqual(["m-10", "m-11"]);
    const [retried] = txs.filter(t => t.some(q => q.startsWith("INSERT INTO messages")));
    // MUTATION (no standing in the retry pass): closed 5 times, purged 4.
    expect(retried.filter(q => CLOSED_SQL.test(q))).toHaveLength(1);
    expect(retried.filter(q => PURGED_SQL.test(q))).toHaveLength(1);
  });
});

describe("the production opener (`makeDepositOpener`)", () => {
  it("hands the deposit's standing to the open and to the certificate's roster read", async () => {
    const nowMin = Math.floor(NOW_MS / 60_000);
    // A plaintext with a certificate minted at a roster version past the one held: the judge
    // reads the held version, finds it behind, and keeps the plaintext for the roster's read.
    const plaintext = withSenderExtensions(
      encodeDmReceipt({ eventId: "0".repeat(32), conversationId: DM, readThrough: NOW_MS * 1024 }),
      {
        senderCert: mintSenderCert({
          suite: CURRENT_SUITE.id,
          senderUserId: ALICE,
          senderDeviceId: ALICE_DEVICE,
          rosterVersion: 5,
          recipientUserId: BOB,
          recipientDeviceId: bob.deviceId,
          nowMs: NOW_MS,
          deviceSecretKey: alice.deviceSigning.secretKey,
        }),
        sealedAtMs: NOW_MS,
      },
      1,
    );
    const opensWith: unknown[] = [];
    const rosterReadsWith: unknown[] = [];
    const opener = makeDepositOpener({
      selfUserId: BOB,
      selfDeviceId: bob.deviceId,
      openEnvelope: async (input: { standing?: unknown }) => {
        opensWith.push(input.standing);
        return {
          ok: true,
          plaintext,
          senderDeviceId: ALICE_DEVICE,
          suite: 1,
          confirmed: false,
          commit: async () => async () => undefined,
        };
      },
      cache: {} as never,
      heldRosterVersion: async (_userId: string, _tx: Tx, standing?: unknown) => {
        rosterReadsWith.push(standing);
        return 1;
      },
      onRosterBehind: () => undefined,
      afterCommit: () => undefined,
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      clock: { nowMs: () => NOW_MS },
    } as never);
    let standing: DepositStanding | null = null;
    const outcome = await bobDb.db.runInTransaction(async tx => {
      standing = new DepositStanding(tx);
      return opener.open(
        {
          deposit: {
            kind: DEPOSIT_KIND.RATCHET,
            senderUserId: ALICE,
            senderDeviceId: ALICE_DEVICE,
            body: new Uint8Array([2, 1]),
            tell: DEPOSIT_TELL.NOTHING,
          },
          mailboxSeq: 10,
          depositedMin: nowMin,
          standing,
        },
        tx,
      );
    });
    expect(outcome).toMatchObject({ kind: "keep", reason: "roster-ahead" });
    // MUTATION (the open not handed it): the purge read again at the open and at the save.
    expect(opensWith).toEqual([standing]);
    // MUTATION (the judge not handed it): the sender's roster row read a second time.
    expect(rosterReadsWith.length).toBeGreaterThan(0);
    expect(rosterReadsWith.every(s => s === standing)).toBe(true);
  });
});

describe("never across two transactions", () => {
  it("a wipe committed between two deposits of a page is seen by the second", async () => {
    const envelopes = await aliceSeals(2);
    // The DM erased between the first deposit's commit and the second's transaction.
    beforeNextTx = [
      async () => undefined,
      () =>
        bobDb.db.runInTransaction(tx =>
          armConversationWipe(tx, {
            conversationId: DM,
            userId: BOB,
            reason: "deleted",
            markSelfLeft: false,
          }).then(() => undefined),
        ),
    ];
    expect(await page([10, 11], envelopes)).toBe(11);
    // MUTATION (one standing for the page): m-11 is written into the erased DM.
    expect(messages()).toEqual(["m-10"]);
  });

  it("a purge committed between two deposits of a page refuses the second", async () => {
    const envelopes = await aliceSeals(2);
    beforeNextTx = [
      async () => undefined,
      () => bobDb.db.runInTransaction(tx => tombstoneUser(tx, ALICE, "2026-09-20T12:00:00Z")),
    ];
    expect(await page([10, 11], envelopes)).toBe(11);
    // MUTATION (one standing for the page): Alice's second message lands after her purge.
    expect(messages()).toEqual(["m-10"]);
  });

  it("a standing refuses to answer in another transaction", async () => {
    const standing = await bobDb.db.runInTransaction(async tx => {
      const s = new DepositStanding(tx);
      expect(await s.conversationClosed(tx, DM)).toBe(false);
      return s;
    });
    await expect(
      bobDb.db.runInTransaction(tx => standing.conversationClosed(tx, DM)),
    ).rejects.toThrow("another transaction");
  });
});

/**
 * A text deposit on a standing session: the statements its transaction issues with each standing
 * fact read once (the count this build reaches; it was seven more with every layer reading both).
 */
const STATEMENTS_PER_TEXT_DEPOSIT = 21;
