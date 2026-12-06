/**
 * The device's profile key tables (migration 0170)
 * on real SQLite with the real repository. The sealer is a reversible stand-in
 * for the Keychain-held wrap key (the real one is `secretStore.ts`'s pair); what
 * is under test is the SQL and the one rule the SQL carries: a key is replaced
 * only by a HIGHER epoch.
 */
import {
  ProfileKeyRepository,
  type ProfileKeySealer,
} from "@/data/repositories/ProfileKeyRepository";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

// Not secret, not encryption: it proves the repository seals on the way in and opens on the way out.
const sealer: ProfileKeySealer = {
  seal: async k => "sealed:" + Buffer.from(k).toString("base64"),
  open: async s => {
    if (!s.startsWith("sealed:")) throw new Error("not a sealed key");
    return new Uint8Array(Buffer.from(s.slice(7), "base64"));
  },
};

let db: TestDb;
let repo: ProfileKeyRepository;
const key = (n: number) => new Uint8Array(32).fill(n);

beforeEach(() => {
  db = makeTestDb();
  repo = new ProfileKeyRepository(db, sealer);
});
afterEach(() => db.close());

describe("the account's own root", () => {
  it("is stored sealed, read back whole, and replaced as one row", async () => {
    await db.runInTransaction(tx =>
      repo.saveOwn({ userId: "me", epoch: 1, root: key(1), version: 0, dirty: false }, tx),
    );
    const raw = db.raw
      .prepare(`SELECT root_sealed FROM profile_own WHERE user_id = 'me'`)
      .get() as { root_sealed: string };
    expect(raw.root_sealed.startsWith("sealed:")).toBe(true);
    expect(raw.root_sealed).not.toContain(Buffer.from(key(1)).toString("hex"));
    expect(await repo.getOwnFresh("me")).toEqual({
      userId: "me",
      epoch: 1,
      root: key(1),
      version: 0,
      dirty: false,
    });
    await db.runInTransaction(tx =>
      repo.saveOwn({ userId: "me", epoch: 2, root: key(2), version: 4, dirty: false }, tx),
    );
    expect((await repo.getOwnFresh("me"))?.epoch).toBe(2);
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM profile_own`).get()).toEqual({ n: 1 });
  });

  it("its version only goes up, and an account with no root cannot be marked dirty", async () => {
    await db.runInTransaction(async tx => {
      await repo.saveOwn({ userId: "me", epoch: 1, root: key(1), version: 5, dirty: false }, tx);
      expect(await repo.raiseOwnVersion("me", 3, tx)).toBe(false);
      expect(await repo.raiseOwnVersion("me", 6, tx)).toBe(true);
      expect(await repo.markOwnDirty("me", tx)).toBe(1);
      expect(await repo.markOwnDirty("nobody", tx)).toBe(0);
    });
    const own = await repo.getOwnFresh("me");
    expect(own?.version).toBe(6);
    expect(own?.dirty).toBe(true);
  });

  it("a sealed key that does not open throws; it is not 'no key'", async () => {
    db.raw.prepare(`INSERT INTO profile_own VALUES ('me', 1, 'garbage', 0, 0)`).run();
    await expect(repo.getOwnFresh("me")).rejects.toThrow("not a sealed key");
  });
});

describe("a granted key is replaced only by a higher epoch", () => {
  it("stores the first, ignores an equal and a lower one, takes a higher one", async () => {
    const store = (epoch: number, n: number) =>
      db.runInTransaction(tx =>
        repo.storeInbound(
          { ownerUserId: "bob", tier: PROFILE_TIER_FULL, epoch, key: key(n) },
          "t",
          tx,
        ),
      );
    expect(await store(3, 1)).toBe(true);
    expect(await store(3, 2)).toBe(false);
    expect(await store(2, 3)).toBe(false);
    expect((await repo.getInboundFresh("bob", PROFILE_TIER_FULL))?.key).toEqual(key(1));
    expect(await store(4, 4)).toBe(true);
    const held = await repo.getInboundFresh("bob", PROFILE_TIER_FULL);
    expect([held?.epoch, held?.key]).toEqual([4, key(4)]);
  });

  it("holds the full and the card key of one owner side by side, and lists both for the own-device bundle", async () => {
    await db.runInTransaction(async tx => {
      await repo.storeInbound(
        { ownerUserId: "bob", tier: PROFILE_TIER_FULL, epoch: 1, key: key(1) },
        "t",
        tx,
      );
      await repo.storeInbound(
        { ownerUserId: "bob", tier: PROFILE_TIER_CARD, epoch: 1, key: key(2) },
        "t",
        tx,
      );
    });
    expect((await repo.listInbound()).map(k => [k.ownerUserId, k.tier])).toEqual([
      ["bob", PROFILE_TIER_FULL],
      ["bob", PROFILE_TIER_CARD],
    ]);
  });

  it("deleting an owner's keys also forgets the wants sent for them", async () => {
    await db.runInTransaction(async tx => {
      await repo.storeInbound(
        { ownerUserId: "bob", tier: PROFILE_TIER_CARD, epoch: 1, key: key(1) },
        "t",
        tx,
      );
      await repo.recordWantedOut("bob", PROFILE_TIER_CARD, 0, "t", tx);
      await repo.deleteInboundOf("bob", tx);
    });
    expect(await repo.getInboundFresh("bob", PROFILE_TIER_CARD)).toBeNull();
    expect(await repo.wantedOutAt("bob", PROFILE_TIER_CARD, 0)).toBeNull();
  });
});

describe("one grant per device per epoch, one want per fact", () => {
  const grant = {
    epoch: 2,
    recipientUserId: "bob",
    recipientDeviceId: "dev-b",
    tier: PROFILE_TIER_CARD,
  } as const;

  it("a grant is recorded once; the second record says it already was", async () => {
    expect(await db.runInTransaction(tx => repo.recordGrantedOut(grant, "t", tx))).toBe(true);
    expect(await db.runInTransaction(tx => repo.recordGrantedOut(grant, "t", tx))).toBe(false);
    expect(await repo.hasGrantedOut(grant)).toBe(true);
    expect(await repo.hasGrantedOut({ ...grant, tier: PROFILE_TIER_FULL })).toBe(false);
    expect(await repo.hasGrantedOut({ ...grant, recipientDeviceId: "dev-b2" })).toBe(false);
  });

  it("a new epoch clears the records of older ones and nothing else", async () => {
    await db.runInTransaction(async tx => {
      await repo.recordGrantedOut({ ...grant, epoch: 1 }, "t", tx);
      await repo.recordGrantedOut({ ...grant, epoch: 2 }, "t", tx);
      await repo.deleteGrantsBelow(2, tx);
    });
    expect((await repo.listGrantedOutFor("bob", 1)).length).toBe(0);
    expect((await repo.listGrantedOutFor("bob", 2)).length).toBe(1);
  });

  it("a want is keyed by the epoch held, so a newer lack is a new want; asked again, its time moves", async () => {
    await db.runInTransaction(tx => repo.recordWantedOut("bob", PROFILE_TIER_FULL, 0, "t1", tx));
    expect(await repo.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBe("t1");
    expect(await repo.wantedOutAt("bob", PROFILE_TIER_FULL, 1)).toBeNull();
    // A want asked again records WHEN, so the window is measured from the last ask.
    // MUTATION: `DO NOTHING` back on the conflict keeps "t1" and the device never asks again.
    await db.runInTransaction(tx => repo.recordWantedOut("bob", PROFILE_TIER_FULL, 0, "t2", tx));
    expect(await repo.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBe("t2");
  });

  it("a grant record is forgotten only for the mail that stood for it (its time)", async () => {
    await db.runInTransaction(tx => repo.recordGrantedOut(grant, "t1", tx));
    // A row of an older record (a re-answered want replaced it) forgets nothing.
    // MUTATION: dropping `AND sent_at = ?` deletes the newer record too.
    expect(await db.runInTransaction(tx => repo.forgetGrantedOut(grant, "t0", tx))).toBe(false);
    expect(await repo.hasGrantedOut(grant)).toBe(true);
    expect(await db.runInTransaction(tx => repo.forgetGrantedOut(grant, "t1", tx))).toBe(true);
    expect(await repo.hasGrantedOut(grant)).toBe(false);
  });
});

describe("where this device stands with the keyring, and which requests are its own", () => {
  it("the keyring state is absent until a keyring was merged, and then (epoch, version) of the last one", async () => {
    expect(await repo.getKeyringState("me")).toBeNull();
    await db.runInTransaction(tx => repo.saveKeyringState("me", 2, 5, tx));
    expect(await repo.getKeyringState("me")).toEqual({ epoch: 2, version: 5 });
    await db.runInTransaction(tx => repo.saveKeyringState("me", 3, 1, tx));
    expect(await repo.getKeyringState("me")).toEqual({ epoch: 3, version: 1 });
    // One account's state is not another's.
    expect(await repo.getKeyringState("someone")).toBeNull();
  });

  it("only this account's own PENDING self-request that has not been left counts as a pending join request", async () => {
    const row = db.raw.prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, acceptance_status, requested_by, joined_at, left_at)
       VALUES (?, ?, ?, ?, ?, 't', ?)`,
    );
    row.run("p1", "asked", "me", "PENDING", "me", null); // its own request
    row.run("p2", "invited", "me", "PENDING", "admin", null); // an invitation
    row.run("p3", "invited-blank", "me", "PENDING", null, null); // an invitation, no inviter recorded
    row.run("p4", "withdrawn", "me", "PENDING", "me", "t"); // asked and withdrew
    row.run("p5", "answered", "me", "ACCEPTED", "me", null); // approved
    row.run("p6", "theirs", "other", "PENDING", "other", null); // somebody else's
    row.run("p7", "asked-2", "me", "PENDING", "me", null);
    const list = await db.runInTransaction(tx => repo.listPendingJoinRequests("me", tx));
    // The identity of an attempt is the participant row and its `joined_at`: a re-request after a
    // rejection reuses the row with a fresh `joined_at`, and the re-read bound (`profile-join-reread-bound`)
    // is per attempt.
    expect(list).toEqual([
      { conversationId: "asked", requestKey: "p1|t" },
      { conversationId: "asked-2", requestKey: "p7|t" },
    ]);
  });
  it("the re-read record: absent is null, an upsert replaces the time, and it is keyed by the attempt and the wanter", async () => {
    const req = { conversationId: "asked", requestKey: "p1|t" };
    expect(await repo.joinRereadAt(req, "xavier")).toBeNull();
    await db.runInTransaction(tx =>
      repo.recordJoinReread(req, "xavier", "2026-11-02T10:00:00.000Z", tx),
    );
    await db.runInTransaction(tx =>
      repo.recordJoinReread(req, "xavier", "2026-11-02T11:30:00.000Z", tx),
    );
    expect(await repo.joinRereadAt(req, "xavier")).toBe("2026-11-02T11:30:00.000Z");
    expect(await repo.joinRereadAt(req, "yosef")).toBeNull();
    expect(await repo.joinRereadAt({ ...req, requestKey: "p1|t2" }, "xavier")).toBeNull();
    expect(await repo.joinRereadAt({ ...req, conversationId: "other" }, "xavier")).toBeNull();
  });

  it("pruneJoinAdmins takes the re-read record of an ended or replaced attempt and keeps a live one", async () => {
    db.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, acceptance_status, requested_by, joined_at, left_at)
         VALUES ('p1', 'asked', 'me', 'PENDING', 'me', 't', NULL),
                ('p2', 'ended', 'me', 'ACCEPTED', 'me', 't', NULL)`,
      )
      .run();
    await db.runInTransaction(async tx => {
      await repo.recordJoinReread({ conversationId: "asked", requestKey: "p1|t" }, "x", "t", tx);
      await repo.recordJoinReread({ conversationId: "asked", requestKey: "p1|old" }, "x", "t", tx);
      await repo.recordJoinReread({ conversationId: "ended", requestKey: "p2|t" }, "x", "t", tx);
      await repo.pruneJoinAdmins("me", tx);
    });
    const rows = db.raw
      .prepare(`SELECT conversation_id, request_key FROM profile_join_rereads`)
      .all();
    expect(rows).toEqual([{ conversation_id: "asked", request_key: "p1|t" }]);
  });
});
