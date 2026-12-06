/**
 * A private group's author re-hands its CURRENT sender key without waiting for a send: a member whose roster arrived after the epoch was minted, or whose
 * copy never reached it, is named, asked for, and handed the key by the reconcile.
 *
 * Real SQLite, the real chain step (`sendGroupMessage`), the real `owedKeyDevices` and
 * `recordHandOver`; stood in: the sealed key table (memory), the head (scripted) and each
 * member's roster (`localMemberTrust`, scripted by who is mockTrusted).
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import type { OwnSenderKey } from "@/data/crypto/v2/senderKey";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { GroupMessageKeyRepository } from "@/data/repositories/RetryRecordRepositories";
import {
  makeGroupBodySealer,
  type GroupBodySealerDeps,
} from "@/infrastructure/crypto/groupBodySealer";
import {
  makeSenderKeyRehander,
  wireSenderKeyRehand,
} from "@/infrastructure/crypto/senderKeyRehander";
import { DOORS_CHANGED } from "@/infrastructure/delivery/doorKeeper";
import { PEER_ROSTER_ADVANCED } from "@/data/crypto/v2/peerTrust";
import { SENDER_TRUST_REVIEWED } from "@/infrastructure/delivery/wireDelivery";
import { logger } from "@/infrastructure/logger";
import type { Tx } from "@/infrastructure/db";

const mockTrusted = new Set<string>();
jest.mock("@/core/use-cases/deviceIdentity/memberTrust", () => ({
  ...jest.requireActual("@/core/use-cases/deviceIdentity/memberTrust"),
  localMemberTrust: jest.fn(async (userId: string) =>
    mockTrusted.has(userId)
      ? {
          userId,
          accountPublicKey: new Uint8Array(32),
          roster: {
            devices: [
              userId === "11111111-1111-4111-8111-111111111111"
                ? "me-this"
                : `${userId.slice(0, 4)}-dev`,
            ].map(deviceId => ({
              deviceId,
              credExpiresAt: "2027-11-12T00:00:00.000Z",
            })),
          },
        }
      : null,
  ),
}));

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAT = "44444444-4444-4444-8444-444444444444";
const GROUP = "33333333-3333-4333-8333-333333333333";
const SELF_DEVICE = "me-this";
const NOW_MS = Date.parse("2026-11-12T10:00:30.000Z");
const HEAD = new Uint8Array(32).fill(0x5a);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const CAT_ID = `${CAT}:${CAT.slice(0, 4)}-dev`;
const BOB_ID = `${BOB}:${BOB.slice(0, 4)}-dev`;

let f: LocalDbFixture;
let outbox: OutboxRepository;
let recipients: SenderKeyRecipientRepository;
let stepped: number;
let nowMs: number;
let asked: Array<{ conversationId: string; userIds: string[] }>;
let warns: Array<[string, unknown]>;
let distributions: number;
let own: OwnSenderKey | null;

function memoryStore() {
  return {
    ownEpochFloor: async () => 0,
    loadOwn: async () => (own ? { key: own, version: 1 } : null),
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
function deps(): GroupBodySealerDeps {
  return {
    keys: memoryStore() as never,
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
    serverClock: { measured: () => true, nowMs: () => nowMs },
    nowIso: () => new Date(nowMs).toISOString(),
    trust: {
      selfAccountPublicKey: new Uint8Array(32),
      peerTrust: {} as never,
      ownRoster: {} as never,
    },
    senderKeyRecipients: recipients,
    groupMessageKeys: new GroupMessageKeyRepository(f.db as never),
    outbox,
    sealKeyBytes: bytes => `sealed:${bytes.length}`,
    sealSenderKeyCopy: bytes => `copy:${bytes.length}`,
    freshChainMaterial: () => {
      material += 1;
      return { chainKey: fill(32, material), signingSeed: fill(32, 0x80 + material) };
    },
    newDistributionId: () => `dist-${++distributions}`,
    trustWanted: (conversationId, userIds) => {
      asked.push({ conversationId, userIds: [...userIds] });
    },
  };
}

const send = (sealer: ReturnType<typeof makeGroupBodySealer>) =>
  f.db.runInTransaction((tx: Tx) =>
    sealer.seal(tx, { conversationId: GROUP, plaintext: new TextEncoder().encode("act") }),
  );

const keyTargets = () =>
  (
    f.raw.prepare(`SELECT payload FROM outbox WHERE op = 'grp.control'`).all() as Array<{
      payload: string;
    }>
  )
    .map(r => JSON.parse(r.payload) as { peer_user_id: string; to_device_id: string })
    .map(p => `${p.peer_user_id}:${p.to_device_id}`)
    .sort();

const held = () =>
  (
    f.raw.prepare(`SELECT user_id, device_id FROM sender_key_recipients`).all() as Array<{
      user_id: string;
      device_id: string;
    }>
  )
    .map(r => `${r.user_id}:${r.device_id}`)
    .sort();

beforeEach(async () => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  warns = [];
  jest.spyOn(logger, "warn").mockImplementation(((m: string, fields: unknown) => {
    warns.push([m, fields]);
  }) as never);
  jest.spyOn(logger, "error").mockImplementation(() => undefined);
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  recipients = new SenderKeyRecipientRepository(f.db as never);
  stepped = 0;
  nowMs = NOW_MS;
  asked = [];
  distributions = 0;
  material = 0;
  own = null;
  mockTrusted.clear();
  mockTrusted.add(ME);
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(GROUP, ME);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

describe("a key recipient this device holds no roster for is named and asked for", () => {
  it("at the mint, and again at every send that reuses the epoch", async () => {
    mockTrusted.add(BOB); // CAT: no roster
    const sealer = makeGroupBodySealer(deps());
    await send(sealer);
    expect(keyTargets()).toEqual([BOB_ID]);
    expect(asked).toEqual([{ conversationId: GROUP, userIds: [CAT] }]);
    expect(warns.filter(([m]) => m === "groupCrypto.key_owed_no_trust")).toEqual([
      ["groupCrypto.key_owed_no_trust", { conversationId: GROUP, user: CAT }],
    ]);

    asked = [];
    warns = [];
    await send(sealer);
    // MUTATION: the reuse branch skips a member without trust and says nothing — the second
    // send names nobody and asks for nothing (the silence seen on phones).
    expect(asked).toEqual([{ conversationId: GROUP, userIds: [CAT] }]);
    expect(warns.some(([m]) => m === "groupCrypto.key_owed_no_trust")).toBe(true);
  });
});

describe("the reconcile hands the key to a member whose trust came later, with no send", () => {
  it("queues the copy and records the holder, steps no chain, and hands it once", async () => {
    mockTrusted.add(BOB);
    const d = deps();
    const sealer = makeGroupBodySealer(d);
    await send(sealer);
    expect(stepped).toBe(1);
    expect(held()).toEqual([BOB_ID]);
    const rehander = makeSenderKeyRehander({
      ...d,
      senderKeyRecipients: recipients,
      db: f.db as never,
      conversationIds: async () => [GROUP],
    });

    // Nothing owed that can be addressed: no copy, but CAT is named and asked for again.
    asked = [];
    await rehander.rehand();
    expect(keyTargets()).toEqual([BOB_ID]);
    expect(asked).toEqual([{ conversationId: GROUP, userIds: [CAT] }]);

    mockTrusted.add(CAT);
    await rehander.rehand();
    // MUTATION: the reconcile does nothing without a send — CAT still holds no copy.
    expect(keyTargets()).toEqual([BOB_ID, CAT_ID].sort());
    expect(held()).toEqual([BOB_ID, CAT_ID].sort());
    // The chain was not stepped: the reconcile reads the key, it does not use it.
    expect(stepped).toBe(1);

    await rehander.rehand();
    expect(keyTargets()).toEqual([BOB_ID, CAT_ID].sort());
  });

  it("hands a key whose copy was refused, once its backoff has passed", async () => {
    mockTrusted.add(BOB);
    mockTrusted.add(CAT);
    const d = deps();
    await send(makeGroupBodySealer(d));
    expect(held()).toEqual([BOB_ID, CAT_ID].sort());
    await f.db.runInTransaction(tx =>
      recipients.markRefused(
        GROUP,
        CAT,
        `${CAT.slice(0, 4)}-dev`,
        new Date(nowMs).toISOString(),
        tx,
      ),
    );
    const rehander = makeSenderKeyRehander({
      ...d,
      senderKeyRecipients: recipients,
      db: f.db as never,
      conversationIds: async () => [GROUP],
    });
    const before = keyTargets().length;
    await rehander.rehand();
    // Refused a moment ago: not again yet (each attempt spends a one-time prekey).
    expect(keyTargets().length).toBe(before);
    nowMs += 2 * 60 * 60 * 1000;
    await rehander.rehand();
    // MUTATION: a refused copy keeps counting as held — the device is never owed again.
    expect(keyTargets().length).toBe(before + 1);
  });

  it("a roster review of the member owes its refused copy again at once, without the backoff", async () => {
    mockTrusted.add(BOB);
    mockTrusted.add(CAT);
    const d = deps();
    await send(makeGroupBodySealer(d));
    await f.db.runInTransaction(tx =>
      recipients.markRefused(
        GROUP,
        CAT,
        `${CAT.slice(0, 4)}-dev`,
        new Date(nowMs).toISOString(),
        tx,
      ),
    );
    const rehander = makeSenderKeyRehander({
      ...d,
      senderKeyRecipients: recipients,
      db: f.db as never,
      conversationIds: async () => [GROUP],
    });
    const before = keyTargets().length;
    // MUTATION (refusals kept on a review): the copy waits out the hour's backoff.
    await rehander.peerReviewed(CAT);
    expect(keyTargets().length).toBe(before + 1);
    // A review of someone with nothing refused re-hands nothing.
    await rehander.peerReviewed(BOB);
    expect(keyTargets().length).toBe(before + 1);
  });

  it("hands nothing for a key bound to a head the chain has left", async () => {
    mockTrusted.add(BOB);
    const d = deps();
    await send(makeGroupBodySealer(d));
    mockTrusted.add(CAT);
    const rehander = makeSenderKeyRehander({
      ...d,
      senderKeyRecipients: recipients,
      db: f.db as never,
      chainFor: async (c, tx) => {
        const v = (await d.chainFor(c, tx)) as { head: Uint8Array };
        return { ...v, head: new Uint8Array(32).fill(1) } as never;
      },
      conversationIds: async () => [GROUP],
    });
    await rehander.rehand();
    // MUTATION: the head not compared — a key the next send retires is handed out and recorded.
    expect(keyTargets()).toEqual([BOB_ID]);
  });

  it("hands nothing for a key whose rotation the log owes, though the head is its own again", async () => {
    mockTrusted.add(BOB);
    const d = deps();
    await send(makeGroupBodySealer(d));
    mockTrusted.add(CAT);
    // CAT was removed and invited back: the membership, and so the head, is the one the key was
    // bound to, and the departure's rotation is still owed (nobody sent since).
    const rehander = makeSenderKeyRehander({
      ...d,
      senderKeyRecipients: recipients,
      keys: { ...memoryStore(), rotationOwed: async () => ({ reason: "glog.membership_or_keys" }) },
      db: f.db as never,
      conversationIds: async () => [GROUP],
    } as never);
    await rehander.rehand();
    // MUTATION: the owed rotation not asked — CAT is handed the key in use at its removal.
    expect(keyTargets()).toEqual([BOB_ID]);
  });

  it("runs once at a time per conversation, and once more for a request that came during it", async () => {
    mockTrusted.add(BOB);
    const d = deps();
    await send(makeGroupBodySealer(d));
    mockTrusted.add(CAT);
    let running = 0;
    let peak = 0;
    let runs = 0;
    const rehander = makeSenderKeyRehander({
      ...d,
      senderKeyRecipients: recipients,
      db: f.db as never,
      refuseIfStopped: async () => {
        runs += 1;
        running += 1;
        peak = Math.max(peak, running);
        await new Promise(r => setTimeout(r, 5));
        running -= 1;
      },
      conversationIds: async () => [GROUP],
    });
    await Promise.all([rehander.rehand(GROUP), rehander.rehand(GROUP), rehander.rehand(GROUP)]);
    // MUTATION: no single flight — three overlapping runs.
    expect(peak).toBe(1);
    expect(runs).toBe(2);
    expect(keyTargets()).toEqual([BOB_ID, CAT_ID].sort());
  });
});

describe("what asks for a re-hand", () => {
  function fakeEmitter() {
    const handlers = new Map<string, Array<(p: unknown) => void>>();
    return {
      on(topic: string, h: (p: unknown) => void) {
        handlers.set(topic, [...(handlers.get(topic) ?? []), h]);
        return () =>
          handlers.set(
            topic,
            (handlers.get(topic) ?? []).filter(x => x !== h),
          );
      },
      emit: (topic: string, payload?: unknown) =>
        (handlers.get(topic) ?? []).forEach(h => h(payload)),
    };
  }

  it("a door arriving and a roster landing each run it; after the unsubscribe neither does", async () => {
    const emitter = fakeEmitter();
    const labels: string[] = [];
    const rehand = jest.fn(async () => undefined);
    const off = wireSenderKeyRehand({
      emitter,
      rehander: { rehand, peerReviewed: jest.fn(async () => undefined) },
      run: (label, work) => {
        labels.push(label);
        void work();
      },
    });
    emitter.emit(DOORS_CHANGED, { userId: CAT });
    emitter.emit(PEER_ROSTER_ADVANCED, { userId: CAT });
    // MUTATION: the door event not subscribed — a copy that waited for a contact door waits
    // for the next send.
    expect(labels).toEqual(["group.rehand_doors", "group.rehand_roster"]);
    expect(rehand).toHaveBeenCalledTimes(2);
    off();
    emitter.emit(DOORS_CHANGED, { userId: CAT });
    expect(rehand).toHaveBeenCalledTimes(2);
  });

  it("a roster review of a member runs its refused copies again", async () => {
    const emitter = fakeEmitter();
    const peerReviewed = jest.fn(async () => undefined);
    wireSenderKeyRehand({
      emitter,
      rehander: { rehand: jest.fn(async () => undefined), peerReviewed },
      run: (_label, work) => void work(),
    });
    // MUTATION (not subscribed): nothing re-triggers a re-hand refused for an unlisted device.
    emitter.emit(SENDER_TRUST_REVIEWED, { userId: CAT, cause: "refreshed", rosterVersion: 3 });
    expect(peerReviewed).toHaveBeenCalledWith(CAT);
  });
});
