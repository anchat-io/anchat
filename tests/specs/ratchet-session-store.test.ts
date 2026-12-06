/**
 * A session that survives the app closing.
 *
 * The ratchet tests cover a conversation held entirely in memory. This one
 * covers the part that only fails after a restart: state written to SQLite,
 * sealed, read back, and expected to keep decrypting messages whose keys were
 * derived before the process died. A field the serializer drops does not fail
 * here as a broken message — it fails as a session that works for a while and
 * then cannot open a chain it silently lost, which is why every test below
 * puts the restored session back into a real conversation rather than
 * comparing two objects.
 *
 * The rollback tests are the reason the anchor is not in the database: they
 * restore an OLD row next to a Keychain that never moved, which is exactly
 * what an iCloud restore onto the same device does.
 */
import nacl from "tweetnacl";
import * as SecureStore from "expo-secure-store";

import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { RatchetSessionStore, type SessionWrite } from "@/data/crypto/v2/ratchetSessionStore";
import { isSessionS2, type AnySessionState } from "@/data/crypto/v2/ratchetSessionWire";
import { asSuite2, readS2, sayS2, suite2Pair } from "../helpers/suite2Session";
import { getWrapKey, sealSessionState } from "@/data/crypto/v2/secretStore";
import {
  __resetSendHighwaterCache,
  destroySendHighwaters,
  raiseSendHighwater,
  readSendHighwater,
  sendHighwaterItems,
  SendHighwaterError,
} from "@/data/crypto/v2/sendHighwater";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { enqueueSessionConfirm, SESSION_CONFIRM_OP } from "@/core/use-cases/session/sessionConfirm";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import type { Tx } from "@/infrastructure/db";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

// Sealing draws a fresh nonce, and every keygen in v2 sits behind the boot
// check. The app runs it at startup; a spec that seals has to as well.
beforeAll(() => runRngHealthCheck());

const enc = new TextEncoder();
const dec = new TextDecoder();

const ROOT_ID = "root-under-test";
const PEER = "peer-user";
const PEER_DEVICE = "peer-device-1";
const NOW = 1_700_000_000_000;
const NOW_ISO = "2026-09-20T10:00:00.000Z";

let seedCounter = 0;
function ratchetKeys(): RatchetKeyPair {
  seedCounter += 1;
  const x25519Secret = new Uint8Array(32).fill(seedCounter);
  const mlkemSeed = new Uint8Array(64).fill(seedCounter);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

function pair() {
  const rootKey = nacl.randomBytes(32);
  const bobKeys = ratchetKeys();
  const aliceKeys = ratchetKeys();
  const hk = initialHeaderKeys(rootKey);

  const alice = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: aliceKeys,
    peerKeys: { x25519Public: bobKeys.x25519Public, mlkemPublic: bobKeys.mlkemPublic },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "alice-device",
    installSalt: nacl.randomBytes(16),
  });

  const bob = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: bobKeys,
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "bob-device",
    installSalt: nacl.randomBytes(16),
  });

  return { alice, bob };
}

/**
 * The write the app would make for this state: a step of the active session
 * (a send), the first session with that device, or a new session beside the
 * active one — which is what a handshake is (migration 0071).
 */
async function writeFor(
  repo: RatchetSessionRepository,
  state: AnySessionState,
  deviceId: string,
): Promise<SessionWrite> {
  const active = await repo.find(PEER, deviceId, "fresh");
  if (!active) return { kind: "send", expected: "absent" };
  if (active.session_id === state.sessionId) {
    return { kind: "send", expected: { version: active.row_version } };
  }
  return { kind: "handshake", activate: true };
}

/** The suite-1 session every test here plays (a suite-2 row is `session-codec-dispatch`'s). */
function suite1(state: AnySessionState | null): RatchetSessionState {
  if (!state || isSessionS2(state)) throw new Error("expected a stored suite-1 session");
  return state;
}

function say(state: AnySessionState, text: string) {
  return encrypt(suite1(state), enc.encode(text), ratchetKeys(), NOW);
}

function read(state: RatchetSessionState, message: { header: Uint8Array; body: Uint8Array }) {
  const result = decrypt(state, message, NOW);
  if (!result.ok) throw new Error(`decrypt failed: ${result.reason}`);
  return { state: result.state, text: dec.decode(result.plaintext) };
}

describe("a session written to disk", () => {
  let fixture: LocalDbFixture;
  let db: LocalDbFixture["db"];
  let store: RatchetSessionStore;
  let repo: RatchetSessionRepository;

  /** Save exactly as a send path would: row in a transaction, anchor after it. */
  async function persist(state: AnySessionState, deviceId = PEER_DEVICE) {
    const write = await writeFor(repo, state, deviceId);
    let pending: { raise(): Promise<void> } | null = null;
    await db.runInTransaction(async (tx: Tx) => {
      pending = await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: deviceId,
        state,
        nowIso: NOW_ISO,
        write,
      });
    });
    await pending!.raise();
  }

  async function restore(deviceId = PEER_DEVICE): Promise<RatchetSessionState> {
    const loaded = await store.load(PEER, deviceId, "fresh");
    if (!loaded) throw new Error("expected a stored session");
    return suite1(loaded);
  }

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    fixture = await makeLocalDb();
    db = fixture.db;
    // `as never`: the repos' structural handle vs LocalDb's typed SqlArg
    // signature — the same pure variance shim CompositionRoot applies.
    repo = new RatchetSessionRepository(db as never);
    store = new RatchetSessionStore(repo, ROOT_ID, new SuiteFloorRepository(db as never));
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("is not there before anything is saved", async () => {
    expect(await store.load(PEER, PEER_DEVICE, "fresh")).toBeNull();
  });

  it("records and announces a session a handshake created — after the commit, and only then", async () => {
    // What that device wrote after its handshake, and this device could not
    // place, is reopened on this signal (`no-session`). A step of an existing
    // session announces nothing; a rolled-back save announces nothing.
    const heard: unknown[] = [];
    const off = fixture.emitter.on("ratchet_session_established", p => heard.push(p));
    const { bob } = pair();

    await db.runInTransaction(async (tx: Tx) => {
      await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state: bob,
        nowIso: NOW_ISO,
        write: { kind: "handshake", activate: true },
        handshakes: [{ spkId: "spk-1", sessionId: bob.sessionId, handshakeId: null }],
      });
      expect(heard).toEqual([]);
    });
    expect(heard).toEqual([{ userId: PEER }]);
    // And recorded, so a replay of that first message is refused (0064).
    expect(await store.handshakeAnswered("spk-1", bob.sessionId, "fresh")).toBe(true);
    expect(await store.handshakeAnswered("spk-2", bob.sessionId, "fresh")).toBe(false);

    await persist(bob);
    // A second handshake, whose save rolls back: nothing announced, nothing
    // recorded.
    const other = pair().bob;
    await expect(
      db.runInTransaction(async (tx: Tx) => {
        await store.sealInto(tx, {
          peerUserId: PEER,
          peerDeviceId: "other-device",
          state: other,
          nowIso: NOW_ISO,
          write: { kind: "handshake", activate: true },
          handshakes: [{ spkId: "spk-1", sessionId: other.sessionId, handshakeId: null }],
        });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(heard).toHaveLength(1);
    expect(await store.handshakeAnswered("spk-1", other.sessionId, "fresh")).toBe(false);

    // Recording one handshake twice is refused by the table itself — the
    // decrypt refuses a replay first, and this is the floor under it.
    const stored = await repo.find(PEER, PEER_DEVICE, "fresh");
    await expect(
      db.runInTransaction(tx =>
        store.sealInto(tx, {
          peerUserId: PEER,
          peerDeviceId: PEER_DEVICE,
          state: bob,
          nowIso: NOW_ISO,
          write: {
            kind: "receive",
            sessionId: bob.sessionId,
            version: stored!.row_version,
            activate: true,
          },
          handshakes: [{ spkId: "spk-1", sessionId: bob.sessionId, handshakeId: null }],
        }),
      ),
    ).rejects.toThrow(/UNIQUE/);
    off();
  });

  it("comes back able to read the message the peer sent while it was gone", async () => {
    const { alice, bob } = pair();

    const sent = say(alice, "before the restart");
    await persist(bob);

    // The process dies here. Nothing of `bob` survives but the row.
    const restored = await restore();
    expect(read(restored, sent.message).text).toBe("before the restart");
  });

  it("keeps the conversation going across a restart on both sides", async () => {
    let { alice, bob } = pair();

    const first = say(alice, "one");
    alice = first.state;
    bob = read(bob, first.message).state;

    await persist(bob);
    bob = await restore();

    const reply = say(bob, "two");
    bob = reply.state;
    expect(read(alice, reply.message).text).toBe("two");
    alice = read(alice, reply.message).state;

    await persist(bob);
    bob = await restore();

    const third = say(alice, "three");
    expect(read(bob, third.message).text).toBe("three");
  });

  it("still holds the keys of messages it skipped before the restart", async () => {
    let { alice, bob } = pair();

    const first = say(alice, "first");
    alice = first.state;
    const second = say(alice, "second");
    alice = second.state;

    // Out of order: the second arrives, the first is still in flight.
    bob = read(bob, second.message).state;
    await persist(bob);

    // The skipped key has to survive the seal, or the late message is lost.
    const restored = await restore();
    expect(read(restored, first.message).text).toBe("first");
  });

  it("carries a retired chain's header key across, so a late message opens", async () => {
    let { alice, bob } = pair();

    const hello = say(alice, "hello");
    alice = hello.state;
    bob = read(bob, hello.message).state;

    const delayed = say(alice, "delayed"); // never delivered yet
    alice = delayed.state;

    const reply = say(bob, "reply");
    bob = reply.state;
    alice = read(alice, reply.message).state;

    const afterTurn = say(alice, "after the turn");
    bob = read(bob, afterTurn.message).state;

    await persist(bob);
    const restored = await restore();
    expect(read(restored, delayed.message).text).toBe("delayed");
  });

  it("keeps sessions per peer device", async () => {
    const one = pair();
    const two = pair();

    await persist(one.bob, "peer-device-1");
    await persist(two.bob, "peer-device-2");

    const sentToSecond = say(two.alice, "for the second phone");
    const restored = await restore("peer-device-2");
    expect(read(restored, sentToSecond.message).text).toBe("for the second phone");

    expect((await repo.listForPeer(PEER, "fresh")).map(r => r.peer_device_id).sort()).toEqual([
      "peer-device-1",
      "peer-device-2",
    ]);
  });

  it("brings a version-6 row back as the suite-2 session it is", async () => {
    let { alice, bob } = suite2Pair();
    const first = sayS2(alice, "before the restart", NOW);
    alice = first.state;
    bob = readS2(bob, first.message, NOW).state;
    await persist(bob);

    // MUTATION: the store reads suite 1 alone — `load` answers null for this row.
    const restored = asSuite2(await store.load(PEER, PEER_DEVICE, "fresh"));
    expect(restored.sessionId).toBe(bob.sessionId);
    // The braid, the chains and the anchor survive: the conversation goes on both ways.
    const second = sayS2(alice, "after the restart", NOW);
    const read2 = readS2(restored, second.message, NOW);
    expect(read2.text).toBe("after the restart");
    const reply = sayS2(read2.state, "and back", NOW);
    expect(readS2(second.state, reply.message, NOW).text).toBe("and back");
    expect(reply.state.sendHighwater).toBe(1);
  });
});

describe("what a stored session must refuse", () => {
  let fixture: LocalDbFixture;
  let db: LocalDbFixture["db"];
  let store: RatchetSessionStore;
  let repo: RatchetSessionRepository;

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    fixture = await makeLocalDb();
    db = fixture.db;
    // `as never`: the repos' structural handle vs LocalDb's typed SqlArg
    // signature — the same pure variance shim CompositionRoot applies.
    repo = new RatchetSessionRepository(db as never);
    store = new RatchetSessionStore(repo, ROOT_ID, new SuiteFloorRepository(db as never));
  });

  afterEach(async () => {
    await fixture.close();
  });

  async function persist(state: RatchetSessionState) {
    const write = await writeFor(repo, state, PEER_DEVICE);
    let pending: { raise(): Promise<void> } | null = null;
    await db.runInTransaction(async (tx: Tx) => {
      pending = await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state,
        nowIso: NOW_ISO,
        write,
      });
    });
    await pending!.raise();
  }

  it("does not open a row whose ciphertext was altered", async () => {
    const { bob } = pair();
    await persist(bob);

    const row = await repo.find(PEER, PEER_DEVICE, "fresh");
    const bytes = Buffer.from(row!.sealed_state, "base64");
    bytes[bytes.length - 1] ^= 0x01;
    await db.execute(
      `UPDATE ratchet_sessions SET sealed_state = ? WHERE peer_user_id = ? AND peer_device_id = ?`,
      [bytes.toString("base64"), PEER, PEER_DEVICE],
    );

    // Not null — an unreadable session is not "no session".
    await expect(store.load(PEER, PEER_DEVICE, "fresh")).rejects.toThrow(/authenticate/);
  });

  it("does not open a row sealed under another account's wrap key", async () => {
    const { bob } = pair();
    await persist(bob);

    const otherAccount = new RatchetSessionStore(
      repo,
      "some-other-root",
      new SuiteFloorRepository(db as never),
    );
    await expect(otherAccount.load(PEER, PEER_DEVICE, "fresh")).rejects.toThrow(/authenticate/);
  });

  it("refuses to send after a database restored beneath the anchor", async () => {
    let { alice, bob } = pair();

    // Alice sends three, saving as she goes. The anchor follows her.
    const backups: string[] = [];
    for (const text of ["1", "2", "3"]) {
      const sent = say(alice, text);
      alice = sent.state;
      bob = read(bob, sent.message).state;
      await persist(alice);
      const row = await repo.find(PEER, PEER_DEVICE, "fresh");
      backups.push(row!.sealed_state);
    }
    expect(await readSendHighwater(ROOT_ID, PEER, PEER_DEVICE, alice.sessionId)).toBe(3);

    // An older copy of the database is restored onto the same device: the row
    // AND its column go back to one message. The Keychain did not move.
    await db.execute(
      `UPDATE ratchet_sessions SET sealed_state = ?, send_highwater = 1
        WHERE peer_user_id = ? AND peer_device_id = ?`,
      [backups[0], PEER, PEER_DEVICE],
    );

    const restored = await store.load(PEER, PEER_DEVICE, "fresh");
    expect(restored!.totalSent).toBe(1);
    expect(restored!.sendHighwater).toBe(3);
    expect(() => say(restored!, "from the past")).toThrow(/rolled back/);
  });

  it("adopts the anchors' generation and refuses a database from another one, by name", async () => {
    const { bob } = pair();
    await persist(bob);
    expect(await store.load(PEER, PEER_DEVICE, "fresh")).not.toBeNull();

    // MUTATION: the adoption dropped — the database records nothing, and every check
    // below opens.
    const header = JSON.parse(
      (SecureStore as unknown as { __store: Map<string, string> }).__store.get(
        sendHighwaterItems.header(ROOT_ID),
      )!,
    ) as { gen: string };
    expect(await repo.sendHighwaterGeneration(ROOT_ID, "fresh")).toBe(header.gen);

    const reopen = () =>
      new RatchetSessionStore(repo, ROOT_ID, new SuiteFloorRepository(db as never))
        .load(PEER, PEER_DEVICE, "fresh")
        .then(
          () => null,
          (e: unknown) => e,
        );

    // The anchors erased (a Forget) and this database still there: nothing proves its bound.
    // MUTATION: the generation check removed from `open` — both refusals open.
    await destroySendHighwaters(ROOT_ID);
    expect(((await reopen()) as SendHighwaterError).reason).toBe("anchors_missing");

    // The next life's anchors, and the old database restored beside them.
    await raiseSendHighwater(ROOT_ID, "someone", "else", "s", 1);
    __resetSendHighwaterCache();
    expect(((await reopen()) as SendHighwaterError).reason).toBe("database_rolled_back");
  });

  it("lets a re-established session send from zero (after pruning)", async () => {
    let { alice, bob } = pair();
    for (const text of ["1", "2", "3"]) {
      const sent = say(alice, text);
      alice = sent.state;
      bob = read(bob, sent.message).state;
      await persist(alice);
    }

    // Idle sessions are pruned and re-established with a fresh PQXDH.
    // The new session's counter legitimately starts at zero, and neither the
    // Keychain anchor nor the row's own copy may refuse it — both are keyed on
    // the device, and both would otherwise carry a dead session's mark into a
    // live one, turning a documented lifecycle into an unsendable conversation.
    //
    // Written BESIDE the old session, which stays to read with: that is
    // what a re-handshake does now, and the new session's mark is its own.
    const fresh = pair().alice;
    await persist(fresh);

    const restored = await store.load(PEER, PEER_DEVICE, "fresh");
    expect(restored!.totalSent).toBe(0);
    expect(restored!.sendHighwater).toBe(0);
    expect(() => say(restored!, "the first of a new session")).not.toThrow();
  });

  it("treats a state this build cannot read as absent, so a send re-handshakes", async () => {
    const { bob } = pair();
    await persist(bob);

    // A blob from a build with a different state shape: it UNSEALS — the bytes
    // are provably ours — but does not parse. Nothing can revive it, so a
    // conversation must not be stuck behind it.
    const wrapKey = await getWrapKey(ROOT_ID);
    await db.execute(
      `UPDATE ratchet_sessions SET sealed_state = ? WHERE peer_user_id = ? AND peer_device_id = ?`,
      [sealSessionState(JSON.stringify({ version: 1, root_key: "x" }), wrapKey), PEER, PEER_DEVICE],
    );

    expect(await store.load(PEER, PEER_DEVICE, "fresh")).toBeNull();
  });

  it("says so when a save path stops raising the anchor", async () => {
    const { alice } = pair();
    let state = alice;
    for (const text of ["1", "2", "3"]) {
      state = say(state, text).state;
    }

    // The row written without its anchor — a caller that dropped the raise.
    await db.runInTransaction(async (tx: Tx) => {
      await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state,
        nowIso: NOW_ISO,
        write: { kind: "send", expected: "absent" },
      });
    });

    await expect(store.load(PEER, PEER_DEVICE, "fresh")).rejects.toThrow(/not raising it/);
  });

  it("tolerates a crash between the commit and the raise", async () => {
    let { alice, bob } = pair();

    const sent = say(alice, "committed");
    alice = sent.state;
    bob = read(bob, sent.message).state;

    // Committed, then the process died before the anchor moved.
    await db.runInTransaction(async (tx: Tx) => {
      await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state: alice,
        nowIso: NOW_ISO,
        write: { kind: "send", expected: "absent" },
      });
    });
    expect(await readSendHighwater(ROOT_ID, PEER, PEER_DEVICE, alice.sessionId)).toBe(0);

    // One send unanchored is what a crash looks like: the session loads, and
    // the blob's own mark keeps the guard where it was.
    const restored = await store.load(PEER, PEER_DEVICE, "fresh");
    expect(restored!.sendHighwater).toBe(1);
    const next = say(restored!, "after the crash");
    expect(read(bob, next.message).text).toBe("after the crash");
  });
});

describe("a handshake this device answered owes its initiator a confirmation", () => {
  let fixture: LocalDbFixture;
  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    fixture = await makeLocalDb();
  });
  afterEach(async () => {
    await fixture.close();
  });

  /** An accepted, active DM between "me" and the peer: where presence travels. */
  const shareDm = () => {
    const t = NOW_ISO;
    for (const u of ["me", PEER]) {
      fixture.raw
        .prepare(`INSERT INTO users (user_id, created_at, updated_at) VALUES (?, ?, ?)`)
        .run(u, t, t);
    }
    fixture.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('dm', 'DIRECT', 'me', ?, ?)`,
      )
      .run(t, t);
    for (const u of ["me", PEER]) {
      fixture.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, acceptance_status)
           VALUES (?, 'dm', ?, ?, 'ACCEPTED')`,
        )
        .run(`dm:${u}`, u, t);
    }
  };

  const confirmRows = () =>
    fixture.raw
      .prepare(`SELECT payload FROM outbox WHERE op = ?`)
      .all(SESSION_CONFIRM_OP)
      .map(r => JSON.parse((r as { payload: string }).payload) as Record<string, unknown>);

  it("queues it with the session, once, and only for a session a handshake made", async () => {
    shareDm();
    const outbox = new OutboxRepository(fixture.db as never, "me");
    const repo = new RatchetSessionRepository(fixture.db as never);
    const store = new RatchetSessionStore(
      repo,
      ROOT_ID,
      new SuiteFloorRepository(fixture.db as never),
      (tx, s) => enqueueSessionConfirm(tx, outbox, s, "me", async () => "account"),
    );
    const { bob } = pair();
    const handshake = (tx: Tx) =>
      store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state: bob,
        nowIso: NOW_ISO,
        write: { kind: "handshake", activate: true },
        handshakes: [{ spkId: "spk-1", sessionId: bob.sessionId, handshakeId: "h-1" }],
      });
    await fixture.db.runInTransaction(async tx => {
      const pending = await handshake(tx);
      return pending;
    });
    // MUTATION: no hook call — the initiator carries its handshake on every
    // message to a contact who reads and never replies.
    expect(confirmRows()).toEqual([
      expect.objectContaining({
        recipient_user_id: PEER,
        recipient_device_id: PEER_DEVICE,
        kind: "session.confirm",
        session_id: bob.sessionId,
      }),
    ]);

    // A receive on it — the peer wrote again — owes nothing more.
    const loaded = await store.loadSession(PEER, PEER_DEVICE, bob.sessionId, "fresh");
    await fixture.db.runInTransaction(tx =>
      store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state: loaded!.state,
        nowIso: NOW_ISO,
        write: {
          kind: "receive",
          sessionId: bob.sessionId,
          version: loaded!.version,
          activate: true,
        },
      }),
    );
    expect(confirmRows()).toHaveLength(1);
  });

  it("queues nothing when the save rolls back", async () => {
    shareDm();
    const outbox = new OutboxRepository(fixture.db as never, "me");
    const repo = new RatchetSessionRepository(fixture.db as never);
    const store = new RatchetSessionStore(
      repo,
      ROOT_ID,
      new SuiteFloorRepository(fixture.db as never),
      (tx, s) => enqueueSessionConfirm(tx, outbox, s, "me", async () => "account"),
    );
    const { bob } = pair();
    await expect(
      fixture.db.runInTransaction(async tx => {
        await store.sealInto(tx, {
          peerUserId: PEER,
          peerDeviceId: PEER_DEVICE,
          state: bob,
          nowIso: NOW_ISO,
          write: { kind: "handshake", activate: true },
          handshakes: [{ spkId: "spk-1", sessionId: bob.sessionId, handshakeId: "h-1" }],
        });
        throw new Error("the batch failed");
      }),
    ).rejects.toThrow("the batch failed");
    expect(confirmRows()).toEqual([]);
  });

  it("queues nothing for a peer presence does not travel to (no shared DM, a group member)", async () => {
    // No DM at all: a peer met in a group. The server answers such a confirm
    // `presence_not_shared` for good, so it is never queued.
    const outbox = new OutboxRepository(fixture.db as never, "me");
    const repo = new RatchetSessionRepository(fixture.db as never);
    const store = new RatchetSessionStore(
      repo,
      ROOT_ID,
      new SuiteFloorRepository(fixture.db as never),
      (tx, s) => enqueueSessionConfirm(tx, outbox, s, "me", async () => "account"),
    );
    const { bob } = pair();
    await fixture.db.runInTransaction(tx =>
      store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: PEER_DEVICE,
        state: bob,
        nowIso: NOW_ISO,
        write: { kind: "handshake", activate: true },
        handshakes: [{ spkId: "spk-1", sessionId: bob.sessionId, handshakeId: "h-1" }],
      }),
    );
    // MUTATION: the presence check removed from the enqueue — the row is queued
    // again and refused by the server.
    expect(confirmRows()).toEqual([]);
    // The session itself was stored: only the confirm is not owed.
    expect(await store.loadSession(PEER, PEER_DEVICE, bob.sessionId, "fresh")).not.toBeNull();
  });
});
