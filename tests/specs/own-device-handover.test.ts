/**
 * The hand-over to a device added to the account. Seen on a device: the new phone showed no own name or picture and
 * every contact as "User". Its keyring pull said `{"why":"admitted","reason": "no-root"}`: the
 * own-device keyring holds every contact's key, and it failed only because the ROOT
 * never arrived (the root mail was refused `no-device` and never owed again; the phone's own ask
 * was refused as not standing).
 *
 *   - THE SENDER: the hand-over queues the root mail alone of the profile (nothing that
 *     grows with the contacts), in the caller's transaction; false when this device holds no root
 *     (the caller rolls its claim back). A refused hand-over row puts the debt back; a refused
 *     rotation root mail does not. A sibling's ask is answered by the debt while it is owed, else
 *     by the root mail alone, at most once an hour.
 *   - THE RECEIVER: the root mail lands the root, and its arrival reads the keyring, which yields
 *     every contact's key at once.
 *   - THE NOTICE: its states from the facts the device holds, each written (and emitted) where it
 *     happens — never a timer, never an outbox row's SYNCED.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tx } from "@/infrastructure/db";
import {
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_WANT,
  decodeOwnRoot,
  encodeOwnRoot,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  generateProfileRootKey,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import { sealKeyring } from "@/data/crypto/v2/profileKeyring";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import {
  OWN_HANDOVER_CHANGED,
  OwnHandoverRepository,
  ownRootAskKey,
} from "@/data/repositories/OwnHandoverRepository";
import { ProfileDistribution } from "@/infrastructure/profile/ProfileDistribution";
import { KEYRING_MERGED, ProfileKeyring } from "@/infrastructure/profile/ProfileKeyring";
import { ownHandoverState } from "@/shared/ownHandoverState";
import { contactRowPlanner } from "@/infrastructure/delivery/contactDelivery";
import { completeOwnHandover } from "@/core/use-cases/deviceIdentity/completeOwnHandover";
import { OWN_HANDOVER_COPY } from "@/shared/ownHandoverCopy";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { queueArchiveKeyPackage } from "@/core/use-cases/archive/handOverArchiveKey";
import { encodeDmControl, readDmEvent } from "@/data/crypto/v2/dmEvent";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { logger } from "@/infrastructure/logger";
import { decodeArchiveKeyPart } from "@/data/crypto/v2/archiveKeyPackage";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";

beforeAll(() => runRngHealthCheck());

const SELF = "0b0b0b0b-0000-4000-8000-000000000001";
const OLD = "dev-old";
const NEW = "dev-new";
const NOW = Date.parse("2026-11-19T12:00:00.000Z");
const HOUR = 3_600_000;

const contact = (n: number) => `c0c0c0c0-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Rig {
  db: LanedTestDb;
  keys: ProfileKeyRepository;
  handover: OwnHandoverRepository;
  dist: ProfileDistribution;
  keyring: ProfileKeyring;
  /** The server's keyring row, sealed under the account's root; null: the account holds none. */
  server: { keyring: null | { epoch: number; version: number; suite: number; ciphertext: string } };
  clock: { ms: number };
  refused: string[];
  /** What `onSiblingAsked` answers (the group log's debt: true while the device is owed). */
  owed: { value: boolean };
  settle: () => Promise<void>;
}

async function rig(): Promise<Rig> {
  const db = await makeLanedTestDb();
  const keys = new ProfileKeyRepository(db as never, fakeSealer);
  const outbox = new OutboxRepository(db as never, SELF);
  const handover = new OwnHandoverRepository(db as never);
  const refused: string[] = [];
  const jobs: Array<Promise<void>> = [];
  const clock = { ms: NOW };
  const owed = { value: false };
  const server: Rig["server"] = { keyring: null };
  const run = (_l: string, work: () => Promise<void>, onFailure: (e: unknown) => void) =>
    void jobs.push(work().catch(onFailure));
  const rpc = {
    invoke: async (op: string, payload: Record<string, unknown>) => {
      if (op !== "keyring.fetch") throw new Error(`unexpected ${op}`);
      if (!server.keyring) return { status: "none" };
      const { epoch, version, suite, ciphertext } = server.keyring;
      if (payload.have_version === version) return { status: "up_to_date", epoch, version, suite };
      return { status: "ok", epoch, version, suite, ciphertext };
    },
  };
  const keyring = new ProfileKeyring({
    selfUserId: () => SELF,
    acts: () => true,
    rpc: rpc as never,
    db: db as never,
    keys,
    outbox,
    profileSync: { request: () => undefined, requestBare: () => undefined } as never,
    snapshots: { listLocal: async () => [], apply: async () => 0 },
    keyringNone: (userId, epoch) =>
      db.runInTransaction(tx => handover.keyringNone(userId, epoch, tx)),
    setUnreadable: async () => undefined,
    run,
    isRunning: () => true,
    now: () => clock.ms,
  });
  // An own device is reached through an own door: the delivery plane. The row holds the bytes
  // under this device's own seal (XOR here), never in the clear.
  const ownSeal = {
    seal: async (b: Uint8Array) => `own:${Buffer.from(b.map(x => x ^ 0x5a)).toString("base64")}`,
  };
  const dist = new ProfileDistribution({
    selfUserId: () => SELF,
    acts: () => true,
    selfDeviceId: async () => OLD,
    db: db as never,
    keys,
    isPrimaryDevice: async () => true,
    depositDoor: async () => "open",
    relationsWired: async () => true,
    mail: {
      outbox,
      relationOf: async () => "delivery",
      wantRelationOf: async () => "delivery",
      profileMailCarried: async () => true,
      ownSeal,
      readsIn: tx => ({
        selfUserId: SELF,
        selfDeviceId: async () => OLD,
        ownKey: () => keys.getOwn(SELF, tx),
        audienceOf: async () => null,
        pairCode: async () => ({ code: "ABC234", seq: 5 }),
        isIncognito: async () => false,
      }),
      forgetGrant: async () => undefined,
    },
    outbox: outbox as never,
    directCrypto: { devicesOf: async () => [] } as never,
    rpc: rpc as never,
    profileSync: { request: () => undefined } as never,
    queueRotation: async () => undefined,
    hasPendingPublish: async () => false,
    isIncognito: async () => false,
    queueKeyring: async () => undefined,
    handover,
    siblingHandoverRefused: async deviceId => {
      refused.push(deviceId);
      return "owed";
    },
    onSiblingAsked: async () => owed.value,
    // As CompositionRoot wires it (held by profile-keyring-static.test.ts).
    onRootArrived: () => keyring.request("root-arrived"),
    storePairCode: async () => ({ outcome: "applied" as const, heldSeq: null }),
    markOwnState: async () => undefined,
    escrow: {
      open: async () => ({ kind: "escrow-no-opening-key" }),
      settleOpeningKey: async () => undefined,
    },
    emit: () => undefined,
    run,
    isRunning: () => true,
    now: () => clock.ms,
  });
  const settle = async () => {
    while (jobs.length > 0) await jobs.shift();
  };
  return { db, keys, handover, dist, keyring, server, clock, refused, owed, settle };
}

const unseal = (selfSealed: string) =>
  new Uint8Array(Buffer.from(selfSealed.slice(4), "base64").map(x => x ^ 0x5a));

function keysRows(db: LanedTestDb) {
  return (
    db.raw
      .prepare(
        `SELECT idempotency_key, payload FROM outbox
          WHERE op = 'dm.control' AND payload LIKE '%profile.keys%' ORDER BY enqueued_at, rowid`,
      )
      .all() as Array<{ idempotency_key: string; payload: string }>
  ).map(r => ({ key: r.idempotency_key, p: JSON.parse(r.payload) as Record<string, unknown> }));
}

function groupsRows(db: LanedTestDb) {
  return (
    db.raw
      .prepare(
        `SELECT idempotency_key, payload FROM outbox
          WHERE op = 'dm.control' AND payload LIKE '%handover.groups%' ORDER BY enqueued_at, rowid`,
      )
      .all() as Array<{ idempotency_key: string; payload: string }>
  ).map(r => ({ key: r.idempotency_key, p: JSON.parse(r.payload) as Record<string, unknown> }));
}

/** Every `dm.control` row of the hand-over, in the order queued (the order they are sealed). */
function handoverRows(db: LanedTestDb) {
  return (
    db.raw
      .prepare(`SELECT idempotency_key, payload FROM outbox WHERE op = 'dm.control' ORDER BY rowid`)
      .all() as Array<{ idempotency_key: string; payload: string }>
  ).map(r => ({ key: r.idempotency_key, p: JSON.parse(r.payload) as Record<string, unknown> }));
}

const giveRoot = (r: Rig, root = generateProfileRootKey(), epoch = 1) =>
  r.db.runInTransaction(tx =>
    r.keys.saveOwn({ userId: SELF, epoch, root, version: 3, dirty: false }, tx),
  );

/** The hand-over's profile part as the handing transaction queues it: the root, then the count. */
async function queueHandover(r: Rig, deviceId: string, groups: number, tx: Tx) {
  const handover = await r.dist.queueHandoverRoot(deviceId, tx);
  if (!handover) return false;
  await handover.groupsHanded(groups, 0);
  return true;
}

describe("the sender: the root mail alone, in the caller's transaction", () => {
  let r: Rig;
  beforeEach(async () => {
    r = await rig();
  });
  afterEach(() => r.db.close());

  it("queues the root mail to that one device, and nothing that grows with the contacts", async () => {
    const root = generateProfileRootKey();
    await giveRoot(r, root);
    await r.db.runInTransaction(async tx => {
      for (let i = 1; i <= 40; i++) {
        await r.keys.storeInbound(
          {
            ownerUserId: contact(i),
            tier: PROFILE_TIER_FULL,
            epoch: 1,
            key: new Uint8Array(32).fill(i),
          },
          "t",
          tx,
        );
      }
    });
    expect(await r.db.runInTransaction(tx => queueHandover(r, NEW, 2, tx))).toBe(true);
    const rows = keysRows(r.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toMatch(new RegExp(`^profile\\.keys:${NEW}:handover:[0-9a-f]{32}:root$`));
    expect([rows[0].p.peer_user_id, rows[0].p.to_device_id]).toEqual([SELF, NEW]);
    const mail = decodeOwnRoot(unseal((rows[0].p.body as { self_sealed: string }).self_sealed));
    expect(mail.root).toEqual({ key: root, epoch: 1, version: 3 });
    // And the count of groups handed in the same commit, a fixed-size control to that device.
    // MUTATION (the count not sent): the new device's notice can never complete.
    expect(groupsRows(r.db)).toEqual([
      {
        key: rows[0].key.replace(/root$/, "groups"),
        p: expect.objectContaining({
          type: "handover.groups",
          peer_user_id: SELF,
          to_device_id: NEW,
          // MUTATION (`key_parts` left out when zero): the new phone cannot tell "no keys" from
          //   "not yet", and its last arrival row waits for parts that never come.
          body: { groups: 2, key_parts: 0 },
        }),
      },
    ]);
  });

  it("answers false when this device holds no root, and the claim's rollback leaves nothing queued", async () => {
    // As the hand-over's claim does (`SiblingRootNotHeld`): no root, the transaction rolls back.
    let answered: boolean | null = null;
    await expect(
      r.db.runInTransaction(async tx => {
        answered = await queueHandover(r, NEW, 0, tx);
        if (!answered) throw new Error("no root");
      }),
    ).rejects.toThrow("no root");
    // MUTATION (true whatever was queued): the device is marked handed with no root sent.
    expect(answered).toBe(false);
    expect(keysRows(r.db)).toEqual([]);
    expect(groupsRows(r.db)).toEqual([]);
    // The word that a hand-over began goes with the rest.
    expect(handoverRows(r.db)).toEqual([]);
  });

  it("taking the ask up says so first: the word goes to that device ahead of the root mail", async () => {
    await giveRoot(r);
    expect(await r.db.runInTransaction(tx => queueHandover(r, NEW, 1, tx))).toBe(true);
    const rows = handoverRows(r.db);
    // MUTATION (not queued): the new phone names this one as absent while it works.
    // MUTATION (queued after the root mail): the word waits behind the root's seal.
    expect(rows.map(x => x.p.type)).toEqual(["handover.taken", "profile.keys", "handover.groups"]);
    expect(rows[0]).toEqual({
      key: rows[1].key.replace(/root$/, "taken"),
      p: expect.objectContaining({
        type: "handover.taken",
        peer_user_id: SELF,
        to_device_id: NEW,
        own_copy: false,
        // Nothing but that it was sent.
        body: {},
      }),
    });
    // It reads as itself, at its control size, on this build.
    const read = readDmEvent(encodeDmControl("handover.taken", { event_id: "e".repeat(32) }), 1);
    expect(read.type).toBe("handover.taken");
  });

  it("the new phone records the word on its open restore, once, and only from its own account", async () => {
    const { beginAccountRestore, AccountRestoreRepository } =
      await import("@/data/repositories/AccountRestoreRepository");
    const restore = new AccountRestoreRepository(r.db as never);
    const taken = (userId: string) =>
      r.db.runInTransaction(tx => r.dist.receiveHandoverTaken({ userId }, tx));
    // No restore open here: nothing to tell.
    expect(await taken(SELF)).toBe("moot");
    await r.db.runInTransaction(tx => beginAccountRestore(tx, SELF, "join", NOW));
    // MUTATION (any sender): a contact silences the arrival's "open your other device".
    expect(await taken(contact(1))).toBe("not-own");
    expect((await restore.facts(SELF, "fresh"))?.askTakenMs).toBeNull();
    r.clock.ms = NOW + 4_000;
    expect(await taken(SELF)).toBe("applied");
    r.clock.ms = NOW + 9_000;
    // A second word (another hand-over, another device): the first stands.
    expect(await taken(SELF)).toBe("moot");
    expect((await restore.facts(SELF, "fresh"))?.askTakenMs).toBe(NOW + 4_000);
  });

  it("the word arrives through the delivery's applier and lands in the restore's facts", async () => {
    const { beginAccountRestore, AccountRestoreRepository, GROUP_RESTORE_CHANGED } =
      await import("@/data/repositories/AccountRestoreRepository");
    const { registerContactDelivery } = await import("@/infrastructure/delivery/contactDelivery");
    await r.db.runInTransaction(tx => beginAccountRestore(tx, SELF, "join", NOW));
    const appliers = new Map<string, (e: unknown, tx: Tx) => Promise<void>>();
    registerContactDelivery(
      {
        registerDmEvent: (type: string, h: { apply: (e: unknown, tx: Tx) => Promise<void> }) =>
          appliers.set(type, h.apply),
        registerDmOp: () => undefined,
      } as never,
      { selfUserId: SELF, profile: r.dist } as never,
    );
    const apply = appliers.get("handover.taken");
    expect(apply).toBeDefined();
    const emitted: string[] = [];
    await r.db.runInTransaction(async tx => {
      const emit = tx.emit.bind(tx);
      tx.emit = ((topic: string, payload?: unknown) => {
        emitted.push(topic);
        return emit(topic, payload as never);
      }) as typeof tx.emit;
      await apply!(
        {
          type: "handover.taken",
          eventId: "e".repeat(32),
          sender: { userId: SELF, deviceId: OLD },
          body: { kind: "control", fields: { event_id: "e".repeat(32) } },
        },
        tx,
      );
    });
    // MUTATION (not told): the cover reads its facts again only on the next unrelated change.
    expect(emitted).toContain(GROUP_RESTORE_CHANGED);
    expect(
      (await new AccountRestoreRepository(r.db as never).facts(SELF, "fresh"))?.askTakenMs,
    ).toBe(NOW);
  });

  it("a refused hand-over row puts the debt back; a refused rotation root mail does not", async () => {
    await r.db.runInTransaction(async tx => {
      // MUTATION (nothing done on a refused profile.keys): the device never holds its root.
      await r.dist.mailRefused(
        {
          kind: MAIL_KIND_PROFILE_KEYS,
          recipientUserId: SELF,
          recipientDeviceId: NEW,
          idempotencyKey: `profile.keys:${NEW}:handover:${"a".repeat(32)}:root`,
        },
        tx,
      );
      await r.dist.mailRefused(
        {
          kind: MAIL_KIND_PROFILE_KEYS,
          recipientUserId: SELF,
          recipientDeviceId: NEW,
          idempotencyKey: `profile.keys:${NEW}:rotated:1763550000`,
        },
        tx,
      );
    });
    expect(r.refused).toEqual([NEW]);
  });

  it("a sibling's ask: the debt answers it while owed, else the root alone, once an hour", async () => {
    await giveRoot(r);
    const ask = () =>
      r.db.runInTransaction(tx =>
        r.dist.receive({
          kind: MAIL_KIND_PROFILE_WANT,
          bytes: encodeProfileWant({
            requesterUserId: SELF,
            requesterDeviceId: NEW,
            ownerUserId: SELF,
            tierWanted: PROFILE_TIER_FULL,
            epochHeld: 0,
          }),
          session: { userId: SELF, deviceId: NEW },
          selfDeviceId: OLD,
          tx,
        }),
      );
    const answer = async () => {
      (await ask()).after();
      await r.settle();
    };
    r.owed.value = true;
    await answer();
    expect(keysRows(r.db)).toHaveLength(0);
    r.owed.value = false;
    await answer();
    expect(keysRows(r.db)).toHaveLength(1);
    // MUTATION (no window): a sibling asking in a loop is sent a root mail per ask.
    r.clock.ms += HOUR / 2;
    await answer();
    expect(keysRows(r.db)).toHaveLength(1);
    r.clock.ms += HOUR;
    await answer();
    expect(keysRows(r.db)).toHaveLength(2);
  });
});

describe("the receiver: the root arriving reads the keyring, which yields every contact's key", () => {
  let r: Rig;
  beforeEach(async () => {
    r = await rig();
  });
  afterEach(() => r.db.close());

  it("a new device with no root: the root mail, then the pulled keyring stores the contacts' keys", async () => {
    const root = generateProfileRootKey();
    const entries = [1, 2, 3].map(n => ({
      ownerUserId: contact(n),
      tier: (n === 3 ? PROFILE_TIER_CARD : PROFILE_TIER_FULL) as ProfileTier,
      epoch: n,
      key: new Uint8Array(32).fill(n),
    }));
    const sealed = sealKeyring({
      root,
      userId: SELF,
      epoch: 1,
      version: 7,
      entries,
      snapshots: [],
    });
    r.server.keyring = {
      epoch: 1,
      version: 7,
      suite: sealed.suite,
      ciphertext: toBase64(sealed.ciphertext),
    };
    // Before the root: the pull is skipped (the `no-root` seen on a phone), nothing stored.
    await r.keyring.pull("admitted");
    expect(await r.keys.getInboundFresh(contact(1), PROFILE_TIER_FULL)).toBeNull();

    // The root mail from the sibling (the hand-over's, or the debt's retry: the same receiver).
    const out = await r.db.runInTransaction(tx =>
      r.dist.receive({
        kind: MAIL_KIND_PROFILE_KEYS,
        bytes: encodeOwnRoot({
          root: { key: root, epoch: 1, version: 3 },
          pairCode: "ABC234",
          pairCodeSeq: 5,
        }),
        session: { userId: SELF, deviceId: OLD },
        selfDeviceId: NEW,
        tx,
      }),
    );
    expect(r.db.emitted.map(e => e.topic)).toContain(OWN_HANDOVER_CHANGED);
    out.after();
    await r.settle();
    // MUTATION (the root's arrival not a trigger of the keyring): every contact stays "User".
    for (const e of entries) {
      expect((await r.keys.getInboundFresh(e.ownerUserId, e.tier))?.key).toEqual(e.key);
    }
    expect(r.db.emitted.map(e => e.topic)).toContain(KEYRING_MERGED);
  });
});

describe("the notice: named states from facts the device holds, never a timer", () => {
  let r: Rig;
  beforeEach(async () => {
    r = await rig();
  });
  afterEach(() => r.db.close());

  const state = async () => ownHandoverState(await r.handover.facts(SELF, "fresh"));
  const ownDoors = () =>
    r.db.raw
      .prepare(
        `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
         VALUES ('r1', 'own-doors', 'self', 1, 1, 1, '{}', 0)`,
      )
      .run();
  const secret = (conv: string) =>
    r.db.raw
      .prepare(
        `INSERT INTO group_log_member_secrets (conversation_id, kind, key_counter, secret)
         VALUES (?, 'member', 1, 'x')`,
      )
      .run(conv);
  const groupsSaid = (from: string, groups: number) =>
    r.db.runInTransaction(tx => r.dist.receiveHandoverGroups({ userId: from }, { groups }, tx));
  const expectHandover = () =>
    r.db.runInTransaction(tx =>
      r.handover.expect(SELF, { deviceId: OLD, deviceName: "Seeker" }, NOW, tx),
    );
  const askSettledSent = (deviceId: string) =>
    r.db.runInTransaction(tx =>
      r.dist.mailSent(
        {
          kind: MAIL_KIND_PROFILE_WANT,
          recipientUserId: SELF,
          recipientDeviceId: deviceId,
          idempotencyKey: ownRootAskKey(SELF, deviceId),
        },
        tx,
      ),
    );

  it("none, bringing, waiting, bringing, complete — and never again", async () => {
    expect(await state()).toEqual({ kind: "none" });
    await expectHandover();
    expect(await state()).toEqual({ kind: "bringing", fromDeviceName: "Seeker" });

    // The ask to another sibling reached it: not the device the hand-over comes from.
    await askSettledSent("dev-other");
    expect(await state()).toEqual({ kind: "bringing", fromDeviceName: "Seeker" });
    // The ask is in the Seeker's mailbox, written (and emitted) where its row settled `sent`.
    r.db.emitted.length = 0;
    // MUTATION (the settle not recorded): "waiting" never shows while the Seeker is off (C-M2).
    await askSettledSent(OLD);
    expect(r.db.emitted.map(e => e.topic)).toContain(OWN_HANDOVER_CHANGED);
    expect(await state()).toEqual({ kind: "waiting", fromDeviceName: "Seeker" });
    expect(OWN_HANDOVER_COPY.waiting("Seeker")).toBe("Waiting for Seeker to come online");

    // The root lands: the Seeker answered.
    await giveRoot(r);
    expect(await state()).toEqual({ kind: "bringing", fromDeviceName: "Seeker" });
    expect(OWN_HANDOVER_COPY.bringing("Seeker")).toBe("Bringing your chats from Seeker…");

    // The own doors; the account holds no keyring yet (read under the root, named "none yet").
    ownDoors();
    await r.keyring.pull("root-arrived");
    expect((await r.handover.facts(SELF, "fresh")).keyring).toBe("none-yet");
    // Nothing said yet about the groups: not landed.
    // MUTATION (the count not required): the notice goes before a group of the hand-over landed.
    expect((await state()).kind).toBe("bringing");
    // The hand-over says two groups; from a contact it is not believed.
    expect(await groupsSaid(contact(9), 0)).toBe("not-own");
    expect(await groupsSaid(SELF, 2)).toBe("applied");
    expect((await state()).kind).toBe("bringing");
    // One group's secret lands; the other group ended here before its secret did: settled.
    secret("g1");
    expect((await state()).kind).toBe("bringing");
    r.db.raw
      .prepare(
        `INSERT INTO group_logs (conversation_id, log_id, mode, state) VALUES ('g2', 'l2', 'prefix', 'left')`,
      )
      .run();
    expect(await state()).toEqual({ kind: "complete" });

    // Recorded in its own transaction, the facts read again there; then never shown again.
    expect(
      await completeOwnHandover(SELF, { db: r.db, handover: r.handover, nowMs: () => NOW }),
    ).toBe(true);
    expect(await state()).toEqual({ kind: "none" });
  });

  it("the keyring must be read under the root held: merged at the server's version, or none yet", async () => {
    await expectHandover();
    const root = generateProfileRootKey();
    await giveRoot(r, root);
    ownDoors();
    // Zero groups handed: landed at once.
    await groupsSaid(SELF, 0);
    // MUTATION (the keyring not required): complete while every contact still shows "User".
    expect((await r.handover.facts(SELF, "fresh")).keyring).toBe("not-read");
    expect((await state()).kind).toBe("bringing");
    const sealed = sealKeyring({
      root,
      userId: SELF,
      epoch: 1,
      version: 2,
      entries: [],
      snapshots: [],
    });
    r.server.keyring = {
      epoch: 1,
      version: 2,
      suite: sealed.suite,
      ciphertext: toBase64(sealed.ciphertext),
    };
    await r.keyring.pull("root-arrived");
    expect((await r.handover.facts(SELF, "fresh")).keyring).toBe("merged");
    expect(await state()).toEqual({ kind: "complete" });
  });

  it("the completion is not recorded over facts that do not hold", async () => {
    await r.db.runInTransaction(tx =>
      r.handover.expect(SELF, { deviceId: OLD, deviceName: "" }, NOW, tx),
    );
    // MUTATION (recorded without reading the facts again): closed for good with nothing landed.
    expect(
      await completeOwnHandover(SELF, { db: r.db, handover: r.handover, nowMs: () => NOW }),
    ).toBe(false);
    expect(await state()).toEqual({ kind: "bringing", fromDeviceName: "" });
    expect(OWN_HANDOVER_COPY.bringing("")).toBe("Bringing your chats from your other device…");
  });

  it("the ask's row settling `sent` on the delivery plane is what records it", async () => {
    await expectHandover();
    const planner = contactRowPlanner({ selfUserId: SELF, profile: r.dist } as never);
    const row = (key: string) =>
      ({
        outbox_id: "o1",
        op: "dm.control",
        idempotency_key: key,
        conversation_id: null,
        payload: JSON.stringify({
          type: "profile.want",
          peer_user_id: SELF,
          to_device_id: OLD,
          event_id: "e".repeat(32),
          own_copy: false,
          body: { self_sealed: "own:x" },
        }),
      }) as never;
    // Planned (or parked) is not delivered: nothing recorded.
    await r.db.runInTransaction(tx =>
      planner.onPeerJobsSettled!(row(ownRootAskKey(SELF, OLD)), "parked", tx),
    );
    expect((await r.handover.facts(SELF, "fresh")).expected?.askDepositedAtMs).toBeNull();
    // MUTATION (the `sent` settle not passed on): the notice never reads "waiting".
    await r.db.runInTransaction(tx =>
      planner.onPeerJobsSettled!(row(ownRootAskKey(SELF, OLD)), "sent", tx),
    );
    expect((await r.handover.facts(SELF, "fresh")).expected?.askDepositedAtMs).toBe(NOW);
  });

  it("a refused count of groups puts the debt back, as its root mail does", async () => {
    const planner = contactRowPlanner({ selfUserId: SELF, profile: r.dist } as never);
    const row = {
      outbox_id: "o2",
      op: "dm.control",
      idempotency_key: `profile.keys:${NEW}:handover:${"a".repeat(32)}:groups`,
      conversation_id: null,
      payload: JSON.stringify({
        type: "handover.groups",
        peer_user_id: SELF,
        to_device_id: NEW,
        event_id: "e".repeat(32),
        own_copy: false,
        body: { groups: 1 },
      }),
    } as never;
    // MUTATION (the count's refusal not re-owed): the new device waits for a count never resent.
    await r.db.runInTransaction(tx => planner.onPeerJobsSettled!(row, "refused", tx));
    expect(r.refused).toEqual([NEW]);
  });

  it("a refused part of the history keys puts the debt back, as its count does", async () => {
    const planner = contactRowPlanner({ selfUserId: SELF, profile: r.dist } as never);
    const row = {
      outbox_id: "o3",
      op: "dm.control",
      idempotency_key: `profile.keys:${NEW}:handover:${"a".repeat(32)}:archive:0`,
      conversation_id: null,
      payload: JSON.stringify({
        type: "archive.keys",
        peer_user_id: SELF,
        to_device_id: NEW,
        event_id: "e".repeat(32),
        own_copy: false,
        body: { self_sealed: "own:AAAA" },
      }),
    } as never;
    // MUTATION (not handled): a refused package is lost, and the new device asks for every key
    //   one want at a time.
    await r.db.runInTransaction(tx => planner.onPeerJobsSettled!(row, "refused", tx));
    expect(r.refused).toEqual([NEW]);
  });

  it("the count says how many key parts the hand-over carries; its reader ignores a field it does not know", async () => {
    await r.db.runInTransaction(tx =>
      r.handover.expect(SELF, { deviceId: OLD, deviceName: "S" }, NOW, tx),
    );
    const receive = (fields: Record<string, unknown>) =>
      r.db.runInTransaction(tx => r.dist.receiveHandoverGroups({ userId: SELF }, fields, tx));
    // An approver on an earlier build: no `key_parts` — its hand-over carries no package.
    expect(await receive({ event_id: "e".repeat(32), groups: 1 })).toBe("applied");
    let f = await r.handover.facts(SELF, "fresh");
    expect([f.keyPartsSaid, f.keyPartsExpected]).toEqual([0, null]);
    // This build's count: said, zero included, and a field this build does not know is ignored
    // as the generic control reader ignores it (an earlier build reading this count).
    expect(
      await receive({ event_id: "e".repeat(32), groups: 1, key_parts: 0, later_field: "x" }),
    ).toBe("applied");
    f = await r.handover.facts(SELF, "fresh");
    expect([f.keyPartsSaid, f.keyPartsExpected]).toEqual([1, 0]);
    // Two sources: the larger count stands.
    await receive({ event_id: "e".repeat(32), groups: 1, key_parts: 2 });
    await receive({ event_id: "e".repeat(32), groups: 1, key_parts: 1 });
    expect((await r.handover.facts(SELF, "fresh")).keyPartsExpected).toBe(2);
    expect(await receive({ event_id: "e".repeat(32), groups: 1, key_parts: -1 })).toBe("malformed");
    // The generic reader of a JSON control keeps an unknown field and refuses nothing for it.
    const read = readDmEvent(
      encodeDmControl("handover.groups", {
        event_id: "e".repeat(32),
        groups: 3,
        key_parts: 1,
        later_field: "x",
      }),
      1,
    );
    expect(read).toMatchObject({
      type: "handover.groups",
      fields: { groups: 3, key_parts: 1, later_field: "x" },
    });
  });

  it("every write goes through the caller's transaction", async () => {
    const facts = await r.db.runInTransaction(async tx => {
      await r.handover.expect(SELF, { deviceId: OLD, deviceName: "S" }, NOW, tx);
      await r.handover.askDeposited(SELF, OLD, NOW, tx);
      await r.handover.keyringNone(SELF, 1, tx);
      await r.handover.groupsHanded(SELF, 3, tx);
      await r.handover.groupsHanded(SELF, 1, tx);
      // Read-your-own-write inside the transaction: through `tx`, or this would wait on itself.
      return r.handover.facts(SELF, tx);
    });
    expect(facts.expected?.askDepositedAtMs).toBe(NOW);
    // The larger count of two sources stands.
    expect(facts.groupsExpected).toBe(3);
  });
});

describe("the sender: the history keys, in one package, in the hand-over's transaction", () => {
  let r: Rig;
  beforeEach(async () => {
    r = await rig();
  });
  afterEach(() => r.db.close());

  const PREFIX = `profile.keys:${NEW}:handover:${"b".repeat(32)}:`;
  const held = Array.from({ length: 3 }, (_, i) => {
    const key = new Uint8Array(32).fill(i + 1);
    return {
      conversation_id: i < 2 ? "g-1" : "g-2",
      key_id: toBase64(archiveKeyId(key)),
      sealed_key: toBase64(key),
      group_state_hash: i === 1 ? null : toBase64(new Uint8Array(32).fill(50 + i)),
    };
  });
  const queue = (tx: Tx, keys = held) =>
    queueArchiveKeyPackage(
      tx,
      { selfUserId: SELF, deviceId: NEW, prefix: PREFIX },
      {
        outbox: new OutboxRepository(r.db as never, SELF),
        heldKeys: async () => keys,
        openKeyBytes: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
        ownSeal: {
          seal: async (b: Uint8Array) =>
            `own:${Buffer.from(b.map(x => x ^ 0x5a)).toString("base64")}`,
        },
        randomBytes: n => new Uint8Array(n).fill(3),
        newEventId: () => "f".repeat(32),
      },
    );
  const archiveRows = () =>
    (
      r.db.raw
        .prepare(
          `SELECT idempotency_key, payload FROM outbox
            WHERE op = 'dm.control' AND payload LIKE '%archive.keys%' ORDER BY rowid`,
        )
        .all() as Array<{ idempotency_key: string; payload: string }>
    ).map(row => ({
      key: row.idempotency_key,
      p: JSON.parse(row.payload) as Record<string, unknown>,
    }));

  it("every key held, bound to the new device, under the hand-over's prefix and this device's seal", async () => {
    expect(await r.db.runInTransaction(tx => queue(tx))).toBe(1);
    const rows = archiveRows();
    expect(rows.map(x => x.key)).toEqual([`${PREFIX}archive:0`]);
    expect(rows[0].p).toMatchObject({
      type: "archive.keys",
      peer_user_id: SELF,
      to_device_id: NEW,
      own_copy: false,
    });
    const part = decodeArchiveKeyPart(
      unseal((rows[0].p.body as { self_sealed: string }).self_sealed),
    );
    expect(part).toMatchObject({ partIndex: 1, partCount: 1 });
    expect(
      part.conversations.map(c => [c.conversationId, c.keys.map(k => [k.keyId, k.groupStateHash])]),
    ).toEqual([
      [
        "g-1",
        [
          [held[0].key_id, held[0].group_state_hash],
          [held[1].key_id, null],
        ],
      ],
      ["g-2", [[held[2].key_id, held[2].group_state_hash]]],
    ]);
  });

  it("nothing held: nothing queued, and it says so (0 parts)", async () => {
    expect(await r.db.runInTransaction(tx => queue(tx, []))).toBe(0);
    expect(archiveRows()).toEqual([]);
  });

  it("queued in the caller's transaction: a hand-over that rolls back leaves no part behind", async () => {
    await expect(
      r.db.runInTransaction(async tx => {
        await queue(tx);
        throw new Error("the hand-over failed after its keys");
      }),
    ).rejects.toThrow("the hand-over failed after its keys");
    // MUTATION (queued outside the claim's transaction): the keys go with no hand-over, and a
    //   second hand-over sends them again.
    expect(archiveRows()).toEqual([]);
  });

  it("a stored key that does not open is left out by name; the rest of the package goes", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const broken = held[1].sealed_key;
    const parts = await r.db.runInTransaction(tx =>
      queueArchiveKeyPackage(
        tx,
        { selfUserId: SELF, deviceId: NEW, prefix: PREFIX },
        {
          outbox: new OutboxRepository(r.db as never, SELF),
          heldKeys: async () => held,
          openKeyBytes: async sealed => {
            if (sealed === broken) throw new Error("the wrap key does not open this row");
            return new Uint8Array(Buffer.from(sealed, "base64"));
          },
          ownSeal: {
            seal: async (b: Uint8Array) =>
              `own:${Buffer.from(b.map(x => x ^ 0x5a)).toString("base64")}`,
          },
          randomBytes: n => new Uint8Array(n).fill(3),
          newEventId: () => "f".repeat(32),
        },
      ),
    );
    // MUTATION (thrown): one bad row rolls the whole hand-over back, for every device.
    expect(parts).toBe(1);
    const part = decodeArchiveKeyPart(
      unseal((archiveRows()[0].p.body as { self_sealed: string }).self_sealed),
    );
    expect(part.conversations.flatMap(c => c.keys.map(k => k.keyId))).toEqual([
      held[0].key_id,
      held[2].key_id,
    ]);
    const said = warn.mock.calls.find(c => c[0] === "archiveCrypto.package_key_unopenable");
    expect(said?.[1]).toEqual({
      conversationId: "g-1",
      keyId: held[1].key_id.slice(0, 8),
      error: "Error",
    });
    // Never the key itself.
    expect(JSON.stringify(said)).not.toContain(held[1].sealed_key);
    warn.mockRestore();
  });

  it("a key that waits for the unlock rolls the whole hand-over back", async () => {
    await expect(
      r.db.runInTransaction(tx =>
        queueArchiveKeyPackage(
          tx,
          { selfUserId: SELF, deviceId: NEW, prefix: PREFIX },
          {
            outbox: new OutboxRepository(r.db as never, SELF),
            heldKeys: async () => held,
            openKeyBytes: async () => {
              throw new HistoryLockedError("an archive key");
            },
            ownSeal: { seal: async () => "own:" },
            randomBytes: n => new Uint8Array(n),
            newEventId: () => "f".repeat(32),
          },
        ),
      ),
    ).rejects.toBeInstanceOf(HistoryLockedError);
    expect(archiveRows()).toEqual([]);
  });

  it("history locked: the seal throws and nothing is queued", async () => {
    class HistoryLockedError extends Error {}
    await expect(
      r.db.runInTransaction(tx =>
        queueArchiveKeyPackage(
          tx,
          { selfUserId: SELF, deviceId: NEW, prefix: PREFIX },
          {
            outbox: new OutboxRepository(r.db as never, SELF),
            heldKeys: async () => held,
            openKeyBytes: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
            ownSeal: {
              seal: async () => {
                throw new HistoryLockedError("history locked");
              },
            },
            randomBytes: n => new Uint8Array(n),
            newEventId: () => "f".repeat(32),
          },
        ),
      ),
    ).rejects.toThrow("history locked");
    expect(archiveRows()).toEqual([]);
  });
});

describe("the notice reads only while a hand-over is open", () => {
  it("open: joined by approval and not completed; nothing else is read for a device owed none", async () => {
    const r = await rig();
    try {
      expect(await r.handover.owed(SELF, "fresh")).toBe(false);
      // Owed none: the facts are the empty ones, the rest unread.
      const reads: string[] = [];
      const spy = r.handover as unknown as { one: (sql: string) => unknown };
      const one = spy.one.bind(r.handover);
      spy.one = ((sql: string, ...rest: unknown[]) => {
        reads.push(sql.trim().split(/\s+/).slice(0, 4).join(" "));
        return (one as (...a: unknown[]) => unknown)(sql, ...rest);
      }) as never;
      const none = await r.handover.facts(SELF, "fresh");
      expect(ownHandoverState(none)).toEqual({ kind: "none" });
      // MUTATION (read whole): the groups, doors and key parts read for a notice never shown.
      expect(reads).toHaveLength(1);
      await r.db.runInTransaction(tx =>
        r.handover.expect(SELF, { deviceId: OLD, deviceName: "S" }, NOW, tx),
      );
      expect(await r.handover.owed(SELF, "fresh")).toBe(true);
      await r.db.runInTransaction(tx => r.handover.markComplete(SELF, NOW, tx));
      // MUTATION (a completed hand-over read as open): the notice reads on every chat change.
      expect(await r.handover.owed(SELF, "fresh")).toBe(false);
    } finally {
      r.db.close();
    }
  });

  it("the key parts' read walks their key and groups as it goes; the hand-over's row is one lookup", async () => {
    const { makeTestDb } = await import("../helpers/sqlite");
    const { KEY_PACKAGE_COMPLETE_SQL } = await import("@/data/repositories/OwnHandoverRepository");
    const db = makeTestDb();
    const plan = (sql: string, ...args: string[]) =>
      (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
        .map(x => x.detail)
        .join("\n");
    try {
      const parts = plan(KEY_PACKAGE_COMPLETE_SQL);
      // MUTATION (grouped off the key): a temporary b-tree sorts every part at each read.
      expect(parts).toMatch(
        /SCAN own_handover_key_parts USING INDEX sqlite_autoindex_own_handover_key_parts_1/,
      );
      expect(parts).not.toMatch(/TEMP B-TREE/);
      expect(
        plan(
          `SELECT 1 AS n FROM own_handover_in WHERE user_id = ? AND completed_at_ms IS NULL`,
          "u",
        ),
      ).toMatch(/SEARCH own_handover_in USING INDEX \S+ \(user_id=\?\)/);
      // The same answer as before: a package is complete with all its parts, either of two.
      const put = db.raw.prepare(
        `INSERT INTO own_handover_key_parts (package_id, part_index, part_count) VALUES (?, ?, ?)`,
      );
      put.run("a", 0, 2);
      put.run("b", 0, 3);
      put.run("b", 1, 3);
      expect(db.raw.prepare(KEY_PACKAGE_COMPLETE_SQL).get()).toBeUndefined();
      put.run("a", 1, 2);
      expect(db.raw.prepare(KEY_PACKAGE_COMPLETE_SQL).get()).toEqual({ c: 1 });
    } finally {
      db.close();
    }
  });

  it("the notice listens to chat changes and mailbox pages only while a hand-over is open", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/presentation/hooks/useOwnHandover.ts"),
      "utf8",
    );
    // MUTATION (always listened to): every chat change reads every fact on every device.
    expect(hook).toMatch(
      /const WHILE_OPEN = \[KEYRING_MERGED, "conversations_changed", MAILBOX_STATE_CHANGED\]/,
    );
    expect(hook).toMatch(/const open = await infra\.ownHandoverRepo\.owed\(userId, "fresh"\);/);
    expect(hook).toMatch(/infra\.emitter\.on\(OWN_HANDOVER_CHANGED,/);
    expect(hook.match(/infra\.emitter\.on\(/g)).toHaveLength(2);
  });
});
