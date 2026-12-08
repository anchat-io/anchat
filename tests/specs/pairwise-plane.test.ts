/**
 * The pairwise senders ask `relationOf`: a session confirm and
 * profile mail to a contact or an own device are `dm.control` deposits bound to
 * that one device; to a group co-member who is not a contact they stay device
 * mail; to an account this device holds no relation with they are not sent at
 * all, and nothing this device keeps says they were.
 * And the deposits land: the planner frames what the row holds, the applier
 * hands it where device mail handed it, under the sender the deposit proved.
 */
import { enqueueSessionConfirm } from "@/core/use-cases/session/sessionConfirm";
import {
  enqueueProfileMail,
  PROFILE_MAIL_OP,
  type ProfileMailQueue,
  type ProfileMailReads,
} from "@/infrastructure/profile/profileMail";
import {
  MAIL_KIND_PROFILE_CHANGED,
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_WANT,
  decodeProfileChanged,
} from "@/data/crypto/v2/profileGrant";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeTestDb } from "../helpers/sqlite";
import { DM_CONTROL_OP } from "@/infrastructure/delivery/doorKeeper";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import type { Tx } from "@/infrastructure/db";
import type { Relation } from "@/infrastructure/delivery/planeOf";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { deliver, makeParty, testOwnSeal } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ME = "me";
const PEER = "peer";
const ROOT = new Uint8Array(32).fill(7);

function outboxDouble() {
  const queued: OutboxOpInput[] = [];
  return {
    queued,
    async enqueue(_tx: Tx, op: OutboxOpInput) {
      queued.push(op);
      return { outbox_id: `ob-${queued.length}` };
    },
    waitingDmControlTo: async () => null,
    replacePendingPayload: async () => false,
    waitingDmControlByKeyPrefix: async () => null,
    replacePendingPayloadAndKey: async () => false,
  };
}

/** A transaction that answers the presence read: an accepted DM with `PEER`. */
const presenceTx = {
  get: async () => ({ c: 1 }),
} as unknown as Tx;

const reads = (over: Partial<ProfileMailReads> = {}): ProfileMailReads => ({
  selfUserId: ME,
  selfDeviceId: async () => "dev-me",
  ownKey: async () => ({ userId: ME, epoch: 3, root: ROOT, version: 5, dirty: false }),
  audienceOf: async userId =>
    ({ userId, tier: PROFILE_TIER_FULL, acceptedDirect: true, askedByOwner: false }) as never,
  pairCode: async () => ({ code: "ABCDEF", seq: 4 }),
  isIncognito: async () => false,
  ...over,
});

function mailQueue(plane: Relation, over: Partial<ProfileMailReads> = {}) {
  const outbox = outboxDouble();
  const forgotten: string[] = [];
  const queue: ProfileMailQueue = {
    outbox,
    relationOf: async () => plane,
    wantRelationOf: async () => plane,
    profileMailCarried: async () => true,
    ownSeal: testOwnSeal,
    readsIn: () => reads(over),
    forgetGrant: async req => void forgotten.push(req.recipientDeviceId),
  };
  return { queue, outbox, forgotten };
}

describe("session confirm", () => {
  const request = { peerUserId: PEER, peerDeviceId: "dev-peer", sessionId: "s1" };

  it("to a contact: a dm.control bound to that one device, no device mail", async () => {
    const outbox = outboxDouble();
    await enqueueSessionConfirm(presenceTx, outbox, request, ME, async () => "delivery");
    // MUTATION: the plane not asked — the confirm goes as device mail and names
    // the pair on the server.
    expect(outbox.queued.map(q => q.op)).toEqual([DM_CONTROL_OP]);
    expect(outbox.queued[0].payload).toMatchObject({
      type: "session.confirm",
      peer_user_id: PEER,
      to_device_id: "dev-peer",
      own_copy: false,
      body: {},
    });
  });

  it("to a group co-member: device mail, as before", async () => {
    const outbox = outboxDouble();
    await enqueueSessionConfirm(presenceTx, outbox, request, ME, async () => "account");
    expect(outbox.queued.map(q => q.op)).toEqual(["device-mail.send"]);
  });

  it("to an account with no relation: nothing is queued, and it is said by name", async () => {
    const outbox = outboxDouble();
    (logger.info as jest.Mock).mockClear();
    await enqueueSessionConfirm(presenceTx, outbox, request, ME, async () => "none");
    // MUTATION: `none` read as `account` — device mail names a pair the server
    // does not hold.
    expect(outbox.queued).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith("session_confirm.not_queued", {
      peerDeviceId: "dev-peer",
      reason: "no_relation",
    });
  });
});

describe("profile mail", () => {
  it("to a contact: its bytes made now, held only under this device's own seal", async () => {
    const { queue, outbox } = mailQueue("delivery");
    await enqueueProfileMail(
      presenceTx,
      queue,
      {
        recipientUserId: ME,
        recipientDeviceId: "dev-me-2",
        intent: { kind: MAIL_KIND_PROFILE_KEYS },
      },
      "k1",
    );
    expect(outbox.queued).toHaveLength(1);
    const q = outbox.queued[0];
    expect(q.op).toBe(DM_CONTROL_OP);
    expect(q.payload).toMatchObject({
      type: "profile.keys",
      peer_user_id: ME,
      to_device_id: "dev-me-2",
    });
    const sealed = (q.payload.body as { self_sealed: string }).self_sealed;
    // MUTATION: the bytes put in the row as they are — the profile root rests in
    // the outbox in the clear.
    expect(JSON.stringify(q.payload)).not.toContain(Buffer.from(ROOT).toString("base64"));
    expect(sealed.startsWith("sealed:")).toBe(true);
  });

  it("a grant that is moot now is not queued, and its record is forgotten with it", async () => {
    const { queue, outbox, forgotten } = mailQueue("delivery", { audienceOf: async () => null });
    const queuedRow = await enqueueProfileMail(
      presenceTx,
      queue,
      {
        recipientUserId: PEER,
        recipientDeviceId: "dev-peer",
        intent: {
          kind: MAIL_KIND_PROFILE_GRANT,
          epoch: 3,
          tier: PROFILE_TIER_FULL,
          recordedAt: "t",
        },
      },
      "k2",
    );
    expect(queuedRow).toBeNull();
    expect(outbox.queued).toHaveLength(0);
    // MUTATION: the record kept — the device believes the peer holds a key it never got.
    expect(forgotten).toEqual(["dev-peer"]);
  });

  it("a change notice still waiting for that device takes the newer one in its place", async () => {
    const db = makeTestDb();
    const outbox = new OutboxRepository(db as never, ME);
    const notice = (version: number, deviceId: string) => {
      const queue: ProfileMailQueue = {
        outbox,
        relationOf: async () => "delivery",
        wantRelationOf: async () => "delivery",
        profileMailCarried: async () => true,
        ownSeal: testOwnSeal,
        readsIn: () =>
          reads({
            ownKey: async () => ({ userId: ME, epoch: 3, root: ROOT, version, dirty: false }),
          }),
        forgetGrant: async () => undefined,
      };
      return db.runInTransaction(tx =>
        enqueueProfileMail(
          tx as never,
          queue,
          {
            recipientUserId: PEER,
            recipientDeviceId: deviceId,
            intent: { kind: MAIL_KIND_PROFILE_CHANGED, epoch: 3 },
          },
          `profile.changed:${version}:${deviceId}`,
        ),
      );
    };
    const rows = () =>
      db.raw
        .prepare(`SELECT outbox_id, payload FROM outbox WHERE op = 'dm.control' ORDER BY rowid`)
        .all() as Array<{
        outbox_id: string;
        payload: string;
      }>;
    const sealedOf = (r: { payload: string }) =>
      (JSON.parse(r.payload) as { body: { self_sealed: string } }).body.self_sealed;

    const first = await notice(6, "dev-peer");
    const second = await notice(7, "dev-peer");
    // MUTATION: no coalescing for dm.control rows — one deposit per edit per device.
    expect(second).toEqual({ outbox_id: first!.outbox_id, coalesced: true });
    expect(rows()).toHaveLength(1);
    // The waiting row now says the NEWEST version, not the one it was queued with.
    expect(decodeProfileChanged(await testOwnSeal.open(sealedOf(rows()[0]))).version).toBe(7);
    // Another device's notice is its own row.
    await notice(7, "dev-other");
    expect(rows()).toHaveLength(2);

    // Once the scheduler has taken the row, its event is fixed: a new notice is a row of its own.
    db.raw
      .prepare(`UPDATE outbox SET status = 'INFLIGHT', attempts = 1 WHERE outbox_id = ?`)
      .run(first!.outbox_id);
    const third = await notice(8, "dev-peer");
    expect(third?.coalesced).toBeUndefined();
    expect(rows()).toHaveLength(3);
  });

  it("to an account with no relation: no mail on either plane, and the grant is forgotten", async () => {
    const { queue, outbox, forgotten } = mailQueue("none");
    (logger.info as jest.Mock).mockClear();
    const row = await enqueueProfileMail(
      presenceTx,
      queue,
      {
        recipientUserId: PEER,
        recipientDeviceId: "dev-peer",
        intent: {
          kind: MAIL_KIND_PROFILE_GRANT,
          epoch: 3,
          tier: PROFILE_TIER_FULL,
          recordedAt: "t",
        },
      },
      "k-none",
    );
    // MUTATION: `none` read as `account` — the grant is queued as device mail to
    // a stranger; read as `delivery` — a deposit waits for a door that never comes.
    expect(row).toBeNull();
    expect(outbox.queued).toEqual([]);
    // MUTATION: the record kept — this device believes it gave a key it never sent.
    expect(forgotten).toEqual(["dev-peer"]);
    expect(logger.info).toHaveBeenCalledWith("profile.mail_not_queued", {
      kind: MAIL_KIND_PROFILE_GRANT,
      recipientDeviceId: "dev-peer",
      reason: "no_relation",
    });
  });

  it("to a group co-member: device mail with its intent, sealed when sent", async () => {
    const { queue, outbox } = mailQueue("account");
    await enqueueProfileMail(
      presenceTx,
      queue,
      {
        recipientUserId: PEER,
        recipientDeviceId: "dev-peer",
        intent: {
          kind: MAIL_KIND_PROFILE_WANT,
          ownerUserId: PEER,
          tier: PROFILE_TIER_FULL,
          epochHeld: 0,
        },
      },
      "k3",
    );
    expect(outbox.queued.map(q => q.op)).toEqual([PROFILE_MAIL_OP]);
    expect(outbox.queued[0].payload).not.toHaveProperty("body");
  });
});

describe("the deposits land (planner and applier)", () => {
  it("a profile want reaches the profile distribution under the proved sender", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    const queue: ProfileMailQueue = {
      outbox: {
        enqueue: (tx, op) => A.deps.outbox.enqueue(tx, op),
        waitingDmControlTo: async () => null,
        replacePendingPayload: async () => false,
        waitingDmControlByKeyPrefix: async () => null,
        replacePendingPayloadAndKey: async () => false,
      },
      relationOf: async () => "delivery",
      wantRelationOf: async () => "delivery",
      profileMailCarried: async () => true,
      ownSeal: testOwnSeal,
      readsIn: () => reads({ selfUserId: A.userId, selfDeviceId: async () => A.deviceId }),
      forgetGrant: async () => undefined,
    };
    await A.db.runInTransaction(tx =>
      enqueueProfileMail(
        tx as never,
        queue,
        {
          recipientUserId: B.userId,
          recipientDeviceId: B.deviceId,
          intent: {
            kind: MAIL_KIND_PROFILE_WANT,
            ownerUserId: B.userId,
            tier: PROFILE_TIER_FULL,
            epochHeld: 0,
          },
        },
        "want-1",
      ),
    );
    expect(await deliver(A, B)).toBe(1);
    // MUTATION: no applier for profile.want, or the bytes not opened from the
    // own seal — the want never reaches the owner.
    expect(B.profileReceived).toHaveLength(1);
    expect(B.profileReceived[0].kind).toBe(MAIL_KIND_PROFILE_WANT);
    expect(B.profileReceived[0].session).toEqual({ userId: A.userId, deviceId: A.deviceId });
    expect(B.profileReceived[0].bytes.length).toBeGreaterThan(0);
  });

  it("a session confirm lands as a confirm", async () => {
    const A = makeParty("carol");
    const B = makeParty("dave");
    await A.db.runInTransaction(tx =>
      enqueueSessionConfirm(
        { get: async () => ({ c: 1 }) } as unknown as Tx,
        { enqueue: (_t, op) => A.deps.outbox.enqueue(tx as never, op) },
        { peerUserId: B.userId, peerDeviceId: B.deviceId, sessionId: "s" },
        A.userId,
        async () => "delivery",
      ),
    );
    (logger.info as jest.Mock).mockClear();
    expect(await deliver(A, B)).toBe(1);
    // MUTATION: the planner frames the confirm as anything but its own label —
    // the applier names it malformed instead.
    expect(logger.info).toHaveBeenCalledWith("session_confirm.applied", {
      senderDeviceId: A.deviceId,
    });
    expect(logger.warn).not.toHaveBeenCalledWith("dm_event.malformed", { type: "session.confirm" });
  });
});
