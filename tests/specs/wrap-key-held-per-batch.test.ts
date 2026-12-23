/**
 * The wrap key is read once for a batch, before the batch's first transaction, and wiped when the
 * batch ends — never read while a transaction holds the write connection — on real SQLite and
 * real sessions:
 *
 * - a page of deposits (`DepositPipeline.processPage`): one read for the page, none inside a
 *   deposit's transaction, the bytes zero after the page;
 * - a turn of seals (`DeliveryWriteBatch`): one read before the turn's BEGIN, handed to each seal
 *   of the turn; a write that wants the key never joins a turn that began without it; a key that
 *   cannot be read fails only the writes that wanted it;
 * - the hold itself (`withWrapKeyHeld`): wiped however the batch ends, refused after it, refused
 *   by a store of another account;
 * - a page's transactions each say their statements and idle time in a development build.
 */
import * as SecureStore from "expo-secure-store";

import { encryptDirectMessage } from "@/core/use-cases/messages/encryptDirectMessage";
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import {
  getWrapKey,
  HeldWrapKey,
  SealedSecretError,
  withWrapKeyHeld,
} from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { DeliveryWriteBatch } from "@/infrastructure/delivery/deliveryWriteBatch";
import { makeDepositOpener } from "@/infrastructure/delivery/deliveryPorts";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type DepositOpener,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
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
const WRAP_ITEM = "anchat-v2-prekey-wrap-";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const delivery = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const keys = freshKeys();
const utf8 = (t: string) => new TextEncoder().encode(t);

const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
};

let alice: Party;
let bob: Party;
let aliceDb: LocalDbFixture;
let bobDb: LocalDbFixture;
let aliceStore: RatchetSessionStore;
let bobStore: RatchetSessionStore;
let bobWrap: Uint8Array;
let bobPrekeys: ReturnType<typeof prekeyStore>;
/** Bob's open transactions, and every read of his wrap key with whether one was open. */
let openTx: number;
/** Bob's transactions begun. */
let txCount = 0;
let wrapReads: Array<{ insideTx: boolean }>;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(async () => {
  secure.__store.clear();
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
  // Bob's transactions counted, and his wrap key's reads told apart by whether one was open.
  openTx = 0;
  wrapReads = [];
  const run = bobDb.db.runInTransaction.bind(bobDb.db);
  jest.spyOn(bobDb.db, "runInTransaction").mockImplementation(((
    fn: (tx: Tx) => Promise<unknown>,
    opts?: never,
  ) =>
    run(async (tx: Tx) => {
      txCount += 1;
      openTx += 1;
      try {
        return await fn(tx);
      } finally {
        openTx -= 1;
      }
    }, opts)) as never);
  const read = SecureStore.getItemAsync;
  jest.spyOn(SecureStore, "getItemAsync").mockImplementation(async (key, opts) => {
    if (key === WRAP_ITEM + "bob-root") wrapReads.push({ insideTx: openTx > 0 });
    return read(key, opts);
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  resetDeliveryRegistry();
  await aliceDb.close();
  await bobDb.close();
});

/** Alice seals `n` messages to Bob, each committed as a send commits it. */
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

/** Bob's adapter, as the composition root builds it for an open. */
function bobAdapter(): DirectMessageCryptoAdapter {
  return new DirectMessageCryptoAdapter(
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
}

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
    deposited_min: Math.floor(NOW_MS / 60_000),
    door_kind: "contact",
  }) as ServedDeposit;

/** Bob's pipeline over the real adapter, the page's wrap key read by `withWrapKeyHeld`. */
function bobPipeline(
  holds: HeldWrapKey[],
  how: {
    /** The production opener (`makeDepositOpener`) over the real adapter. */
    production?: boolean;
    /** The first open of each deposit waits (`sender-unverified`): the retry pass opens it. */
    waitFirst?: boolean;
  } = {},
) {
  const adapter = bobAdapter();
  const server = new FakeMailboxServer(MAILBOX);
  const waited = new Set<number>();
  const production = makeDepositOpener({
    selfUserId: BOB,
    selfDeviceId: bob.deviceId,
    openEnvelope: (input: Parameters<DirectMessageCryptoAdapter["openEnvelopeRaw"]>[0]) =>
      adapter.openEnvelopeRaw(input),
    cache: {} as never,
    heldRosterVersion: async () => 1,
    onRosterBehind: () => undefined,
    afterCommit: () => undefined,
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    clock: { nowMs: () => NOW_MS },
  } as never);
  const waitWaiting = new DepositWaitingRepository(bobDb.db as never);
  const pipeline = new DepositPipeline({
    db: bobDb.db,
    holdWrapKey: work =>
      withWrapKeyHeld("bob-root", held => {
        holds.push(held);
        return work(held);
      }),
    // The production opener's shape (`makeDepositOpener`): the open and its commit in the
    // deposit's transaction, with the page's key.
    opener: {
      open: async (input: Parameters<DepositOpener["open"]>[0], tx: Tx): Promise<OpenOutcome> => {
        const { mailboxSeq, depositedMin, deposit, held } = input;
        if (how.waitFirst && !waited.has(mailboxSeq)) {
          waited.add(mailboxSeq);
          return { kind: "wait", reason: "sender-unverified", senderUserId: ALICE };
        }
        if (how.production) return production.open(input, tx);
        const opened = await adapter.openEnvelopeRaw({
          envelope: deposit.body,
          senderUserId: deposit.senderUserId,
          nowMs: NOW_MS,
          tx,
          ...(held ? { held } : {}),
        });
        if (!opened.ok) return { kind: "refused", reason: `open:${opened.reason}` };
        await opened.commit(tx);
        return {
          kind: "event",
          event: {
            type: "message.new",
            eventId: `e${mailboxSeq}`,
            body: {} as never,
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
    waiting: waitWaiting,
    seen: new DmEventsSeenRepository(bobDb.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: delivery, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
  });
  return { pipeline, server, waiting: waitWaiting };
}

describe("a page of deposits", () => {
  it("through the production opener, the page's key reaches the open and its save", async () => {
    const envelopes = await aliceSeals(2);
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const holds: HeldWrapKey[] = [];
    const { pipeline, server } = bobPipeline(holds, { production: true });
    const page = envelopes.map((e, i) => served(10 + i, e));
    server.deposits.push(...page);
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(11);
    // Both sessions stepped and saved (the opened body is no event here: it settles by name).
    expect(bobDb.raw.prepare(`SELECT COUNT(*) AS n FROM ratchet_sessions`).get()).toEqual({ n: 1 });
    // MUTATION (`makeDepositOpener` drops `held`): every open and save reads the Keychain
    //   inside its transaction.
    expect(wrapReads).toEqual([{ insideTx: false }]);
  });

  it("the retry pass opens a held deposit with a key read before its transaction", async () => {
    const [envelope] = await aliceSeals(1);
    registerDmEvent("message.new", { apply: async () => undefined });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const holds: HeldWrapKey[] = [];
    const { pipeline, server, waiting } = bobPipeline(holds, { waitFirst: true });
    const page = [served(10, envelope)];
    server.deposits.push(...page);
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(10);
    wrapReads = [];
    expect(await waiting.makeDueFor(ALICE, Date.now())).toBe(1);
    await pipeline.retryWaiting();
    expect(bobDb.raw.prepare(`SELECT COUNT(*) AS n FROM ratchet_sessions`).get()).toEqual({ n: 1 });
    // MUTATION (no hold in the retry pass): the open and the save read it inside the transaction.
    expect(wrapReads).toEqual([{ insideTx: false }]);
  });

  it("reads the wrap key once, before its first transaction, and wipes it after the page", async () => {
    const envelopes = await aliceSeals(5);
    const applied: number[] = [];
    registerDmEvent("message.new", { apply: async e => void applied.push(e.mailboxSeq) });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const holds: HeldWrapKey[] = [];
    const { pipeline, server } = bobPipeline(holds);
    const page = envelopes.map((e, i) => served(10 + i, e));
    server.deposits.push(...page);

    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(14);
    expect(applied).toEqual([10, 11, 12, 13, 14]);
    // MUTATION (read per open, `held` not handed down): ten reads, every one inside a deposit's
    // transaction.
    expect(wrapReads).toEqual([{ insideTx: false }]);
    // MUTATION (no wipe in `withWrapKeyHeld`): the page's bytes are still held after it.
    expect(holds).toHaveLength(1);
    expect(holds[0].held()).toBe(false);
    expect(() => holds[0].bytes()).toThrow(SealedSecretError);
  });

  it("each transaction of the page says its statements and idle time in a development build", async () => {
    const [envelope] = await aliceSeals(1);
    registerDmEvent("message.new", { apply: async () => undefined });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { pipeline, server } = bobPipeline([]);
    const page = [served(10, envelope)];
    server.deposits.push(...page);

    await pipeline.processPage(MAILBOX, page as never);
    // MUTATION (`logEveryHold` ignored): a short deposit transaction is not said at all.
    const held = info.mock.calls.filter(
      ([e, f]) => e === "db.tx_held" && (f as { origin?: string }).origin === "mailbox",
    );
    expect(held).toHaveLength(1);
    expect(held[0][1]).toEqual(
      expect.objectContaining({ statements: expect.any(Number), idle_ms: expect.any(Number) }),
    );
  });
});

describe("the hold", () => {
  it("is wiped when the batch throws, and refused after it", async () => {
    let kept: HeldWrapKey | null = null;
    await expect(
      withWrapKeyHeld("bob-root", async held => {
        kept = held;
        expect(held.bytes()).toEqual(bobWrap);
        throw new Error("the batch failed");
      }),
    ).rejects.toThrow("the batch failed");
    expect((kept as unknown as HeldWrapKey).held()).toBe(false);
    expect(() => (kept as unknown as HeldWrapKey).bytes()).toThrow(SealedSecretError);
  });

  it("zeroes the bytes it read", async () => {
    let bytes: Uint8Array | null = null;
    await withWrapKeyHeld("bob-root", async held => {
      bytes = held.bytes();
    });
    expect([...(bytes as unknown as Uint8Array)].every(b => b === 0)).toBe(true);
  });

  it("is refused by a store of another account, before anything is opened with it", async () => {
    // Bob holds a session with Alice: a row to open.
    const [envelope] = await aliceSeals(1);
    registerDmEvent("message.new", { apply: async () => undefined });
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { pipeline, server } = bobPipeline([]);
    server.deposits.push(served(10, envelope));
    expect(await pipeline.processPage(MAILBOX, [served(10, envelope)] as never)).toBe(10);
    const { session_id } = bobDb.raw
      .prepare(`SELECT session_id FROM ratchet_sessions WHERE peer_user_id = ?`)
      .get(ALICE) as { session_id: string };
    expect(
      await bobDb.db.runInTransaction(tx =>
        bobStore.loadSession(ALICE, ALICE_DEVICE, session_id, tx),
      ),
    ).not.toBeNull();
    await withWrapKeyHeld("alice-root", async held => {
      expect(() => bobStore.holding(held)).toThrow("another account");
      // MUTATION (the account not compared): the row is opened under Alice's key, and fails as
      //   a row that does not authenticate instead of the key's refusal.
      await expect(
        bobDb.db.runInTransaction(tx =>
          bobStore.loadSession(ALICE, ALICE_DEVICE, session_id, tx, held),
        ),
      ).rejects.toThrow("another account");
    });
  });

  it("is bound to the session store's account, whoever is signed in when the batch begins", async () => {
    // The signed-in seed moved to another account (a sign-out, an account switch) while this
    // stack's batches still run.
    authStore.setState({ rootId: "alice-root" } as never);
    try {
      const rootId = await bobAdapter().holdWrapKey(async held => {
        // The key it holds opens and saves this store's sessions.
        expect(() => bobStore.holding(held)).not.toThrow();
        return held.rootId;
      });
      // MUTATION (the signed-in seed's account): "alice-root" — Bob's seals fail on her key.
      expect(rootId).toBe("bob-root");
      expect(wrapReads).toEqual([{ insideTx: false }]);
    } finally {
      authStore.setState({ rootId: null } as never);
    }
  });
});

describe("a turn of seals", () => {
  /** A batch over Bob's database whose key reads are counted (`wrapReads`). */
  function batch() {
    const holds: HeldWrapKey[] = [];
    const writes = new DeliveryWriteBatch(bobDb.db, undefined, undefined, work =>
      withWrapKeyHeld("bob-root", held => {
        holds.push(held);
        return work(held);
      }),
    );
    return { writes, holds };
  }

  it("reads the key once before its BEGIN and hands it to every seal it takes", async () => {
    const { writes, holds } = batch();
    const seen: Array<HeldWrapKey | undefined> = [];
    const seal = (tx: Tx, held?: HeldWrapKey) => {
      seen.push(held);
      return tx.get("SELECT 1 AS one");
    };
    await Promise.all([
      writes.run(seal, { wrapKey: true }),
      writes.run(seal, { wrapKey: true }),
      writes.run(seal, { wrapKey: true }),
    ]);
    // MUTATION (key read inside the transaction): every read is inside one.
    expect(wrapReads).toEqual([{ insideTx: false }]);
    expect(holds).toHaveLength(1);
    expect(seen).toEqual([holds[0], holds[0], holds[0]]);
    // Wiped as the turn ends, right after it answered its writes.
    await new Promise(r => setImmediate(r));
    expect(holds[0].held()).toBe(false);
  });

  /** A plain write whose turn runs until released, and a seal queued while it runs. */
  async function sealDuringPlainTurn(writes: DeliveryWriteBatch) {
    const turnOf: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const plain = writes.run(async tx => {
      turnOf.push(`plain:${openTx}`);
      await gate;
      return tx.get("SELECT 1 AS one");
    });
    await new Promise(r => setImmediate(r));
    let handed: HeldWrapKey | undefined;
    const seal = writes.run(
      async (tx, held) => {
        handed = held;
        turnOf.push(`seal:${openTx}`);
        return tx.get("SELECT 1 AS one");
      },
      { wrapKey: true },
    );
    await new Promise(r => setImmediate(r));
    release();
    await Promise.all([plain, seal]);
    return { turnOf, handed: () => handed };
  }

  it("a seal on its way holds the key for the running turn, and joins it with the key", async () => {
    const { writes, holds } = batch();
    const coming = writes.sealComing();
    const before = txCount;
    const { handed } = await sealDuringPlainTurn(writes);
    coming();
    // MUTATION (a seal not said to be coming): the turn holds no key — the seal waits a turn
    //   more, or reads the Keychain inside this one.
    expect(txCount - before).toBe(1);
    expect(handed()).toBe(holds[0]);
    expect(wrapReads).toEqual([{ insideTx: false }]);
  });

  it("a seal nobody said was coming still joins the running turn, never waiting a turn more", async () => {
    const { writes } = batch();
    const before = txCount;
    const { handed } = await sealDuringPlainTurn(writes);
    // MUTATION (left for the next turn): two transactions — the seal lands a turn later.
    expect(txCount - before).toBe(1);
    // It reads the key itself, as it always did.
    expect(handed()).toBeUndefined();
  });

  it("a key that cannot be read fails the seals that wanted it, and the other writes go on", async () => {
    const { writes } = batch();
    secure.__failReads("locked", WRAP_ITEM);
    try {
      const seal = writes.run(async () => "sealed", { wrapKey: true });
      const plain = writes.run(async () => "written");
      await expect(seal).rejects.toThrow("locked");
      await expect(plain).resolves.toBe("written");
    } finally {
      secure.__failReads(null);
    }
  });
});
