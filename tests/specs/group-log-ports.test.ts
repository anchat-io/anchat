/**
 * The production adapters of the group log's ports.
 *
 * - `RosterClaimVerifier`: real roster chains signed by the production `signRoster`
 *   (`helpers/rosterChain.ts`), walked by the one chain rule from genesis or from the head the log
 *   records, the claim's `sig_Idev` checked against the walked roster's entry;
 * - `deviceSignerOf` / `OwnRosterChain`;
 * - `deriveGroupKeys`, the way back's keys and `makeGroupLogFacade`;
 * - `StoredOwnerKeys` and the owner roots a device holds;
 * - `PairDoors` over the real `DoorKeeper` and records double.
 */
import {
  ed25519PublicKey,
  ed25519Sign,
  glogMemberKeys,
  glogOwnerKeys,
  glogRecoveryKeys,
  randomBytes,
} from "@/data/crypto/core";
import { validateRecordBody, type GroupKeysBody } from "@/data/crypto/v2/accountRecord";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import {
  encodeDeviceProof,
  indexClaimMessage,
  rejoinPubMessage,
  slotDeviceMessage,
} from "@/data/crypto/v2/glogMember";
import { keysClaimDeviceMessage, signKeysClaim, type KeysClaim } from "@/data/crypto/v2/glogState";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { HANDOVER_SEAL_WAIT_MS } from "@/config/deliveryTiming";
import {
  DoorKeeper,
  readContact,
  type ContactBody,
  type DoorToPeer,
} from "@/infrastructure/delivery/doorKeeper";
import {
  GroupKeysForeignRecoveryKeyError,
  makeGroupLogFacade,
} from "@/infrastructure/grouplog/facade";
import { GroupKeysRecordUnusableError, rejoinForClaim } from "@/infrastructure/grouplog/ports";
import { NO_RECOVERY_KEY } from "@/data/crypto/v2/rosterChain";
import { logger } from "@/infrastructure/logger";
import {
  deriveGroupKeys,
  GroupKeysSource,
  verifyGroupKeysBody,
  keepWayBackKeys,
  readWayBackKeys,
} from "@/infrastructure/grouplog/groupKeys";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import {
  deviceSignerOf,
  GlogDeviceMessageRefusedError,
  OwnRosterChain,
} from "@/infrastructure/grouplog/ownDevice";
import { ownerRootAmong, StoredOwnerKeys } from "@/infrastructure/grouplog/ownerKeys";
import { PairDoors, REMOVAL_REVOKE_DELAY_MAX_MS } from "@/infrastructure/grouplog/pairDoors";
import {
  decodeRosterLink,
  encodeRosterLink,
  RosterClaimVerifier,
} from "@/infrastructure/grouplog/rosterClaims";
import { leaveDeviceMessage } from "@/infrastructure/grouplog/GroupLogRuntime";

import {
  cosignerOf,
  genesis,
  next,
  SERVER_NOW_MS,
  testAccount,
  testDevice,
} from "../helpers/rosterChain";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { addW1Tables, RecordListDouble, RecordsDouble } from "../helpers/w1Relations";

const ALICE = "acct-alice-0a1b2c3d";
const alice = testAccount(ALICE, 0x21);
const d1 = testDevice(alice, "dev-a1", 0x31);
const d2 = testDevice(alice, "dev-a2", 0x41);
const d3 = testDevice(alice, "dev-a3", 0x51);
const v1 = genesis(alice, d1);
const v2 = next(alice, v1, { add: [d2], by: d1 });
const v3 = next(alice, v2, { remove: ["dev-a2"], add: [d3], by: d1 });
const head = (l: SignedRoster) => ({ version: l.rosterVersion, hash: rosterLinkHash(l) });
const verifier = new RosterClaimVerifier({ nowMs: () => SERVER_NOW_MS });
const LOG = new Uint8Array(32).fill(7);

function claimFrom(
  links: SignedRoster[],
  to: SignedRoster,
  signer: typeof d1,
  opts: { signWith?: Uint8Array } = {},
): KeysClaim {
  const k = glogMemberKeys(new Uint8Array(32).fill(9));
  const base = {
    logId: LOG,
    record: {
      accountId: ALICE,
      keyCounter: 1,
      wrapPub: { x25519: k.wrapKem.x25519Public, mlkem: k.wrapKem.mlkemPublic },
      boxPub: k.boxX.public,
      tokenBase: k.tokenBase.public,
      rejoin: null,
      rosterHead: head(to),
    },
    rosterLinks: links.map(encodeRosterLink),
  };
  const cosigner = cosignerOf(alice, signer);
  const message = keysClaimDeviceMessage(base);
  const sig = opts.signWith
    ? ed25519Sign(opts.signWith, message)
    : deviceSignerOf(cosigner).sign(message);
  return signKeysClaim(
    {
      ...base,
      deviceProof: encodeDeviceProof({
        deviceId: signer.deviceId,
        credential: cosigner.credentialBytes,
        sig,
      }),
    },
    alice.identity,
  );
}

describe("RosterClaimVerifier", () => {
  it("round-trips a roster link through its claim bytes", () => {
    expect(serializeRosterBlob(decodeRosterLink(encodeRosterLink(v2)))).toBe(
      serializeRosterBlob(v2),
    );
  });

  it("walks an accept's links from genesis and answers the head, its devices and recovery_pub", () => {
    const v = verifier.verifyRoster({
      accountId: ALICE,
      accountPublicKey: alice.identity.publicKey,
      rosterLinks: [v1, v2].map(encodeRosterLink),
      rosterHead: head(v2),
      previous: null,
    });
    expect(v).toMatchObject({ ok: true, deviceIds: ["dev-a1", "dev-a2"], shrank: false });
    expect(v.ok && toBase64(v.recoveryPub!)).toBe(toBase64(alice.recovery.publicKey));
  });

  it("walks from the recorded head (its link included) and says a revocation shrank the roster", () => {
    // MUTATION: starting the walk without the head link (or not checking its hash) lets links of
    // another history pass for this member's.
    const c = claimFrom([v2, v3], v3, d1);
    const v = verifier.verify(c, {
      accountPublicKey: alice.identity.publicKey,
      previousHead: head(v2),
      requireDevice: true,
    });
    expect(v).toMatchObject({ ok: true, shrank: true, deviceIds: ["dev-a1", "dev-a3"] });
  });

  it("refuses links that do not start at the recorded head, under another account key, or past the claimed head", () => {
    const base = {
      accountId: ALICE,
      accountPublicKey: alice.identity.publicKey,
      rosterHead: head(v3),
    };
    expect(
      verifier.verifyRoster({
        ...base,
        rosterLinks: [v3].map(encodeRosterLink),
        previous: head(v2),
      }),
    ).toEqual({ ok: false, reason: "GROUP_ROSTER_NOT_FROM_RECORDED_HEAD" });
    expect(
      verifier.verifyRoster({
        ...base,
        accountPublicKey: testAccount("x", 0x77).identity.publicKey,
        rosterLinks: [v1, v2, v3].map(encodeRosterLink),
        previous: null,
      }).ok,
    ).toBe(false);
    expect(
      verifier.verifyRoster({
        ...base,
        rosterLinks: [v1, v2].map(encodeRosterLink),
        previous: null,
      }),
    ).toEqual({ ok: false, reason: "GROUP_ROSTER_HEAD_MISMATCH" });
  });

  it("requires sig_Idev by a device the walked head lists, with the keys its entry names", () => {
    // MUTATION: checking the signature under the credential alone, not the roster's entry, lets a
    // revoked device (still holding its key) write a member's keys entry.
    const ctx = {
      accountPublicKey: alice.identity.publicKey,
      previousHead: head(v2),
      requireDevice: true,
    };
    expect(verifier.verify(claimFrom([v2, v3], v3, d2), ctx)).toEqual({
      ok: false,
      reason: "GROUP_KEYS_DEVICE_NOT_LISTED",
    });
    expect(verifier.verify(claimFrom([v2, v3], v3, d1, { signWith: d3.ed25519Seed }), ctx)).toEqual(
      { ok: false, reason: "GROUP_KEYS_DEVICE_SIGNATURE" },
    );
  });
});

describe("deviceSignerOf (sig_Idev over the log's labelled messages only)", () => {
  const signer = deviceSignerOf(cosignerOf(alice, d1));
  it("signs a slot, a keys claim and a leave request under I_dev", () => {
    const msg = leaveDeviceMessage(randomBytes(40));
    expect(verifyEd25519Strict(signer.sign(msg), msg, d1.credential.ed25519Pub)).toBe(true);
    expect(signer.credential()).toEqual(cosignerOf(alice, d1).credentialBytes);
    void slotDeviceMessage;
  });
  it("refuses anything else: the same key co-signs the roster", () => {
    // MUTATION: a signer that signs any bytes turns a defect into a roster co-signature.
    expect(() => signer.sign(randomBytes(64))).toThrow(GlogDeviceMessageRefusedError);
    expect(() => signer.sign(new TextEncoder().encode("anchat-glog-slot-v1"))).toThrow(
      GlogDeviceMessageRefusedError,
    );
  });
});

describe("OwnRosterChain (this account's links, held to the recorded head)", () => {
  const recorded = (l: SignedRoster) => async () => ({
    rosterBlob: serializeRosterBlob(l),
    accountSig: toBase64(l.accountSig),
    cosig: toBase64(l.cosig),
    rootHash: toBase64(rosterLinkHash(v1)),
  });
  it("walks the served chain from genesis, never past the recorded head, and hands links from a head", async () => {
    const chain = new OwnRosterChain({
      selfUserId: ALICE,
      deviceId: "dev-a1",
      fetchLinks: async () => [v1, v2, v3],
      accountPublicKey: alice.identity.publicKey,
      recorded: recorded(v2),
      nowMs: () => SERVER_NOW_MS,
    });
    expect(() => chain.head()).toThrow(/GLOG_OWN_ROSTER_NOT_READ/);
    await chain.refresh();
    expect(chain.head()).toEqual(head(v2));
    expect(chain.deviceIds()).toEqual(["dev-a1", "dev-a2"]);
    expect(chain.isPrimary()).toBe(true);
    expect(
      chain
        .linksSince(head(v1))
        .map(decodeRosterLink)
        .map(l => l.rosterVersion),
    ).toEqual([1, 2]);
    expect(chain.linksSince(null)).toHaveLength(2);
    expect(() => chain.linksSince({ version: 1, hash: new Uint8Array(32) })).toThrow(
      /not on this chain/,
    );
  });
  it("refuses a served chain that does not reach the recorded head", async () => {
    const chain = new OwnRosterChain({
      selfUserId: ALICE,
      deviceId: "dev-a1",
      fetchLinks: async () => [v1],
      accountPublicKey: alice.identity.publicKey,
      recorded: recorded(v2),
      nowMs: () => SERVER_NOW_MS,
    });
    await expect(chain.refresh()).rejects.toThrow(/does not reach the recorded head/);
  });
});

describe("the R-derived group keys", () => {
  const R = new Uint8Array(32).fill(0x3c);
  it("derives the publics, the index claim, Sign_R(rejoin_kem_pub) and the rejoin key, and the body is a valid group-keys record", () => {
    const d = deriveGroupKeys(R, ALICE);
    const k = glogRecoveryKeys(R);
    // The rejoin key itself is kept on the account's devices; the index keys' secrets never.
    expect(toBase64(d.rejoinKey.x25519Secret)).toBe(toBase64(k.rejoinKem.x25519Secret));
    expect(toBase64(fromBase64(d.body.rejoin_mlkem_seed))).toBe(toBase64(k.rejoinKem.mlkemSeed));
    expect(JSON.stringify(d.body)).not.toContain(toBase64(k.indexSign.seed));
    expect(JSON.stringify(d.body)).not.toContain(toBase64(k.indexKem.x25519Secret));
    expect(toBase64(d.index.indexSignPub)).toBe(toBase64(k.indexSign.public));
    expect(
      verifyEd25519Strict(d.index.claimSig, indexClaimMessage(ALICE), d.index.indexSignPub),
    ).toBe(true);
    expect(
      verifyEd25519Strict(d.rejoin.sig, rejoinPubMessage(d.rejoin.pub), ed25519PublicKey(R)),
    ).toBe(true);
    expect(() => validateRecordBody("group-keys", d.body)).not.toThrow();
    expect(() => validateRecordBody("group-keys", { ...d.body, index_sign_pub: "AA==" })).toThrow();
  });

  it("keeps the way back's three secret halves and reads back keys that open what the publics seal", async () => {
    let held: Uint8Array | null = null;
    const store = {
      read: async () => held,
      write: async (b: Uint8Array) => void (held = b.slice()),
      remove: async () => void (held = null),
    };
    await keepWayBackKeys(store, R, 1234);
    const k = glogRecoveryKeys(R);
    const back = await readWayBackKeys(store);
    expect(back!.sinceMs).toBe(1234);
    expect(toBase64(back!.indexSign.public)).toBe(toBase64(k.indexSign.public));
    expect(toBase64(back!.rejoinKem.mlkemPublic)).toBe(toBase64(k.rejoinKem.mlkemPublic));
    expect(toBase64(back!.indexKem.x25519Public)).toBe(toBase64(k.indexKem.x25519Public));
    expect(held!.length).toBe(232);
  });

  it("puts the record at signup and also keeps the way back at a recovery (facade)", async () => {
    const db = makeTestDb();
    try {
      addW1Tables(db.raw);
      const records = new RecordsDouble(ALICE);
      const source = new GroupKeysSource({
        records: {
          read: async (kind, key) => {
            const p = records.of(kind, key).at(-1);
            return (p?.body ?? null) as never;
          },
        },
        accountId: ALICE,
        ownRecoveryPub: async () => ed25519PublicKey(R),
      });
      let kept: Uint8Array | null = null;
      const facade = makeGroupLogFacade({
        selfUserId: ALICE,
        ownRecoveryPub: async () => ed25519PublicKey(R),
        db,
        records,
        store: new GroupLogStore(),
        groupKeys: source,
        wayBack: {
          read: async () => kept,
          write: async b => void (kept = b),
          remove: async () => void (kept = null),
        },
        nowMs: () => 5,
      });
      expect(source.index()).toBeNull();
      await facade.recoveryKeyOpen(R, "signup");
      expect(records.of("group-keys", "self")).toHaveLength(1);
      expect(kept).toBeNull();
      expect(source.index()).not.toBeNull();
      expect(source.current()).toEqual({
        kind: "held",
        rejoin: deriveGroupKeys(R, ALICE).rejoin,
      });
      expect(toBase64(source.rejoinKey()!.mlkemPublic)).toBe(
        toBase64(glogRecoveryKeys(R).rejoinKem.mlkemPublic),
      );
      await facade.recoveryKeyOpen(R, "recovery");
      expect(kept).not.toBeNull();
      // The facade opens `R` for nothing else (no words entry, no owner session); the
      // only other members are a Forget's flush of owed index entries and its index,
      // neither of which takes `R`.
      expect(Object.keys(facade).sort()).toEqual([
        "attachIndex",
        "flushOwedIndex",
        "recoveryKeyOpen",
      ]);
      // The index is owed its pin in the record's commit.
      expect(db.raw.prepare(`SELECT pinned FROM group_log_index_state`).all()).toEqual([
        { pinned: 0 },
      ]);
      const body = records.of("group-keys", "self")[0].body as GroupKeysBody;
      expect(fromBase64(body.index_sign_pub)).toHaveLength(32);
    } finally {
      db.close();
    }
  });

  // ── A record is held against the verified own roster's recovery key ──

  /** A source over `body`, judged against `recoveryPub` (null: no verified own roster yet). */
  const sourceOver = (body: unknown, recoveryPub: Uint8Array | null) =>
    new GroupKeysSource({
      records: { read: async () => body as never },
      accountId: ALICE,
      ownRecoveryPub: async () => recoveryPub,
    });
  const FOREIGN_R = new Uint8Array(32).fill(0x77);

  it("a record of a foreign R is held unverified, named, and never put in a claim", async () => {
    // The account's record was signed by an R its roster never committed to,
    // and every member refused the accept GROUP_REJOIN_KEY_MISMATCH.
    // MUTATION: `reload` not verifying `rejoin_sig` — the foreign record answers `held`.
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const source = sourceOver(deriveGroupKeys(FOREIGN_R, ALICE).body, ed25519PublicKey(R));
    await source.reload();
    expect(source.held()).toEqual({ kind: "unverified", reason: "rejoin-sig" });
    expect(source.current()).toEqual({ kind: "unusable", reason: "GROUP_KEYS_RECORD_UNVERIFIED" });
    expect(source.index()).toBeNull();
    expect(source.rejoinKey()).toBeNull();
    const said = warn.mock.calls.filter(c => c[0] === "glog.group_keys_unverified");
    expect(said).toEqual([["glog.group_keys_unverified", { reason: "rejoin-sig" }]]);
    // No key material in the line.
    expect(JSON.stringify(said)).not.toContain(deriveGroupKeys(FOREIGN_R, ALICE).body.rejoin_sig);
    expect(() => rejoinForClaim(source)).toThrow(GroupKeysRecordUnusableError);
    warn.mockRestore();
  });

  it("the account's own record is verified; no record is none; no roster is its own state", async () => {
    const own = sourceOver(deriveGroupKeys(R, ALICE).body, ed25519PublicKey(R));
    await own.reload();
    expect(own.current()).toEqual({ kind: "held", rejoin: deriveGroupKeys(R, ALICE).rejoin });
    expect(rejoinForClaim(own)).toEqual(deriveGroupKeys(R, ALICE).rejoin);

    const none = sourceOver(null, ed25519PublicKey(R));
    await none.reload();
    expect(none.current()).toEqual({ kind: "none" });
    expect(rejoinForClaim(none)).toBeNull();

    // MUTATION: no roster read as unverified (or as verified) — two facts in one answer.
    const early = sourceOver(deriveGroupKeys(R, ALICE).body, null);
    await early.reload();
    expect(early.held()).toEqual({ kind: "unchecked" });
    expect(early.current()).toEqual({ kind: "unusable", reason: "GROUP_KEYS_RECORD_UNCHECKED" });

    const unread = sourceOver(deriveGroupKeys(R, ALICE).body, ed25519PublicKey(R));
    expect(unread.current()).toEqual({ kind: "unusable", reason: "GROUP_KEYS_RECORD_UNREAD" });
  });

  it("a record that is not self-consistent is unverified by its own reason", async () => {
    const good = deriveGroupKeys(R, ALICE).body;
    const other = deriveGroupKeys(FOREIGN_R, ALICE).body;
    const pub = ed25519PublicKey(R);
    // MUTATION: the index claim not checked — a record naming another account's index passes.
    expect(verifyGroupKeysBody(good, "acct-mallory", pub)).toEqual({
      ok: false,
      reason: "index-claim-sig",
    });
    // MUTATION: the secret halves not compared — a rejoin key that opens nothing passes.
    expect(
      verifyGroupKeysBody(
        { ...good, rejoin_x25519_secret: other.rejoin_x25519_secret },
        ALICE,
        pub,
      ),
    ).toEqual({ ok: false, reason: "rejoin-secret-mismatch" });
    expect(verifyGroupKeysBody(good, ALICE, NO_RECOVERY_KEY)).toEqual({
      ok: false,
      reason: "account-has-no-recovery-key",
    });
    expect(verifyGroupKeysBody({ ...good, rejoin_mlkem_seed: "AA==" }, ALICE, pub)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("the facade writes no record from an R the verified roster does not commit to", async () => {
    // MUTATION: the facade's roster check dropped — an R of another account overwrites the
    // record (an admission action through another account's infra).
    const db = makeTestDb();
    try {
      addW1Tables(db.raw);
      const records = new RecordsDouble(ALICE);
      const facade = makeGroupLogFacade({
        selfUserId: ALICE,
        ownRecoveryPub: async () => ed25519PublicKey(R),
        db,
        records,
        store: new GroupLogStore(),
        groupKeys: sourceOver(null, ed25519PublicKey(R)),
        wayBack: {
          read: async () => null,
          write: async () => undefined,
          remove: async () => undefined,
        },
        nowMs: () => 5,
      });
      await expect(facade.recoveryKeyOpen(FOREIGN_R, "signup")).rejects.toBeInstanceOf(
        GroupKeysForeignRecoveryKeyError,
      );
      expect(records.of("group-keys", "self")).toHaveLength(0);
      await facade.recoveryKeyOpen(R, "signup");
      expect(records.of("group-keys", "self")).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe("StoredOwnerKeys (the owner roots a device holds, no words)", () => {
  it("answers the keys of the held root whose owner key the log names, and nothing else", async () => {
    const db = makeTestDb();
    try {
      const store = new GroupLogStore();
      const keys = new StoredOwnerKeys(store);
      const a = randomBytes(32);
      const b = randomBytes(32);
      const pubA = glogOwnerKeys(a, LOG).ownerSign.public;
      const pubB = glogOwnerKeys(b, LOG).ownerSign.public;
      expect(await db.runInTransaction(tx => keys.keysFor("conv-1", LOG, pubA, tx))).toBeNull();
      await db.runInTransaction(async tx => {
        await store.putOwnerRoot("conv-1", a, tx);
        await store.putOwnerRoot("conv-1", b, tx);
        // Held once.
        await store.putOwnerRoot("conv-1", a, tx);
      });
      expect(await db.runInTransaction(tx => store.ownerRoots("conv-1", tx))).toHaveLength(2);
      const got = await db.runInTransaction(tx => keys.keysFor("conv-1", LOG, pubB, tx));
      expect(toBase64(got!.sign.public)).toBe(toBase64(pubB));
      expect(ownerRootAmong([a, b], LOG, pubA)).toEqual(a);
      // Another log's owner key is not one of these roots'.
      const other = glogOwnerKeys(randomBytes(32), LOG).ownerSign.public;
      expect(await db.runInTransaction(tx => keys.keysFor("conv-1", LOG, other, tx))).toBeNull();
      // MUTATION: `keepOwnerRoots` deleting the kept root too — the owner loses its key.
      await db.runInTransaction(tx => store.keepOwnerRoots("conv-1", [b], tx));
      expect(await db.runInTransaction(tx => keys.keysFor("conv-1", LOG, pubA, tx))).toBeNull();
      expect(await db.runInTransaction(tx => keys.keysFor("conv-1", LOG, pubB, tx))).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("PairDoors over the door keeper", () => {
  const ME = "acct-me-11223344";
  const PEER = "acct-peer-55667788";
  const CONV = "conv-pair-1";
  const NOW = Date.UTC(2026, 10, 15, 10);
  let db: TestDb;
  let records: RecordsDouble;
  let outbox: OutboxRepository;
  let doors: PairDoors;
  let keeper: DoorKeeper;

  beforeEach(async () => {
    db = makeTestDb();
    addW1Tables(db.raw);
    records = new RecordsDouble(ME, () => NOW);
    outbox = new OutboxRepository(db as never, ME);
    keeper = new DoorKeeper({
      db: db as never,
      records,
      recordList: new RecordListDouble(db as never),
      rpc: { invoke: async () => ({}) } as never,
      outbox,
      selfUserId: ME,
      deviceId: "dev-me",
      isPrimary: async () => true,
      ghostTrailOn: async () => false,
      republishDirectory: async () => undefined,
      // The account's records root, for its ring keys.
      recordsRoot: { withRoot: async work => work(new Uint8Array(32).fill(7)) },
      ownDeviceIds: async () => new Set(["dev-me"]),
      ownStanding: async () => ({ primary: true, ownDeviceIds: new Set(["dev-me"]) }),
      heldPeerRosterVersion: async () => null,
      peerRosterDeviceIds: async () => null,
      timing: { doorEpochMs: 3 * 86_400_000 },
      now: () => NOW,
      serverNowMs: () => NOW,
      serverTimeMeasured: () => true,
    });
    const nowMin = Math.floor(NOW / 60_000);
    const poolDoor = (i: number) => ({
      door_id: String(i).repeat(32),
      token: `tok-${i}`,
      kind: "contact",
      expires_min: nowMin + 7 * 1440,
    });
    await db.runInTransaction(tx =>
      records.put("door-pool", "dev-me", { doors: [poolDoor(1), poolDoor(2)] }, tx),
    );
    doors = new PairDoors({
      selfUserId: ME,
      deviceId: "dev-me",
      doors: keeper,
      records,
      outbox,
      callWithToken: async () => null,
      verifier: { verifyServedKeys: async () => null as never },
      db: db as never,
      nowMs: () => NOW,
      random: () => 0.5,
    });
  });
  afterEach(() => db.close());

  const contact = () => db.runInTransaction(tx => readContact(tx as never, PEER));
  /** The own roster the reach reads once and hands every member's `roads`. */
  const OWN_DEVICES: ReadonlySet<string> = new Set(["dev-me"]);

  it("hands a pool door for a box on the peer's record, the group in via_groups, and adopts the peer's", async () => {
    const handed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    if (!("door" in handed)) throw new Error(`no door handed: ${handed.refused}`);
    const door = handed.door;
    expect(door).toMatchObject({ issuerDevice: "dev-me" });
    let c = (await contact()) as ContactBody;
    expect(c.state).toBe("co_member");
    expect(c.via_groups).toEqual([CONV]);
    expect(c.doors_to_peer.map(d => d.door_id)).toEqual([door.doorId]);
    // Handed on record, never named by the peer: no road to us yet.
    expect(await db.runInTransaction(tx => doors.roads(PEER, tx, OWN_DEVICES))).toEqual({
      from: false,
      to: false,
      // A box's door is no hand-over in flight.
      handing: false,
    });
    expect(await db.runInTransaction(tx => doors.hasLiveDoorFrom(PEER, tx))).toBe(false);
    await db.runInTransaction(tx =>
      doors.adoptDoorFrom(tx, PEER, CONV, {
        doorId: "e".repeat(32),
        token: "peer-tok",
        expiresMin: Math.floor(NOW / 60_000) + 1000,
        issuerDevice: "peer-dev",
      }),
    );
    c = (await contact()) as ContactBody;
    expect(c.doors_from_peer.map(d => d.door_id)).toEqual(["e".repeat(32)]);
    expect(await db.runInTransaction(tx => doors.hasLiveDoorFrom(PEER, tx))).toBe(true);
  });

  it("says a box's door is live only while it is on the peer's record: a revocation's re-hand takes it off", async () => {
    const handed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    if (!("door" in handed)) throw new Error(`no door handed: ${handed.refused}`);
    const id = handed.door.doorId;
    expect(await db.runInTransaction(tx => doors.handedDoorLive(PEER, id, tx))).toBe(true);
    expect(await db.runInTransaction(tx => doors.handedDoorLive(PEER, "f".repeat(32), tx))).toBe(
      false,
    );
    // No live door from the peer: every handed door revoked, none handed over.
    await db.runInTransaction(tx =>
      doors.rehandAfterRevocation(tx, PEER, { version: 2, deviceIds: ["peer-dev"] }),
    );
    // MUTATION: asked of the pool or the door alone — the revoked box's door reads live.
    expect(await db.runInTransaction(tx => doors.handedDoorLive(PEER, id, tx))).toBe(false);
  });

  it("closes, at a revocation, the peer's doors its revoked device issued: no hand-over over a dead door", async () => {
    await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    await db.runInTransaction(tx =>
      doors.adoptDoorFrom(tx, PEER, CONV, {
        doorId: "e".repeat(32),
        token: "peer-tok",
        expiresMin: Math.floor(NOW / 60_000) + 1000,
        issuerDevice: "peer-old",
      }),
    );
    expect(await db.runInTransaction(tx => doors.hasLiveDoorFrom(PEER, tx))).toBe(true);
    // The peer revoked `peer-old`; its roster lists `peer-new` alone.
    await db.runInTransaction(tx =>
      doors.rehandAfterRevocation(tx, PEER, { version: 2, deviceIds: ["peer-new"] }),
    );
    // MUTATION (the dead door kept open): a hand-over is queued over it and the reach, reading
    //   the pair as connected both ways, owes no box.
    expect(await db.runInTransaction(tx => doors.hasLiveDoorFrom(PEER, tx))).toBe(false);
    const c = (await contact()) as ContactBody;
    expect(c.doors_from_peer[0].closed_at).toBe(NOW);
    expect(c.doors_to_peer).toEqual([]);
    const handovers = db.raw.prepare(`SELECT op FROM outbox WHERE op = 'dm.control'`).all();
    expect(handovers).toHaveLength(0);
  });

  it("an empty pool at a revocation's re-hand rolls nothing back: the revocation stands and the box path takes over", async () => {
    await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    await db.runInTransaction(tx =>
      doors.adoptDoorFrom(tx, PEER, CONV, {
        doorId: "e".repeat(32),
        token: "peer-tok",
        expiresMin: Math.floor(NOW / 60_000) + 1000,
        issuerDevice: "peer-new",
      }),
    );
    // The pool is spent.
    await db.runInTransaction(tx => records.put("door-pool", "dev-me", { doors: [] }, tx));
    // MUTATION (the empty pool rethrown): the whole report's transaction rolls back, its
    //   removal cuts and this revocation included.
    await db.runInTransaction(tx =>
      doors.rehandAfterRevocation(tx, PEER, { version: 2, deviceIds: ["peer-new"] }),
    );
    const c = (await contact()) as ContactBody;
    expect(c.doors_to_peer).toEqual([]);
    expect(c.rehanded_for_roster).toBe(2);
    expect(c.doors_from_peer[0].closed_at).toBeUndefined();
    const ops = (db.raw.prepare(`SELECT op FROM outbox`).all() as Array<{ op: string }>).map(
      r => r.op,
    );
    expect(ops).toContain("door.revoke");
    expect(ops).not.toContain("dm.control");
    // Any other failure is no empty pool: thrown.
    const take = jest.spyOn(keeper, "takeFromPool").mockRejectedValue(new Error("boom"));
    await expect(
      db.runInTransaction(tx =>
        doors.rehandAfterRevocation(tx, PEER, { version: 3, deviceIds: ["peer-new"] }),
      ),
    ).rejects.toThrow("boom");
    take.mockRestore();
  });

  it("re-hands over a door still open with the revoke BEHIND the hand-over, to the seal wait", async () => {
    const boxed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    if (!("door" in boxed)) throw new Error("no door handed");
    await db.runInTransaction(tx =>
      doors.adoptDoorFrom(tx, PEER, CONV, {
        doorId: "e".repeat(32),
        token: "peer-tok",
        expiresMin: Math.floor(NOW / 60_000) + 1000,
        issuerDevice: "peer-new",
      }),
    );
    await db.runInTransaction(tx =>
      doors.rehandAfterRevocation(tx, PEER, { version: 2, deviceIds: ["peer-new"] }),
    );
    const rows = db.raw
      .prepare(
        `SELECT outbox_id, op, payload, parent_outbox_id, parent_deadline_at FROM outbox ORDER BY rowid`,
      )
      .all() as Array<{
      outbox_id: string;
      op: string;
      payload: string;
      parent_outbox_id: string | null;
      parent_deadline_at: string | null;
    }>;
    const handover = rows.find(
      r =>
        r.op === "dm.control" &&
        (JSON.parse(r.payload) as { body: { doors: unknown[] } }).body.doors.length > 0,
    )!;
    const revoke = rows.find(r => r.op === "door.revoke")!;
    expect(JSON.parse(revoke.payload)).toEqual({ door_ids: [boxed.door.doorId] });
    // MUTATION (revoked first, then handed): the revoke has no parent and lands alone.
    const parents = db.raw
      .prepare(`SELECT parent_outbox_id FROM outbox_deadline_parents WHERE outbox_id = ?`)
      .all(revoke.outbox_id) as Array<{ parent_outbox_id: string }>;
    expect(parents.map(p => p.parent_outbox_id)).toEqual([handover.outbox_id]);
    expect(revoke.parent_outbox_id).toBeNull();
    expect(revoke.parent_deadline_at).toBe(new Date(NOW + HANDOVER_SEAL_WAIT_MS).toISOString());
    const c = (await contact()) as ContactBody;
    expect(c.rehanded_for_roster).toBe(2);
    expect(c.doors_to_peer).toHaveLength(1);
    expect(c.revoke_deferred).toEqual({
      gen: c.to_gen,
      door_id: c.doors_to_peer[0].door_id,
      until: NOW + HANDOVER_SEAL_WAIT_MS,
    });
    // The revoked box's door is no longer live, whatever the revoke's wait.
    expect(await db.runInTransaction(tx => doors.handedDoorLive(PEER, boxed.door.doorId, tx))).toBe(
      false,
    );
  });

  /** The peer names `doorId` as held: its hand-over merged here (`DoorKeeper.mergeHandover`). */
  const peerStates = (doorId: string) =>
    db.runInTransaction(tx =>
      keeper.mergeHandover(
        tx as never,
        { userId: PEER, deviceId: "peer-dev" },
        {
          doors: [],
          intro: {
            door_id: "9".repeat(32),
            token: "peer-intro",
            expires_min: Math.floor(NOW / 60_000) + 1000,
          },
          holds_door: doorId,
        },
      ),
    );

  it("counts a door handed to the peer only once the peer named it; a renewal in flight beside a stated door leaves `to` as it was", async () => {
    const handed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    if (!("door" in handed)) throw new Error("no door handed");
    await db.runInTransaction(tx =>
      doors.adoptDoorFrom(tx, PEER, CONV, {
        doorId: "e".repeat(32),
        token: "peer-tok",
        expiresMin: Math.floor(NOW / 60_000) + 1000,
        issuerDevice: "peer-dev",
      }),
    );
    const roads = () => db.runInTransaction(tx => doors.roads(PEER, tx, OWN_DEVICES));
    // MUTATION (the record alone): the door on record counts, and no box is owed to a peer that
    //   may never have received it.
    expect(await roads()).toEqual({ from: true, to: false, handing: false });
    expect(await peerStates(handed.door.doorId)).toBe("merged");
    expect(await roads()).toEqual({ from: true, to: true, handing: false });
    // A renewal queued (its door unnamed, its row on its way): the stated door still stands.
    // MUTATION (any hand-over in flight reads "not connected"): the box comes back on every
    //   renewal (R3's churn).
    await db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, PEER))!;
      await keeper.queueHandover(tx as never, PEER, c);
    });
    expect((await contact())!.doors_to_peer).toHaveLength(2);
    // The renewal is on its way: `handing`, beside the stated door.
    expect(await roads()).toEqual({ from: true, to: true, handing: true });
    // The stated door handed by a device of ours the own roster no longer lists: dead with it.
    await db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, PEER))!;
      await records.put(
        "contact",
        PEER,
        {
          ...c,
          doors_to_peer: c.doors_to_peer.map(d =>
            d.door_id === handed.door.doorId ? { ...d, issued_by_device: "dev-gone" } : d,
          ),
        },
        tx,
      );
    });
    expect(await roads()).toEqual({ from: true, to: false, handing: true });
  });

  it("a live hand-over sealed proofed from a standing device stands in for the box: a co-member merely offline", async () => {
    const handed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    if (!("door" in handed)) throw new Error("no door handed");
    const nowMin = Math.floor(NOW / 60_000);
    const old = (over: Partial<DoorToPeer>): DoorToPeer => ({
      door_id: "7".repeat(32),
      token: "old.mac",
      expires_min: nowMin + 2 * 1440,
      issued_by_device: "dev-me",
      // Handed two days ago: long past the delivery time a fresh hand-over stands in for.
      handed_at: NOW - 2 * 24 * 3600_000,
      queued: true,
      ...over,
    });
    const withHanded = (d: DoorToPeer) =>
      db.runInTransaction(async tx => {
        const c = (await readContact(tx as never, PEER))!;
        await records.put(
          "contact",
          PEER,
          { ...c, doors_to_peer: [...c.doors_to_peer.filter(x => x.box), d] },
          tx,
        );
      });
    const roads = () => db.runInTransaction(tx => doors.roads(PEER, tx, OWN_DEVICES));
    await withHanded(old({ plain: true }));
    // Sealed plain, the door it was judged by gone: no road, the box is owed.
    expect((await roads()).handing).toBe(false);
    await withHanded(old({ proofed: true }));
    // MUTATION (not asked): a box minted each pass for a member that can open this one.
    expect((await roads()).handing).toBe(true);
    // Its device removed, or the door run out: no road.
    await withHanded(old({ proofed: true, issued_by_device: "dev-gone" }));
    expect((await roads()).handing).toBe(false);
    await withHanded(old({ proofed: true, expires_min: nowMin }));
    expect((await roads()).handing).toBe(false);
  });

  it("reads one record per member and no outbox in the reach's transaction", async () => {
    const handed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    if (!("door" in handed)) throw new Error("no door handed");
    await peerStates(handed.door.doorId);
    // A refused hand-over row to the peer: nothing the roads read asks of it.
    db.raw
      .prepare(
        `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, terminal, user_id, enqueued_at)
         VALUES ('o-1', 'dm.control', 'k-1', ?, 'FAILED', 1, ?, '2026-11-15')`,
      )
      .run(
        JSON.stringify({
          type: "door.handover",
          peer_user_id: PEER,
          body: { doors: [{ door_id: handed.door.doorId }] },
        }),
        ME,
      );
    const sql: string[] = [];
    const road = await db.runInTransaction(tx => {
      const spy = new Proxy(tx, {
        get(target, prop, recv) {
          const v = Reflect.get(target, prop, recv);
          if (typeof v !== "function") return v;
          return (...args: unknown[]) => {
            if (typeof args[0] === "string") sql.push(args[0]);
            return v.apply(target, args);
          };
        },
      });
      return doors.roads(PEER, spy, OWN_DEVICES);
    });
    expect(road).toEqual({ from: false, to: true, handing: false });
    // MUTATION (G2's refused-row scan kept): a per-member json_each over the outbox, and the
    //   refused row's door read as never handed though the peer named it.
    expect(sql.filter(q => /outbox/i.test(q))).toEqual([]);
  });

  it("re-hands once per roster head: the pair's second group does not revoke the first's fresh box door", async () => {
    await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    const roster = { version: 2, deviceIds: ["peer-new"] };
    // Group 1's page of the revocation; its pass then hands a door for the replacement box.
    await db.runInTransaction(tx => doors.rehandAfterRevocation(tx, PEER, roster));
    const boxed = await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, "conv-pair-2"));
    if (!("door" in boxed)) throw new Error("no door handed");
    const revokes = () =>
      (
        db.raw.prepare(`SELECT payload FROM outbox WHERE op = 'door.revoke'`).all() as Array<{
          payload: string;
        }>
      ).flatMap(r => (JSON.parse(r.payload) as { door_ids: string[] }).door_ids);
    expect(revokes()).not.toContain(boxed.door.doorId);
    // Group 2's page of the same revocation.
    await db.runInTransaction(tx => doors.rehandAfterRevocation(tx, PEER, roster));
    // MUTATION (per group): the box door just handed is revoked and the box is dead again.
    expect(revokes()).not.toContain(boxed.door.doorId);
    expect(await db.runInTransaction(tx => doors.handedDoorLive(PEER, boxed.door.doorId, tx))).toBe(
      true,
    );
    // A later revocation (a newer head) re-hands again.
    await db.runInTransaction(tx =>
      doors.rehandAfterRevocation(tx, PEER, { version: 3, deviceIds: ["peer-new"] }),
    );
    expect(revokes()).toContain(boxed.door.doorId);
  });

  it("hands nothing to and adopts nothing from a blocked peer", async () => {
    await db.runInTransaction(tx => records.put("block", PEER, { blocked: true }, tx));
    // MUTATION: a blocked peer's refusal unnamed — the caller cannot tell it from an empty pool.
    expect(await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV))).toEqual({
      refused: "GROUP_PEER_BLOCKED",
    });
    expect(await contact()).toBeNull();
  });

  it("keeps the doors of a removed peer that is still related elsewhere, and only drops the group", async () => {
    // MUTATION: revoking whatever the relation leaves a co-member of another group without a door.
    await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, "conv-other"));
    await db.runInTransaction(tx => doors.removalCut(tx, CONV, PEER, null));
    const c = (await contact()) as ContactBody;
    expect(c.state).toBe("co_member");
    expect(c.via_groups).toEqual(["conv-other"]);
    const revokes = db.raw.prepare(`SELECT * FROM outbox WHERE op = 'door.revoke'`).all();
    expect(revokes).toHaveLength(0);
  });

  it("closes a peer with no relation left: revoke behind the notice, U(0, 6 h) later, the notice door kept until it settles", async () => {
    await db.runInTransaction(tx => doors.handDoorFor(tx, PEER, CONV));
    await db.runInTransaction(tx =>
      doors.adoptDoorFrom(tx, PEER, CONV, {
        doorId: "e".repeat(32),
        token: "peer-tok",
        expiresMin: Math.floor(NOW / 60_000) + 1000,
        issuerDevice: "peer-dev",
      }),
    );
    const notice = await db.runInTransaction(tx =>
      doors.sendControl(
        tx,
        PEER,
        "glog.notice",
        { log_id: "00".repeat(32) },
        {
          conversationId: CONV,
          delayMs: 60_000,
        },
      ),
    );
    await db.runInTransaction(tx => doors.removalCut(tx, CONV, PEER, notice));
    const c = (await contact()) as ContactBody;
    expect(c.state).toBe("closed");
    expect(c.doors_from_peer).toHaveLength(1);
    const revoke = db.raw
      .prepare(`SELECT payload, next_attempt_at FROM outbox WHERE op = 'door.revoke'`)
      .get() as { payload: string; next_attempt_at: string };
    expect(Date.parse(revoke.next_attempt_at)).toBe(NOW + REMOVAL_REVOKE_DELAY_MAX_MS * 0.5);
    const sent = db.raw
      .prepare(`SELECT payload, next_attempt_at FROM outbox WHERE outbox_id = ?`)
      .get(notice) as { payload: string; next_attempt_at: string };
    expect(JSON.parse(sent.payload)).toMatchObject({
      type: "glog.notice",
      peer_user_id: PEER,
      own_copy: false,
    });
    expect(Date.parse(sent.next_attempt_at)).toBe(NOW + 60_000);
    // The notice unsettled: the door stays. Settled: the sweep drops it.
    expect(await doors.dropPinnedNoticeDoors()).toBe(0);
    await outbox.markSynced(notice);
    expect(await doors.dropPinnedNoticeDoors()).toBe(1);
    expect(((await contact()) as ContactBody).doors_from_peer).toHaveLength(0);
  });

  it("sends a control to this account's own devices as the own copy alone", async () => {
    await db.runInTransaction(tx =>
      doors.sendToOwnDevices(
        tx,
        "group.secret",
        { log_id: "00".repeat(32), k: 1, ms: "" },
        {
          conversationId: CONV,
        },
      ),
    );
    const row = db.raw.prepare(`SELECT payload FROM outbox WHERE op = 'grp.control'`).get() as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toMatchObject({
      peer_user_id: ME,
      own_copy: true,
      type: "group.secret",
    });
  });
});
