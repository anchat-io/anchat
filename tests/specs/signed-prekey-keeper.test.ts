/**
 * The purge of a retired signed prekey waits for proof, and a forced rotation
 * needs a real mismatch.
 *
 * The purge is the one irreversible step: a key kept an hour too long costs
 * nothing, one deleted an hour too soon costs a message. So it deletes only
 * when the grace has passed on a freshly measured server clock, every source that
 * could still hand this device a bootstrap has run again from a start AFTER the
 * grace ended and said it finished, and no held handshake deposit names the pair.
 */
import nacl from "tweetnacl";

import { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { RetryBarrierRepository, SELF } from "@/data/repositories/MessageRetryRepository";
import { SignedPrekeyKeeper } from "@/infrastructure/sync/SignedPrekeyKeeper";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { HANDSHAKE_DEPOSIT_KINDS } from "@/infrastructure/delivery/depositPipeline";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { signedPrekeyNamedByEnvelope } from "@/core/use-cases/deviceIdentity/signedPrekeysNamedByUnopened";
import { resetOffClockDraws } from "@/core/use-cases/deviceIdentity/reconcileSignedPrekey";
import { PRODUCTION_SPK_POLICY } from "@/data/crypto/v2/signedPrekeyPolicy";
import { encodeHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import { initiateHandshake } from "@/data/crypto/v2/pqxdh";
import { sealHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import { encodeHandshakeEnvelope } from "@/data/crypto/v2/directEnvelope";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeTestDb } from "../helpers/sqlite";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { storedKeysOf, testAccount, testDevice } from "../helpers/rosterChain";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

beforeAll(() => runRngHealthCheck());
beforeEach(() => resetOffClockDraws());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x61);
const self = testDevice(alice, "ios-SELF", 0xb1);
const USER = alice.userId;
const DEVICE = self.deviceId;
const WRAP = new Uint8Array(32).fill(0x2c);
const HOUR = 60 * 60 * 1000;
const SERVER_NOW = Date.parse("2026-10-30T12:00:00.000Z");
const ago = (ms: number) => new Date(SERVER_NOW - ms).toISOString();

interface Knobs {
  measured: boolean;
  /** Sources that actually note their fact when run. */
  notes: { synced: boolean; owed: boolean; shares: boolean };
  /** What `prekeys.fetch` serves for this device. */
  served: { spk_id: string; spk_seq: number; spk_accepted_at: string } | null;
  /** A group's share pull that throws this instead of pulling. */
  refuse: Record<string, Error>;
  /** What a group's share pull runs before it notes its fact (the chain read, say). */
  pull?: (conversationId: string) => Promise<void>;
}

async function world(over: Partial<Knobs> = {}, groups: string[] = ["g1"]) {
  const knobs: Knobs = {
    measured: true,
    notes: { synced: true, owed: true, shares: true },
    served: null,
    refuse: {},
    ...over,
  };
  const membershipRefused = jest.fn();
  const db = makeTestDb();
  const prekeySecrets = new DevicePrekeySecretRepository(db, {
    serverNowMs: () => SERVER_NOW,
    graceMs: PRODUCTION_SPK_POLICY.graceMs,
  });
  const marks = new SignedPrekeyMarkRepository(db);
  const barrier = new RetryBarrierRepository(db);
  const outbox = new OutboxRepository(db, USER);
  await prekeySecrets.insertMany([storedKeysOf(alice, self, WRAP).identity], db.tx() as never);
  const ran: string[] = [];
  const note = (subject: string, fact: Parameters<RetryBarrierRepository["note"]>[1]) =>
    barrier.note(subject, fact, new Date().toISOString());

  const keeper = new SignedPrekeyKeeper({
    db: { runInTransaction: fn => db.runInTransaction(fn as never) },
    prekeySecrets,
    marks,
    outbox,
    heldHandshakes: () =>
      new DepositWaitingRepository(db as never).heldSignedPrekeys(HANDSHAKE_DEPOSIT_KINDS),
    barrier,
    rpc: {
      invoke: async (op: string) => {
        ran.push(op);
        if (!knobs.served) {
          throw new RpcError({
            code: "NOT_FOUND",
            message: "no_signed_prekey",
            details: { reason: "no_signed_prekey" },
          });
        }
        // The server serves the pair's advertisement beside it.
        return { session_suites: ACCEPTED_SESSION_SUITE_BITS, ...knobs.served };
      },
    } as never,
    clock: { nowMs: () => SERVER_NOW, measuredWithin: () => knobs.measured },
    policy: PRODUCTION_SPK_POLICY,
    signedTimeQuantumMs: 24 * HOUR,
    identity: async () => ({ userId: USER, deviceId: DEVICE, wrapKey: WRAP }),
    activeGroupIds: async () => groups,
    drains: {
      fullSync: async () => {
        ran.push("fullSync");
        if (knobs.notes.synced) await note(SELF, "synced");
      },
      drainMailbox: async () => {
        ran.push("owed");
        if (knobs.notes.owed) await note(SELF, "mailbox-drained");
      },
      pullShares: async id => {
        ran.push(`shares:${id}`);
        const refusal = knobs.refuse[id];
        if (refusal) throw refusal;
        if (knobs.pull) await knobs.pull(id);
        if (knobs.notes.shares) await note(id, "keys-pulled");
      },
    },
    membershipRefused,
    schedule: () => {},
    isRunning: () => true,
  });

  const hold = async (spkId: string, spkSeq: number) => {
    await prekeySecrets.insertMany(
      [
        {
          device_id: DEVICE,
          kind: "spk",
          key_id: spkId,
          pool: null,
          sealed_secret: "sealed",
          created_at: "2026-10-01T00:00:00.000Z",
          retired_at: null,
          session_suites: ACCEPTED_SESSION_SUITE_BITS,
        },
      ],
      db.tx() as never,
    );
    await marks.insertPending({ userId: USER, deviceId: DEVICE, spkId, spkSeq }, db.tx() as never);
  };
  const accept = (spkId: string, acceptedAt: string) =>
    db.runInTransaction(tx => marks.accept(USER, DEVICE, spkId, acceptedAt, tx as never));
  const keys = () =>
    (
      db.raw
        .prepare(`SELECT key_id FROM device_prekey_secrets WHERE kind = 'spk' ORDER BY key_id`)
        .all() as Array<{ key_id: string }>
    ).map(r => r.key_id);

  /** spk-1 retired `retiredAgo` before now by spk-2, which is current. */
  const retire = async (retiredAgo: number) => {
    await hold("spk-1", 1);
    await hold("spk-2", 2);
    await accept("spk-2", ago(retiredAgo));
  };
  return {
    db,
    keeper,
    knobs,
    ran,
    keys,
    retire,
    hold,
    accept,
    marks,
    outbox,
    prekeySecrets,
    membershipRefused,
  };
}

describe("the purge waits for the grace", () => {
  it("has nothing to do when no pair is retired", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    expect(await w.keeper.purgeIfProven()).toEqual({ kind: "nothing" });
  });

  it("keeps a pair inside its grace and runs no drain for it", async () => {
    const w = await world();
    await w.retire(23 * HOUR);
    expect(await w.keeper.purgeIfProven()).toEqual({ kind: "deferred", why: "grace-running" });
    expect(w.keys()).toEqual(["spk-1", "spk-2"]);
    expect(w.ran).toEqual([]);
  });

  it("does not delete on a server clock nobody measured recently", async () => {
    const w = await world({ measured: false });
    await w.retire(30 * HOUR);
    // MUTATION: judging on the phone's clock before any measurement deletes a
    // key on a time that may be days out.
    expect(await w.keeper.purgeIfProven()).toEqual({
      kind: "deferred",
      why: "no-fresh-server-time",
    });
    expect(w.keys()).toEqual(["spk-1", "spk-2"]);
    expect(w.ran).toEqual([]);
  });
});

describe("the purge waits for proof that nothing can still hand the device a bootstrap", () => {
  it("deletes the retired pair, its mark and its answered handshakes once every source finished", async () => {
    const w = await world();
    await w.retire(30 * HOUR);
    await w.db.execute(
      `INSERT INTO answered_handshakes (spk_id, session_id, peer_user_id, peer_device_id, answered_at)
       VALUES ('spk-1', 's1', 'p', 'd', ?)`,
      [ago(40 * HOUR)],
    );

    const outcome = await w.keeper.purgeIfProven();

    expect(outcome).toEqual({ kind: "purged", spkIds: ["spk-1"], kept: [] });
    expect(w.keys()).toEqual(["spk-2"]);
    expect((await w.marks.list(USER, DEVICE)).map(m => m.spk_id)).toEqual(["spk-2"]);
    expect(w.db.raw.prepare(`SELECT 1 FROM answered_handshakes`).all()).toEqual([]);
    // Every source was run, in this order, for the group too.
    expect(w.ran).toEqual(["fullSync", "owed", "shares:g1"]);
  });

  it.each([
    ["a topic that did not finish (no `synced`)", { synced: false, owed: true, shares: true }],
    ["the owed queue that did not finish", { synced: true, owed: false, shares: true }],
    ["a group's key shares that were not pulled", { synced: true, owed: true, shares: false }],
  ])("keeps the key when %s", async (_why, notes) => {
    const w = await world({ notes });
    await w.retire(30 * HOUR);
    expect(await w.keeper.purgeIfProven()).toEqual({ kind: "deferred", why: "not-proven" });
    expect(w.keys()).toEqual(["spk-1", "spk-2"]);
  });

  it("does not count a drain that began BEFORE the grace ended", async () => {
    // Every fact exists, but from yesterday: none of the sources ran again.
    const w = await world({ notes: { synced: false, owed: false, shares: false } });
    await w.retire(30 * HOUR);
    const yesterday = ago(40 * HOUR);
    const barrier = new RetryBarrierRepository(w.db);
    await barrier.note(SELF, "synced", yesterday);
    await barrier.note(SELF, "mailbox-drained", yesterday);
    await barrier.note("g1", "keys-pulled", yesterday);

    // MUTATION: ignoring the start of the proof accepts a drain that could not
    // have taken a bootstrap sealed during the grace and still on the server.
    expect(await w.keeper.purgeIfProven()).toEqual({ kind: "deferred", why: "not-proven" });
    expect(w.keys()).toEqual(["spk-1", "spk-2"]);
  });

  it("asks for a share pull of every group, not one", async () => {
    const w = await world({}, ["g1", "g2", "g3"]);
    await w.retire(30 * HOUR);
    await w.keeper.purgeIfProven();
    expect(w.ran.filter(r => r.startsWith("shares:"))).toEqual([
      "shares:g1",
      "shares:g2",
      "shares:g3",
    ]);
  });
});

describe("a group this account is not in owes no shares", () => {
  const notAParticipant = () =>
    new RpcError({
      code: "AUTH_FORBIDDEN",
      message: "not a participant of this conversation",
      details: { reason: "not_a_participant" },
    });

  it("purges on the other groups' proof, and hands the refused group to its convergence", async () => {
    const warn = jest.spyOn(logger, "warn");
    const w = await world({ refuse: { g2: notAParticipant() } }, ["g1", "g2", "g3"]);
    await w.retire(30 * HOUR);

    const outcome = await w.keeper.purgeIfProven();

    // MUTATION: the refusal rethrown — the whole purge fails, every half hour,
    // for ever (spk.purge_failed on every phone).
    expect(outcome).toEqual({ kind: "purged", spkIds: ["spk-1"], kept: [] });
    expect(w.ran.filter(r => r.startsWith("shares:"))).toEqual([
      "shares:g1",
      "shares:g2",
      "shares:g3",
    ]);
    // MUTATION: the group left out silently — the divergence never converges.
    expect(w.membershipRefused).toHaveBeenCalledWith("g2");
    expect(warn).toHaveBeenCalledWith("spk.purge_group_not_participant", { conversationId: "g2" });
    warn.mockRestore();
  });

  it.each([
    [
      "AUTH_FORBIDDEN without the reason",
      new RpcError({ code: "AUTH_FORBIDDEN", message: "not a participant of this conversation" }),
    ],
    [
      "a storage error",
      new RpcError({ code: "STORAGE_ERROR", message: "participant lookup failed" }),
    ],
    ["a lost answer", new Error("socket closed")],
  ])(
    "any other failure of a pull leaves the purge unproven, and the other groups pulled: %s",
    async (_why, err) => {
      const w = await world({ refuse: { g2: err } }, ["g1", "g2", "g3"]);
      await w.retire(30 * HOUR);
      // MUTATION: matching the code or the words instead of the reason takes
      // these for "not in the group" and deletes on a proof that never ran.
      expect(await w.keeper.purgeIfProven()).toEqual({ kind: "deferred", why: "not-proven" });
      expect(w.keys()).toEqual(["spk-1", "spk-2"]);
      expect(w.membershipRefused).not.toHaveBeenCalled();
      // MUTATION: the failure thrown out of the loop — the groups after it are never pulled.
      expect(w.ran.filter(r => r.startsWith("shares:"))).toEqual([
        "shares:g1",
        "shares:g2",
        "shares:g3",
      ]);
    },
  );
});

describe("a group whose chain this build cannot read", () => {
  // The pull reads the group's chain first (`chainFor` → `refreshGroupState`).
  const owner = deriveAccountIdentity(new Uint8Array(32).fill(3));
  const link = (conversationId: string) =>
    buildGroupStateLink(
      {
        conversationId,
        seq: 0,
        prevStateHash: null,
        members: [{ userId: "o", accountPublicKey: owner.publicKey, role: "OWNER" }],
        authorUserId: "o",
        nowIso: "2026-10-04T00:00:00.000Z",
      },
      owner,
    ).wire;
  const roleLess = (conversationId: string) => {
    const wire = link(conversationId);
    const blob = JSON.parse(wire.link_blob) as {
      members: Array<Record<string, unknown>>;
      proof?: unknown;
    };
    delete blob.proof;
    for (const m of blob.members) delete m.role;
    return { ...wire, link_blob: JSON.stringify(blob) };
  };
  const pullReadingChains = (served: Record<string, unknown>) => {
    const chains = makeTestDb();
    const repo = new GroupStateRepository(chains);
    return async (conversationId: string) => {
      await refreshGroupState(
        { conversationId, selfUserId: "me", selfAccountPublicKey: new Uint8Array(32).fill(9) },
        {
          db: {
            runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(chains.tx() as never),
          },
          groupState: repo,
          peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
          rpc: {
            invoke: async () => ({
              links: [{ ...(served[conversationId] as object), author_user_id: "o" }],
              head_seq: 0,
              more: false,
              members: [],
            }),
          } as never,
        },
      );
    };
  };

  it.each([
    ["a role-less link", (id: string) => roleLess(id)],
    ["a blob that is not one", (id: string) => ({ ...link(id), link_blob: "{not json" })],
  ])(
    "does not stop the purge: %s in one of two groups, the other drains, the proof holds",
    async (_why, bad) => {
      const w = await world(
        { pull: pullReadingChains({ "g-old": bad("g-old"), "g-new": link("g-new") }) },
        ["g-old", "g-new"],
      );
      await w.retire(30 * HOUR);

      // MUTATION: the chain read throwing on an unreadable link — spk.purge_failed, for ever.
      expect(await w.keeper.purgeIfProven()).toEqual({
        kind: "purged",
        spkIds: ["spk-1"],
        kept: [],
      });
      expect(w.ran.filter(r => r.startsWith("shares:"))).toEqual(["shares:g-old", "shares:g-new"]);
    },
  );
});

describe("a held handshake names the pair", () => {
  // The recipient keys the stored identity row carries (see `storedKeysOf`).
  const rx = nacl.scalarMult.base(new Uint8Array(32).fill(0x0c));
  const rm = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x0d)).publicKey;

  /** A first message's envelope naming `spkId`; `suite2` seals a version-3 header under suite 2. */
  function handshakeNaming(spkId: string, suite2 = false): Uint8Array {
    const sets = suite2 ? 0b11 : 1;
    const suite = suite2 ? 2 : CURRENT_SUITE.id;
    const idPair = nacl.box.keyPair();
    const eph = nacl.box.keyPair();
    const outer = nacl.box.keyPair();
    const spk = nacl.box.keyPair();
    const initiated = initiateHandshake(
      {
        sessionSuites: sets,
        identityPub: rx,
        spkId,
        signedPrekeyPub: spk.publicKey,
        signedPrekeyMlkemPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(0x21)).publicKey,
      },
      {
        identitySecret: idPair.secretKey,
        identityPub: idPair.publicKey,
        ephemeralSecret: eph.secretKey,
        ephemeralPub: eph.publicKey,
      },
      "msg",
      { suite, initiatorSuites: sets },
    );
    const account = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x44));
    const credential = signDeviceCredential(
      {
        suite: CURRENT_SUITE.id,
        userId: "sender",
        deviceId: "sender-dev",
        ed25519Pub: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x45)).publicKey,
        x25519Pub: idPair.publicKey,
        mlkemPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(0x46)).publicKey,
        deliveryKeysHash: new Uint8Array(32).fill(0x4d),
        createdAt: "2026-09-01T00:00:00.000Z",
        expiresAt: "2026-12-01T00:00:00.000Z",
      },
      { publicKey: account.publicKey, secretKey: account.secretKey },
    );
    const sealed = sealHandshake(
      {
        suite,
        headerBytes: encodeHandshakeOffer(initiated.offer),
        senderCredential: encodeCredential(credential),
      },
      { x25519PublicKey: rx, mlkemPublicKey: rm },
      { x25519SecretKey: outer.secretKey, x25519PublicKey: outer.publicKey },
    );
    return encodeHandshakeEnvelope(sealed, new Uint8Array([1, 0, 0, 0, 0]));
  }

  // A HELD handshake deposit: its bytes are on the server, so the pair it names is
  // read at its filing (`signedPrekeyNamedByEnvelope`, kept as `payload.spk`) and counted here.
  const identityKeys = {
    x25519Secret: new Uint8Array(32).fill(0x0c),
    mlkemSeed: new Uint8Array(64).fill(0x0d),
  };
  async function holdHandshake(
    w: Awaited<ReturnType<typeof world>>,
    seq: number,
    spk: Record<string, unknown>,
  ) {
    await w.db.execute(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
         payload, sender_user_id, reason, next_try_ms, created_ms)
       VALUES (?, ?, 1, 'held', 'm', ?, 'sender', 'sender-unknown', 1, 1)`,
      [
        `w${seq}`,
        seq,
        JSON.stringify({ deposit_kind: DEPOSIT_KIND.HANDSHAKE, why: "no-roster", ...spk }),
      ],
    );
  }

  it("reads the pair a held handshake names from its envelope, and none from what never opens", () => {
    const envelope = handshakeNaming("spk-1");
    expect(signedPrekeyNamedByEnvelope(envelope, identityKeys)).toBe("spk-1");
    // A suite-2 first message (header version 3).
    // MUTATION: the reader taking version 2 alone — the pair is unknown, every pair kept.
    expect(signedPrekeyNamedByEnvelope(handshakeNaming("spk-1", true), identityKeys)).toBe("spk-1");
    // Sealed to other keys: it never opens here, and names nothing.
    expect(
      signedPrekeyNamedByEnvelope(envelope, { ...identityKeys, x25519Secret: new Uint8Array(32) }),
    ).toBeNull();
    // Not a handshake.
    expect(signedPrekeyNamedByEnvelope(new Uint8Array([2, 1, 2]), identityKeys)).toBeNull();
  });

  it("keeps the pair a HELD handshake names, and purges the one it does not", async () => {
    const w = await world();
    await w.retire(30 * HOUR);
    const envelope = handshakeNaming("spk-1");
    await holdHandshake(w, 7, { spk: signedPrekeyNamedByEnvelope(envelope, identityKeys) });
    // MUTATION: held handshakes not counted — the pair a contact's held first message needs is
    //   purged before it is judged, and it never opens.
    expect(await w.keeper.purgeIfProven()).toMatchObject({
      kind: "purged",
      spkIds: [],
      kept: [{ spkId: "spk-1", why: "named-by-held-handshake" }],
    });
    expect(w.keys()).toContain("spk-1");
  });

  it("a held handshake these keys cannot open names nothing; one filed with no name keeps every pair", async () => {
    const w = await world();
    await w.retire(30 * HOUR);
    await holdHandshake(w, 7, { spk: null });
    // A held message (not a handshake) names nothing either.
    await w.db.execute(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
         payload, sender_user_id, reason, next_try_ms, created_ms)
       VALUES ('r', 8, 1, 'held', 'm', ?, 'sender', 'sender-unknown', 1, 1)`,
      [JSON.stringify({ deposit_kind: DEPOSIT_KIND.RATCHET, why: "awaiting-session" })],
    );
    expect(await w.keeper.purgeIfProven()).toMatchObject({ kind: "purged", spkIds: ["spk-1"] });

    const v = await world();
    await v.retire(30 * HOUR);
    await holdHandshake(v, 9, {});
    expect(await v.keeper.purgeIfProven()).toMatchObject({
      kind: "purged",
      spkIds: [],
      kept: [{ spkId: "spk-1", why: "held-handshake-unnamed" }],
    });
  });
});

describe("a forced rotation needs a real mismatch with the bundle the server serves", () => {
  async function pairs(w: Awaited<ReturnType<typeof world>>) {
    await w.hold("spk-4", 4);
    await w.accept("spk-4", ago(2 * HOUR));
  }
  const publishes = (w: Awaited<ReturnType<typeof world>>) =>
    w.db.raw.prepare(`SELECT payload FROM outbox WHERE op = 'prekeys.publish'`).all() as Array<{
      payload: string;
    }>;

  it("rotates when a bootstrap is refused and the server serves a pair this device does not hold", async () => {
    const w = await world({ served: { spk_id: "spk-x", spk_seq: 9, spk_accepted_at: ago(HOUR) } });
    await pairs(w);

    await w.keeper.requestForced("spk-x", "gone");

    const rows = publishes(w);
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0].payload) as { signed_prekey: { spk_seq: number } };
    expect(payload.signed_prekey.spk_seq).toBe(10);
    expect(w.ran).toContain("prekeys.fetch");
  });

  it("does not rotate when the server serves the pair this device holds (the sender fetched long ago)", async () => {
    const w = await world({
      served: { spk_id: "spk-4", spk_seq: 4, spk_accepted_at: ago(2 * HOUR) },
    });
    await pairs(w);

    await w.keeper.requestForced("spk-old", "retired");

    // MUTATION: rotating on every refusal spends a rotation per stale sender.
    expect(publishes(w)).toHaveLength(0);
  });

  it("asks the server once for a burst of refusals", async () => {
    const w = await world({
      served: { spk_id: "spk-4", spk_seq: 4, spk_accepted_at: ago(2 * HOUR) },
    });
    await pairs(w);
    const runs = [0, 1, 2, 3, 4].map(i => w.keeper.requestForced(`spk-${i}`, "gone"));
    // A burst joins the one run in flight: every caller gets that same promise.
    expect(new Set(runs).size).toBe(1);
    await Promise.all(runs);
    expect(w.ran.filter(r => r === "prekeys.fetch")).toHaveLength(1);
  });
});
