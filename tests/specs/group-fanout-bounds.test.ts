/**
 * A group send on the DepositScheduler: the
 * fan-out, its bounds, its jitter and what the jobs make of the row.
 *
 * The REAL scheduler, job repository and outbox repository over SQLite; the
 * seams (planner, doors, targets, sealers, the door socket) are scripted, as in
 * `deposit-scheduler.test.ts`. The chain is C3's and the head C1's: the planner
 * here hands the scheduler what theirs would.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { GROUP_FANOUT, JITTER_MS } from "@/config/deliveryTiming";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { DepositJobRepository, type DepositJobRow } from "@/data/repositories/DepositJobRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { DepositScheduler } from "@/infrastructure/delivery/DepositScheduler";
import { DoorSocketPool, type DoorSocketLike } from "@/infrastructure/delivery/DoorSocketPool";
import {
  DmRowRefusedError,
  registerDeliveryOp,
  resetDeliveryRegistry,
  type DeliveryDevice,
  type HeldDoor,
  type PeerJobsOutcome,
} from "@/infrastructure/delivery/interfaces";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";

const ME = "11111111-1111-4111-8111-111111111111";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 15_000) {
  for (let i = 0; i < ms / 10 && !(await check()); i++) await sleep(10);
}
const user = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const mailbox = (n: number) => n.toString(16).padStart(32, "0");

let f: LocalDbFixture;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
let heard: PeerJobsOutcome[];
/** The copies' word that came with each outcome (`awaitingDoor` with a group row's "sent"). */
let heardCopies: Array<{ awaitingDoor: number } | undefined>;
let scheduler: DepositScheduler | null;
let peers: string[];
/** The conversation the planned event names (a room for the room cases). */
let planConv: string;
let sealCalls: number;

interface Call {
  door: string;
  lane: string | undefined;
  payload: Record<string, unknown>;
}
interface Script {
  /** Accounts with no open door. */
  noDoor?: Set<string>;
  devicesPer?: number;
  /** Devices an account lists; overrides `devicesPer`. */
  devicesOf?: (userId: string) => DeliveryDevice[];
  answer?: (doorId: string) => unknown;
  delayMs?: number;
  uniform?: () => number;
  calls: Call[];
  inflight: { now: number; max: number };
  draws: number[];
  paused: Array<{ lane: string; untilMs: number }>;
  wrapped: string[];
  tells: unknown[];
  /** Members whose only open door is their intro door (a co-member not yet introduced). */
  introOnly?: Set<string>;
  /** Run before each deposit is answered (a look at the planned jobs while none has settled). */
  beforeCall?: () => Promise<void>;
  /** What the group log was asked to reach: the account, per waiting copy told. */
  awaited: string[];
  /**
   * The held-copy keys port, when wired: each call's payload and devices, with the
   * jobs its transaction already held for those devices (proof it runs in the insert's tx).
   */
  owed?: Array<{ payload: string; devices: string[]; jobsInTx: string[] }>;
}

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

function newScript(over: Partial<Script> = {}): Script {
  return {
    calls: [],
    inflight: { now: 0, max: 0 },
    draws: [],
    paused: [],
    wrapped: [],
    tells: [],
    awaited: [],
    ...over,
  };
}

function build(s: Script): DepositScheduler {
  const listOf = (userId: string): DeliveryDevice[] =>
    s.devicesOf
      ? s.devicesOf(userId)
      : Array.from({ length: s.devicesPer ?? 1 }, (_, i) => ({
          deviceId: `${userId.slice(-4)}-${i}`,
          mailboxId: mailbox(parseInt(userId.slice(-6), 16) * 10 + i),
        }));
  const ownList = (): DeliveryDevice[] =>
    s.devicesOf
      ? s.devicesOf(ME)
      : [
          { deviceId: "me-this", mailboxId: mailbox(9) },
          { deviceId: "me-2", mailboxId: mailbox(8) },
        ];
  return new DepositScheduler({
    db: f.db,
    outbox,
    jobs,
    doors: {
      openDoorFor: async userId =>
        s.noDoor?.has(userId)
          ? null
          : s.introOnly?.has(userId)
            ? {
                ...door(`intro-${userId}`),
                handshake: {
                  replyDoorToken: "t",
                  replyDoorId: "r",
                  replyDoorExpiresAtMin: 1,
                } as never,
              }
            : door(`door-${userId}`),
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
      devicesOf: async userId => (userId === ME ? ownList() : listOf(userId)),
      targetOf: async (userId, deviceId) => {
        const listed = userId === ME ? ownList() : listOf(userId);
        const d = listed.find(x => x.deviceId === deviceId);
        if (!d || "notPublished" in d) return { deviceId, notPublished: "gone" };
        return {
          userId,
          deviceId,
          credentialSuite: 1,
          deliveryX25519Pub: new Uint8Array(32),
          deliveryMlkemPub: new Uint8Array(1184),
          deliveryKeysHash: new Uint8Array(32),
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
    ...(s.owed
      ? {
          heldCopyKeys: {
            oweCopies: async (tx, payload, devices) => {
              const inTx = await tx.getAll<{ recipient_device: string }>(
                `SELECT recipient_device FROM deposit_jobs WHERE recipient_device IN
                   (SELECT value FROM json_each(?)) ORDER BY recipient_device`,
                [JSON.stringify(devices.map(d => d.deviceId))],
              );
              s.owed!.push({
                payload: Buffer.from(payload).toString("hex"),
                devices: devices.map(d => `${d.userId.slice(-4)}:${d.deviceId}`).sort(),
                jobsInTx: inTx.map(r => r.recipient_device),
              });
            },
          },
        }
      : {}),
    groupSealer: {
      wrap: async (_tx, payload, target, _self, told) => {
        s.wrapped.push(`${target.deviceId}:${Buffer.from(payload).toString("hex")}`);
        s.tells.push([target.userId, told]);
        return { blob: new Uint8Array([1, 2, 3]), kind: DEPOSIT_KIND.GROUP };
      },
    },
    selfSealContext: async () => ({
      deviceSigningKey: new Uint8Array(64),
      ownRosterVersion: 1,
      serverNowMs: Date.now(),
    }),
    vanished: { vanished: async () => "vanished" as const },
    introTokens: {
      take: async () => {
        throw new Error("no intro token for a pair door");
      },
      landed: () => undefined,
      refused: () => undefined,
    },
    addressed: { record: async () => undefined },
    pool: {
      call: async (d, op, payload, opts) => {
        expect(op).toBe("mailbox.deposit");
        await s.beforeCall?.();
        s.inflight.now += 1;
        s.inflight.max = Math.max(s.inflight.max, s.inflight.now);
        try {
          if (s.delayMs) await sleep(s.delayMs);
          const answer = s.answer?.(d.doorId);
          if (answer instanceof Error) throw answer;
          s.calls.push({ door: d.doorId, lane: opts?.lane, payload });
          return { deduped: false };
        } finally {
          s.inflight.now -= 1;
        }
      },
      pauseLane: (lane, untilMs) => s.paused.push({ lane, untilMs }),
    },
    ownSeal: {
      seal: async bytes => Buffer.from(bytes).toString("base64"),
      open: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
    },
    selfUserId: ME,
    selfDeviceId: async () => "me-this",
    maxAttempts: 3,
    backoffMs: [5, 10, 20],
    kick: () => {},
    peerCopyAwaitsDoor: userId => void s.awaited.push(userId),
    uniform: () => {
      const v = s.uniform ? s.uniform() : 0;
      s.draws.push(v);
      return v;
    },
  });
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "debug").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  jobs = new DepositJobRepository(f.db as never);
  heard = [];
  heardCopies = [];
  scheduler = null;
  sealCalls = 0;
  peers = [];
  planConv = "c1";
  registerDeliveryOp("grp.send", {
    plan: async () => {
      sealCalls += 1;
      return {
        event: {
          type: "group.message.new",
          eventId: "m1:v1",
          conversationId: planConv,
          body: new Uint8Array([0x7b, 9]),
          groupTell: { mentioned: [user(2)] },
        },
        peers,
        ownCopy: true,
        position: 1,
      };
    },
    onPeerJobsSettled: async (
      _row: OutboxRow,
      outcome: PeerJobsOutcome,
      _tx: unknown,
      _refusal?: string,
      copies?: { awaitingDoor: number },
    ) => {
      heard.push(outcome);
      heardCopies.push(copies);
    },
    recipients: async () => [],
  } as never);
});
afterEach(async () => {
  await scheduler?.stop();
  resetDeliveryRegistry();
  await f.close();
});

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

async function queueSend(seat = true): Promise<OutboxRow> {
  if (seat) seatMembers("c1", peers);
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "grp.send",
      idempotency_key: `m1-${Math.random()}`,
      payload: { message_id: "m1", conversation_id: "c1" },
      conversation_id: "c1",
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}
const jobsOf = (id: string): Promise<DepositJobRow[]> => jobs.ofOutbox(id, "fresh");
const statusOf = async (id: string) => (await outbox.findById(id))?.status;

describe("the fan-out bounds", () => {
  it("a 256-member group with 5 devices each is 1279 jobs on 256 sockets, 5 deposits to a socket", async () => {
    peers = Array.from({ length: 255 }, (_, i) => user(i + 2));
    const s = newScript({
      devicesPer: 5,
      devicesOf: u => {
        if (u === ME) {
          return Array.from({ length: 5 }, (_, i) => ({
            deviceId: i === 0 ? "me-this" : `me-${i}`,
            mailboxId: mailbox(900 + i),
          }));
        }
        return Array.from({ length: 5 }, (_, i) => ({
          deviceId: `${u.slice(-6)}-${i}`,
          mailboxId: mailbox(parseInt(u.slice(-6), 16) * 10 + i),
        }));
      },
    });
    scheduler = build(s);
    const row = await queueSend();
    void scheduler.run(row);
    await until(async () => (await jobsOf(row.outbox_id)).length > 0);
    const planned = await jobsOf(row.outbox_id);
    await scheduler.stop();
    // The device this phone is gets no copy of its own act: 255 x 5 + 4 own = the bound.
    expect(planned.length).toBeLessThanOrEqual(1279);
    const byAccount = new Map<string, number>();
    for (const j of planned)
      byAccount.set(j.recipient_user_id, (byAccount.get(j.recipient_user_id) ?? 0) + 1);
    // MUTATION: a socket for many accounts — it would link their doors.
    expect(byAccount.size).toBeLessThanOrEqual(256);
    expect(Math.max(...byAccount.values())).toBeLessThanOrEqual(5);
    expect(planned.length).toBe(255 * 5 + 4);
    // ONE jitter draw per account, never per device: 255 members and own devices.
    expect(s.draws).toHaveLength(256);
    // The config the bounds are read from.
    expect(GROUP_FANOUT.maxOpen).toBeLessThanOrEqual(400);
    // No 60 s holds more than the burst and a minute's refill: half the address's 1200, as the
    // window it replaced allowed.
    // MUTATION: a refill of 600 with its burst on top — 900 in a minute, past today's worst.
    expect(GROUP_FANOUT.upgradeBurst + GROUP_FANOUT.upgradesPerMinute).toBeLessThanOrEqual(
      1200 / 2,
    );
  }, 30_000);

  it("works the accounts in parallel up to the bound, in the group lane, never more", async () => {
    peers = Array.from({ length: 80 }, (_, i) => user(i + 2));
    const s = newScript({ delayMs: 8 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: the accounts stepped one after another — a 256-member send takes minutes again.
    expect(s.inflight.max).toBeGreaterThan(1);
    // MUTATION: no bound — 80 sockets at once past what a phone's radio or the address carries.
    expect(s.inflight.max).toBeLessThanOrEqual(GROUP_FANOUT.jobsInFlight);
    expect(s.calls).toHaveLength(81);
    // Every deposit of a group fan-out uses the group lane.
    expect(s.calls.every(c => c.lane === "group")).toBe(true);
  }, 30_000);

  it("wraps the SAME payload for every device and plans once (no second chain step)", async () => {
    peers = [user(2), user(3)];
    const s = newScript({ devicesPer: 2 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(sealCalls).toBe(1);
    expect(new Set(s.wrapped.map(w => w.split(":")[1])).size).toBe(1);
    expect(s.wrapped).toHaveLength(5);
  });
});

describe("jitter and tells", () => {
  it("draws a group member's slot once per account, and nobody waits", async () => {
    peers = [user(2), user(3)];
    const seq = [0.999_999_9, 0.9, 0.95];
    const seen: { planned: Awaited<ReturnType<typeof jobsOf>> | null } = { planned: null };
    const sent: { row: Awaited<ReturnType<typeof queueSend>> | null } = { row: null };
    const s = newScript({
      devicesPer: 2,
      uniform: () => seq[s.draws.length],
      // Nothing waits any more: the jobs are read as planned, before a deposit settles one.
      beforeCall: async () => {
        seen.planned ??= await jobsOf(sent.row!.outbox_id);
      },
    });
    scheduler = build(s);
    const row = await queueSend();
    sent.row = row;
    const before = Date.now();
    await scheduler.run(row);
    await scheduler.stop();
    const jobsPlanned = seen.planned;
    if (!jobsPlanned) throw new Error("no deposit was made");
    // One draw per recipient account (the own devices' and each member's), kept even at [0, 0].
    expect(s.draws).toHaveLength(3);
    const theirs = jobsPlanned.filter(j => j.own_copy === 0);
    expect(theirs).toHaveLength(4);
    // MUTATION: the range widened again (`groupMember: [0, 3_000]`) — a member's copy waits.
    expect(JITTER_MS.groupMember).toEqual([0, 0]);
    for (const j of theirs) {
      expect(j.not_before_ms - before).toBeGreaterThanOrEqual(0);
      expect(j.not_before_ms - before).toBeLessThanOrEqual(50);
    }
  });

  it("each copy tells what its recipient may be told (a mention rings the mentioned)", async () => {
    peers = [user(2), user(3)];
    const s = newScript();
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    const told = Object.fromEntries(s.tells as Array<[string, number]>);
    expect(told[user(2)]).toBe(5); // MENTION
    expect(told[user(3)]).toBe(1); // MESSAGE
    expect(told[ME]).toBe(0); // an own device: nothing
  });
});

describe("what the jobs make of a group row", () => {
  it("SENT at the first peer deposit; every job answered → SYNCED and the jobs go", async () => {
    peers = [user(2), user(3)];
    const s = newScript();
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual(["sent"]);
    expect(await statusOf(row.outbox_id)).toBe("SYNCED");
    expect(await jobsOf(row.outbox_id)).toEqual([]);
  });

  it("one lapsed member does not hold the message or the chat: SENT, row SYNCED, its job outlives the row", async () => {
    peers = [user(2), user(3)];
    const s = newScript({ noDoor: new Set([user(3)]), devicesPer: 1 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: the lapsed member's wait holds the row — the message stays PENDING for a month.
    expect(heard).toEqual(["sent"]);
    expect(await statusOf(row.outbox_id)).toBe("SYNCED");
    // The lapsed member is asked of the group log once, the waiting copy's group named.
    expect(s.awaited).toEqual([user(3)]);
    const left = await jobsOf(row.outbox_id);
    expect(
      left.filter(j => j.state === "AWAITING_DOOR").map(j => [j.recipient_user_id, j.state]),
    ).toEqual([[user(3), "AWAITING_DOOR"]]);
    expect(left.some(j => j.state === "PLANNED" || j.state === "SEALED")).toBe(false);
    // A SYNCED row's retention prune never takes the jobs' row away.
    f.raw.prepare(`UPDATE outbox SET synced_at = '2000-01-01T00:00:00.000Z'`).run();
    const pruned = await outbox.pruneSynced("2100-01-01T00:00:00.000Z");
    expect(pruned.deleted).toBe(0);
  });

  it("a message no member's copy reached is not sent: PENDING while the only member waits, the group asked once", async () => {
    peers = [user(3)];
    const s = newScript({ noDoor: new Set([user(3)]), devicesPer: 2 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION ("sent" when the peers only wait): the sender shows sent what nobody holds.
    expect(heard).toEqual([]);
    // The row lets go of the chat's outbox all the same; the copy outlives it.
    expect(await statusOf(row.outbox_id)).toBe("SYNCED");
    // MUTATION (the group log not told): the copy waits for the next boot's read of the box.
    expect(s.awaited).toEqual([user(3)]);
    // The door arrives: the copy lands, and the message is sent then.
    s.noDoor!.clear();
    await scheduler.doorsChanged(user(3));
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    expect(heard).toEqual(["sent"]);
    expect(heardCopies).toEqual([{ awaitingDoor: 0 }]);
    expect(await statusOf(row.outbox_id)).toBe("SYNCED");
    expect(s.awaited).toHaveLength(1);
  });

  it("a door that arrives while the row settles is not stranded under a SYNCED row", async () => {
    peers = [user(3)];
    const s = newScript({ noDoor: new Set([user(3)]), devicesPer: 1 });
    scheduler = build(s);
    const row = await queueSend();
    const read = jobs.ofOutbox.bind(jobs);
    let raced = false;
    // Right after the settle's read found only a wait, the door arrives: the job is woken
    // PLANNED while the row is INFLIGHT (`reviveSynced` changes nothing), and the settle goes on
    // with the read it made before.
    jobs.ofOutbox = async (id, via) => {
      const got = await read(id, via);
      const theirs = got.filter(j => j.own_copy === 0);
      if (
        !raced &&
        via === "fresh" &&
        theirs.length > 0 &&
        theirs.every(j => j.state === "AWAITING_DOOR") &&
        !got.some(j => j.state === "PLANNED" || j.state === "SEALED")
      ) {
        raced = true;
        s.noDoor!.clear();
        await scheduler!.doorsChanged(user(3));
      }
      return got;
    };
    await scheduler.run(row);
    expect(raced).toBe(true);
    // MUTATION (decided from the read before the settle's transaction): SYNCED over a PLANNED
    //   job nothing selects again — the message PENDING for good.
    // The run goes on with the woken copy: sent now, or handed back PENDING for its slot — never
    // a SYNCED row over a copy still to send.
    const left = await jobsOf(row.outbox_id);
    console.info(
      "DBG",
      await statusOf(row.outbox_id),
      JSON.stringify(left.map(j => [j.recipient_device, j.state])),
      JSON.stringify(heard),
    );
    const status = await statusOf(row.outbox_id);
    if (status === "SYNCED") {
      // Sent only because the woken copy went: never a SYNCED row with its copy unsent.
      expect(s.calls.some(c => c.door === `door-${user(3)}`)).toBe(true);
      expect(heard).toEqual(["sent"]);
      expect(left).toEqual([]);
    } else {
      expect(status).toBe("PENDING");
      expect(left.filter(j => j.own_copy === 0).map(j => j.state)).toEqual(["PLANNED"]);
      expect(heard).toEqual([]);
    }
  });

  it("says how many members still wait when the first copy lands", async () => {
    peers = [user(2), user(3)];
    const s = newScript({ noDoor: new Set([user(2), user(3)]), devicesPer: 1 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([]);
    // Each waiting member is asked of the group log once.
    expect([...s.awaited].sort()).toEqual([user(2), user(3)].sort());
    // user(2)'s door arrives; user(3) still has none.
    s.noDoor!.delete(user(2));
    await scheduler.doorsChanged(user(2));
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    // MUTATION (the waiting copies not counted): a plain "sent" hides the member still waiting.
    expect(heard).toEqual(["sent"]);
    expect(heardCopies).toEqual([{ awaitingDoor: 1 }]);
  });

  it("a message no copy ever reached is refused once its waiting copies expire (30 days)", async () => {
    peers = [user(3)];
    const s = newScript({ noDoor: new Set([user(3)]), devicesPer: 1 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([]);
    f.raw
      .prepare(`UPDATE deposit_jobs SET awaiting_since_ms = 1 WHERE state = 'AWAITING_DOOR'`)
      .run();
    await scheduler.sweepAwaiting();
    // MUTATION (not refused): the message stays PENDING for ever after its copies expired.
    expect(heard).toEqual(["refused"]);
    const settled = await outbox.findById(row.outbox_id);
    expect(settled?.status).toBe("FAILED");
    expect(settled?.terminal).toBe(1);
    expect(await jobsOf(row.outbox_id)).toEqual([]);
  });

  it("a door that arrives revives the SYNCED row, which finishes the waiting jobs and then ends", async () => {
    peers = [user(2), user(3)];
    const s = newScript({ noDoor: new Set([user(3)]), devicesPer: 1 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    s.noDoor!.clear();
    await scheduler.doorsChanged(user(3));
    expect(await statusOf(row.outbox_id)).toBe("PENDING");
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    expect(await statusOf(row.outbox_id)).toBe("SYNCED");
    expect(await jobsOf(row.outbox_id)).toEqual([]);
    expect(s.calls.map(c => c.door).sort()).toEqual(
      ["own", `door-${user(2)}`, `door-${user(3)}`].sort(),
    );
  });

  it("a co-member reached only by an intro door is not wrapped for through it: it waits for the introduction's door", async () => {
    peers = [user(2), user(3)];
    const s = newScript({ introOnly: new Set([user(3)]), devicesPer: 1 });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: the intro door taken — every copy fails its seal as kind 0x20 through a stranger's door.
    expect(s.calls.some(c => c.door === `intro-${user(3)}`)).toBe(false);
    expect(
      (await jobsOf(row.outbox_id))
        .filter(j => j.recipient_user_id === user(3))
        .every(j => j.state === "AWAITING_DOOR"),
    ).toBe(true);
    s.introOnly!.clear();
    await scheduler.doorsChanged(user(3));
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    expect(s.calls.some(c => c.door === `door-${user(3)}`)).toBe(true);
    expect(await jobsOf(row.outbox_id)).toEqual([]);
  });

  it("a member with no device list and no door is a placeholder that becomes its devices' jobs when the door comes", async () => {
    peers = [user(2), user(3)];
    const gone = new Set([user(3)]);
    const s = newScript({
      noDoor: gone,
      devicesOf: u =>
        u === user(3) && gone.has(u)
          ? []
          : [{ deviceId: `${u.slice(-4)}-0`, mailboxId: mailbox(parseInt(u.slice(-6), 16)) }],
    });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(
      (await jobsOf(row.outbox_id))
        .filter(j => j.own_copy === 0 && j.state === "AWAITING_DOOR")
        .map(j => [j.recipient_user_id, j.recipient_device, j.state]),
    ).toEqual([[user(3), "", "AWAITING_DOOR"]]);
    gone.clear();
    s.noDoor!.clear();
    await scheduler.doorsChanged(user(3));
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    expect(s.calls.some(c => c.door === `door-${user(3)}`)).toBe(true);
    expect(await jobsOf(row.outbox_id)).toEqual([]);
  });

  it("a content copy's keys are owed in the transaction that inserts its jobs: at the plan, and at the expand of a held copy", async () => {
    peers = [user(2), user(3)];
    const gone = new Set([user(3)]);
    const s = newScript({
      owed: [],
      noDoor: gone,
      devicesOf: u =>
        u === ME
          ? [{ deviceId: "me-this", mailboxId: mailbox(9) }]
          : u === user(3) && gone.has(u)
            ? []
            : [{ deviceId: `${u.slice(-4)}-0`, mailboxId: mailbox(parseInt(u.slice(-6), 16)) }],
    });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    // The plan: the reachable member's device, never the waiting placeholder of the other.
    // MUTATION: not called at the plan — a device with no hand-over waits for a want.
    expect(s.owed).toEqual([{ payload: "7b09", devices: ["0002:0002-0"], jobsInTx: ["0002-0"] }]);
    // The door comes: the held copy is expanded to the device it serves, its keys owed in the
    // expand's own transaction (its job already there, the placeholder gone).
    gone.clear();
    s.noDoor!.clear();
    await scheduler.doorsChanged(user(3));
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    // MUTATION: not called at the expand — the copies a door brought wait an hour.
    expect(s.owed![1]).toEqual({ payload: "7b09", devices: ["0003:0003-0"], jobsInTx: ["0003-0"] });
    expect(s.owed!).toHaveLength(2);
    expect(s.calls.some(c => c.door === `door-${user(3)}`)).toBe(true);
  });

  it("every peer deposit refused refuses the row; one member's refusal does not", async () => {
    peers = [user(2), user(3)];
    const refuse = new RpcError({ code: "DEPOSIT_ID_TAKEN", message: "taken", retryable: false });
    let s = newScript({ answer: d => (d === `door-${user(2)}` ? refuse : undefined) });
    scheduler = build(s);
    let row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual(["sent"]);
    await scheduler.stop();
    heard = [];
    s = newScript({ answer: d => (d.startsWith("door-") ? refuse : undefined) });
    scheduler = build(s);
    row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual(["refused"]);
    expect((await outbox.findById(row.outbox_id))?.terminal).toBe(1);
  });

  it("a member with no published device is that member's loss, not the group's; none at all is refused", async () => {
    peers = [user(2), user(3)];
    let s = newScript({
      devicesOf: u =>
        u === user(3)
          ? [{ deviceId: "x", notPublished: "no_mailbox" }]
          : [{ deviceId: "a", mailboxId: mailbox(5) }],
    });
    scheduler = build(s);
    let row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual(["sent"]);
    await scheduler.stop();
    heard = [];
    s = newScript({ devicesOf: () => [{ deviceId: "x", notPublished: "no_mailbox" }] });
    scheduler = build(s);
    row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual(["refused"]);
  });

  it("a 429 binds the whole lane, not only the job: the next upgrades wait out the same Retry-After", async () => {
    peers = [user(2)];
    let first = true;
    const s = newScript({
      answer: d => {
        if (d === `door-${user(2)}` && first) {
          first = false;
          return new RpcError({
            code: "RATE_LIMITED",
            message: "slow",
            retryable: true,
            details: { retry_after: 1 },
          } as never);
        }
        return undefined;
      },
    });
    scheduler = build(s);
    const row = await queueSend();
    // The pause ends the server's second after it is made, which is after this: read against
    // this moment, not the clock at the read, which a loaded run reached past the second.
    const before = Date.now();
    void scheduler.run(row);
    await until(() => s.paused.length > 0);
    // MUTATION: only the job deferred — 255 other upgrades go on into the same 429.
    expect(s.paused[0].lane).toBe("group");
    expect(s.paused[0].untilMs).toBeGreaterThanOrEqual(before + 1_000);
  });

  it("past the attempts of one member's job the row parks only when no other job can go", async () => {
    peers = [user(2), user(3)];
    const s = newScript({
      answer: d =>
        d === `door-${user(3)}`
          ? new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true })
          : undefined,
    });
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    // The healthy member's copy landed and the message is SENT; the flaky one parks the row.
    expect(heard).toEqual(["sent"]);
    const settled = await outbox.findById(row.outbox_id);
    expect(settled?.status).toBe("FAILED");
    expect(settled?.terminal).toBe(0);
  }, 20_000);
});

describe("the door socket pool's group lane", () => {
  class FakeSocket implements DoorSocketLike {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    constructor(private readonly reg: { open: number; max: number }) {
      reg.open += 1;
      reg.max = Math.max(reg.max, reg.open);
      setTimeout(() => this.onopen?.(), 1);
    }
    send(data: string) {
      const { id } = JSON.parse(data) as { id: string };
      setTimeout(
        () => this.onmessage?.({ data: JSON.stringify({ kind: "rpc_result", id, result: {} }) }),
        2,
      );
    }
    close() {
      this.reg.open -= 1;
    }
  }

  it("opens many doors in parallel under its own bound, with no 15-a-minute pace", async () => {
    const reg = { open: 0, max: 0 };
    const pool = new DoorSocketPool({
      socketUrl: "wss://x",
      namespace: "ns",
      open: () => new FakeSocket(reg),
      groupConfig: { maxOpen: 6, upgradesPerMinute: 10_000, upgradeBurst: 10_000 },
    });
    const started = Date.now();
    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        pool.call(door(`d${i}`), "mailbox.deposit", {}, { cls: "background", lane: "group" }),
      ),
    );
    // 60 sockets in well under the 4 minutes the 15-a-minute pace would take.
    expect(Date.now() - started).toBeLessThan(5_000);
    // MUTATION: the bound dropped — 60 sockets at once.
    expect(reg.max).toBeLessThanOrEqual(6);
    expect(reg.max).toBeGreaterThan(1);
    await pool.stop();
  });

  it("the DM lane keeps its budget: the upgrade past its burst waits for a refill", async () => {
    const reg = { open: 0, max: 0 };
    const pool = new DoorSocketPool({
      socketUrl: "wss://x",
      namespace: "ns",
      open: () => new FakeSocket(reg),
      config: { upgradesPerMinute: 2, upgradeBurst: 2, maxOpen: 8 },
    });
    let done = 0;
    const calls = Array.from({ length: 3 }, (_, i) =>
      pool
        .call(door(`n${i}`), "mailbox.deposit", {}, { cls: "background" })
        .then(() => (done += 1)),
    );
    // The two of the burst land; then a beat for a third that must wait to show.
    await until(() => done >= 2);
    await sleep(300);
    // MUTATION: the group lane's budget applied to everything — the DM lane is no longer paced.
    expect(done).toBe(2);
    await pool.stop();
    await Promise.allSettled(calls);
  });

  it("a paused lane starts no upgrade before the pause ends", async () => {
    const reg = { open: 0, max: 0 };
    const pool = new DoorSocketPool({
      socketUrl: "wss://x",
      namespace: "ns",
      open: () => new FakeSocket(reg),
    });
    pool.pauseLane("group", Date.now() + 400);
    const t = Date.now();
    await pool.call(door("p"), "mailbox.deposit", {}, { cls: "background", lane: "group" });
    expect(Date.now() - t).toBeGreaterThanOrEqual(350);
    await pool.stop();
  });
});

describe("one path (the delivery plane's)", () => {
  it("every grp.* op is routed by the flusher, ordered or said unordered", () => {
    const { GRP_OPS, isDeliveryOp } = require("@/infrastructure/delivery/interfaces");
    const { ORDERED_OPS, DM_UNORDERED } = require("@/infrastructure/sync/outboxOrder");
    for (const op of GRP_OPS as string[]) {
      expect(isDeliveryOp(op)).toBe(true);
      // MUTATION: a grp.* op with neither a family nor a reason.
      expect(ORDERED_OPS.has(op) !== op in DM_UNORDERED).toBe(true);
    }
  });
});

describe("a copy to someone no longer a member of the group", () => {
  const refusalsOf = async (id: string) =>
    (await jobsOf(id)).filter(j => j.own_copy === 0).map(j => [j.recipient_user_id, j.refusal]);

  it("a two-member group whose other member left: the copy is refused `not-a-member`, never sent, and the message is SENT", async () => {
    peers = [user(2)];
    // The member left: its row is marked as the head projection marks a departure.
    seatMembers("c1", peers);
    f.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = ?`)
      .run(user(2));
    const s = newScript();
    scheduler = build(s);
    const row = await queueSend(false);
    await scheduler.run(row);
    await until(async () => (await statusOf(row.outbox_id)) === "SYNCED");
    // MUTATION (the floor not asked at the step): the former member's copy is wrapped and sent.
    expect(s.calls.map(c => c.door)).toEqual(["own"]);
    // MUTATION (`copyDecidesRow` not applied in settleGroup): the message is refused, FAILED.
    expect(heard).toEqual(["sent"]);
    expect(await statusOf(row.outbox_id)).toBe("SYNCED");
  });

  it("refuses only the former member's copy; the others land, and the row is not failed for it", async () => {
    peers = [user(2), user(3)];
    seatMembers("c1", [user(3)]);
    const s = newScript({ beforeCall: async () => undefined });
    scheduler = build(s);
    const row = await queueSend(false);
    void scheduler.run(row);
    await until(async () => heard.length > 0);
    await until(async () => (await statusOf(row.outbox_id)) === "SYNCED");
    expect(s.calls.map(c => c.door).sort()).toEqual(["door-" + user(3), "own"].sort());
    expect(heard).toEqual(["sent"]);
  });

  it("a member removed and added again is a member: its copy goes", async () => {
    peers = [user(2)];
    seatMembers("c1", peers);
    f.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = ?`)
      .run(user(2));
    // Added again: the head projection's upsert clears `left_at`.
    f.raw
      .prepare(`UPDATE conversation_participants SET left_at = NULL WHERE user_id = ?`)
      .run(user(2));
    const s = newScript();
    scheduler = build(s);
    const row = await queueSend(false);
    await scheduler.run(row);
    await until(async () => s.calls.length >= 2);
    // The floor reads the membership as it stands at the step, never its history.
    expect(s.calls.map(c => c.door).sort()).toEqual(["door-" + user(2), "own"].sort());
    expect(await refusalsOf(row.outbox_id)).not.toContainEqual([user(2), "not-a-member"]);
  });

  it("a room's copy is judged on the PARENT group: an invitee of the group (no row in the room) is owed it", async () => {
    planConv = "r1";
    peers = [user(2)];
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by,
            created_at)
         VALUES ('room-1', 'r1', 'c1', 'Room', ?, 't')`,
      )
      .run(ME);
    // Invited to the group, not answered yet: a PENDING row, as the projection lays an invitee.
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES ('p-inv', 'c1', ?, 'PENDING', 't')`,
      )
      .run(user(2));
    const s = newScript();
    scheduler = build(s);
    const row = await queueSend(false);
    await scheduler.run(row);
    await until(async () => s.calls.length >= 2);
    // MUTATION (judged on the room's own rows): the invitee's room copy is refused.
    // MUTATION (ACCEPTED only): an invitee loses the content it is owed.
    expect(s.calls.map(c => c.door).sort()).toEqual(["door-" + user(2), "own"].sort());
  });

  it("this account's own devices are never refused, though the account holds no row of its own", async () => {
    peers = [user(2)];
    seatMembers("c1", peers);
    const s = newScript();
    scheduler = build(s);
    const row = await queueSend(false);
    await scheduler.run(row);
    await until(async () => s.calls.length >= 2);
    // MUTATION (the own-copy guards dropped, the statement's and the step's): the copy to this
    //   account's other phone is refused, there being no participant row for ME in this world.
    expect(s.calls.map(c => c.door)).toContain("own");
  });
});

describe("a row its planner refuses by name", () => {
  it("is refused with that name, through its planner, with no job and no deposit", async () => {
    const refusals: Array<string | undefined> = [];
    registerDeliveryOp("grp.edit", {
      plan: async () => {
        throw new DmRowRefusedError("grp.edit", "edit-position-unknown");
      },
      onPeerJobsSettled: async (
        _row: OutboxRow,
        outcome: PeerJobsOutcome,
        _tx: unknown,
        refusal?: string,
      ) => {
        heard.push(outcome);
        refusals.push(refusal);
      },
      recipients: async () => [],
    } as never);
    const s = newScript();
    scheduler = build(s);
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "grp.edit",
        idempotency_key: "edit-1",
        payload: { message_id: "m1", conversation_id: "c1" },
        conversation_id: "c1",
      }),
    );
    await outbox.claimForStart(outbox_id);
    await scheduler.run((await outbox.findById(outbox_id)) as OutboxRow);
    // MUTATION: left to the generic failure — the row is retried and parked, the planner never
    //   hears it, and the edit shows as pending for ever.
    expect(heard).toEqual(["refused"]);
    expect(refusals).toEqual(["edit-position-unknown"]);
    expect(await statusOf(outbox_id)).toBe("FAILED");
    expect(await jobsOf(outbox_id)).toEqual([]);
    expect(s.calls).toEqual([]);
  });
});
