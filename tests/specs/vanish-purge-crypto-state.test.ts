/**
 * A vanished account's pairwise crypto state goes with it, and is not made again — on real SQLite, through the real
 * `purgeUserLocally`, the real session store and the real opener's first step.
 *
 * Before: the vanish purge deleted the account's messages, memberships, roster
 * and sender chains, but left every pairwise ratchet
 * session with its devices — the chain state that opens what it sent — and the
 * records naming it. The tombstone stopped none of the writers of those, so an
 * incoming first message still in the mailbox would have opened, spent a
 * one-time prekey and stored a session for an account that is gone.
 *
 * Now each of the three tables is cleared in the purge transaction, and every
 * way in is closed: an envelope from the account is refused by name before it is
 * read (`sender-purged`, permanent, logged without ids); the session store
 * refuses to write a session for it; the recipient record and the roster writer
 * skip it.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import nacl from "tweetnacl";
import * as SecureStore from "expo-secure-store";

import { logger } from "@/infrastructure/logger";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import { sessionFromHandshake, type RatchetSessionState } from "@/data/crypto/v2/ratchetSession";
import {
  RatchetSessionStore,
  RatchetSessionStoreError,
} from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { RetryAnswerRepository } from "@/data/repositories/MessageRetryRepository";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { openDirectEnvelope } from "@/core/use-cases/messages/decryptDirectMessage";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import type { Tx } from "@/infrastructure/db";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

beforeAll(() => runRngHealthCheck());

const ROOT_ID = "root-under-test";
const NOW_ISO = "2026-10-30T10:00:00.000Z";
const PURGED_AT = "2026-10-31T00:00:00.000Z";
const ME = "me";

let seed = 0;
function ratchetKeys(): RatchetKeyPair {
  seed += 1;
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

/** A responder's session, as a first message from `deviceId` would create it. */
function session(deviceId: string): RatchetSessionState {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  return sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: ratchetKeys(),
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: deviceId,
    installSalt: nacl.randomBytes(16),
  });
}

let fixture: LocalDbFixture;
let store: RatchetSessionStore;

beforeEach(async () => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  fixture = await makeLocalDb();
  store = new RatchetSessionStore(
    new RatchetSessionRepository(fixture.db as never),
    ROOT_ID,
    new SuiteFloorRepository(fixture.db as never),
  );
});
afterEach(async () => {
  await fixture.close();
});

const handshakeWrite = { kind: "handshake", activate: true } as const;

/** A session stored the way a first message's commit stores it. */
const learn = (user: string, device: string, activate = true) =>
  fixture.db.runInTransaction((tx: Tx) =>
    store.sealInto(tx, {
      peerUserId: user,
      peerDeviceId: device,
      state: session(device),
      nowIso: NOW_ISO,
      write: { kind: "handshake", activate },
    }),
  );

const purge = (uid: string) =>
  fixture.db.runInTransaction(tx => purgeUserLocally(uid, PURGED_AT, tx, ME));

const n = (sql: string, ...args: unknown[]) =>
  (fixture.raw.prepare(sql).get(...(args as never[])) as { n: number }).n;

describe("the purge clears what let this device talk to the account", () => {
  it("deletes every session with every device of theirs, active or retained — and nobody else's", async () => {
    await learn("bob", "b-phone");
    await learn("bob", "b-phone"); // the first is demoted: a retained one beside the active
    await learn("bob", "b-tablet");
    await learn("carol", "c-phone");
    expect(n(`SELECT COUNT(*) AS n FROM ratchet_sessions WHERE peer_user_id = 'bob'`)).toBe(3);

    await purge("bob");

    // MUTATION: leave `DELETE FROM ratchet_sessions` out of the purge.
    expect(n(`SELECT COUNT(*) AS n FROM ratchet_sessions WHERE peer_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM ratchet_sessions WHERE peer_user_id = 'carol'`)).toBe(1);
  });

  it("deletes the suite floors and marks held for every device of theirs — and nobody else's", async () => {
    const floors = new SuiteFloorRepository(fixture.db as never);
    await fixture.db.runInTransaction(async (tx: Tx) => {
      await floors.raise({ userId: "bob", deviceId: "b-phone" }, 2, NOW_ISO, tx);
      await floors.recordPqReplacement({ userId: "bob", deviceId: "b-tablet" }, 1, tx);
      await floors.raise({ userId: "carol", deviceId: "c-phone" }, 2, NOW_ISO, tx);
    });

    await purge("bob");

    // MUTATION: leave `eraseSuiteFloorsForUser` out of the purge — a vanished
    // account's device ids keep a floor and a cap on this device.
    expect(n(`SELECT COUNT(*) AS n FROM peer_device_suite_floor WHERE peer_user_id = 'bob'`)).toBe(
      0,
    );
    expect(
      n(`SELECT COUNT(*) AS n FROM peer_device_suite_floor WHERE peer_user_id = 'carol'`),
    ).toBe(1);
  });

  it("deletes the records of which sender keys were handed to them, in every conversation", async () => {
    const insert = fixture.raw.prepare(
      `INSERT INTO sender_key_recipients
         (conversation_id, epoch, user_id, device_id, session_id, distributed_at)
       VALUES (?, ?, ?, ?, 's', 't')`,
    );
    insert.run("g1", 1, "bob", "b-phone");
    insert.run("g1", 2, "bob", "b-tablet");
    insert.run("g2", 1, "bob", "b-phone");
    insert.run("g1", 1, "carol", "c-phone");

    await purge("bob");

    // MUTATION: leave `DELETE FROM sender_key_recipients` out of the purge.
    expect(n(`SELECT COUNT(*) AS n FROM sender_key_recipients WHERE user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM sender_key_recipients WHERE user_id = 'carol'`)).toBe(1);
  });

  it("deletes the roster versions held for them", async () => {
    const insert = fixture.raw.prepare(
      `INSERT INTO roster_held_versions (user_id, roster_version, held_from) VALUES (?, ?, 't')`,
    );
    insert.run("bob", 1);
    insert.run("bob", 2);
    insert.run("carol", 1);

    await purge("bob");

    // MUTATION: leave `DELETE FROM roster_held_versions` out of the purge.
    expect(n(`SELECT COUNT(*) AS n FROM roster_held_versions WHERE user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM roster_held_versions WHERE user_id = 'carol'`)).toBe(1);
  });

  it("deletes the marks of their sessions dropped with a removed device", async () => {
    const insert = fixture.raw.prepare(
      `INSERT INTO revoked_session_marks
         (peer_user_id, peer_device_id, session_id, sealed_header_keys, dropped_at)
       VALUES (?, ?, ?, 'sealed', ?)`,
    );
    insert.run("bob", "b-old", "s-1", NOW_ISO);
    insert.run("carol", "c-old", "s-2", NOW_ISO);

    await purge("bob");

    // MUTATION: leave `DELETE FROM revoked_session_marks` out of the purge.
    expect(n(`SELECT COUNT(*) AS n FROM revoked_session_marks WHERE peer_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM revoked_session_marks WHERE peer_user_id = 'carol'`)).toBe(
      1,
    );
  });

  it("is idempotent: the boot replay of the purge finds nothing and fails nothing", async () => {
    await learn("bob", "b-phone");
    await purge("bob");
    await purge("bob");
    expect(n(`SELECT COUNT(*) AS n FROM ratchet_sessions WHERE peer_user_id = 'bob'`)).toBe(0);
  });
});

describe("the ledgers that remembered the account go too", () => {
  const handshake = (peer: string, spk: string) =>
    fixture.raw
      .prepare(
        `INSERT INTO answered_handshakes (spk_id, session_id, peer_user_id, peer_device_id, answered_at)
         VALUES (?, 's', ?, 'd', 't')`,
      )
      .run(spk, peer);

  it("deletes the handshakes answered with their devices, the retry answers given them and the reset log", async () => {
    handshake("bob", "spk-1");
    handshake("carol", "spk-2");
    fixture.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('m1', 'g1', 'me', 'x', 't')`,
      )
      .run();
    const answer = fixture.raw.prepare(
      `INSERT INTO retry_answers
         (message_id, version_id, requester_device_id, requester_user_id, request_id, kind, answered_at)
       VALUES ('m1', 'v1', ?, ?, 'r', 'resend', 't')`,
    );
    answer.run("b-phone", "bob");
    answer.run("c-phone", "carol");
    const reset = fixture.raw.prepare(
      `INSERT INTO session_reset_log (requester_user_id, requester_device_id, at) VALUES (?, 'd', 't')`,
    );
    reset.run("bob");
    reset.run("carol");

    await purge("bob");

    // MUTATION: leave any one of the three deletes out of the purge.
    expect(n(`SELECT COUNT(*) AS n FROM answered_handshakes WHERE peer_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM retry_answers WHERE requester_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM session_reset_log WHERE requester_user_id = 'bob'`)).toBe(
      0,
    );
    expect(n(`SELECT COUNT(*) AS n FROM answered_handshakes WHERE peer_user_id = 'carol'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM retry_answers WHERE requester_user_id = 'carol'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM session_reset_log WHERE requester_user_id = 'carol'`)).toBe(
      1,
    );
  });

  it("keeps the debt to move a group's chain past a member who left, which the purge does not pay", async () => {
    // A row there is an action this device owes the GROUP, and a vanished member
    // who left unsigned is exactly who it is owed for. The drain pays it from the
    // server's word and the chain, and deletes the row when it does.
    fixture.raw
      .prepare(
        `INSERT INTO group_departure_owed (conversation_id, user_id, recorded_at) VALUES (?, ?, 't')`,
      )
      .run("g1", "bob");
    fixture.raw
      .prepare(
        `INSERT INTO group_departure_owed (conversation_id, user_id, recorded_at) VALUES (?, ?, 't')`,
      )
      .run("g1", "carol");

    await purge("bob");

    // MUTATION: delete `group_departure_owed` rows of the account in the purge.
    expect(await new GroupDepartureOwedRepository(fixture.db as never).list()).toEqual([
      { conversationId: "g1", userId: "bob", recordedAt: "t", nextCheckAt: null },
      { conversationId: "g1", userId: "carol", recordedAt: "t", nextCheckAt: null },
    ]);
  });

  it("still owes the departure of an account that vanished when its removal is announced after the purge", async () => {
    fixture.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('g1', 'GROUP', 'me', 't', 't')`,
      )
      .run();
    fixture.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES ('g1:me', 'g1', 'me', 't')`,
      )
      .run();
    await purge("bob");
    await fixture.db.runInTransaction(tx =>
      new GroupDepartureOwedRepository(fixture.db as never).owe("g1", "bob", ME, NOW_ISO, tx),
    );
    // MUTATION: refuse a purged account in `GroupDepartureOwedRepository.owe` —
    // the chain would keep listing a member nobody dropped.
    expect(n(`SELECT COUNT(*) AS n FROM group_departure_owed WHERE user_id = 'bob'`)).toBe(1);
  });
});

describe("none of it is made again", () => {
  it("an envelope from the account is refused by name before it is read, and logged without ids", async () => {
    await purge("bob");
    // Bytes that are not an envelope at all: read, they would be `malformed`.
    // Nothing is read, no key is opened and no prekey touched — every dep but
    // the session store throws if used.
    const touched = () => {
      throw new Error("a dependency was used for an envelope from a vanished account");
    };
    const deps = {
      sessions: store,
      authenticateInitiator: touched,
      judgeSendingDevice: touched,
      prekeySecrets: new Proxy({}, { get: touched }),
      selfDeviceId: "me-phone",
      wrapKey: new Uint8Array(32),
      installSalt: new Uint8Array(16),
      domain: "msg",
    } as never;
    const open = (sender: string) =>
      openDirectEnvelope(
        new Uint8Array([1, 2, 3]),
        { senderUserId: sender, nowMs: Date.parse(NOW_ISO), via: "fresh" },
        deps,
      );

    // MUTATION: drop the look at the tombstone from `openDirectEnvelope`.
    expect(await open("bob")).toEqual({ ok: false, reason: "sender-purged" });
    expect(logger.warn).toHaveBeenCalledWith("ratchetSession.open_refused_sender_purged");
    // The same bytes from anyone else are read, and are what they are.
    expect(await open("carol")).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("a session is not stored for the account, though an open got as far as its commit", async () => {
    await purge("bob");
    // A purge that committed between an open and its commit. MUTATION: drop the
    // tombstone check from `RatchetSessionStore.sealInto`.
    await expect(
      fixture.db.runInTransaction((tx: Tx) =>
        store.sealInto(tx, {
          peerUserId: "bob",
          peerDeviceId: "b-phone",
          state: session("b-phone"),
          nowIso: NOW_ISO,
          write: handshakeWrite,
          handshakes: [{ spkId: "spk-1", sessionId: "s", handshakeId: null }],
        }),
      ),
    ).rejects.toBeInstanceOf(RatchetSessionStoreError);
    // The whole commit rolled back: no session, and the handshake not recorded
    // as answered (the prekey it names is spent in the same transaction).
    expect(n(`SELECT COUNT(*) AS n FROM ratchet_sessions WHERE peer_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM answered_handshakes WHERE peer_user_id = 'bob'`)).toBe(0);
    // Another account's session is made as before.
    await learn("carol", "c-phone");
    expect(n(`SELECT COUNT(*) AS n FROM ratchet_sessions WHERE peer_user_id = 'carol'`)).toBe(1);
  });

  it("no handshake is recorded as answered, no retry answer and no reset is logged for the account", async () => {
    await purge("bob");
    const sessions = new RatchetSessionRepository(fixture.db as never);
    fixture.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('m1', 'g1', 'me', 'x', 't')`,
      )
      .run();
    const retry = new RetryAnswerRepository(fixture.db as never);
    await fixture.db.runInTransaction(async tx => {
      for (const peer of ["bob", "carol"]) {
        await sessions.recordHandshake(
          {
            spkId: `spk-${peer}`,
            sessionId: "s",
            handshakeId: null,
            peerUserId: peer,
            peerDeviceId: "d",
            answeredAt: "t",
          },
          tx,
        );
        await retry.record(
          {
            messageId: "m1",
            versionId: "v1",
            requesterDeviceId: `${peer}-phone`,
            requesterUserId: peer,
            requestId: "r",
            kind: "resend",
          },
          "t",
          tx,
        );
        await retry.recordReset(peer, "d", "t", tx);
      }
    });
    // MUTATION: drop the tombstone check from any one of the three writers.
    expect(n(`SELECT COUNT(*) AS n FROM answered_handshakes WHERE peer_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM retry_answers WHERE requester_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM session_reset_log WHERE requester_user_id = 'bob'`)).toBe(
      0,
    );
    expect(n(`SELECT COUNT(*) AS n FROM answered_handshakes WHERE peer_user_id = 'carol'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM retry_answers WHERE requester_user_id = 'carol'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM session_reset_log WHERE requester_user_id = 'carol'`)).toBe(
      1,
    );
  });

  it("no record of a sender key handed to them is written", async () => {
    await purge("bob");
    const repo = new SenderKeyRecipientRepository(fixture.db as never);
    const row = (user: string) => ({
      conversation_id: "g1",
      epoch: 1,
      user_id: user,
      device_id: "d",
      session_id: "s",
      distributed_at: "t",
      refused_at: null,
      from_message_number: 0,
    });
    await fixture.db.runInTransaction(async tx => {
      await repo.record([row("bob"), row("carol")], tx);
    });
    // MUTATION: drop the tombstone check from `SenderKeyRecipientRepository.record`.
    expect(n(`SELECT COUNT(*) AS n FROM sender_key_recipients WHERE user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM sender_key_recipients WHERE user_id = 'carol'`)).toBe(1);
  });

  it("a roster for them is not stored, and with it no held version", async () => {
    await purge("bob");
    const repo = new PeerTrustRepository(fixture.db as never);
    const roster = (peer: string) => ({
      peer_user_id: peer,
      roster_version: 1,
      roster_blob: "b",
      account_sig: "s",
      cosig: "c",
      expires_at: "2027-01-01T00:00:00.000Z",
      fetched_at: NOW_ISO,
    });
    const landed = await fixture.db.runInTransaction(async tx => ({
      bob: await repo.acceptRoster(roster("bob"), tx),
      carol: await repo.acceptRoster(roster("carol"), tx),
    }));
    // MUTATION: drop the tombstone check from `PeerTrustRepository.acceptRoster`.
    expect(landed).toEqual({ bob: false, carol: true });
    expect(n(`SELECT COUNT(*) AS n FROM peer_rosters WHERE peer_user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM roster_held_versions WHERE user_id = 'bob'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM roster_held_versions WHERE user_id = 'carol'`)).toBe(1);
  });
});
