/**
 * The author's seal of a private group's act, through the REAL scheduler,
 * the real sender-key step (`sendGroupMessage`, real chain crypto) and the real
 * wrap (`wrapGroupDeposit`) over SQLite: ONE chain step per act, N outer wraps, and a
 * retry that wraps again and never steps.
 *
 * What is stood in: the sealed sender-key table (an in-memory store with the contract of
 * `SenderKeyStore`, recording HOW it was read), the head (C1's, scripted at its port) and
 * each member's roster (`localMemberTrust`, which parses a signed blob this spec has no
 * business building).
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets, type DeliveryKeyPair } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, openDeposit, readGroupDepositBody } from "@/data/crypto/v2/deposit";
import type { OwnSenderKey } from "@/data/crypto/v2/senderKey";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { GroupMessageKeyRepository } from "@/data/repositories/RetryRecordRepositories";
import { DepositScheduler } from "@/infrastructure/delivery/DepositScheduler";
import { wrapGroupDeposit } from "@/infrastructure/delivery/groupDeposit";
import { DoorSocketPool } from "@/infrastructure/delivery/DoorSocketPool";
import {
  registerDeliveryOp,
  resetDeliveryRegistry,
  type HeldDoor,
} from "@/infrastructure/delivery/interfaces";
import { makeGroupBodySealer } from "@/infrastructure/crypto/groupBodySealer";
import { logger } from "@/infrastructure/logger";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { Tx } from "@/infrastructure/db";
import { ed25519KeyPairFromSeed } from "@/data/crypto/core";

jest.mock("@/core/use-cases/deviceIdentity/memberTrust", () => ({
  ...jest.requireActual("@/core/use-cases/deviceIdentity/memberTrust"),
  // Every member has one device, valid for a year: the roster is not what this spec is about.
  localMemberTrust: jest.fn(async (userId: string) => ({
    userId,
    accountPublicKey: new Uint8Array(32),
    roster: {
      devices: (userId === "11111111-1111-4111-8111-111111111111"
        ? ["me-this", "me-2"]
        : [`${userId.slice(0, 4)}-dev`]
      ).map(deviceId => ({ deviceId, credExpiresAt: "2027-11-12T00:00:00.000Z" })),
    },
  })),
}));

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAT = "44444444-4444-4444-8444-444444444444";
const GROUP = "33333333-3333-4333-8333-333333333333";
const SELF_DEVICE = "me-this";
const NOW_MS = Date.parse("2026-11-12T10:00:30.000Z");
const HEAD = new Uint8Array(32).fill(0x5a);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const mailbox = (n: number) => n.toString(16).padStart(32, "0");
const signing = ed25519KeyPairFromSeed(fill(32, 9));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

let f: LocalDbFixture;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
let scheduler: DepositScheduler | null;
let stepped: number;
let readVia: unknown[];
let wraps: Array<{ target: string; blob: Uint8Array; payload: Uint8Array }>;
let doorFails: boolean;
let devicesFail: boolean;
let calls: number;

/** The sealed sender-key table: the contract of `SenderKeyStore`, recording how it is read. */
function memoryStore() {
  let own: OwnSenderKey | null = null;
  return {
    ownEpochFloor: async (_c: string, _d: string, via: unknown) => {
      readVia.push(via);
      return 0;
    },
    loadOwn: async (_c: string, _u: string, _d: string, via: unknown) => {
      readVia.push(via);
      return own ? { key: own, version: 1 } : null;
    },
    rotationOwed: async () => null,
    save: async (stored: { key: OwnSenderKey }) => {
      stepped += 1;
      own = stored.key;
    },
    rotateOwn: async (key: OwnSenderKey) => {
      stepped += 1;
      own = key;
      return 1;
    },
  };
}

let material = 0;
let distributions = 0;
const freshChainMaterial = () => {
  material += 1;
  return { chainKey: fill(32, material), signingSeed: fill(32, 0x80 + material) };
};

const keysByMailbox = new Map<string, DeliveryKeyPair>();
const deviceOf = (userId: string) => (userId === ME ? SELF_DEVICE : `${userId.slice(0, 4)}-dev`);

function build(): { scheduler: DepositScheduler; store: ReturnType<typeof memoryStore> } {
  const store = memoryStore();
  const sealer = makeGroupBodySealer({
    keys: store as never,
    selfUserId: ME,
    selfDeviceId: SELF_DEVICE,
    refuseIfStopped: async () => undefined,
    chainFor: async () => ({
      kind: "verified",
      head: HEAD,
      hashes: [HEAD],
      members: [ME, BOB, CAT].map(userId => ({
        userId,
        accountPublicKey: new Uint8Array(32),
        status: "ACCEPTED",
        role: "MEMBER",
      })),
      membersAt: [],
      headAuthorUserId: ME,
    }),
    serverClock: { measured: () => true, nowMs: () => NOW_MS },
    nowIso: () => new Date(NOW_MS).toISOString(),
    trust: {
      selfAccountPublicKey: new Uint8Array(32),
      peerTrust: {} as never,
      ownRoster: {} as never,
    },
    senderKeyRecipients: new SenderKeyRecipientRepository(f.db as never),
    groupMessageKeys: new GroupMessageKeyRepository(f.db as never),
    outbox,
    sealKeyBytes: bytes => `sealed:${bytes.length}`,
    sealSenderKeyCopy: bytes => `copy:${bytes.length}`,
    freshChainMaterial,
    newDistributionId: () => `dist-${++distributions}`,
    trustWanted: () => undefined,
  });
  registerDeliveryOp("grp.send", {
    plan: async (row: OutboxRow, tx: Tx) => {
      const sealed = await sealer.seal(tx, {
        conversationId: GROUP,
        plaintext: new TextEncoder().encode(`act of ${row.outbox_id}`),
        message: {
          messageId: (JSON.parse(row.payload) as { message_id: string }).message_id,
          versionId: "v1",
        },
      });
      return {
        event: {
          type: "group.message.new",
          eventId: "m1:v1",
          conversationId: GROUP,
          body: sealed.payload,
        },
        peers: [BOB, CAT],
        ownCopy: true,
        position: 1,
      };
    },
    onPeerJobsSettled: async () => undefined,
    recipients: async () => [],
  } as never);

  const devicesOf = (userId: string): Array<{ deviceId: string; mailboxId: string }> =>
    userId === ME
      ? [
          { deviceId: SELF_DEVICE, mailboxId: mailbox(9) },
          { deviceId: "me-2", mailboxId: mailbox(8) },
        ]
      : [{ deviceId: deviceOf(userId), mailboxId: mailbox(parseInt(userId.slice(0, 2), 16)) }];
  const door = (id: string): HeldDoor => ({
    doorId: id,
    token: `${id}.mac`,
    expiresMin: 99_999_999,
    handshake: null,
  });
  const sched = new DepositScheduler({
    db: f.db,
    outbox,
    jobs,
    doors: {
      openDoorFor: async userId => door(`door-${userId}`),
      ownDoor: async () => door("own"),
      markClosed: async () => undefined,
      awaitsHandover: async () => false,
      requestDoorGone: async () => false,
      handedDoorStands: async () => true,
      markHandedSealed: async () => undefined,
      statedDoorsFor: async () => [],
      ownRosterDevices: async () => null,
      replenishOwnDoors: async () => undefined,
    },
    targets: {
      devicesOf: async userId => {
        if (devicesFail) throw new Error("the device list could not be read");
        return devicesOf(userId);
      },
      targetOf: async (userId, deviceId) => {
        const d = devicesOf(userId).find(x => x.deviceId === deviceId)!;
        const keys = deliveryKeyFromSecrets(1, fill(32, 0x40 + keysByMailbox.size), fill(64, 0x41));
        keysByMailbox.set(d.mailboxId, keys);
        return {
          userId,
          deviceId,
          credentialSuite: 1,
          deliveryX25519Pub: keys.x25519Pub,
          deliveryMlkemPub: keys.mlkemPub,
          deliveryKeysHash: keys.hash,
          mailboxId: d.mailboxId,
          prekeyBundle: {} as never,
        };
      },
    },
    sealer: {
      sealDepositFor: async () => {
        throw new Error("a group content copy is wrapped, never sealed pairwise");
      },
      needsOneTimePrekey: async () => {
        throw new Error("a group content copy claims no one-time prekey");
      },
      holdsUnansweredSession: async () => false,
      refusalOf: () => null,
      rosterProofFor: async () => null,
    },
    groupSealer: {
      wrap: async (_tx, payload, target, self, told) => {
        const wrapped = wrapGroupDeposit({
          payload,
          target,
          self,
          sender: { userId: ME, deviceId: SELF_DEVICE },
          told,
        });
        wraps.push({ target: `${target.userId}:${target.deviceId}`, blob: wrapped.blob, payload });
        return wrapped;
      },
    },
    selfSealContext: async () => ({
      deviceSigningKey: signing.secretKey,
      ownRosterVersion: 1,
      serverNowMs: NOW_MS,
    }),
    vanished: { vanished: async () => "vanished" as const },
    introTokens: {
      take: async () => undefined as never,
      landed: () => undefined,
      refused: () => undefined,
    },
    addressed: { record: async () => undefined },
    pool: {
      call: async () => {
        calls += 1;
        if (doorFails) throw new Error("the door socket dropped");
        return { deduped: false };
      },
      pauseLane: () => undefined,
    } as unknown as DoorSocketPool,
    ownSeal: {
      seal: async bytes => Buffer.from(bytes).toString("base64"),
      open: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
    },
    selfUserId: ME,
    selfDeviceId: async () => SELF_DEVICE,
    maxAttempts: 5,
    backoffMs: [1, 1, 1, 1, 1],
    kick: () => {},
    uniform: () => 0,
  });
  return { scheduler: sched, store };
}

/**
 * The members the group's head lists, laid as the head projection lays them: a group copy is
 * owed only to a current member, judged on these rows at its step.
 */
function seatMembers(conversationId: string, userIds: readonly string[]): void {
  for (const u of userIds) {
    f.raw
      .prepare(
        `INSERT OR IGNORE INTO conversation_participants
           (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, ?, ?, 'ACCEPTED', '2026-11-22T10:00:00.000Z')`,
      )
      .run(`p-${conversationId}-${u}`, conversationId, u);
  }
}

async function queueSend(messageId = "m1"): Promise<OutboxRow> {
  // The message the key is kept for (`group_message_keys` references it).
  await f.db.runInTransaction(tx =>
    new MessageRepository(f.db as never).insertLocal(
      {
        message_id: messageId,
        conversation_id: GROUP,
        sender_id: ME,
        encrypted_content: "self:x",
        content_type: "TEXT",
        content_hash: null,
        reply_to_message_id: null,
        is_forwarded: 0,
        forwarded_from_message_id: null,
        metadata: null,
        encryption_version: 5,
        sent_at: new Date(NOW_MS).toISOString(),
        version_id: "v1",
      } as never,
      tx,
    ),
  );
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "grp.send",
      idempotency_key: `${messageId}-${Math.random()}`,
      payload: { message_id: messageId, conversation_id: GROUP },
      conversation_id: GROUP,
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

beforeEach(async () => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "error").mockImplementation(() => undefined);
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  jobs = new DepositJobRepository(f.db as never);
  scheduler = null;
  stepped = 0;
  readVia = [];
  wraps = [];
  doorFails = false;
  devicesFail = false;
  calls = 0;
  material = 0;
  keysByMailbox.clear();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(GROUP, ME);
  seatMembers(GROUP, [BOB, CAT]);
});
afterEach(async () => {
  await scheduler?.stop();
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

const keyRows = () =>
  (
    f.raw.prepare(`SELECT payload FROM outbox WHERE op = 'grp.control'`).all() as Array<{
      payload: string;
    }>
  ).map(r => JSON.parse(r.payload) as { peer_user_id: string; to_device_id: string });

describe("one chain step per act, N outer wraps", () => {
  it("a 3-member send steps the chain once; every deposit carries the SAME inner ciphertext under its own wrap", async () => {
    const built = build();
    scheduler = built.scheduler;
    await scheduler.run(await queueSend());

    // MUTATION: the chain stepped for each recipient — N chain steps, N different ciphertexts.
    expect(stepped).toBe(1);
    // Bob, Cat and this account's other device: three deposits, none to the sending device.
    expect(wraps.map(w => w.target).sort()).toEqual(
      [`${BOB}:${deviceOf(BOB)}`, `${CAT}:${deviceOf(CAT)}`, `${ME}:me-2`].sort(),
    );
    expect(new Set(wraps.map(w => hex(w.payload))).size).toBe(1);
    // The outer wrap is each device's own: three blobs, and each opens to the one payload.
    expect(new Set(wraps.map(w => hex(w.blob))).size).toBe(3);
    for (const w of wraps) {
      const mailboxId = [...keysByMailbox.keys()].find(m => {
        try {
          openDeposit(w.blob, m, { current: keysByMailbox.get(m)!, previous: null });
          return true;
        } catch {
          return false;
        }
      })!;
      const opened = openDeposit(w.blob, mailboxId, {
        current: keysByMailbox.get(mailboxId)!,
        previous: null,
      });
      expect(opened.kind).toBe(DEPOSIT_KIND.GROUP);
      expect(hex(readGroupDepositBody(opened.body).payload)).toBe(hex(wraps[0].payload));
    }
  });

  it("a retry wraps the payload kept on the row again and never steps the chain", async () => {
    const built = build();
    scheduler = built.scheduler;
    const row = await queueSend();
    doorFails = true;
    await scheduler.run(row).catch(() => undefined);
    expect(stepped).toBe(1);
    const firstPayload = hex(wraps[0].payload);
    const before = wraps.length;

    doorFails = false;
    await outbox.claimForStart(row.outbox_id).catch(() => undefined);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);

    // MUTATION: a plan that runs again on a retry — a second chain step, a second ciphertext
    // for a message the first deposits (and the receipt of a late one) already name.
    expect(stepped).toBe(1);
    expect(calls).toBeGreaterThan(0);
    for (const w of wraps.slice(before)) expect(hex(w.payload)).toBe(firstPayload);
  });
});

describe("a row planned and not yet in jobs (the app died between the two)", () => {
  it("is wrapped from the payload the plan kept; the plan does not run again", async () => {
    const built = build();
    scheduler = built.scheduler;
    const row = await queueSend();
    devicesFail = true;
    await scheduler.run(row).catch(() => undefined);
    // The plan committed (chain step, key rows, payload on the row); the jobs did not.
    expect(stepped).toBe(1);
    expect(wraps).toHaveLength(0);

    devicesFail = false;
    await outbox.claimForStart(row.outbox_id).catch(() => undefined);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);

    // MUTATION: the scheduler plans a row that already carries its plan — a second chain step
    // and a second set of key rows for one message.
    expect(stepped).toBe(1);
    expect(wraps.length).toBeGreaterThan(0);
    expect(keyRows()).toHaveLength(3);
  });
});

describe("the key rides the same transaction", () => {
  it("a first send mints the epoch and queues one key row per member device, with the record of who holds it", async () => {
    const built = build();
    scheduler = built.scheduler;
    await scheduler.run(await queueSend());

    // Bob's, Cat's and this account's other device: not this device, which holds it.
    expect(
      keyRows()
        .map(r => `${r.peer_user_id}:${r.to_device_id}`)
        .sort(),
    ).toEqual([`${BOB}:${deviceOf(BOB)}`, `${CAT}:${deviceOf(CAT)}`, `${ME}:me-2`].sort());
    const held = f.raw
      .prepare(`SELECT user_id, device_id, epoch FROM sender_key_recipients ORDER BY user_id`)
      .all() as Array<{ epoch: number }>;
    expect(held).toHaveLength(3);
    expect(held.every(h => h.epoch === 1)).toBe(true);
    // The author keeps the message's chain key for a retry.
    expect(f.raw.prepare(`SELECT message_id, version_id FROM group_message_keys`).all()).toEqual([
      { message_id: "m1", version_id: "v1" },
    ]);
  });

  it("a second act under the same key queues no key rows: an ordinary send stays O(1)", async () => {
    const built = build();
    scheduler = built.scheduler;
    await scheduler.run(await queueSend());
    const afterFirst = keyRows().length;
    await scheduler.run(await queueSend("m2"));
    // MUTATION: a key per message — O(members x devices) per send.
    expect(keyRows()).toHaveLength(afterFirst);
    expect(stepped).toBe(2);
  });

  it("a reused key is still queued to a device that does not hold it, and to nobody else", async () => {
    const built = build();
    scheduler = built.scheduler;
    await scheduler.run(await queueSend());
    const afterFirst = keyRows().length;
    // Bob's phone lost its session with us: the record no longer says it holds the epoch.
    f.raw
      .prepare(`DELETE FROM sender_key_recipients WHERE user_id = ? AND device_id = ?`)
      .run(BOB, deviceOf(BOB));
    await scheduler.run(await queueSend("m2"));
    const added = keyRows().slice(afterFirst);
    // MUTATION: the reuse path hands nothing over (the device reads nothing of the epoch), or
    // hands the epoch to everyone again (O(members x devices) on every send).
    expect(added.map(r => `${r.peer_user_id}:${r.to_device_id}`)).toEqual([
      `${BOB}:${deviceOf(BOB)}`,
    ]);
  });

  it("reads the chain through the plan's own transaction, never a fresh read inside it", async () => {
    const built = build();
    scheduler = built.scheduler;
    await scheduler.run(await queueSend());
    // MUTATION: "fresh" (the default) — a read made inside the plan's transaction queues behind
    // the transaction that is waiting for it and the plan never settles.
    expect(readVia.length).toBeGreaterThan(0);
    expect(readVia.every(v => v !== "fresh" && typeof v === "object")).toBe(true);
  });

  it("an unmeasured server clock stops the seal by name and steps nothing", async () => {
    const store = memoryStore();
    const sealer = makeGroupBodySealer({
      keys: store as never,
      selfUserId: ME,
      selfDeviceId: SELF_DEVICE,
      refuseIfStopped: async () => undefined,
      chainFor: async () => ({
        kind: "verified",
        head: HEAD,
        hashes: [HEAD],
        // This account a member (a non-member is refused before the clock is asked).
        members: [
          { userId: ME, accountPublicKey: new Uint8Array(32), status: "ACCEPTED", role: "OWNER" },
        ],
        membersAt: [],
        headAuthorUserId: ME,
      }),
      serverClock: { measured: () => false, nowMs: () => NOW_MS },
      nowIso: () => new Date(NOW_MS).toISOString(),
      trust: {
        selfAccountPublicKey: new Uint8Array(32),
        peerTrust: {} as never,
        ownRoster: {} as never,
      },
      senderKeyRecipients: new SenderKeyRecipientRepository(f.db as never),
      groupMessageKeys: new GroupMessageKeyRepository(f.db as never),
      outbox,
      sealKeyBytes: () => "",
      sealSenderKeyCopy: () => "",
      freshChainMaterial,
      newDistributionId: () => "d",
      trustWanted: () => undefined,
    });
    // MUTATION: the phone's own clock — a key stamped a year ahead would not come due for a year.
    await expect(
      f.db.runInTransaction(tx =>
        sealer.seal(tx, { conversationId: GROUP, plaintext: fill(1, 1) }),
      ),
    ).rejects.toThrow(/server time is unknown/);
    expect(stepped).toBe(0);
  });
});
