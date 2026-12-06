/**
 * The group log's pieces in isolation: the drawer of a member secret, the log's
 * pairwise controls, the member-side encodings (boxes, slots, requests, offers), the `full` flag
 * of a clear, the admin layer's removal nonce, and the rules only a log admits (`groupLog`: keys,
 * rejoin, offer), and that only the owner deletes, on a log as on the old chain.
 */
import {
  ed25519PublicKey,
  ed25519Sign,
  glogMemberKeys,
  glogRecoveryKeys,
  randomBytes,
  sha256,
} from "@/data/crypto/core";
import {
  decodeClearBody,
  encodeClearBody,
  entrySizeAllowed,
  GlogWireError,
  ZERO_HASH,
} from "@/data/crypto/v2/glogWire";
import { decodeAdminLayer, encodeAdminLayer, signKeysClaim } from "@/data/crypto/v2/glogState";
import {
  decodeOwnerOffer,
  decodeRejoinRequest,
  DOOR_BOX_BYTES,
  encodeOwnerOffer,
  encodeRejoinRequest,
  indexClaimMessage,
  sealIndexEntry,
  openDoorBox,
  openRejoinBox,
  openSlot,
  ownerOfferMessage,
  REJOIN_BOX_BYTES,
  signOwnerOffer,
  sealDoorBox,
  sealRejoinBox,
  sealSlot,
  signRejoinRequest,
  verifyOwnerOffer,
  verifyRejoinRequestSignature,
} from "@/data/crypto/v2/glogMember";
import { judgeLink, groupStateOf } from "@/data/crypto/v2/groupRules";
import { drawerShouldDraw, DRAW_FALLBACK_MS } from "@/infrastructure/grouplog/GroupLogMemberKeys";
import {
  groupLogControlFields,
  GroupLogControlMalformedError,
  readGroupLogControl,
} from "@/infrastructure/grouplog/control";
import { recordFromSecret } from "@/infrastructure/grouplog/GroupLogBuilder";
import {
  GroupLogIndex,
  INDEX_PUT_DELAY_MAX_MS,
  pruneCandidates,
} from "@/infrastructure/grouplog/GroupLogIndex";
import { accountOf, CONV, identityOf, World } from "../helpers/groupLogWorld";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  belowLogFloor,
  judgeBoundSenderKey,
  logJoinFloor,
  owedToJoiner,
  senderKeyBinding,
} from "@/infrastructure/grouplog/glogBindings";
import { TIER_KEY } from "../helpers/groupFixtures";

const LOG = new Uint8Array(32).fill(7);
const A = accountOf("adm");
const M = accountOf("m1");

describe("the drawer of a member secret", () => {
  const base = { dueMs: 1_000, selfDeviceId: "d2", devices: ["d1", "d2", "d3"] };
  it("before the 24 h fallback only the designated drawer draws", () => {
    expect(drawerShouldDraw({ ...base, nowMs: 1_000, isPrimary: false, drawerDevice: null })).toBe(
      false,
    );
    expect(drawerShouldDraw({ ...base, nowMs: 1_000, isPrimary: true, drawerDevice: null })).toBe(
      true,
    );
    expect(drawerShouldDraw({ ...base, nowMs: 500, isPrimary: true, drawerDevice: null })).toBe(
      false,
    );
    expect(drawerShouldDraw({ ...base, nowMs: 1_000, isPrimary: false, drawerDevice: "d2" })).toBe(
      true,
    );
    expect(drawerShouldDraw({ ...base, nowMs: 1_000, isPrimary: true, drawerDevice: "d3" })).toBe(
      false,
    );
  });
  it("each 24 h the next device by id may draw, deterministically", () => {
    const at = (rounds: number, self: string) =>
      drawerShouldDraw({
        ...base,
        selfDeviceId: self,
        nowMs: 1_000 + rounds * DRAW_FALLBACK_MS,
        isPrimary: false,
        drawerDevice: "d3",
      });
    expect([at(1, "d1"), at(1, "d2")]).toEqual([true, false]);
    expect([at(2, "d1"), at(2, "d2")]).toEqual([true, true]);
  });
  it("a named drawer no longer on the roster (the revoked one) passes at once", () => {
    expect(
      drawerShouldDraw({
        ...base,
        selfDeviceId: "d1",
        nowMs: 1_000,
        isPrimary: false,
        drawerDevice: "d9",
      }),
    ).toBe(true);
  });
});

describe("the log's pairwise controls", () => {
  const door = { doorId: "door-1", token: "tok", expiresMin: 99, issuerDevice: "d1" };
  it("round-trips every type", () => {
    const cs = [
      {
        type: "glog.notice" as const,
        logId: LOG,
        rev: 3,
        entryHash: LOG,
        receipt: new Uint8Array(64),
      },
      {
        type: "glog.slot" as const,
        logId: LOG,
        tokenPub: LOG,
        putCount: 2,
        slotReceipt: new Uint8Array(64),
      },
      {
        type: "group.secret" as const,
        logId: LOG,
        secrets: [{ kind: "member" as const, k: 1, ms: LOG }],
        ownerRoots: [],
        conversationId: null,
      },
      {
        type: "group.secret" as const,
        logId: LOG,
        // The recorded counter, the draw, and the invite secret that
        // opened the current generation.
        secrets: [
          { kind: "member" as const, k: 1, ms: LOG },
          { kind: "member" as const, k: 0, ms: ZERO_HASH },
          { kind: "invite" as const, k: 0, ms: LOG },
        ],
        ownerRoots: [LOG, ZERO_HASH],
        conversationId: "conv-1",
      },
      {
        type: "glog.invite" as const,
        conversationId: "conv-1",
        logId: LOG,
        rev: 3,
        entryHash: LOG,
        receipt: new Uint8Array(64),
        inviteSecret: LOG,
        genesisOwnerPub: LOG,
        door,
      },
      { type: "group.secret-want" as const, logId: LOG, k: 4 },
      { type: "group.rejoin-request" as const, logId: LOG, request: new Uint8Array([1, 2]), door },
      { type: "group.rejoin-ask" as const, logId: LOG, announce: null },
      // The re-announce to an account back from a full recovery.
      {
        type: "group.rejoin-ask" as const,
        logId: LOG,
        announce: {
          conversationId: "conv-1",
          door,
          adminGen: 3,
          adminSig: new Uint8Array(64).fill(5),
        },
      },
      {
        type: "group.leave-request" as const,
        logId: LOG,
        link: new Uint8Array([3]),
        deviceProof: new Uint8Array([4]),
      },
    ];
    for (const c of cs) expect(readGroupLogControl(c.type, groupLogControlFields(c))).toEqual(c);
  });
  it("refuses an unknown field, a wrong length, a missing field, by name", () => {
    const ok = groupLogControlFields({ type: "group.secret-want", logId: LOG, k: 4 });
    expect(() => readGroupLogControl("group.secret-want", { ...ok, extra: 1 })).toThrow(
      GroupLogControlMalformedError,
    );
    expect(() => readGroupLogControl("group.secret-want", { ...ok, log_id: "ab" })).toThrow(
      /log_id/,
    );
    expect(() => readGroupLogControl("group.secret-want", { log_id: ok.log_id })).toThrow(/\.k/);
    expect(() =>
      readGroupLogControl("group.secret", {
        log_id: ok.log_id,
        secrets: [{ kind: "member", k: 1, ms: "AAAA" }],
      }),
    ).toThrow(/ms/);
    // The list is bounded, each secret once, an invite secret at 0 only,
    // and the single `k` / `ms` of the old control is no list.
    const ms = toBase64(new Uint8Array(32).fill(7));
    const sec = (kind: string, k: number) => ({ kind, k, ms });
    for (const secrets of [
      [],
      [sec("member", 0), sec("member", 1), sec("member", 2), sec("member", 3)],
      [sec("member", 1), sec("member", 1)],
      [sec("invite", 1)],
      [sec("owner", 0)],
      [{ ...sec("member", 0), extra: 1 }],
      "x",
    ]) {
      expect(() => readGroupLogControl("group.secret", { log_id: ok.log_id, secrets })).toThrow(
        /secrets/,
      );
    }
    expect(() => readGroupLogControl("group.secret", { log_id: ok.log_id, k: 1, ms })).toThrow(
      GroupLogControlMalformedError,
    );
    // A re-announce's door without the conversation it is for is no re-announce.
    expect(() =>
      readGroupLogControl("group.rejoin-ask", {
        log_id: ok.log_id,
        door: { door_id: "d", token: "t", expires_min: 5, issuer_device: "d1" },
      }),
    ).toThrow(/conversation_id/);
  });
});

describe("boxes, slots, requests and offers", () => {
  it("a door box opens for its recipient only, and names its sender inside", () => {
    const k = glogMemberKeys(randomBytes(32));
    const box = sealDoorBox(LOG, M, k.boxX.public, {
      from: A,
      door: { doorId: "d", token: "t", expiresMin: 5, issuerDevice: "d1" },
    });
    expect(box.length).toBe(DOOR_BOX_BYTES);
    expect(openDoorBox(LOG, M, k.boxX.secret, box)?.from).toBe(A);
    expect(openDoorBox(LOG, A, k.boxX.secret, box)).toBeNull();
    expect(openDoorBox(LOG, M, glogMemberKeys(randomBytes(32)).boxX.secret, box)).toBeNull();
  });
  it("a rejoin box carries the admin's signature inside, checked on open", () => {
    const r = glogRecoveryKeys(randomBytes(32)).rejoinKem;
    const box = sealRejoinBox(
      LOG,
      M,
      { x25519: r.x25519Public, mlkem: r.mlkemPublic },
      {
        door: { doorId: "d", token: "t", expiresMin: 5, issuerDevice: "d1" },
        adminAccountId: A,
        adminAccountPublicKey: identityOf("adm").publicKey,
      },
      identityOf("adm"),
    );
    expect(box.length).toBe(REJOIN_BOX_BYTES);
    const key = { form: "hybrid" as const, x25519Secret: r.x25519Secret, mlkemSeed: r.mlkemSeed };
    expect(openRejoinBox(LOG, M, key, box)?.adminAccountId).toBe(A);
    // Signed by another account than the key it names: refused.
    const forged = sealRejoinBox(
      LOG,
      M,
      { x25519: r.x25519Public, mlkem: r.mlkemPublic },
      {
        door: { doorId: "d", token: "t", expiresMin: 5, issuerDevice: "d1" },
        adminAccountId: A,
        adminAccountPublicKey: identityOf("adm").publicKey,
      },
      identityOf("m2"),
    );
    expect(openRejoinBox(LOG, M, key, forged)).toBeNull();
  });
  it("a slot opens only under its generation's key, row and seq, padded to 16 KiB", () => {
    const sk = randomBytes(32);
    const record = {
      logId: LOG,
      setGen: 3,
      tokenPub: LOG,
      slotSeq: { keysRev: 4, n: 2 },
      accountId: M,
      keyCounter: 1,
      rosterHead: { version: 2, hash: ZERO_HASH },
      deviceIds: ["d1"],
      profile: new Uint8Array([9]),
    };
    const blob = sealSlot(sk, { record, deviceId: "d1", sig: new Uint8Array(64) });
    expect(blob.length).toBe(16 * 1024);
    expect(openSlot(sk, LOG, 3, LOG, blob)?.record.slotSeq).toEqual({ keysRev: 4, n: 2 });
    expect(openSlot(sk, LOG, 4, LOG, blob)).toBeNull();
    expect(openSlot(randomBytes(32), LOG, 3, LOG, blob)).toBeNull();
  });
  it("a rejoin request is signed under the member's account key, and binds the tail", () => {
    const id = identityOf("m1");
    const rec = recordFromSecret(M, 2, randomBytes(32), { version: 1, hash: ZERO_HASH }, 0);
    const { keysRev: _k, ...withoutRev } = rec;
    void _k;
    const claim = signKeysClaim(
      { logId: LOG, record: withoutRev, rosterLinks: [], deviceProof: null },
      id,
    );
    const req = signRejoinRequest({ logId: LOG, claim, tail: { rev: 9, hash: LOG } }, id);
    const back = decodeRejoinRequest(encodeRejoinRequest(req));
    expect(back.tail.rev).toBe(9);
    expect(verifyRejoinRequestSignature(back, id.publicKey)).toBe(true);
    expect(
      verifyRejoinRequestSignature({ ...back, tail: { rev: 8, hash: LOG } }, id.publicKey),
    ).toBe(false);
  });
  it("an owner offer verifies under the offering admin's I_acct only (no recovery key)", () => {
    const id = identityOf("adm");
    const kem = glogMemberKeys(randomBytes(32)).wrapKem;
    const body = {
      logId: LOG,
      accountId: A,
      ownerPubNext: ed25519PublicKey(randomBytes(32)),
      ownerKemNext: { x25519: kem.x25519Public, mlkem: kem.mlkemPublic },
      rosterLinks: [new Uint8Array([1])],
      rosterHead: { version: 3, hash: ZERO_HASH },
    };
    const offer = decodeOwnerOffer(encodeOwnerOffer(signOwnerOffer(body, id)));
    expect(verifyOwnerOffer(offer, id.publicKey)).toBe(true);
    expect(verifyOwnerOffer(offer, identityOf("m1").publicKey)).toBe(false);
    // The key it names is covered: another key under the same signature does not verify.
    const swapped = { ...offer, ownerPubNext: ed25519PublicKey(randomBytes(32)) };
    expect(verifyOwnerOffer(swapped, id.publicKey)).toBe(false);
    // A signature by a raw Ed25519 seed (the old `Sign_R` shape) is not the account's.
    const rSeed = randomBytes(32);
    const byR = { ...offer, accountSig: ed25519Sign(rSeed, ownerOfferMessage(body)) };
    expect(verifyOwnerOffer(byR, id.publicKey)).toBe(false);
  });
});

describe("the clear's FULL checkpoint flag", () => {
  const set = { setGen: 1, tokens: [], wraps: [], ownerWrap: new Uint8Array(0) };
  const base = {
    v: 1,
    logId: LOG,
    rev: 1,
    prevHash: ZERO_HASH,
    nonce: new Uint8Array(24),
    sealedLen: 0,
  };
  it("is one frame `full` right after the set, and only with a set", () => {
    const c = { ...base, set, full: true as const };
    expect(decodeClearBody(encodeClearBody(c)).full).toBe(true);
    expect(decodeClearBody(encodeClearBody({ ...base, set })).full).toBeUndefined();
    expect(() => encodeClearBody({ ...base, full: true })).toThrow(GlogWireError);
  });
  it("gives a rekey the 2 MiB class only when it is set", () => {
    const parts = {
      clear: new Uint8Array(1024 * 1024),
      sealed: new Uint8Array(0),
      removalSealed: null,
    };
    expect(entrySizeAllowed(parts, { ...base, set })).toBe(false);
    expect(entrySizeAllowed(parts, { ...base, set, full: true })).toBe(true);
  });
});

describe("the admin layer records the removal nonce", () => {
  it("round-trips it, and refuses a nonce of another length", () => {
    const layer = {
      adminSignSeed: randomBytes(32),
      setIndex: [],
      seedOwner: new Uint8Array(0),
      bans: [],
      removalNonce: randomBytes(24),
    };
    expect(decodeAdminLayer(encodeAdminLayer(layer)).removalNonce).toEqual(layer.removalNonce);
    expect(() =>
      decodeAdminLayer(encodeAdminLayer({ ...layer, removalNonce: randomBytes(5) })),
    ).toThrow(GlogWireError);
  });
});

describe("what only a group log admits", () => {
  const owner = identityOf("own");
  const adm = identityOf("adm");
  const head = groupStateOf({
    suite: 1,
    conversationId: "c",
    seq: 4,
    prevStateHash: ZERO_HASH,
    kind: "settings",
    members: [
      {
        userId: accountOf("own"),
        accountPublicKey: owner.publicKey,
        role: "OWNER",
        status: "ACCEPTED",
        joinedAtSeq: 0,
      },
      {
        userId: A,
        accountPublicKey: adm.publicKey,
        role: "ADMIN",
        status: "ACCEPTED",
        joinedAtSeq: 1,
      },
      {
        userId: M,
        accountPublicKey: identityOf("m1").publicKey,
        role: "MEMBER",
        status: "ACCEPTED",
        joinedAtSeq: 2,
      },
    ],
    settings: {
      name: "g",
      description: "",
      avatar: null,
      screenshotBlock: false,
      memberListHidden: false,
      backgroundId: "",
      settingsJson: "",
    },
    rooms: [],
    tierCerts: [],
    proof: null,
    authorUserId: accountOf("own"),
    createdAt: "2026-11-15T00:00:00.000Z",
  });
  const next = (kind: "keys" | "rejoin" | "owner-offer" | "delete", author: string) => ({
    ...head.link,
    seq: 5,
    prevStateHash: head.hash,
    kind,
    authorUserId: author,
  });
  const ctx = { tierKey: TIER_KEY.publicKey };
  it.each([
    ["keys", M],
    ["rejoin", A],
    ["owner-offer", A],
  ] as const)("%s is refused on the old chain and admitted on a log", (kind, author) => {
    expect(judgeLink(head, next(kind, author), ctx).ok).toBe(false);
    expect(judgeLink(head, next(kind, author), { ...ctx, groupLog: true }).ok).toBe(true);
  });
  it("only the owner deletes, on a log as on the old chain", () => {
    // MUTATION: the log's admin branch back in the delete rule — an admin's delete is valid.
    expect(judgeLink(head, next("delete", A), { ...ctx, groupLog: true }).ok).toBe(false);
    expect(judgeLink(head, next("delete", A), ctx).ok).toBe(false);
    expect(judgeLink(head, next("delete", accountOf("own")), { ...ctx, groupLog: true }).ok).toBe(
      true,
    );
  });
  it("a member may not rejoin anyone, nor offer; a member's keys are its own act", () => {
    expect(judgeLink(head, next("rejoin", M), { ...ctx, groupLog: true }).ok).toBe(false);
    expect(judgeLink(head, next("owner-offer", M), { ...ctx, groupLog: true }).ok).toBe(false);
    expect(
      judgeLink(head, next("owner-offer", accountOf("own")), { ...ctx, groupLog: true }).ok,
    ).toBe(false);
  });
});

describe("sender keys bound to the membership hash, with history, and the floor", () => {
  it("a key bound before a departure is refused for the departed sender, kept for the others", async () => {
    const w = new World();
    await w.create();
    await w.invite("own", "m1");
    await w.quiesce();
    await w.deliver("m1");
    await w.accept("m1");
    await w.quiesce();
    const own = w.devices.get("own")!;
    const bound = await own.db.runInTransaction(tx => senderKeyBinding(own.store, CONV, tx));
    expect(bound).not.toBeNull();
    const judge = (who: string) =>
      own.db.runInTransaction(tx => judgeBoundSenderKey(own.store, CONV, bound!, who, tx));
    expect(await judge(accountOf("m1"))).toBe("accepted");
    const floor = await own.db.runInTransaction(tx =>
      logJoinFloor(own.store, CONV, accountOf("m1"), tx),
    );
    expect(floor.kind).toBe("at");
    expect(
      owedToJoiner({
        acceptedNow: true,
        acceptedAtSeal: false,
        messageRev: (floor as { rev: number }).rev,
        floor,
        alreadyQueued: false,
      }),
    ).toBe(true);
    expect(belowLogFloor((floor as { rev: number }).rev - 1, floor)).toBe(true);
    await w.enqueue("m1", { kind: "leave" });
    await w.quiesce();
    expect(await judge(accountOf("m1"))).toBe("GROUP_SENDER_NOT_MEMBER");
    expect(await judge(accountOf("own"))).toBe("accepted");
    expect(
      await own.db.runInTransaction(tx =>
        judgeBoundSenderKey(
          own.store,
          CONV,
          { rev: bound!.rev, membershipHash: new Uint8Array(32) },
          accountOf("own"),
          tx,
        ),
      ),
    ).toBe("GROUP_SENDER_KEY_BINDING");
  });
});

describe("the group index", () => {
  it("puts after its delay with the claim, and reads back the log ids with the index key", async () => {
    const w = new World();
    await w.create();
    await w.quiesce();
    const r = glogRecoveryKeys(randomBytes(32));
    const own = w.devices.get("own")!;
    const index = new GroupLogIndex({
      store: own.store,
      transport: w.double,
      keys: () => ({
        indexKemPub: { x25519: r.indexKem.x25519Public, mlkem: r.indexKem.mlkemPublic },
        indexSignPub: r.indexSign.public,
        claimSig: ed25519Sign(r.indexSign.seed, indexClaimMessage(own.account)),
      }),
      nowMs: () => w.clock,
      random: () => 0.5,
    });
    await own.db.runInTransaction(tx => index.queue(w.logId!, tx));
    expect(await index.runDue(own.db)).toBe(0);
    w.tick(INDEX_PUT_DELAY_MAX_MS);
    expect(await index.runDue(own.db)).toBe(1);
    const listed = await index.read(r.indexSign, r.indexKem);
    // P3c: the entry names the conversation too, so a phone back from a full loss can start it.
    expect(listed.map(x => [Buffer.from(x.logId).toString("hex"), x.conversationId])).toEqual([
      [Buffer.from(w.logId!).toString("hex"), CONV],
    ]);
    // Rev. 26: the owner's entry carries the group's owner root, which only `R` opens.
    expect(listed[0].ownerRoots.map(r => Buffer.from(r).toString("hex"))).toEqual([
      Buffer.from(w.ownerRoot!).toString("hex"),
    ]);
  });
  it("the prune runner removes duplicates, junk and gone logs while index_sign is held, and keeps a live log", async () => {
    const w = new World();
    await w.create();
    await w.quiesce();
    const r = glogRecoveryKeys(randomBytes(32));
    const own = w.devices.get("own")!;
    const keys = {
      indexKemPub: { x25519: r.indexKem.x25519Public, mlkem: r.indexKem.mlkemPublic },
      indexSignPub: r.indexSign.public,
      claimSig: ed25519Sign(r.indexSign.seed, indexClaimMessage(own.account)),
    };
    const index = new GroupLogIndex({
      store: own.store,
      transport: w.double,
      keys: () => keys,
      nowMs: () => w.clock,
      // A fresh counter for each signed call (the server refuses a replayed one).
      random: (() => {
        let x = 0;
        return () => (x = (x + 0.1373) % 1);
      })(),
    });
    await own.db.runInTransaction(tx => index.queue(w.logId!, tx));
    w.tick(INDEX_PUT_DELAY_MAX_MS);
    expect(await index.runDue(own.db)).toBe(1);
    const indexId = sha256(r.indexSign.public);
    const gone = randomBytes(32);
    // A second entry for the live log (a duplicate), one for a log that is gone, and junk a
    // session put (sealed to another key: it does not open here).
    const other = glogRecoveryKeys(randomBytes(32)).indexKem;
    for (const entry of [
      // The same log and the same owner root: a duplicate (an entry's root is part
      // of what it says, so the same log with ANOTHER root would be kept).
      sealIndexEntry(indexId, keys.indexKemPub, {
        logId: w.logId!,
        conversationId: CONV,
        ownerRoot: w.ownerRoot,
      }),
      sealIndexEntry(indexId, keys.indexKemPub, {
        logId: gone,
        conversationId: "gone-conv",
        ownerRoot: null,
      }),
      sealIndexEntry(
        indexId,
        { x25519: other.x25519Public, mlkem: other.mlkemPublic },
        { logId: gone, conversationId: "junk", ownerRoot: null },
      ),
    ]) {
      await w.double.indexPut({ indexId, entry });
    }
    const probe = async (logId: Uint8Array) =>
      Buffer.from(logId).equals(Buffer.from(w.logId!)) ? ("member" as const) : ("unknown" as const);
    // Not full: nothing pruned when only a full index is to be pruned.
    expect(
      await index.prune(r.indexSign, r.indexKem, probe, {
        wayBack: true,
        notMember: () => false,
        onlyWhenFull: true,
      }),
    ).toBe(0);
    // MUTATION: the duplicate or the junk kept — a full index stays full for ever.
    expect(
      await index.prune(r.indexSign, r.indexKem, probe, {
        wayBack: true,
        notMember: () => false,
        onlyWhenFull: false,
      }),
    ).toBe(3);
    const listed = await index.read(r.indexSign, r.indexKem);
    expect(listed.map(x => x.conversationId)).toEqual([CONV]);
  });
  it("prunes duplicates and gone logs, never a 'no wrap' on the way back", () => {
    const e = [
      { logIdHex: "a", answer: "member" as const },
      { logIdHex: "a", answer: "member" as const },
      { logIdHex: "b", answer: "gone" as const },
      { logIdHex: "c", answer: "no-wrap" as const },
      // Rev. 26: the same log with another owner root is not a duplicate (a rotation's entry).
      { logIdHex: "a", ownerRootHex: "r1", answer: "member" as const },
      { logIdHex: "a", ownerRootHex: "r1", answer: "member" as const },
    ];
    expect(pruneCandidates(e, { wayBack: true, notMember: () => true })).toEqual([1, 2, 5]);
    expect(pruneCandidates(e, { wayBack: false, notMember: () => true })).toEqual([1, 2, 3, 5]);
  });
});

describe("the set index recomputes the wraps too", () => {
  it("another admin names a set whose wrap is not the one the index records, and owes a correction", async () => {
    const w = new World();
    await w.create();
    await w.invite("own", "adm");
    await w.quiesce();
    await w.deliver("adm");
    await w.accept("adm");
    await w.quiesce();
    await w.role("own", "adm", "ADMIN");
    await w.quiesce();
    const rec = await w.enqueue("own", {
      kind: "rekey",
      cause: "periodic",
      afterRev: await w.tailOf("own"),
    });
    w.rogueSetIntentIds.add(rec!.intentId);
    await w.quiesce();
    const adm = w.devices.get("adm")!;
    const facts = await adm.db.runInTransaction(tx => adm.store.facts(CONV, tx));
    expect(facts.filter(f => f.code === "GROUP_SET_MISMATCH").map(f => f.detail)).toContain(
      "wraps",
    );
  });
});
