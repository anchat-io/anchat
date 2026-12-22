/**
 * A friend made by QR is verified on BOTH phones, and calls between the friends
 * work both ways — over the in-memory
 * delivery double of tests/helpers/w1Party.ts.
 *
 *   shown side  the scanner's sealed request carries its fingerprint (`friend_fp`)
 *               beside the code's secret; the phone that showed the code compares
 *               it with the identity it pinned for the sender and verifies only on
 *               a match, IN the transaction that applied the request (a process killed after that commit cannot leave it unverified);
 *   calls       the request carries only a reply door, so the requester hands its
 *               doors and call grant over when its accept arrives — or the peer
 *               never holds the requester's grant.
 */
import { toBase64, toBase64Url } from "@/data/crypto/utils/encoding";
import { accountFingerprint } from "@/data/crypto/v2/safetyNumber";
import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { applyIncomingRequest, type FriendRequestBody } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { logger } from "@/infrastructure/logger";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { contactState, deliver, goLive, makeParty, type Party } from "../helpers/w1Party";
import { listing, testAccount, wireOf } from "../helpers/rosterChain";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const aliceKey = new Uint8Array(32).fill(3);
const aliceRoot = new Uint8Array(32).fill(4);
const otherKey = new Uint8Array(32).fill(8);
const fpOf = (key: Uint8Array, user: string) =>
  toBase64Url(accountFingerprint(key, aliceRoot, user));

let A: Party;
let B: Party;

beforeEach(async () => {
  jest.clearAllMocks();
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

/** A scan by A of a code B shows, with A's fingerprint as the check's match lets it be sent. */
async function scan(friendFp: string | null) {
  const qr = await B.doors.mintQrDoor();
  await requestByFriendQr(
    {
      userId: B.userId,
      deviceId: B.deviceId,
      door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
      secret: qr.secret,
      fingerprint: toBase64Url(new Uint8Array(30).fill(7)),
    },
    A.deps,
    friendFp,
  );
  return qr;
}

const requestBody = (): FriendRequestBody =>
  (A.queued.find(q => q.op === "dm.request")!.payload as { body: FriendRequestBody }).body;

/** B's own identity as a safety number reads it. */
const bobSelf = () => ({
  userId: B.userId,
  accountPublicKey: new Uint8Array(32).fill(5),
  rootHash: new Uint8Array(32).fill(6),
});

/**
 * B applies A's request with what it holds of A in its tables (the pinned identity, the
 * accepted roster) and its own identity. The verification is B's real repository over its
 * database: what lands, lands in the apply's transaction. `thenThrow`: the transaction fails
 * after the apply (it is rolled back, the verification with it).
 */
async function applyOnB(
  body: Record<string, unknown>,
  pinned: { account_public_key: string; root_hash: string } | null,
  opts: { roster?: boolean; self?: boolean; thenThrow?: boolean; rosterCurrent?: boolean } = {},
) {
  const { roster = true, self = true, thenThrow = false, rosterCurrent = true } = opts;
  if (pinned) {
    B.db.raw
      .prepare(
        `INSERT OR REPLACE INTO peer_account_identities
           (peer_user_id, account_public_key, succession_version, first_seen_at, updated_at, root_hash)
         VALUES (?, ?, 0, '', '', ?)`,
      )
      .run(A.userId, pinned.account_public_key, pinned.root_hash);
  }
  if (roster) {
    const w = wireOf(listing(testAccount(A.userId, 1), ["alice-d1"]));
    B.db.raw
      .prepare(
        `INSERT OR REPLACE INTO peer_rosters
           (peer_user_id, roster_version, roster_blob, account_sig, cosig, expires_at, fetched_at)
         VALUES (?, 1, ?, ?, ?, '', '')`,
      )
      .run(A.userId, w.roster_blob, w.account_sig, w.cosig);
  }
  const repo = new PeerTrustRepository(B.db as never);
  const deps = {
    ...B.deps,
    peerTrust: repo,
    friendVerification: {
      selfIdentity: async () => (self ? bobSelf() : null),
      nowIso: () => new Date(B.clock.now).toISOString(),
    },
  };
  let outcome: string | null = null;
  try {
    outcome = await B.db.runInTransaction(async tx => {
      const r = await applyIncomingRequest(
        {
          type: "dm.request",
          eventId: "ev-1",
          body,
          sender: { userId: A.userId, deviceId: A.deviceId },
          depositedMin: Math.floor(B.clock.now / 60_000),
          mailboxSeq: 1,
          ...(rosterCurrent ? { replyRosterCurrent: true } : {}),
        } as never,
        tx as never,
        deps,
      );
      if (thenThrow) throw new Error("killed inside the apply's transaction");
      return r;
    });
  } catch (err) {
    if (!thenThrow) throw err;
  }
  const verified = B.db.raw
    .prepare(`SELECT peer_user_id FROM peer_verifications`)
    .all()
    .map(r => (r as { peer_user_id: string }).peer_user_id);
  return { outcome, verified };
}

const alicePinned = {
  account_public_key: toBase64(aliceKey),
  root_hash: toBase64(aliceRoot),
};

describe("the scanner's request carries its fingerprint", () => {
  it("puts friend_fp beside friend_secret only when it is given one", async () => {
    await scan(fpOf(aliceKey, A.userId));
    expect(requestBody().friend_fp).toBe(fpOf(aliceKey, A.userId));
    expect(requestBody().friend_secret).toMatch(/^[0-9a-f]{32}$/);
    const second = makeParty("carol");
    await goLive(second);
    const qr = await B.doors.mintQrDoor();
    await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: toBase64Url(new Uint8Array(30).fill(7)),
      },
      second.deps,
      null,
    );
    // MUTATION: friend_fp written whatever the check said — an unverified scan vouches for itself.
    const body = (second.queued.find(q => q.op === "dm.request")!.payload as { body: object }).body;
    expect(body).not.toHaveProperty("friend_fp");
  });
});

describe("the phone that showed the code verifies the scanner", () => {
  it("records the contact verified IN the apply's transaction when the fingerprint matches", async () => {
    await scan(fpOf(aliceKey, A.userId));
    // The apply's transaction failing after it: the verification goes with the request.
    const rolledBack = await applyOnB(
      requestBody() as unknown as Record<string, unknown>,
      alicePinned,
      { thenThrow: true },
    );
    expect(rolledBack.verified).toEqual([]);
    expect(contactState(B, A.userId)).toBeUndefined();
    // The apply's commit and nothing after it: no job is left to a process that may die.
    const { outcome, verified } = await applyOnB(
      requestBody() as unknown as Record<string, unknown>,
      alicePinned,
    );
    expect(outcome).toBe("auto-accepted");
    // MUTATION: the closure-only job — recorded after the commit, so a process
    //   killed between the two leaves the contact unverified for ever.
    // MUTATION: friend_fp ignored on auto-accept — only the scanner's side verifies.
    expect(verified).toEqual([A.userId]);
    expect(logger.info).toHaveBeenCalledWith("friend_qr.shown_side_verification", {
      recorded: true,
    });
  });

  it.each([
    ["no-roster", { roster: false }, alicePinned],
    ["no-self-identity", { self: false }, alicePinned],
    // An identity with no root never reaches the record: the fingerprint check says it first.
  ] as const)(
    "%s: a named non-recording, and the request is applied all the same",
    async (why, opts, pinned) => {
      await scan(fpOf(aliceKey, A.userId));
      const { outcome, verified } = await applyOnB(
        requestBody() as unknown as Record<string, unknown>,
        pinned,
        opts,
      );
      // MUTATION: verifyPeer's throw kept — the request's apply is rolled back with it.
      expect(outcome).toBe("auto-accepted");
      expect(contactState(B, A.userId)?.state).toBe("active");
      expect(verified).toEqual([]);
      // MUTATION: returned in silence — "not recorded" and "never asked" look the same.
      expect(logger.warn).toHaveBeenCalledWith("friend_qr.verify_not_recorded", {
        side: "shown",
        why,
      });
    },
  );

  it("records nothing, and says so by name, when the reply door's chain was not judged current", async () => {
    await scan(fpOf(aliceKey, A.userId));
    const { outcome, verified } = await applyOnB(
      requestBody() as unknown as Record<string, unknown>,
      alicePinned,
      { rosterCurrent: false },
    );
    // The friendship still stands, unverified.
    expect(outcome).toBe("auto-accepted");
    // MUTATION: not asked — a scanner is recorded verified over a stale or refused chain.
    expect(verified).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("friend_qr.verify_unavailable", {
      side: "shown",
      reason: "roster-not-current",
    });
  });

  it("records nothing, and says so by name, when the identity pinned is another", async () => {
    await scan(fpOf(aliceKey, A.userId));
    const { outcome, verified } = await applyOnB(
      requestBody() as unknown as Record<string, unknown>,
      { account_public_key: toBase64(otherKey), root_hash: toBase64(aliceRoot) },
    );
    // The friendship still stands: the request was accepted, only the vouching is withheld.
    expect(outcome).toBe("auto-accepted");
    // MUTATION: a mismatch verified — the phone that read the code, answering with another identity, is vouched for.
    expect(verified).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith("friend_qr.fingerprint_mismatch", expect.any(Error), {
      side: "shown",
      why: "fingerprint",
    });
  });

  it("records nothing, and says so, when no identity is pinned for the sender", async () => {
    await scan(fpOf(aliceKey, A.userId));
    const { verified } = await applyOnB(requestBody() as unknown as Record<string, unknown>, null);
    expect(verified).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("friend_qr.verify_unavailable", {
      side: "shown",
      reason: "no-identity",
    });
  });

  it("a request without a fingerprint verifies no one", async () => {
    await scan(null);
    const { outcome, verified } = await applyOnB(
      requestBody() as unknown as Record<string, unknown>,
      alicePinned,
    );
    expect(outcome).toBe("auto-accepted");
    expect(verified).toEqual([]);
  });

  it("a fingerprint is believed only with a secret this device drew", async () => {
    await scan(fpOf(aliceKey, A.userId));
    const { outcome, verified } = await applyOnB(
      { ...requestBody(), friend_secret: "c".repeat(32) } as unknown as Record<string, unknown>,
      alicePinned,
    );
    // MUTATION: friend_fp read outside the QR branch — anyone could ask to be verified.
    expect(outcome).toBe("requested-in");
    expect(verified).toEqual([]);
  });

  it("refuses a malformed fingerprint as a malformed request, never as 'unverified'", async () => {
    await scan(fpOf(aliceKey, A.userId));
    for (const friend_fp of [42, "", "not-a-fingerprint", toBase64Url(new Uint8Array(29))]) {
      // MUTATION: the field accepted unparsed — a sender claims an identity and names none.
      const { outcome } = await applyOnB(
        { ...requestBody(), friend_fp } as unknown as Record<string, unknown>,
        alicePinned,
      );
      expect(outcome).toBe("dropped-malformed");
    }
  });
});

describe("calls between friends made by QR work both ways", () => {
  const ringKeyOf = async (p: Party, peer: string) =>
    (await p.doors.listContacts(["active"])).find(h => h.peerUserId === peer)?.contact
      .peer_ring_key;

  it("the requester hands its doors and ring key over when the accept arrives", async () => {
    const { conversationId } = await (async () => {
      const qr = await scan(null);
      await deliver(A, B);
      expect(qr.door_id).toBeTruthy();
      return { conversationId: requestBody().conversation_id };
    })();
    await deliver(B, A);
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: conversationId });
    // The acceptor's ring key reached the requester (it always did)...
    expect(await ringKeyOf(A, B.userId)).toBeDefined();
    // ...and the requester's hand-over is queued with the activation.
    const handovers = A.ops("dm.control").filter(
      q => (q.payload as { type: string }).type === "door.handover",
    );
    // MUTATION: the activation not handing over — B never holds A's ring key and doors.
    // Two: A's new door with its ring key, and its intro door, one control each.
    expect(handovers).toHaveLength(2);
    expect(await B.doors.openDoorFor(A.userId)).not.toBeNull();
    expect(await ringKeyOf(B, A.userId)).toBeUndefined();
    await deliver(A, B);
    expect(await ringKeyOf(B, A.userId)).toBeDefined();
  });

  it("an accept by the user (the ordinary request) hands over the same way", async () => {
    const { conversationId } = await (async () => {
      const qr = await scan(null);
      void qr;
      return { conversationId: requestBody().conversation_id };
    })();
    // The scan reaches B unaccepted: a plain request through the code's door.
    await B.db.runInTransaction(async tx => {
      await B.doors.takeQrBySecret(tx as never, requestBody().friend_secret!, 0);
    });
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    await deliver(B, A);
    expect(
      A.ops("dm.control").filter(q => (q.payload as { type: string }).type === "door.handover"),
    ).toHaveLength(2);
  });
});
