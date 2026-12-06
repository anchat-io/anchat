/**
 * A contact vanishes: the vanishing device tells each
 * active contact with `dm.control account.vanishing` (the request it signed for
 * the server) and sends `account.vanish` behind those rows, 120 s at most; a
 * contact verifies the statement under the roster it holds for them, and only
 * then closes the relation, erases the DM, revokes its doors and purges the
 * account. A door's `ACCOUNT_VANISHED { proof }` goes through the same judge.
 */
import nacl from "tweetnacl";

import { vanishAccount, VANISH_TELLS_CONTACTS_MS } from "@/core/use-cases/settings";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import {
  applyAccountVanishing,
  erasePeerVanished,
  makePeerVanished,
} from "@/core/use-cases/dm/peerVanished";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { logger } from "@/infrastructure/logger";
import {
  genesis,
  serverClockAt,
  SERVER_NOW,
  testAccount,
  testDevice,
  wireOf,
} from "../helpers/rosterChain";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { ServedRosterVerifier } from "@/infrastructure/delivery/servedRosterVerifier";
import { contactState, deliver, goLive, makeParty, wiped, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ALICE = "11111111-1111-4111-8111-111111111111";
const alice = testAccount(ALICE, 0x17);
const aliceDevice = testDevice(alice, `dev-${ALICE}`, 0x51);
const imposter = testDevice(alice, `dev-${ALICE}`, 0x61);
const aliceRoster = genesis(alice, aliceDevice);
const SIGNED_AT = new Date("2026-09-28T10:00:00.000Z");
/** The credential Alice's deposits are proved under: what the contact judges the vanish with. */
const aliceKeys = {
  deviceId: aliceDevice.deviceId,
  suite: CURRENT_SUITE.id,
  ed25519Pub: aliceDevice.credential.ed25519Pub,
  x25519Pub: aliceDevice.credential.x25519Pub,
  mlkemPub: aliceDevice.credential.mlkemPub,
};

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

async function befriend(A: Party, B: Party): Promise<string> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  // The requester hands its own doors and call grant over once the accept lands
  // (acceptDm applyIncomingAccept): the friendship is complete when it arrives.
  await deliver(A, B);
  return conversationId;
}

function vanish(A: Party, signer = aliceDevice) {
  return vanishAccount(
    {
      userId: A.userId,
      suite: CURRENT_SUITE.id,
      deviceId: A.deviceId,
      deviceSecretKey: signer.secretKey,
      rosterVersion: aliceRoster.rosterVersion,
      credential: {
        ed25519_pub: toBase64(aliceDevice.credential.ed25519Pub),
        x25519_pub: toBase64(aliceDevice.credential.x25519Pub),
        mlkem_pub: toBase64(aliceDevice.credential.mlkemPub),
      },
    },
    {
      db: A.db as never,
      outbox: A.deps.outbox as never,
      contacts: A.doors,
      groups: { handOverOwned: async () => [] },
      now: () => SIGNED_AT,
    },
  );
}

async function pair() {
  const A = makeParty(ALICE);
  const B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  const conversationId = await befriend(A, B);
  // Bob holds Alice's verified roster, as the door reads left it.
  B.heldRosters.set(A.userId, wireOf(aliceRoster));
  return { A, B, conversationId };
}

const purged = (p: Party, uid: string) =>
  !!p.db.raw.prepare(`SELECT 1 FROM purged_users WHERE user_id = ?`).get(uid);

beforeEach(() => jest.clearAllMocks());

describe("the vanishing device", () => {
  it("tells every active contact, then sends the vanish behind those rows, 120 s at most", async () => {
    const { A, B } = await pair();
    const C = makeParty("carol");
    await goLive(C);
    // A request Alice made and nobody answered: not a contact, told nothing.
    await requestDm(
      { peerUserId: C.userId, door: { via: "intro", door: introOf(C), peerTier: "FREE" } },
      A.deps,
    );

    const { heldUntil } = await vanish(A);
    const told = A.ops("dm.control").filter(q => q.payload.type === "account.vanishing");
    // MUTATION: telling every relation (or none) → a stranger learns, or a contact never does.
    expect(told.map(q => q.payload.peer_user_id)).toEqual([B.userId]);
    expect(told[0].payload.body).toMatchObject({
      vanish_at: SIGNED_AT.toISOString(),
      device_id: A.deviceId,
      roster_version: aliceRoster.rosterVersion,
    });
    const [row] = A.ops("account.vanish");
    // MUTATION: the vanish not waiting for the deposits → the server deletes
    // the mailboxes before a contact is told.
    expect(row.parent_ids).toEqual(told.map(q => q.outbox_id));
    expect(row.parent_deadline_at).toBe(
      new Date(SIGNED_AT.getTime() + VANISH_TELLS_CONTACTS_MS).toISOString(),
    );
    // The caller's confirm wait is bounded by this.
    // MUTATION: heldUntil not returned → the Settings vanish gives up at 60 s on
    // a row its parents may hold for 120 s.
    expect(heldUntil).toBe(row.parent_deadline_at);
  });
});

describe("the contact that is told", () => {
  it("verifies the statement under the roster it holds, then erases the DM and the account", async () => {
    const { A, B, conversationId } = await pair();
    await vanish(A);
    expect(await deliver(A, B, aliceKeys)).toBe(1);
    // MUTATION: no applier for account.vanishing (or the DM erase left in the
    // server's account.purged) → the vanished contact's chat stays.
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(wiped(B, conversationId)).toBe(true);
    expect(purged(B, A.userId)).toBe(true);
    // The doors Bob handed Alice are closed, ids only.
    expect(B.ops("door.revoke")).toHaveLength(1);
    expect(logger.info).toHaveBeenCalledWith("peer_vanish.applied", {
      via: "deposit",
      outcome: "erased",
    });
  });

  it("a statement no key of theirs signed erases nothing", async () => {
    const { A, B, conversationId } = await pair();
    await vanish(A, imposter);
    await deliver(A, B, aliceKeys);
    // MUTATION: the signature not checked → anyone who reaches a door can erase a chat.
    expect(contactState(B, A.userId)?.state).toBe("active");
    expect(wiped(B, conversationId)).toBe(false);
    expect(purged(B, A.userId)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("peer_vanish.unverifiable", {
      via: "deposit",
      reason: "the signature does not verify",
    });
  });

  it("carries no credential keys: the keys' hash, judged with the credential the certificate proved", async () => {
    const { A } = await pair();
    await vanish(A);
    const [told] = A.ops("dm.control").filter(q => q.payload.type === "account.vanishing");
    const body = (told.payload as { body: Record<string, unknown> }).body;
    // MUTATION (the keys carried again): ML-KEM's 1184 bytes, a control no size holds.
    expect(body.credential).toBeUndefined();
    expect(typeof body.keys_hash).toBe("string");
  });

  it("a keys hash the proven credential does not answer is refused by name, erasing nothing", async () => {
    const { A, B, conversationId } = await pair();
    await vanish(A);
    // Another device's keys under Alice's device id, or none proved at all.
    await deliver(A, B, { ...aliceKeys, ed25519Pub: imposter.credential.ed25519Pub });
    expect(contactState(B, A.userId)?.state).toBe("active");
    expect(wiped(B, conversationId)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("dm_event.credential_unknown", {
      type: "account.vanishing",
    });
  });

  it("a deposit whose certificate proved no credential is refused by name", async () => {
    const { A, B } = await pair();
    await vanish(A);
    await deliver(A, B);
    expect(contactState(B, A.userId)?.state).toBe("active");
    expect(logger.warn).toHaveBeenCalledWith("dm_event.credential_unknown", {
      type: "account.vanishing",
    });
  });

  it("a door's ACCOUNT_VANISHED proof is judged the same, then erased the same", async () => {
    const { A, B, conversationId } = await pair();
    const nonce = new Uint8Array(16).fill(9);
    const timestamp = SIGNED_AT.toISOString();
    const { vanishBytes } = await import("@/data/crypto/v2/deviceActionSignatures");
    const sig = nacl.sign.detached(
      vanishBytes({
        suite: CURRENT_SUITE.id,
        userId: A.userId,
        rosterVersion: 1,
        nonce,
        timestamp,
      }),
      aliceDevice.secretKey,
    );
    const statement = {
      user_id: A.userId,
      device_id: A.deviceId,
      roster_version: aliceRoster.rosterVersion,
      nonce: toBase64(nonce),
      timestamp,
      device_sig: toBase64(sig),
      credential: {
        suite: CURRENT_SUITE.id,
        ed25519_pub: toBase64(aliceDevice.credential.ed25519Pub),
        x25519_pub: toBase64(aliceDevice.credential.x25519Pub),
        mlkem_pub: toBase64(aliceDevice.credential.mlkemPub),
      },
    };
    const asked: number[] = [];
    const peerVanished = makePeerVanished({
      ...B.deps,
      rosters: { heldRoster: async () => null },
      rosterAt: async (_u, _links, version) => {
        asked.push(version);
        return aliceRoster;
      },
    });
    // A proof for someone else erases nothing.
    await peerVanished.vanished({
      userId: A.userId,
      proof: { statement: { ...statement, user_id: "x" }, links: [] },
    });
    expect(contactState(B, A.userId)?.state).toBe("active");

    await peerVanished.vanished({ userId: A.userId, proof: { statement, links: [] } });
    // MUTATION: the roster asked at another version than the statement's → never verified.
    expect(asked).toEqual([aliceRoster.rosterVersion]);
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(wiped(B, conversationId)).toBe(true);
    expect((await readContact(B.db as never, A.userId))?.state).toBe("closed");
  });
});

/** Alice's door statement for `makePeerVanished`, signed by her device. */
async function doorStatement(A: Party) {
  const nonce = new Uint8Array(16).fill(9);
  const timestamp = SIGNED_AT.toISOString();
  const { vanishBytes } = await import("@/data/crypto/v2/deviceActionSignatures");
  const sig = nacl.sign.detached(
    vanishBytes({ suite: CURRENT_SUITE.id, userId: A.userId, rosterVersion: 1, nonce, timestamp }),
    aliceDevice.secretKey,
  );
  return {
    user_id: A.userId,
    device_id: A.deviceId,
    roster_version: aliceRoster.rosterVersion,
    nonce: toBase64(nonce),
    timestamp,
    device_sig: toBase64(sig),
    credential: {
      suite: CURRENT_SUITE.id,
      ed25519_pub: toBase64(aliceDevice.credential.ed25519Pub),
      x25519_pub: toBase64(aliceDevice.credential.x25519Pub),
      mlkem_pub: toBase64(aliceDevice.credential.mlkemPub),
    },
  };
}

/** One outbox row of Bob's with a copy in each state, to Alice and to Bob's own sibling. */
function queueCopies(B: Party, peer: string) {
  B.db.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, enqueued_at,
                           next_attempt_at, user_id)
       VALUES ('ob-q', 'dm.send', 'k-q', '{}', 'PENDING', ?, ?, ?)`,
    )
    .run("2026-11-21T09:00:00.000Z", "2026-11-21T11:00:00.000Z", B.userId);
  const job = B.db.raw.prepare(
    `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device, mailbox_id,
                               own_copy, not_before_ms, state, blob, sealed_at_ms,
                               next_attempt_ms, awaiting_since_ms)
     VALUES (?, 'ob-q', ?, ?, 'mb', ?, 0, ?, ?, ?, ?, ?)`,
  );
  job.run("j-planned", peer, "a-1", 0, "PLANNED", null, null, 99, null);
  job.run("j-sealed", peer, "a-2", 0, "SEALED", "AQID", 5, 99, null);
  job.run("j-awaiting", peer, "a-3", 0, "AWAITING_DOOR", null, null, null, 7);
  job.run("j-landed", peer, "a-4", 0, "DEPOSITED", null, null, null, null);
  job.run("j-own", B.userId, "b-2", 1, "PLANNED", null, null, 99, null);
}

const jobRows = (p: Party) =>
  p.db.raw
    .prepare(
      `SELECT job_id, state, refusal, blob, sealed_at_ms, next_attempt_ms, awaiting_since_ms
         FROM deposit_jobs ORDER BY job_id`,
    )
    .all() as Array<Record<string, unknown>>;

const verifiedAt = (p: Party, uid: string) =>
  (
    p.db.raw
      .prepare(`SELECT vanish_verified_at AS v FROM purged_users WHERE user_id = ?`)
      .get(uid) as { v: string | null } | undefined
  )?.v;

describe("after the erase", () => {
  it("the copies still queued to them are refused by name, in the erase's transaction", async () => {
    const { A, B } = await pair();
    queueCopies(B, A.userId);
    await vanish(A);
    await deliver(A, B, aliceKeys);
    const refused = { state: "REFUSED", refusal: "account-vanished", blob: null };
    // MUTATION (not refused): each copy meets the door's ACCOUNT_VANISHED again on its backoff.
    expect(jobRows(B)).toEqual([
      expect.objectContaining({ job_id: "j-awaiting", ...refused, awaiting_since_ms: null }),
      // A copy that landed stays landed; this account's own copy is not theirs.
      expect.objectContaining({ job_id: "j-landed", state: "DEPOSITED", refusal: null }),
      expect.objectContaining({ job_id: "j-own", state: "PLANNED", refusal: null }),
      expect.objectContaining({ job_id: "j-planned", ...refused, next_attempt_ms: null }),
      expect.objectContaining({ job_id: "j-sealed", ...refused, sealed_at_ms: null }),
    ]);
    // Their row is due now, and the flusher told after the commit.
    const row = B.db.raw
      .prepare(`SELECT next_attempt_at FROM outbox WHERE outbox_id = 'ob-q'`)
      .get() as { next_attempt_at: string | null };
    expect(row.next_attempt_at).toBeNull();
    expect(B.db.emitted.map(e => e.topic)).toContain("outbox_changed");
    // The record that THIS device verified the vanish.
    expect(verifiedAt(B, A.userId)).toBe(new Date(B.clock.now).toISOString());
  });

  it("an erase that rolls back leaves every copy as it was", async () => {
    const { A, B } = await pair();
    queueCopies(B, A.userId);
    const before = jobRows(B);
    await expect(
      B.db.runInTransaction(async tx => {
        await erasePeerVanished(
          tx as never,
          B.deps,
          A.userId,
          SIGNED_AT.toISOString(),
          new Uint8Array(),
        );
        throw new Error("after the erase");
      }),
    ).rejects.toThrow("after the erase");
    expect(jobRows(B)).toEqual(before);
    expect(purged(B, A.userId)).toBe(false);
  });

  it("a door's later ACCOUNT_VANISHED is answered by the record, the roster not asked", async () => {
    const { A, B } = await pair();
    await vanish(A);
    await deliver(A, B, aliceKeys);
    const asked: number[] = [];
    const peerVanished = makePeerVanished({
      ...B.deps,
      rosters: { heldRoster: async () => null },
      rosterAt: async (_u, _links, version) => {
        asked.push(version);
        return null;
      },
    });
    // Any proof the server serves: the vanish was verified once, under the roster held then.
    const verdict = await peerVanished.vanished({ userId: A.userId, proof: { links: [] } });
    // MUTATION (the record not read): "no verified roster is held for them", retried for ever.
    expect(verdict).toBe("vanished");
    expect(asked).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith("peer_vanish.already_applied", { via: "door" });
    expect(logger.warn).not.toHaveBeenCalledWith("peer_vanish.unverifiable", expect.anything());
  });

  it("a second copy of the notice is already applied, not unverifiable", async () => {
    const { A, B } = await pair();
    await vanish(A);
    await deliver(A, B, aliceKeys);
    const [told] = A.ops("dm.control").filter(q => q.payload.type === "account.vanishing");
    const outcome = await B.db.runInTransaction(tx =>
      applyAccountVanishing(
        {
          sender: { userId: A.userId, deviceId: A.deviceId },
          senderCredential: aliceKeys,
        } as never,
        tx as never,
        { ...B.deps, rosters: { heldRoster: async () => null } },
        (told.payload as { body: unknown }).body,
      ),
    );
    // MUTATION (judged again): the roster went with the erase — "unverifiable", a warning.
    expect(outcome).toBe("already-applied");
  });

  it("on the server's word alone, a door's claim is still judged by its proof", async () => {
    const { A, B } = await pair();
    await B.db.runInTransaction(tx =>
      purgeUserLocally(A.userId, SIGNED_AT.toISOString(), tx as never, B.userId),
    );
    expect(purged(B, A.userId)).toBe(true);
    // MUTATION (written on the server's word): a server could have every claim believed.
    expect(verifiedAt(B, A.userId)).toBeNull();
    const peerVanished = makePeerVanished({
      ...B.deps,
      rosters: { heldRoster: async () => null },
      rosterAt: async () => null,
    });
    const verdict = await peerVanished.vanished({
      userId: A.userId,
      proof: { statement: await doorStatement(A), links: [] },
    });
    expect(verdict).toBe("unverifiable");
    // No roster held: the groups' own pins are asked, and a party follows none.
    expect(logger.warn).toHaveBeenCalledWith("peer_vanish.unverifiable", {
      via: "door",
      anchor: "group",
      reason: "no group head lists them",
    });
  });
});

describe("the server's word first, the verified vanish after", () => {
  /** Bob's real pin and roster store, and the real judge of a served chain over it. */
  async function bobTrusts(B: Party) {
    const peerTrust = new PeerTrustRepository(B.db as never);
    const verifier = new ServedRosterVerifier({
      selfUserId: B.userId,
      db: B.db as never,
      peerTrust,
      sessions: { deleteForPeerExcept: async () => 0 } as never,
      revokedIds: new RosterRevokedIdRepository(B.db as never),
      clock: serverClockAt(SERVER_NOW),
    });
    // Bob reached Alice through a door: her chain judged, her key pinned, her roster held.
    await verifier.verifyServed(ALICE, {
      links: [{ roster_version: 1, ...wireOf(aliceRoster) }],
      latest_version: 1,
      account_public_key: toBase64(alice.identity.publicKey),
      succession_version: 1,
    });
    expect(await peerTrust.findRoster(ALICE)).not.toBeNull();
    return { peerTrust, verifier };
  }
  const held = (B: Party, table: string) =>
    !!B.db.raw.prepare(`SELECT 1 FROM ${table} WHERE peer_user_id = ?`).get(ALICE);
  const serverPurge = (B: Party) =>
    B.db.runInTransaction(tx =>
      purgeUserLocally(ALICE, SIGNED_AT.toISOString(), tx as never, B.userId),
    );

  it("keeps the pin and the roster for the judge alone while the contact is open", async () => {
    const { B } = await pair();
    const { peerTrust } = await bobTrusts(B);
    await serverPurge(B);
    // MUTATION (forgetPeer on the server's word): the notice that follows is unverifiable.
    expect(held(B, "peer_rosters")).toBe(true);
    expect(held(B, "peer_account_identities")).toBe(true);
    // Hidden from every other reader: never shown, never sent to.
    // MUTATION (NOT_PURGED dropped): a vanished account's kept pin reads as a live peer's.
    expect(await peerTrust.findRoster(ALICE)).toBeNull();
    expect(await peerTrust.findAccountIdentity(ALICE)).toBeNull();
    expect(await peerTrust.findRostersFor([ALICE])).toEqual([]);
    expect(await peerTrust.findAccountIdentitiesFor([ALICE])).toEqual([]);
    expect(await peerTrust.findRosterForVanish(ALICE)).not.toBeNull();
  });

  it("then the verified notice erases the DM and everything kept", async () => {
    const { A, B, conversationId } = await pair();
    const { peerTrust } = await bobTrusts(B);
    await serverPurge(B);
    await vanish(A);
    const [told] = A.ops("dm.control").filter(q => q.payload.type === "account.vanishing");
    const outcome = await B.db.runInTransaction(tx =>
      applyAccountVanishing(
        {
          sender: { userId: A.userId, deviceId: A.deviceId },
          senderCredential: aliceKeys,
        } as never,
        tx as never,
        {
          ...B.deps,
          rosters: { heldRoster: (u, t) => peerTrust.findRosterForVanish(u, t as never) },
        },
        (told.payload as { body: unknown }).body,
      ),
    );
    expect(outcome).toBe("erased");
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(wiped(B, conversationId)).toBe(true);
    expect(verifiedAt(B, A.userId)).not.toBeNull();
    // Everything kept for the judgement goes with the erase.
    expect(held(B, "peer_rosters")).toBe(false);
    expect(held(B, "peer_account_identities")).toBe(false);
  });

  it("then a door's claim with a valid proof is vanished, and everything kept goes", async () => {
    const { A, B, conversationId } = await pair();
    const { verifier } = await bobTrusts(B);
    await serverPurge(B);
    const peerVanished = makePeerVanished({
      ...B.deps,
      rosters: { heldRoster: async () => null },
      rosterAt: (u, links, version) => verifier.rosterAt(u, links, version),
    });
    const verdict = await peerVanished.vanished({
      userId: A.userId,
      proof: { statement: await doorStatement(A), links: [] },
    });
    // MUTATION (rosterAt through the hidden readers): unverifiable, the copy retried for ever.
    expect(verdict).toBe("vanished");
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(wiped(B, conversationId)).toBe(true);
    expect(held(B, "peer_rosters")).toBe(false);
    expect(held(B, "peer_account_identities")).toBe(false);
  });

  it("with no open contact, the server's purge forgets the pin and the roster at once", async () => {
    const { B } = await pair();
    await bobTrusts(B);
    await B.records.put(
      "contact",
      ALICE,
      { ...(await readContact(B.db as never, ALICE))!, state: "closed" },
      B.db.tx() as never,
    );
    await serverPurge(B);
    expect(held(B, "peer_rosters")).toBe(false);
    expect(held(B, "peer_account_identities")).toBe(false);
  });
});
