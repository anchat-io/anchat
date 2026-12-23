/**
 * The DepositScheduler: a `dm.*` outbox row becomes one sealed
 * copy per recipient device, each in its own jitter slot, through a door.
 *
 * The REAL scheduler, job repository and outbox repository over SQLite (local
 * migration 0207); the seams it calls (planner, doors, targets, sealer, the
 * door socket) are scripted, as the spec pins them.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { claimRow } from "../helpers/outbox";
import {
  AWAITING_DOOR_PARK_MS,
  JITTER_MS,
  PAIRWISE_STEPS_IN_FLIGHT,
} from "@/config/deliveryTiming";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { DEPOSIT_KIND, DEPOSIT_TELL, type DepositTell } from "@/data/crypto/v2/deposit";
import {
  DepositJobRepository,
  refuseJobsToVanished,
  type DepositJobRow,
} from "@/data/repositories/DepositJobRepository";
import { makePeerVanished } from "@/core/use-cases/dm/peerVanished";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  DepositScheduler,
  DOOR_CLASS_OF_EVENT,
  drawJitterMs,
  type DepositSchedulerDeps,
} from "@/infrastructure/delivery/DepositScheduler";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { DmRowUnreadableError } from "@/core/use-cases/dm/sendDm";
import { DmRowPayloadMalformedError } from "@/infrastructure/delivery/contactDelivery";
import {
  GroupControlUnhandledError,
  SenderKeyRowMalformedError,
} from "@/infrastructure/delivery/senderKeyCarrier";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { logger } from "@/infrastructure/logger";
import * as rosterProofSource from "@/infrastructure/delivery/rosterProofSource";
import {
  DmRowUnsettleableError,
  registerDeliveryOp,
  registerDmOp,
  resetDeliveryRegistry,
  type DeliveryDevice,
  type HeldDoor,
  type PeerJobsOutcome,
  type PreparedRosterProof,
} from "@/infrastructure/delivery/interfaces";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { refusalOfCopies } from "@/shared/sendFailure";
import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";
import { StackClosedError } from "@/infrastructure/infraLifetime";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 3_000) {
  for (let i = 0; i < ms / 10 && !(await check()); i++) await sleep(10);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
let heard: Array<{ op: string; outcome: PeerJobsOutcome }>;
let expiredCopies: Array<{ op: string; userId: string }>;
/** The refusal each "refused" was told with (dm.send). */
let refusals: Array<string | undefined>;
let deposits: Array<{
  door: string;
  deposit_id: string;
  mailbox_id: string;
  urgent: unknown;
  wake: unknown;
}>;
let scheduler: DepositScheduler | null;

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

interface Script {
  /** The accounts the group log was asked to reach for a waiting copy (`peerCopyAwaitsDoor`). */
  awaited?: string[];
  /** The intro token purse; the default refuses to be asked (contact doors pay none). */
  introTokens?: DepositSchedulerDeps["introTokens"];
  peerDoors: HeldDoor[];
  ownDoor: HeldDoor | null;
  peerDevices: DeliveryDevice[];
  ownDevices: DeliveryDevice[];
  /** What the socket answers each deposit; default: landed. */
  answer?: (doorId: string, payload: Record<string, unknown>) => unknown;
  uniform?: () => number;
  sealed?: string[];
  closed?: string[];
  /** Doors whose `door.keys` read is answered DOOR_CLOSED at the plan. */
  keysClosed?: string[];
  /** Every keys read times out (a door socket cut, the app going to the background). */
  keysTimeout?: boolean;
  /** Doors whose `door.keys` read is answered DOOR_CLOSED at the seal only. */
  keysClosedAtSeal?: string[];
  /** How each copy was sealed (`SealHow`), by the device it was sealed for. */
  how?: Array<{
    deviceId: string;
    tell: DepositTell;
    firstContact: boolean;
    rosterProof?: PreparedRosterProof;
    proofRequired?: true;
    newSession?: true;
  }>;
  /** The doors whose hand-over was recorded as sealed with its proof (`markHandedSealed`). */
  proofed?: string[];
  /** Every seal recorded on a hand-over's door, with how (`markHandedSealed`). */
  sealedHow?: Array<[string, string]>;
  /** Handed doors no longer a current-gen door on the record (`handedDoorStands`). */
  revokedHanded?: string[];
  /** The doors of ours the peer named as held (`statedDoorsFor`). */
  stated?: Array<{ doorId: string; expiresMin: number }>;
  /** Devices this device holds an UNANSWERED session with (`holdsUnansweredSession`). */
  unanswered?: string[];
  /** The order of the seal's reads, by name: what was asked before the prekey claim. */
  reads?: string[];
  /** Devices this device holds an active session with (no one-time prekey wanted). */
  sessionWith?: string[];
  /** What each seal-time `door.keys` read asked to claim, by device. */
  claims?: Array<{ deviceId: string; claim: boolean | undefined }>;
  /** Every device-list read, with whether it asked to bypass what is held. */
  devicesReads?: Array<{ userId: string; fresh: boolean }>;
  /** Run inside each device-list read, before it is answered. */
  duringDevicesRead?: (userId: string) => Promise<void>;
  /** Run before each deposit is answered (a look at the planned jobs while none has settled). */
  beforeCall?: (payload?: Record<string, unknown>) => Promise<void>;
  /**
   * The doors a first contact's event is answered with (`openDoorFor(…, { firstContact })`):
   * while a request of ours is unanswered, the door we asked through.
   */
  askingDoors?: HeldDoor[];
  /** The durable contact record says a hand-over can bring a door (`awaitsHandover`). */
  awaitsHandover?: boolean;
  /** Our scanned request's code door is gone (`requestDoorGone`). */
  requestDoorGone?: boolean;
  /** The roster proof the sealer prepares for a handshake to a contact. */
  rosterProof?: PreparedRosterProof;
  /** Every proof asked for, by account. */
  proofsAsked?: string[];
  /** The peer's doors as the n-th door read (from 1) finds them, over `peerDoors`. */
  peerDoorsAt?: (read: number) => HeldDoor[];
  /** Doors whose `door.keys` device-list read is answered ACCOUNT_VANISHED. */
  keysVanished?: string[];
  /** Thrown by the seal-time `door.keys` read (`targetOf`): what it met inside. */
  targetThrows?: () => Error;
  /** The devices the verified own roster lists (absent: none held). */
  ownRoster?: string[];
  /** How many times the own door was asked for. */
  ownDoorReads?: number;
  /** How many times the own doors were asked to be replenished. */
  replenished?: number;
  /** This account's own device-list read throws this. */
  ownKeysThrow?: () => Error;
  /** Run inside each seal-time `door.keys` read, before it is answered. */
  duringTargetRead?: () => Promise<void>;
  /** C1's judge of a door's ACCOUNT_VANISHED (default: always verified). */
  vanished?: DepositSchedulerDeps["vanished"];
  /** What each door request asked the pool and the targets for (`DoorAsk`): by step. */
  asks?: Array<{ step: "plan" | "seal" | "deposit"; cls: string; turn: boolean }>;
  /** A deposit waits on this before it is answered, its turn given back meanwhile when it holds one. */
  poolWait?: Promise<void>;
  /** The doors held as the person's (`pool.raise`), and released. */
  raised?: string[];
  released?: string[];
  /** Each seal's device and the event body it sealed, in the order sealed. */
  sealedBodies?: Array<{ deviceId: string; body: number }>;
  /** Whether the account's connection is up (absent: up). */
  connected?: () => boolean;
  /** Thrown by the own seal's open (the vault closed), when it answers one. */
  openThrows?: () => Error | null;
}

function build(s: Script): DepositScheduler {
  s.sealed ??= [];
  s.closed ??= [];
  s.how ??= [];
  s.claims ??= [];
  let doorReads = 0;
  const built = new DepositScheduler({
    db: f.db,
    outbox,
    jobs,
    doors: {
      openDoorFor: async (_peer, opts) => {
        doorReads += 1;
        const peerDoors = s.peerDoorsAt ? s.peerDoorsAt(doorReads) : s.peerDoors;
        return (
          ((opts?.firstContact && s.askingDoors) || peerDoors).find(
            d => !s.closed!.includes(d.doorId),
          ) ?? null
        );
      },
      ownDoor: async () => {
        s.ownDoorReads = (s.ownDoorReads ?? 0) + 1;
        return s.ownDoor && !s.closed!.includes(s.ownDoor.doorId) ? s.ownDoor : null;
      },
      markClosed: async (_peer, doorId) => {
        s.closed!.push(doorId);
      },
      awaitsHandover: async () => s.awaitsHandover ?? false,
      requestDoorGone: async () => s.requestDoorGone ?? false,
      handedDoorStands: async (_peer, doorId) => {
        s.reads?.push("stands");
        return !(s.revokedHanded ?? []).includes(doorId);
      },
      markHandedSealed: async (_peer, doorId, how) => {
        (s.sealedHow ??= []).push([doorId, how]);
        if (how === "proofed") (s.proofed ??= []).push(doorId);
      },
      statedDoorsFor: async () => {
        s.reads?.push("stated");
        return s.stated ?? [];
      },
      ownRosterDevices: async () => (s.ownRoster ? new Set(s.ownRoster) : null),
      replenishOwnDoors: async () => {
        s.replenished = (s.replenished ?? 0) + 1;
      },
    },
    targets: {
      devicesOf: async (userId, d, opts) => {
        s.devicesReads?.push({ userId, fresh: opts?.fresh === true });
        s.asks?.push({ step: "plan", cls: opts.cls, turn: opts.turn !== undefined });
        if (s.keysTimeout) throw new DoorSocketError("timeout", "door.keys had no answer");
        if (d && s.keysClosed?.includes(d.doorId)) {
          throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
        }
        if (d && s.keysVanished?.includes(d.doorId)) {
          throw new RpcError({
            code: "ACCOUNT_VANISHED",
            message: "vanished",
            retryable: false,
            details: { proof: "p" },
          });
        }
        await s.duringDevicesRead?.(userId);
        if (userId !== BOB && s.ownKeysThrow) throw s.ownKeysThrow();
        return userId === BOB ? s.peerDevices : s.ownDevices;
      },
      targetOf: async (userId, deviceId, d, opts) => {
        s.reads?.push("target");
        s.asks?.push({ step: "seal", cls: opts.cls, turn: opts.turn !== undefined });
        s.claims!.push({ deviceId, claim: opts?.claim });
        await s.duringTargetRead?.();
        if (s.targetThrows) throw s.targetThrows();
        if (d && s.keysClosedAtSeal?.includes(d.doorId)) {
          throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
        }
        const listed = (userId === BOB ? s.peerDevices : s.ownDevices).find(
          d => d.deviceId === deviceId,
        );
        if (!listed || "notPublished" in listed) return { deviceId, notPublished: "gone" };
        return {
          userId,
          deviceId,
          credentialSuite: 1,
          deliveryX25519Pub: new Uint8Array(32),
          deliveryMlkemPub: new Uint8Array(1184),
          deliveryKeysHash: new Uint8Array(32),
          mailboxId: listed.mailboxId,
          prekeyBundle: {} as never,
        };
      },
    },
    sealer: {
      sealDepositFor: async (_tx, body, target, _self, how) => {
        s.sealed!.push(target.deviceId);
        s.sealedBodies?.push({ deviceId: target.deviceId, body: body[0] });
        s.how!.push({
          deviceId: target.deviceId,
          tell: how.tell,
          firstContact: how.firstContact !== undefined,
          ...(how.rosterProof ? { rosterProof: how.rosterProof } : {}),
          ...(how.proofRequired ? { proofRequired: how.proofRequired } : {}),
          ...(how.newSession ? { newSession: how.newSession } : {}),
        });
        return {
          blob: new Uint8Array([1, 2, 3]),
          // A first contact seals as a handshake (`0x05`), anything else as a ratchet.
          kind:
            how.firstContact !== undefined ? DEPOSIT_KIND.INTRO_HANDSHAKE : DEPOSIT_KIND.RATCHET,
          sessionId: "s-1",
          raiseAnchor: async () => undefined,
        };
      },
      needsOneTimePrekey: async (_userId, deviceId, firstContact) =>
        firstContact || !(s.sessionWith ?? []).includes(deviceId),
      holdsUnansweredSession: async (_userId, deviceId) => (s.unanswered ?? []).includes(deviceId),
      refusalOf: () => null,
      rosterProofFor: async userId => {
        s.reads?.push("proof");
        (s.proofsAsked ??= []).push(userId);
        return s.rosterProof ?? null;
      },
    },
    selfSealContext: async () => {
      s.reads?.push("self");
      return {
        deviceSigningKey: new Uint8Array(64),
        ownRosterVersion: 1,
        serverNowMs: Date.now(),
      };
    },
    vanished: s.vanished ?? { vanished: async () => "vanished" as const },
    // The doors here are contact doors: no first contact pays a token.
    introTokens: s.introTokens ?? {
      take: async () => {
        throw new Error("no intro token is drawn for a contact's door");
      },
      landed: () => undefined,
      refused: () => undefined,
    },
    addressed: { record: async () => undefined },
    pool: {
      raise: d => {
        s.raised?.push(d.doorId);
        return () => void s.released?.push(d.doorId);
      },
      call: async (d, op, payload, ask) => {
        expect(op).toBe("mailbox.deposit");
        s.asks?.push({ step: "deposit", cls: ask.cls, turn: ask.turn !== undefined });
        if (s.poolWait) await (ask.turn ? ask.turn.aside(s.poolWait) : s.poolWait);
        await s.beforeCall?.(payload);
        const answer = s.answer?.(d.doorId, payload);
        if (answer instanceof Error) throw answer;
        deposits.push({
          door: d.doorId,
          deposit_id: String(payload.deposit_id),
          mailbox_id: String(payload.mailbox_id),
          urgent: payload.urgent,
          wake: payload.wake,
        });
        return { deduped: false };
      },
    },
    ownSeal: {
      seal: async bytes => Buffer.from(bytes).toString("base64"),
      open: async sealed => {
        const thrown = s.openThrows?.();
        if (thrown) throw thrown;
        return new Uint8Array(Buffer.from(sealed, "base64"));
      },
    },
    selfUserId: ME,
    selfDeviceId: async () => "me-this",
    maxAttempts: 3,
    backoffMs: [5, 10, 20],
    kick: () => {},
    peerCopyAwaitsDoor: userId => void (s.awaited ??= []).push(userId),
    uniform: s.uniform ?? (() => 0),
    ...(s.connected ? { connected: s.connected } : {}),
  });
  // The stack's start: the own copies apart from their rows are stepped from now on. A restart
  // that failed is the caller's to say (the composition root's job); the runner runs anyway.
  built.startOwnCopies().catch(() => undefined);
  return built;
}

/** Every own copy of `outboxId` answered: none open (or its jobs gone with the row). */
async function ownCopiesAnswered(outboxId: string): Promise<void> {
  await until(async () =>
    (await jobs.ofOutbox(outboxId, "fresh")).every(
      j =>
        j.own_copy === 0 ||
        j.state === "DEPOSITED" ||
        j.state === "REFUSED" ||
        j.state === "AWAITING_DOOR",
    ),
  );
}

const mailbox = (n: number) => n.toString(16).padStart(32, "0");

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  jobs = new DepositJobRepository(f.db as never);
  heard = [];
  expiredCopies = [];
  refusals = [];
  deposits = [];
  scheduler = null;
  registerDmOp("dm.send", {
    plan: async () => ({
      event: {
        type: "message.new",
        eventId: "m1:v1",
        conversationId: "c1",
        body: new Uint8Array([9]),
      },
      peers: [BOB],
      ownCopy: true,
      position: 1,
    }),
    onPeerJobsSettled: async (row, outcome, _tx, refusal) => {
      heard.push({ op: row.op, outcome });
      if (outcome === "refused") refusals.push(refusal);
    },
  });
});
afterEach(async () => {
  await scheduler?.stop();
  resetDeliveryRegistry();
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

async function queueSend(messageId = "m1"): Promise<OutboxRow> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "dm.send",
      idempotency_key: messageId,
      payload: { message_id: messageId, conversation_id: "c1" },
      conversation_id: "c1",
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

const rowStatus = async (id: string) => (await outbox.findById(id))?.status;
const jobsOf = (id: string): Promise<DepositJobRow[]> => jobs.ofOutbox(id, "fresh");

const bobDevices: DeliveryDevice[] = [
  { deviceId: "bob-1", mailboxId: mailbox(1) },
  { deviceId: "bob-2", mailboxId: mailbox(2) },
];
const myDevices: DeliveryDevice[] = [
  { deviceId: "me-this", mailboxId: mailbox(9) },
  { deviceId: "me-2", mailboxId: mailbox(3) },
];

describe("jitter", () => {
  it("draws within the configured range", () => {
    expect(drawJitterMs(JITTER_MS.dmPeer, () => 0)).toBe(0);
    expect(drawJitterMs(JITTER_MS.dmPeer, () => 0.999_999_9)).toBe(JITTER_MS.dmPeer[1]);
    expect(drawJitterMs(JITTER_MS.ownDevices, () => 0.999_999_9)).toBe(JITTER_MS.ownDevices[1]);
  });

  it("one draw per recipient account: its devices share it, and nobody waits", async () => {
    const draws: number[] = [];
    const values = [0.5, 0.25];
    let planned: DepositJobRow[] | null = null;
    const sent: { row: OutboxRow | null } = { row: null };
    // The plan's instant lies between `before` and the first deposit, whatever the load: a fixed
    // 50 ms bound past `before` was outlasted by the planning's own transactions on a loaded run.
    const firstCall: { at: number | null } = { at: null };
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      uniform: () => {
        const v = values[draws.length];
        draws.push(v);
        return v;
      },
      // Nothing waits any more, so the jobs are read as planned, before the first deposit is
      // answered and settles its job.
      beforeCall: async () => {
        firstCall.at ??= Date.now();
        planned ??= await jobsOf(sent.row!.outbox_id);
      },
    });
    const row = await queueSend();
    sent.row = row;
    const before = Date.now();
    await scheduler.run(row);
    if (!planned) throw new Error("no deposit was made");
    const jobsPlanned: DepositJobRow[] = planned;
    // MUTATION: a draw per device — four draws, and bob's two copies in two slots.
    expect(draws).toHaveLength(2);
    const bob = jobsPlanned.filter(j => j.recipient_user_id === BOB);
    const own = jobsPlanned.filter(j => j.own_copy === 1);
    expect(bob).toHaveLength(2);
    // This device gets no copy of its own act: one own placeholder, or the sibling it became.
    expect(own).toHaveLength(1);
    expect(["", "me-2"]).toContain(own[0].recipient_device);
    expect(new Set(bob.map(j => j.not_before_ms)).size).toBe(1);
    const bobSlot = bob[0].not_before_ms - before;
    const ownSlot = own[0].not_before_ms - before;
    const callSlot = firstCall.at! - before;
    // No delay a person waits on: every range is [0, 0], so a draw
    // of 0.5 or 0.25 places every copy at the plan's own instant.
    // MUTATION: a range widened again (`dmPeer: [0, 1_000]`) — bob's copy waits half a second.
    expect(JITTER_MS).toEqual({ dmPeer: [0, 0], ownDevices: [0, 0], groupMember: [0, 0] });
    // Each copy is due no later than the first deposit is made: nobody waits on a draw.
    expect(bobSlot).toBeGreaterThanOrEqual(0);
    expect(bobSlot).toBeLessThanOrEqual(callSlot);
    expect(ownSlot).toBeGreaterThanOrEqual(0);
    expect(ownSlot).toBeLessThanOrEqual(callSlot);
  });
});

describe("what the jobs make of the row", () => {
  it("sent and SYNCED once every PEER copy landed; the own copy lands beside it, and the jobs go with the last", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    await until(async () => (await jobsOf(row.outbox_id)).length === 0);
    expect(deposits.map(d => d.mailbox_id).sort()).toEqual([mailbox(1), mailbox(2), mailbox(3)]);
    // The jobs go with the last copy of the settled row.
    expect(await jobsOf(row.outbox_id)).toEqual([]);
  });

  it("plans the recipient's copies without reading this account's own list: one own placeholder", async () => {
    const asked: string[] = [];
    let ownRead: () => void = () => undefined;
    const ownHeld = new Promise<void>(r => (ownRead = r));
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      // The own list never answers until released.
      duringDevicesRead: async userId => {
        asked.push(userId);
        if (userId === ME) await ownHeld;
      },
    });
    const row = await queueSend();
    const run = scheduler.run(row);
    // The plan committed the recipient's jobs and one own placeholder while the own list
    // was never answered.
    // MUTATION: the own list read in the plan — no job is written until it answers.
    await until(async () => (await jobsOf(row.outbox_id)).length >= 3);
    const planned = await jobsOf(row.outbox_id);
    expect(planned.map(j => [j.recipient_user_id, j.recipient_device, j.own_copy]).sort()).toEqual(
      [
        [BOB, "bob-1", 0],
        [BOB, "bob-2", 0],
        [ME, "", 1],
      ].sort(),
    );
    // The plan asked the recipient's list alone; the own list is asked at its placeholder.
    expect(asked[0]).toBe(BOB);
    ownRead();
    await run;
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    await until(() => deposits.length === 3);
    expect(deposits.map(d => d.mailbox_id).sort()).toEqual([mailbox(1), mailbox(2), mailbox(3)]);
  });

  it("what the planner keeps on the row survives the plan, and its settle reads it back", async () => {
    // The real DM planners keep the position they drew on the row in the plan's
    // transaction (positionOfRow) and their settle reads it fresh. The plan
    // itself writes `planned` onto the same payload afterwards.
    resetDeliveryRegistry();
    let settledWith: unknown = "not settled";
    registerDmOp("dm.send", {
      plan: async (row, tx) => {
        const p = JSON.parse(row.payload) as Record<string, unknown>;
        await outbox.updatePayload(row.outbox_id, { ...p, set_at: 42 }, tx);
        return {
          event: {
            type: "reaction.set",
            eventId: "r1",
            conversationId: "c1",
            body: new Uint8Array([9]),
          },
          peers: [BOB],
          ownCopy: true,
        };
      },
      onPeerJobsSettled: async (row, _outcome, tx) => {
        const fresh = await tx.get<{ payload: string }>(
          `SELECT payload FROM outbox WHERE outbox_id = ?`,
          [row.outbox_id],
        );
        settledWith = (JSON.parse(fresh!.payload) as Record<string, unknown>).set_at;
      },
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: the plan's payload built from the row read before the plan —
    // `set_at` is gone and every edit, delete, reaction and pin fails its settle.
    expect(settledWith).toBe(42);
  });

  it("a settle that throws spends an attempt each run and, out of them, PARKS the row", async () => {
    resetDeliveryRegistry();
    let settles = 0;
    registerDmOp("dm.send", {
      plan: async () => ({
        event: {
          type: "reaction.set",
          eventId: "r1",
          conversationId: "c1",
          body: new Uint8Array([9]),
        },
        peers: [BOB],
        ownCopy: true,
      }),
      onPeerJobsSettled: async () => {
        settles++;
        throw new Error("a settle that fails for a reason it does not name");
      },
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    let row = await queueSend();
    const attemptsSeen: number[] = [];
    for (let run = 0; run < 3; run++) {
      await scheduler.run(row);
      const after = (await outbox.findById(row.outbox_id)) as OutboxRow;
      attemptsSeen.push(after.attempts);
      if (after.status !== "PENDING") break;
      await outbox.claimForStart(row.outbox_id);
      row = (await outbox.findById(row.outbox_id)) as OutboxRow;
    }
    // MUTATION: the old deferral — attempts stay 0 and the row is PENDING for
    // ever, its settle thrown every few seconds.
    expect(attemptsSeen).toEqual([1, 2, 2]);
    const parked = (await outbox.findById(row.outbox_id)) as OutboxRow & { terminal: number };
    expect(parked.status).toBe("FAILED");
    expect(parked.terminal).toBe(0);
    expect(settles).toBe(3);
  });

  it("a row no run can settle is FAILED for good (terminal 1), never parked and revived", async () => {
    resetDeliveryRegistry();
    let settles = 0;
    registerDmOp("dm.send", {
      plan: async () => ({
        event: {
          type: "reaction.set",
          eventId: "r1",
          conversationId: "c1",
          body: new Uint8Array([9]),
        },
        peers: [BOB],
        ownCopy: true,
      }),
      onPeerJobsSettled: async row => {
        settles++;
        throw new DmRowUnreadableError(row.op, "settled without its set_at");
      },
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    const failed = (await outbox.findById(row.outbox_id)) as OutboxRow & { terminal: number };
    // MUTATION: left to the generic branch — an attempt spent, then PARKED (terminal 0) and
    // sent again at every boot, for ever.
    expect(failed.status).toBe("FAILED");
    expect(failed.terminal).toBe(1);
    expect(failed.attempts).toBe(0);
    expect(failed.failed_reason).toBe("unsettleable: settled without its set_at");
    expect(await jobsOf(row.outbox_id)).toEqual([]);
    expect(settles).toBe(1);
    // The other faults of the kind are the same class.
    expect(new DmRowPayloadMalformedError("dm.request", "type")).toBeInstanceOf(
      DmRowUnsettleableError,
    );
    expect(new SenderKeyRowMalformedError("x")).toBeInstanceOf(DmRowUnsettleableError);
    expect(new GroupControlUnhandledError("x")).toBeInstanceOf(DmRowUnsettleableError);
  });

  it("a copy claims a one-time prekey only when its seal starts a session", async () => {
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      // A session with bob-1 and with my other device; none with bob-2.
      sessionWith: ["bob-1", "me-2"],
    };
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    await until(() => s.claims!.length === 3);
    const byDevice = Object.fromEntries(s.claims!.map(c => [c.deviceId, c.claim]));
    // MUTATION: every copy claims — twenty acts an hour spend the door's claim
    // budget and the chat's deposits stop (RATE_LIMITED door_key_claim_budget).
    expect(byDevice).toEqual({ "bob-1": false, "bob-2": true, "me-2": false });
  });

  it("a failure that says nothing about the row (no connection) spends no attempt", async () => {
    resetDeliveryRegistry();
    registerDmOp("dm.send", {
      plan: async () => {
        throw new RpcError({ code: "SERVICE_UNAVAILABLE", message: "down", retryable: true });
      },
      onPeerJobsSettled: async () => {},
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    const after = (await outbox.findById(row.outbox_id)) as OutboxRow;
    // MUTATION: every failure counted — a few minutes offline parks the row.
    expect(after.status).toBe("PENDING");
    expect(after.attempts).toBe(0);
  });

  it("own doors after a recovery: a single device plans no own copy and reads no own door", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      ownRoster: ["me-this"],
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION (decided from the held list): own copies planned to the removed devices.
    expect((await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1)).toEqual([]);
    expect(script.ownDoorReads ?? 0).toBe(0);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("an own door answered DOOR_CLOSED (4403) is marked closed, replenished, and the own copy waits on its door — the peers' copies go", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      keysClosed: ["own"],
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.state === "AWAITING_DOOR"),
    );
    // MUTATION (`own ||` rethrow): the row fails and nobody gets the message.
    expect(script.closed).toEqual(["own"]);
    expect(script.replenished).toBe(1);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    const own = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    expect(own.map(j => [j.recipient_device, j.state])).toEqual([["", "AWAITING_DOOR"]]);
  });

  it("an own door that shuts at the SEAL (4403) is marked closed and replenished; the own copy waits, never refused", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      keysClosedAtSeal: ["own"],
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.state === "AWAITING_DOOR"),
    );
    const own = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    // MUTATION (`job.own_copy === 0` on the seal's DOOR_CLOSED): refused, the door never marked.
    expect(own.map(j => j.state)).toEqual(["AWAITING_DOOR"]);
    expect(script.closed).toEqual(["own"]);
    expect(script.replenished).toBe(1);
  });

  it("a sender key re-handed to an own sibling the own list does not name: a placeholder, refused by name through the own door — never settled sent with no copy", async () => {
    registerDeliveryOp("grp.control", {
      plan: async () => ({
        event: {
          type: "group.sender-key",
          eventId: "e-key-own",
          conversationId: "c1",
          body: new Uint8Array([2]),
        },
        peers: [ME],
        ownCopy: false,
        toDevice: { userId: ME, deviceId: "me-new" },
      }),
      onPeerJobsSettled: async (r: OutboxRow, outcome: PeerJobsOutcome) => {
        heard.push({ op: r.op, outcome });
      },
    } as never);
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "grp.control",
        idempotency_key: "key-own",
        payload: { conversation_id: "c1", peer_user_id: ME },
        conversation_id: "c1",
      }),
    );
    await outbox.claimForStart(outbox_id);
    await scheduler.run((await outbox.findById(outbox_id)) as OutboxRow);
    // MUTATION (an own account explained for a one-device row): no job, settled "sent", the
    //   hand-over paid for a key the sibling never received.
    // Its placeholder expands through the own door to a list that still lacks the sibling:
    // refused by name, so the carrier owes the hand-over again.
    expect(heard).toEqual([{ op: "grp.control", outcome: "refused" }]);
  });

  it("an own list that cannot be read never holds the peers' copies: named, the own copy waits", async () => {
    const info = jest.spyOn(logger, "info");
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      ownKeysThrow: () => new DoorSocketError("unopened", "the socket failed"),
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    await until(() => info.mock.calls.some(c => c[0] === "delivery.own_list_unread"));
    // MUTATION (rethrown): one unreadable own door holds every message to every contact.
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    // Said in a development build (the runner's course), with the socket's failure.
    expect(info).toHaveBeenCalledWith(
      "delivery.own_list_unread",
      expect.objectContaining({ failure: "unopened" }),
    );
    const own = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    expect(own.map(j => j.recipient_device)).toEqual([""]);
    // Waiting for the connection is no attempt of the copy's.
    expect(own[0].attempts).toBe(0);
    info.mockRestore();
  });

  it("own copies do not gate the act: an own copy with no door leaves the row SYNCED, the copy and its event kept", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: null,
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: own copies counted in the deciding set — "sent" never heard.
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    // MUTATION: SYNCED only once the own copies are answered — the row waits for an own door.
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.state === "AWAITING_DOOR"),
    );
    const own = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    expect(own.map(j => j.state)).toEqual(["AWAITING_DOOR"]);
    // The planned event is kept on the settled row while its own copy waits.
    const payload = JSON.parse((await outbox.findById(row.outbox_id))!.payload);
    expect(typeof payload.planned.body_sealed).toBe("string");
  });

  it("every peer copy refused: the row is refused for good and the planner told", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      answer: d =>
        d === "d1"
          ? new RpcError({ code: "DEPOSIT_ID_TAKEN", message: "taken", retryable: false })
          : undefined,
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
    const settled = await outbox.findById(row.outbox_id);
    expect(settled?.status).toBe("FAILED");
    expect(settled?.terminal).toBe(1);
  });

  it("every peer copy refused: what the message's upload job claimed is released with the refusal", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      answer: d =>
        d === "d1"
          ? new RpcError({ code: "DEPOSIT_ID_TAKEN", message: "taken", retryable: false })
          : undefined,
    });
    // The upload job settled with its two claims logged; the send is its child.
    const upload = (
      await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "attachment.upload",
          idempotency_key: "m1",
          conversation_id: "c1",
          payload: {
            message_id: "m1",
            conversation_id: "c1",
            files: [],
            claims_sent: [
              { claim_id: "att-1", file_id: "file-1" },
              { claim_id: "thumb-1", file_id: "file-2" },
            ],
          },
        }),
      )
    ).outbox_id;
    await outbox.markSynced(upload);
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.send",
        idempotency_key: "m1",
        payload: { message_id: "m1", conversation_id: "c1" },
        conversation_id: "c1",
        parent_outbox_id: upload,
      }),
    );
    const row = await claimRow(outbox, outbox_id);
    await scheduler.run(row);
    expect((await outbox.findById(outbox_id))?.terminal).toBe(1);
    const released = f.raw
      .prepare(`SELECT payload, parent_outbox_id FROM outbox WHERE op = 'attachment.release'`)
      .all() as Array<{ payload: string; parent_outbox_id: string | null }>;
    // MUTATION: `releaseFilesOfRefusedSend` not called — a photo refused by every peer keeps its
    // files claimed for the tier's retention, with no message naming them.
    expect(released.map(r => [JSON.parse(r.payload), r.parent_outbox_id])).toEqual([
      [{ attachment_ids: ["att-1", "thumb-1"] }, null],
    ]);
    expect(JSON.parse((await outbox.findById(upload))!.payload).claims_sent).toEqual([]);
  });

  it("a recipient whose every device is full: each copy retried on the backoff, then the row refused BY NAME", async () => {
    const tried: string[] = [];
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      answer: (d, payload) => {
        if (d !== "d1") return undefined;
        tried.push(String(payload.deposit_id));
        return new RpcError({
          code: "MAILBOX_FULL" as never,
          message: "the device's mailbox holds all it may",
          retryable: false,
        });
      },
    });
    const warn = jest.spyOn(logger, "warn");
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: refused at once — a mailbox that drains a minute later never gets the message.
    expect(tried).toHaveLength(2 * 3);
    expect(warn).toHaveBeenCalledWith("delivery.mailbox_full", expect.anything());
    expect(warn).toHaveBeenCalledWith(
      "delivery.mailbox_full_refused",
      expect.objectContaining({ own_copy: false, attempts: 3 }),
    );
    warn.mockRestore();
    // MUTATION: the refusal not handed to the planner — the person reads "not delivered" with no
    //   reason, for a recipient that is only away.
    expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
    expect(refusals).toEqual(["mailbox-full"]);
    expect((await outbox.findById(row.outbox_id))?.failed_reason).toBe("mailbox-full");
  });

  it("the refusal of a row is read from ALL its copies, never the first job's", () => {
    // MUTATION: `deciding[0].refusal` — copies refused for different reasons show MSG-023 or the
    //   generic text by job order.
    expect(refusalOfCopies(["mailbox-full", "mailbox-full"])).toBe("mailbox-full");
    expect(refusalOfCopies(["mailbox-full", "rejected:DEPOSIT_ID_TAKEN"])).toBe(
      "rejected:DEPOSIT_ID_TAKEN",
    );
    expect(refusalOfCopies(["rejected:DEPOSIT_ID_TAKEN", "mailbox-full"])).toBe(
      "rejected:DEPOSIT_ID_TAKEN",
    );
    expect(refusalOfCopies(["mailbox-full", null])).toBe("refused");
    expect(refusalOfCopies([])).toBe("refused");
  });

  it("a copy refused `not-a-member` never names why the row failed", () => {
    // MUTATION (`not-a-member` read): a member who left names the failure of the others' copies,
    //   and every copy full but one to a former member stops reading as "mailbox full".
    expect(refusalOfCopies(["not-a-member", "rejected:DEPOSIT_ID_TAKEN"])).toBe(
      "rejected:DEPOSIT_ID_TAKEN",
    );
    expect(refusalOfCopies(["not-a-member", "mailbox-full"])).toBe("mailbox-full");
  });

  it("one full device of several: the message is SENT, the full copy retried and its loss said by name", async () => {
    const full = mailbox(2);
    const tried: string[] = [];
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      answer: (_d, payload) => {
        if (payload.mailbox_id !== full) return undefined;
        tried.push(String(payload.deposit_id));
        return new RpcError({
          code: "MAILBOX_FULL" as never,
          message: "the device's mailbox holds all it may",
          retryable: false,
        });
      },
    });
    const warn = jest.spyOn(logger, "warn");
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: refused at once and never said — "nothing was sent" and "refused while full" are
    //   the same on the device that comes back.
    expect(tried).toHaveLength(3);
    expect(warn).toHaveBeenCalledWith(
      "delivery.mailbox_full_refused",
      expect.objectContaining({ own_copy: false }),
    );
    warn.mockRestore();
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(refusals).toEqual([]);
  });

  it("a peer with no device to reach refuses the act at its plan, by name", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [{ deviceId: "bob-1", notPublished: "no_mailbox" }],
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
    expect((await outbox.findById(row.outbox_id))?.failed_reason).toBe("no-device");
  });

  it("with no door open and no device list held, the refusal says no door, not no device", async () => {
    // The door-keys cache is empty after a restart: the list read with no door is nothing.
    scheduler = build({
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: [],
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
    // MUTATION (one name for both): "no-device" — a door that closed between a sender's question
    //   and the plan reads as a verdict about the device, and the profile pass settles it.
    expect((await outbox.findById(row.outbox_id))?.failed_reason).toBe("no-door");
  });

  it("a copy out of attempts parks the row", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      answer: () => new DoorSocketError("closed", "gone"),
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([{ op: "dm.send", outcome: "parked" }]);
    const parked = await outbox.findById(row.outbox_id);
    expect(parked?.status).toBe("FAILED");
    expect(parked?.terminal).toBe(0);
  });
});

describe("a row that waits on the connection", () => {
  it("a door socket that timed out: a named warning, no error, and the row goes again without spending an attempt", async () => {
    const warn = jest.spyOn(logger, "warn");
    const error = jest.spyOn(logger, "error");
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      keysTimeout: true,
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: logged as `delivery.row_failed` — a red error in development for a row that
    // lands at its next attempt.
    expect(error.mock.calls.map(c => c[0])).not.toContain("delivery.row_failed");
    expect(warn.mock.calls.map(c => c[0])).toContain("delivery.row_waits");
    const after = await outbox.findById(row.outbox_id);
    expect(after?.status).toBe("PENDING");
    expect(after?.attempts).toBe(row.attempts);
    warn.mockRestore();
    error.mockRestore();
  });
});

describe("an event for ONE device (toDevice)", () => {
  it("is deposited to that device alone: no other of the peer's, no own copy", async () => {
    registerDmOp("dm.control", {
      plan: async () => ({
        event: { type: "session.confirm", eventId: "e1", body: new Uint8Array([1]) },
        peers: [BOB],
        ownCopy: true,
        toDevice: { userId: BOB, deviceId: "bob-2" },
      }),
      onPeerJobsSettled: async (row, outcome) => {
        heard.push({ op: row.op, outcome });
      },
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    });
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.control",
        idempotency_key: "c1",
        payload: { type: "session.confirm", peer_user_id: BOB },
      }),
    );
    await outbox.claimForStart(outbox_id);
    await scheduler.run((await outbox.findById(outbox_id)) as OutboxRow);
    // MUTATION: toDevice ignored — every device of bob, and this account's
    // others, get a confirmation of one session.
    expect(deposits.map(d => d.mailbox_id)).toEqual([mailbox(2)]);
    expect(heard).toEqual([{ op: "dm.control", outcome: "sent" }]);
  });
});

describe("what each copy tells, and its urgent bit", () => {
  const urgentByMailbox = () => Object.fromEntries(deposits.map(d => [d.mailbox_id, d.urgent]));

  const byDevice = (s: Script) =>
    Object.fromEntries(
      [...s.how!]
        .sort((a, b) => a.deviceId.localeCompare(b.deviceId))
        .map(h => [h.deviceId, h.tell]),
    );

  it("a message tells MESSAGE to the contact's devices and NOTHING to this account's own", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    await scheduler.run(await queueSend());
    await until(() => deposits.length === 3);
    // MUTATION: a fixed tell in `sealJob` (MESSAGE: this account's other phone
    // rings for what its own person wrote; NOTHING: no message rings anywhere),
    // or `toOwnDevice` read from anything but the job's recipient account.
    expect(byDevice(script)).toEqual({
      "bob-1": DEPOSIT_TELL.MESSAGE,
      "bob-2": DEPOSIT_TELL.MESSAGE,
      "me-2": DEPOSIT_TELL.NOTHING,
    });
    expect(script.how!.every(h => !h.firstContact)).toBe(true);
    // MUTATION: a fixed `urgent: true` in the request — this account's other
    // phone is pushed for its own message; a fixed false — bob's never is.
    expect(urgentByMailbox()).toEqual({
      [mailbox(1)]: true,
      [mailbox(2)]: true,
      [mailbox(3)]: false,
    });
  });

  it("a close tells NOTHING to anyone", async () => {
    registerDmOp("dm.close", {
      plan: async () => ({
        event: {
          type: "dm.close",
          eventId: "e-close",
          conversationId: "c1",
          body: new Uint8Array([2]),
        },
        peers: [BOB],
        ownCopy: true,
      }),
      onPeerJobsSettled: async (row, outcome) => {
        heard.push({ op: row.op, outcome });
      },
    });
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.close",
        idempotency_key: "close-1",
        payload: { conversation_id: "c1", peer_user_id: BOB },
        conversation_id: "c1",
      }),
    );
    await outbox.claimForStart(outbox_id);
    await scheduler.run((await outbox.findById(outbox_id)) as OutboxRow);
    await until(() => deposits.length === 3);
    expect(heard).toEqual([{ op: "dm.close", outcome: "sent" }]);
    // MUTATION: the tell taken from the op or the row, not the event's type — a
    // declined or closed conversation rings the other person's phone.
    expect(byDevice(script)).toEqual({
      "bob-1": DEPOSIT_TELL.NOTHING,
      "bob-2": DEPOSIT_TELL.NOTHING,
      "me-2": DEPOSIT_TELL.NOTHING,
    });
    // MUTATION: `urgent` taken from the op or fixed — a decline pushes the
    // other person's iPhone "New message".
    expect(urgentByMailbox()).toEqual({
      [mailbox(1)]: false,
      [mailbox(2)]: false,
      [mailbox(3)]: false,
    });
  });

  it("a read receipt asks a quiet wake for this account's own devices alone", async () => {
    registerDmOp("dm.receipt", {
      plan: async () => ({
        event: {
          type: "receipt",
          eventId: "e-receipt",
          conversationId: "c1",
          body: new Uint8Array([3]),
        },
        peers: [BOB],
        ownCopy: true,
      }),
      onPeerJobsSettled: async (row, outcome) => {
        heard.push({ op: row.op, outcome });
      },
    });
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.receipt",
        idempotency_key: "receipt-1",
        payload: { conversation_id: "c1", peer_user_id: BOB },
        conversation_id: "c1",
      }),
    );
    await outbox.claimForStart(outbox_id);
    await scheduler.run((await outbox.findById(outbox_id)) as OutboxRow);
    await until(() => deposits.length === 3);
    // A receipt tells nobody anything: never urgent.
    expect(urgentByMailbox()).toEqual({
      [mailbox(1)]: false,
      [mailbox(2)]: false,
      [mailbox(3)]: false,
    });
    // MUTATION: no quiet wake for this account's other device — a sibling phone behind keeps
    // the notification of a chat read here; one for bob's — his phone is woken for a read.
    expect(Object.fromEntries(deposits.map(d => [d.mailbox_id, d.wake]))).toEqual({
      [mailbox(1)]: undefined,
      [mailbox(2)]: undefined,
      [mailbox(3)]: "quiet",
    });
  });

  it("a copy sent again after a failed send carries the urgent it was sealed with", async () => {
    const sent: Array<{ deposit_id: string; urgent: unknown }> = [];
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      answer: (_door, payload) => {
        sent.push({ deposit_id: String(payload.deposit_id), urgent: payload.urgent });
        // bob's copy: the socket fails once, the copy is kept SEALED and sent again.
        const tries = sent.filter(x => x.deposit_id === payload.deposit_id).length;
        return payload.mailbox_id === mailbox(1) && tries === 1
          ? new DoorSocketError("closed", "gone")
          : undefined;
      },
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    const bobSends = sent.filter(
      x => x.deposit_id === deposits.find(d => d.mailbox_id === mailbox(1))?.deposit_id,
    );
    // Sealed once, sent twice under the same id.
    expect(script.sealed!.filter(d => d === "bob-1")).toHaveLength(1);
    // MUTATION: the bit decided at the seal and not again (a resend with none,
    // refused by the server), or from the job's state — the resend says another thing.
    expect(bobSends).toEqual([
      { deposit_id: bobSends[0].deposit_id, urgent: true },
      { deposit_id: bobSends[0].deposit_id, urgent: true },
    ]);
  });
});

describe("waiting for a door", () => {
  it("is no attempt: the row goes back PENDING, is not selected, and a hand-over wakes it", async () => {
    const script: Script = {
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      awaitsHandover: true,
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    const waiting = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 0);
    // One placeholder for the contact: its devices are what the door that comes serves.
    expect(waiting.map(j => [j.recipient_device, j.state])).toEqual([["", "AWAITING_DOOR"]]);
    // MUTATION: a missing door counted as an attempt — attempts move.
    expect(waiting.map(j => j.attempts)).toEqual([0]);
    expect(heard).toEqual([]);
    expect(await rowStatus(row.outbox_id)).toBe("PENDING");
    // MUTATION: AWAITS_DOOR dropped from the selector — the row is picked again and again.
    expect(await outbox.peekDue(10)).toEqual([]);

    script.peerDoors.push(door("d2"));
    await scheduler.doorsChanged(BOB);
    const due = await outbox.peekDue(10);
    expect(due.map(r => r.outbox_id)).toEqual([row.outbox_id]);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run(due[0]);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });
});

describe("sending", () => {
  it("DOOR_CLOSED: the door is marked closed and the same copy goes through the next one", async () => {
    const script: Script = {
      peerDoors: [door("d1"), door("d2")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      answer: d =>
        d === "d1"
          ? new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false })
          : undefined,
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    await until(() => script.sealed!.length === 2);
    // MUTATION: DOOR_CLOSED treated as a refusal — the copy is never sent.
    expect(script.closed).toEqual(["d1"]);
    expect(deposits.filter(d => d.mailbox_id === mailbox(1)).map(d => d.door)).toEqual(["d2"]);
    // Sealed once: the door is not bound into the deposit.
    expect(script.sealed).toHaveLength(2);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
  });

  it("a copy sealed past its window is sealed again under a NEW job id, the old one gone", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      // This device alone on the own roster: the recipient's copy is the row's only job.
      ownRoster: ["me-this"],
    };
    scheduler = build(script);
    const row = await queueSend();
    // Plan it, then stop before anything is sealed: the door shuts under the seal's read.
    const noDoor = build({ ...script, closed: [], sealed: [], keysClosedAtSeal: ["d1"] });
    await noDoor.run(row);
    const [planned] = await jobsOf(row.outbox_id);
    // As if sealed long ago and never accepted.
    f.raw
      .prepare(
        `UPDATE deposit_jobs SET state = 'SEALED', blob = 'AQID', sealed_at_ms = ?,
                awaiting_since_ms = NULL WHERE job_id = ?`,
      )
      .run(Date.now() - ACCEPT_WINDOW_MS, planned.job_id);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    // MUTATION: the stale blob sent as it is — the server refuses it DEPOSIT_STALE,
    // or re-sealed under the old id, which may already have landed.
    expect(script.sealed).toEqual(["bob-1"]);
    expect(deposits).toHaveLength(1);
    expect(deposits[0].deposit_id).not.toBe(planned.job_id);
    expect(deposits[0].deposit_id).toMatch(/^[0-9a-f]{32}$/);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("RATE_LIMITED waits the server's retry_after and spends no attempt", async () => {
    let refusedOnce = false;
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      answer: () => {
        if (refusedOnce) return undefined;
        refusedOnce = true;
        return new RpcError({
          code: "RATE_LIMITED",
          message: "slow down",
          retryable: true,
          details: { retry_after: 0.05 },
        });
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(deposits).toHaveLength(1);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });
});

const introDoor = (id: string): HeldDoor => ({
  ...door(id),
  handshake: {
    replyDoorToken: "reply.mac",
    replyDoorId: "reply",
    replyDoorExpiresAtMin: 99_999_999,
    paysIntroToken: true,
  },
});

async function queueClose(): Promise<OutboxRow> {
  registerDmOp("dm.close", {
    plan: async () => ({
      event: {
        type: "dm.close",
        eventId: "e-close",
        conversationId: "c1",
        body: new Uint8Array([2]),
      },
      peers: [BOB],
      ownCopy: true,
    }),
    onPeerJobsSettled: async (row, outcome) => {
      heard.push({ op: row.op, outcome });
    },
  });
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "dm.close",
      idempotency_key: "close-1",
      payload: { conversation_id: "c1", peer_user_id: BOB },
      conversation_id: "c1",
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

describe("an intro door carries a first contact's events only", () => {
  it("a message to a contact whose only open door is their intro door waits for a contact door, never goes through it", async () => {
    const script: Script = {
      peerDoors: [introDoor("intro")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      awaitsHandover: true,
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: the intro door taken for a message — it seals as a 0x05 handshake,
    // the peer drops it DEPOSIT_KIND_MISPLACED, and the sender shows it sent.
    expect(script.sealed!.filter(d => d.startsWith("bob"))).toEqual([]);
    expect(deposits.filter(d => d.door === "intro")).toEqual([]);
    const bob = (await jobsOf(row.outbox_id)).filter(j => j.recipient_user_id === BOB);
    expect(bob.length).toBeGreaterThan(0);
    expect(bob.every(j => j.state === "AWAITING_DOOR")).toBe(true);
    expect(heard).toEqual([]);
  });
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

async function queueSenderKey(
  toDevice = "bob-1",
  /** Another control of the group (`glog.notice`), or BOB not a member (no row). */
  opts: { type?: string; seat?: boolean } = {},
): Promise<OutboxRow> {
  if (opts.seat ?? true) seatMembers("c1", [BOB]);
  registerDeliveryOp("grp.control", {
    plan: async () => ({
      event: {
        type: opts.type ?? "group.sender-key",
        eventId: "e-key",
        conversationId: "c1",
        body: new Uint8Array([2]),
      },
      peers: [BOB],
      ownCopy: false,
      toDevice: { userId: BOB, deviceId: toDevice },
    }),
    onPeerJobsSettled: async (
      row: OutboxRow,
      outcome: PeerJobsOutcome,
      _tx: unknown,
      refusal?: string,
    ) => {
      heard.push({ op: row.op, outcome });
      if (outcome === "refused") refusals.push(refusal);
    },
    onWaitingCopyExpired: async (row: OutboxRow, job: { recipientUserId: string }) => {
      expiredCopies.push({ op: row.op, userId: job.recipientUserId });
    },
  } as never);
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "grp.control",
      idempotency_key: "key-1",
      payload: { conversation_id: "c1", peer_user_id: BOB },
      conversation_id: "c1",
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

describe("a sender key re-handed to ONE device the held list does not name", () => {
  it("with no door: a placeholder waits for the door, then goes to that device alone — never settled with no copy", async () => {
    const script: Script = {
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey("bob-new");
    await scheduler.run(row);
    // A group's waiting copy is the act: the row lets go, its placeholder outlives it.
    // MUTATION (`!only` on the placeholder): no job at all — the row settled with no copy while
    //   the rehander had recorded the hand-over as paid, the key lost for good.
    const waiting = await jobsOf(row.outbox_id);
    expect(waiting.map(j => [j.recipient_device, j.state])).toEqual([["", "AWAITING_DOOR"]]);
    // His hand-over merges a door; the list it serves names the new device.
    script.peerDoors = [door("d1")];
    script.peerDevices = [...bobDevices, { deviceId: "bob-new", mailboxId: mailbox(7) }];
    await scheduler.doorsChanged(BOB);
    const due = await outbox.peekDue(10);
    expect(due.map(r => r.outbox_id)).toEqual([row.outbox_id]);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    await until(() => script.sealed!.length > 0);
    // To that device alone.
    expect(script.sealed!.filter(d => d.startsWith("bob"))).toEqual(["bob-new"]);
  });

  it("its placeholder expiring after a month refuses the row it alone was (the hand-over owed again): it never reached anyone, so it was never sent", async () => {
    const script: Script = {
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey("bob-new");
    await scheduler.run(row);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    f.raw
      .prepare(`UPDATE deposit_jobs SET awaiting_since_ms = ? WHERE outbox_id = ?`)
      .run(Date.now() - AWAITING_DOOR_PARK_MS - 1, row.outbox_id);
    // Its only copy waited: nothing was heard "sent" (two facts).
    expect(heard.filter(h => h.outcome === "sent")).toEqual([]);
    expect(await scheduler.sweepAwaiting()).toBe(1);
    // MUTATION (the planner not told): the jobs go with the SYNCED row, the hand-over stays paid.
    // The row is refused, told once ("refused"), never also as an expired copy of a sent row.
    expect(heard.filter(h => h.outcome === "refused")).toEqual([
      { op: "grp.control", outcome: "refused" },
    ]);
    expect(expiredCopies).toEqual([]);
    expect(await rowStatus(row.outbox_id)).toBe("FAILED");
    expect(await jobsOf(row.outbox_id)).toEqual([]);
  });

  it("through a door that still serves no such device: refused by name (the hand-over owed again), never sent", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey("bob-new");
    await scheduler.run(row);
    await until(async () => heard.length > 0);
    expect(script.sealed).toEqual([]);
    expect(heard).toEqual([{ op: "grp.control", outcome: "refused" }]);
    expect(await rowStatus(row.outbox_id)).toBe("FAILED");
  });
});

describe("a group control to someone no longer a member", () => {
  it("a sender key to a member who left is refused `not-a-member`, never sealed; the row is not failed for it", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey("bob-1", { seat: false });
    await scheduler.run(row);
    // MUTATION (the floor not asked at the step): the key is sealed to a member who left.
    expect(script.sealed).toEqual([]);
    // Its only peer left the group: "a group of one", sent — never refused, never parked.
    // MUTATION (`copyDecidesRow` not applied): refused, and the carrier owes the hand-over again.
    expect(heard).toEqual([{ op: "grp.control", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("the removal notice to the member who left still goes (a membership control is never refused)", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey("bob-1", { type: "glog.notice", seat: false });
    await scheduler.run(row);
    // MUTATION (every group event refused by the floor): X never learns it was removed.
    expect(deposits.filter(d => d.door === "d1").length).toBe(1);
    expect(heard).toEqual([{ op: "grp.control", outcome: "sent" }]);
  });

  it("an unverifiable ACCOUNT_VANISHED for a member who left meanwhile is refused `not-a-member`, never retried", async () => {
    const warn = jest.spyOn(logger, "warn");
    let asked = 0;
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      vanished: { vanished: async () => "unverifiable" as const },
      answer: () => {
        asked += 1;
        // The member left between the step's floor and the deposit (its pins went with it).
        f.raw
          .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = ?`)
          .run(BOB);
        return new RpcError({
          code: "ACCOUNT_VANISHED",
          message: "vanished",
          retryable: false,
          details: { proof: "p" },
        });
      },
    };
    scheduler = build(script);
    const row = await queueSenderKey("bob-1");
    await scheduler.run(row);
    // MUTATION (the floor not asked in vanishedOrRetry): retried as `vanish_unverifiable` until
    //   parked, and the boot revives it — the Pixel's job, for ever.
    expect(asked).toBe(1);
    expect(warn).not.toHaveBeenCalledWith("delivery.vanish_unverifiable", expect.anything());
    expect(heard).toEqual([{ op: "grp.control", outcome: "sent" }]);
  });
});

describe("a group sender key never goes through an intro door", () => {
  it("with only the peer's intro door it waits for a contact door: a 0x05 would be dropped as misplaced while the job read as sent", async () => {
    const script: Script = {
      peerDoors: [introDoor("intro")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey();
    await scheduler.run(row);
    // MUTATION: group events let through an intro door — the key seals as a 0x05 handshake,
    // the receiver refuses it DEPOSIT_KIND_MISPLACED, and the author counts it as holding the key.
    expect(script.sealed!.filter(d => d.startsWith("bob"))).toEqual([]);
    expect(deposits.filter(d => d.door === "intro")).toEqual([]);
    const bob = (await jobsOf(row.outbox_id)).filter(j => j.recipient_user_id === BOB);
    expect(bob.length).toBeGreaterThan(0);
    expect(bob.every(j => j.state === "AWAITING_DOOR")).toBe(true);
  });

  it("with a contact door it is sent through it", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueSenderKey();
    await scheduler.run(row);
    expect(deposits.filter(d => d.door === "d1").length).toBeGreaterThan(0);
  });
});

describe("a close goes through a contact door only", () => {
  it("with only the peer's intro door it is not sent through it, asks no key, pays no token, and does not wait", async () => {
    const script: Script = {
      peerDoors: [introDoor("intro")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueClose();
    await scheduler.run(row);
    // MUTATION: the close allowed through a stranger's door — it seals as a 0x05
    // handshake and the receiver refuses it DEPOSIT_KIND_MISPLACED (the intro
    // purse here throws on a token drawn, so the run would fail too).
    expect(script.sealed!.filter(d => d.startsWith("bob"))).toEqual([]);
    expect(deposits.filter(d => d.door === "intro")).toEqual([]);
    // Our own other device still hears it, and the row finishes.
    expect(deposits.map(d => d.mailbox_id)).toEqual([mailbox(3)]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("with no door at all it does not wait for one: the row finishes, never AWAITING_DOOR", async () => {
    const script: Script = {
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueClose();
    await scheduler.run(row);
    // MUTATION: a missing door treated as a wait — the close sits 30 days.
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("DOOR_CLOSED on its last contact door ends the copy as refused by name, never through the intro door", async () => {
    const script: Script = {
      peerDoors: [door("d1"), introDoor("intro")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      answer: d =>
        d === "d1"
          ? new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false })
          : undefined,
    };
    scheduler = build(script);
    const row = await queueClose();
    await scheduler.run(row);
    expect(script.closed).toEqual(["d1"]);
    // MUTATION: the next door taken whatever its kind — the close goes to the intro door.
    expect(deposits.filter(d => d.door === "intro")).toEqual([]);
    const settled = await outbox.findById(row.outbox_id);
    expect(settled?.status).toBe("FAILED");
    expect(settled?.terminal).toBe(1);
    expect(settled?.failed_reason).toBe("no-contact-door");
  });

  it("through a contact door it is sent as any event is", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueClose();
    await scheduler.run(row);
    expect(deposits.filter(d => d.door === "d1").map(d => d.mailbox_id)).toEqual([mailbox(1)]);
    expect(heard).toEqual([{ op: "dm.close", outcome: "sent" }]);
  });
});

describe("a roster proof rides a handshake to a contact", () => {
  const proof: PreparedRosterProof = { links: [], doorToken: "d.mac", floor: 1, head: 2 };

  it("asked for a seal that starts a session through a contact door, and handed to the sealer; never for a seal on a session or an own copy", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      // A session with bob-2 is held: its copy is a ratchet.
      sessionWith: ["bob-2", "me-2"],
      rosterProof: proof,
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: never asked — a full recovery's hand-over names a device its contacts cannot judge.
    expect(script.proofsAsked).toEqual([BOB]);
    const byDevice = new Map(script.how!.map(h => [h.deviceId, h.rosterProof ?? null]));
    expect(byDevice.get("bob-1")).toEqual(proof);
    expect(byDevice.get("bob-2")).toBeNull();
    for (const own of myDevices) expect(byDevice.get(own.deviceId) ?? null).toBeNull();
  });
});

describe("a hand-over's proof is decided at its seal, from the doors the peer stated", () => {
  const TOKEN = "fresh-door.mac";
  const HANDED_ID = "b".repeat(32);
  const nowMin = () => Math.floor(Date.now() / 60_000);
  async function queueHandover(
    opts: { first?: boolean; expiresMin?: number; key?: string } = {},
  ): Promise<OutboxRow> {
    registerDmOp("dm.control", {
      plan: async () => ({
        event: { type: "door.handover", eventId: "h1", body: new Uint8Array([7]) },
        peers: [BOB],
        ownCopy: false,
      }),
      onPeerJobsSettled: async (row, outcome, _tx, refusal) => {
        heard.push({ op: row.op, outcome });
        if (outcome === "refused") refusals.push(refusal);
      },
    });
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.control",
        idempotency_key: opts.key ?? "h-1",
        payload: {
          type: "door.handover",
          peer_user_id: BOB,
          event_id: "a".repeat(32),
          own_copy: false,
          body: {
            doors: [
              { door_id: HANDED_ID, token: TOKEN, expires_min: opts.expiresMin ?? 99_999_999 },
            ],
          },
          ...(opts.first ? { first_of_relation: true } : {}),
        },
      }),
    );
    await outbox.claimForStart(outbox_id);
    return (await outbox.findById(outbox_id)) as OutboxRow;
  }
  const script = (over: Partial<Script> = {}): Script => ({
    peerDoors: [door("d1")],
    ownDoor: door("own"),
    peerDevices: [bobDevices[0]],
    ownDevices: [],
    sessionWith: ["bob-1"],
    reads: [],
    ...over,
  });

  it("a hand-over out of attempts is settled `parked` to its planner (its door then holds the next hand-over no longer)", async () => {
    scheduler = build(script({ answer: () => new DoorSocketError("closed", "gone") }));
    const row = await queueHandover();
    await scheduler.run(row);
    // MUTATION (the planner not told): `contactDelivery` never marks the door parked, and the
    //   contact's renewal waits for the door's week.
    expect(heard).toEqual([{ op: "dm.control", outcome: "parked" }]);
    expect((await outbox.findById(row.outbox_id))?.terminal).toBe(0);
  });

  it("no door of ours stated: a new session, its own door's form, a prekey claimed only after every local read", async () => {
    const s = script();
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    const how = s.how!.find(h => h.deviceId === "bob-1")!;
    // MUTATION (decided at enqueue from our record): a ratchet with no proof, sender-unknown.
    expect(how.proofRequired).toBe(true);
    expect(how.newSession).toBe(true);
    expect(how.rosterProof).toEqual({ links: [], doorToken: TOKEN, floor: 1, head: 1 });
    expect(s.claims).toEqual([{ deviceId: "bob-1", claim: true }]);
    // MUTATION (read after the claim): the prekey is spent before what could refuse the seal.
    expect(s.reads).toEqual(["stands", "stated", "self", "proof", "target"]);
    expect(heard).toEqual([{ op: "dm.control", outcome: "sent" }]);
    // The seal says so on the record, in its transaction.
    // MUTATION (not recorded): the pass cannot tell a proved door from a plain one.
    expect(s.proofed).toEqual([HANDED_ID]);
  });

  it("another stated door with the epoch left: a plain seal, no proof, no prekey", async () => {
    const s = script({ stated: [{ doorId: "c".repeat(32), expiresMin: nowMin() + 4 * 1440 }] });
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    const how = s.how!.find(h => h.deviceId === "bob-1")!;
    // MUTATION (every hand-over forced): a handshake and a prekey for every renewal.
    expect(how.proofRequired).toBeUndefined();
    expect(how.newSession).toBeUndefined();
    expect(how.rosterProof).toBeUndefined();
    expect(s.claims).toEqual([{ deviceId: "bob-1", claim: false }]);
    // A plain seal is no proofed hand-over, and says so.
    expect(s.proofed).toBeUndefined();
    // MUTATION (a plain seal not recorded): the entry reads as awaiting its seal for good,
    //   and the contact is handed nothing more until the door runs out.
    expect(s.sealedHow).toEqual([[HANDED_ID, "plain"]]);
  });

  it("a hand-over through a stranger's door (a first contact) is recorded proofed: its reply door is the road", async () => {
    const intro: HeldDoor = {
      ...door("intro"),
      handshake: {
        replyDoorToken: "reply.mac",
        replyDoorId: "r".repeat(32),
        replyDoorExpiresAtMin: nowMin() + 1000,
        paysIntroToken: false,
      },
    };
    const s = script({ peerDoors: [intro] });
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    // MUTATION (0x05 recorded plain): a lapsed coverage renews it every hour through the intro
    //   door, each a new session and one of the absent peer's one-time prekeys.
    expect(s.sealedHow).toEqual([[HANDED_ID, "proofed"]]);
    expect(s.how!.find(h => h.deviceId === "bob-1")!.firstContact).toBe(true);
  });

  it("a hand-over whose door was revoked before its seal settles by name — nothing sealed, nothing claimed, no landing", async () => {
    const s = script({ revokedHanded: [HANDED_ID] });
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    // MUTATION (sealed anyway): a forced proof naming a closed door, a session started for it.
    expect(s.sealed).toEqual([]);
    expect(s.claims).toEqual([]);
    expect(s.reads).toEqual(["stands"]);
    expect(refusals).toEqual(["handover-door-revoked"]);
    // MUTATION (settled as landed): `handoverLanded` resets the refusals' back-off.
    expect(heard).toEqual([{ op: "dm.control", outcome: "refused" }]);
    expect(s.sealedHow).toBeUndefined();
  });

  it("a door's proof that cannot fit is an invariant breach: said at error with the sizes, refused roster-proof-unfit", async () => {
    const error = jest.spyOn(logger, "error");
    // The size arithmetic broken (it cannot be with the real classes, `dm-control-bounds`).
    const fits = jest.spyOn(rosterProofSource, "handedDoorProofFits").mockReturnValue(false);
    const s = script();
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    fits.mockRestore();
    expect(refusals).toEqual(["roster-proof-unfit"]);
    expect(s.claims).toEqual([]);
    // MUTATION (a warning): the size arithmetic broken in silence.
    const call = error.mock.calls.find(c => c[0] === "delivery.roster_proof_unfit");
    expect(call?.[2]).toMatchObject({ token_chars: TOKEN.length });
    error.mockRestore();
  });

  it("the stated door runs out within the epoch: proved (a renewal sealed late)", async () => {
    const s = script({ stated: [{ doorId: "c".repeat(32), expiresMin: nowMin() + 60 }] });
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    expect(s.how!.find(h => h.deviceId === "bob-1")!.proofRequired).toBe(true);
  });

  it("an unanswered session of ours with the device: the proof rides it, no new session, no prekey", async () => {
    const s = script({ unanswered: ["bob-1"] });
    scheduler = build(s);
    await scheduler.run(await queueHandover());
    const how = s.how!.find(h => h.deviceId === "bob-1")!;
    expect(how.proofRequired).toBe(true);
    // MUTATION (`newSession = proofRequired`): a second session and a second prekey while the
    //   first forced session waits for its answer.
    expect(how.newSession).toBeUndefined();
    expect(s.claims).toEqual([{ deviceId: "bob-1", claim: false }]);
  });

  it("the relation's first hand-over is never proof-forced", async () => {
    const s = script();
    scheduler = build(s);
    await scheduler.run(await queueHandover({ first: true }));
    const how = s.how!.find(h => h.deviceId === "bob-1")!;
    expect(how.proofRequired).toBeUndefined();
    expect(s.reads).not.toContain("stated");
  });

  it("its own door run out before the seal: refused handover-door-expired, nothing claimed", async () => {
    const s = script();
    scheduler = build(s);
    await scheduler.run(await queueHandover({ expiresMin: nowMin() - 1 }));
    expect(s.sealed).toEqual([]);
    expect(s.claims).toEqual([]);
    expect(refusals).toEqual(["handover-door-expired"]);
  });

  it("a retry sends the bytes the first seal committed: the session is not started twice", async () => {
    let calls = 0;
    const s = script({
      answer: () =>
        ++calls === 1
          ? new RpcError({ code: "SERVER_ERROR", message: "x", retryable: true })
          : undefined,
    });
    scheduler = build(s);
    const row = await queueHandover();
    await scheduler.run(row);
    await until(async () => (await rowStatus(row.outbox_id)) !== "INFLIGHT");
    const again = await outbox.findById(row.outbox_id);
    if (again?.status === "PENDING") {
      await outbox.claimForStart(row.outbox_id);
      await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    }
    // MUTATION (resealed on retry): a second handshake replaces the session the first started.
    expect(s.sealed).toEqual(["bob-1"]);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe("no door open: a contact waits for its hand-over, anyone else is refused", () => {
  it("a contact whose doors all closed: the send waits (never `no-door`), whatever this process holds, and goes to the devices the new door serves", async () => {
    // A full recovery of Bob's: every door of his died with his devices, and the held reads
    // (`devicesOf` with no door) still name his old phone, or nothing after a reload.
    const newPhone: DeliveryDevice = { deviceId: "bob-new", mailboxId: mailbox(9) };
    for (const held of [bobDevices, []]) {
      const script: Script = {
        peerDoors: [],
        ownDoor: door("own"),
        peerDevices: held,
        ownDevices: [],
        awaitsHandover: true,
      };
      scheduler = build(script);
      // A message of its own per pass: a settled row keeps no body to be run again.
      const row = await queueSend(held.length > 0 ? "m1" : "m2");
      await scheduler.run(row);
      // MUTATION: decided by the held reads — refused `no-door` after a reload, and with them
      //   held the copy waits for a device that no longer exists.
      expect(await rowStatus(row.outbox_id)).toBe("PENDING");
      const waiting = await jobsOf(row.outbox_id);
      expect(waiting.map(j => [j.recipient_device, j.state])).toEqual([["", "AWAITING_DOOR"]]);
      expect(heard).toEqual([]);

      // The hand-over from his new phone opens a door; the copy goes to what it serves.
      script.peerDoors.push(door("d-new"));
      script.peerDevices = [newPhone];
      await scheduler.doorsChanged(BOB);
      const due = await outbox.peekDue(10);
      expect(due.map(r => r.outbox_id)).toEqual([row.outbox_id]);
      await outbox.claimForStart(row.outbox_id);
      await scheduler.run(due[0]);
      expect(deposits.map(d => [d.door, d.mailbox_id])).toEqual([["d-new", mailbox(9)]]);
      expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
      expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
      deposits.length = 0;
      heard.length = 0;
    }
  });

  it("an account that is not a contact (no record a hand-over is merged from): refused `no-door`, held reads or not", async () => {
    for (const held of [bobDevices, []]) {
      const script: Script = {
        peerDoors: [],
        ownDoor: door("own"),
        peerDevices: held,
        ownDevices: [],
        awaitsHandover: false,
      };
      scheduler = build(script);
      // A message of its own per pass: a refused row keeps no body to be run again.
      const row = await queueSend(held.length > 0 ? "m1" : "m2");
      await scheduler.run(row);
      // MUTATION: waiting for a door nobody will hand — a stranger's copy waits 30 days.
      expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
      expect((await outbox.findById(row.outbox_id))?.failed_reason).toBe("no-door");
      expect((await outbox.findById(row.outbox_id))?.terminal).toBe(1);
      heard.length = 0;
    }
  });

  it("a placeholder waiting 30 days parks the row (parked, never refused)", async () => {
    scheduler = build({
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: [],
      ownDevices: [],
      awaitsHandover: true,
    });
    const row = await queueSend();
    await scheduler.run(row);
    // The month without a door went by.
    f.raw
      .prepare(`UPDATE deposit_jobs SET awaiting_since_ms = ? WHERE outbox_id = ?`)
      .run(Date.now() - AWAITING_DOOR_PARK_MS - 1, row.outbox_id);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    // MUTATION: refused — a contact back after a month finds its messages failed for good.
    expect(heard).toEqual([{ op: "dm.send", outcome: "parked" }]);
    const parked = await outbox.findById(row.outbox_id);
    expect(parked?.status).toBe("FAILED");
    expect(parked?.terminal).toBe(0);
  });
});

describe("a contact's door shut under the door.keys read", () => {
  it("at the plan: the door is marked closed and the copies wait for a hand-over, the row does not fail", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      keysClosed: ["d1"],
      awaitsHandover: true,
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: the error left to the row — `delivery.row_failed`, the same dead
    // door read again at every retry.
    expect(script.closed).toEqual(["d1"]);
    expect((await jobsOf(row.outbox_id)).filter(j => j.own_copy === 0).map(j => j.state)).toEqual([
      "AWAITING_DOOR",
    ]);
    expect(await rowStatus(row.outbox_id)).toBe("PENDING");
  });

  it("at the seal: the copy goes through the contact's next door", async () => {
    const script: Script = {
      peerDoors: [door("d1"), door("d2")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      keysClosedAtSeal: ["d1"],
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: DOOR_CLOSED at the seal read as a refusal — the copy is lost.
    expect(script.closed).toEqual(["d1"]);
    expect(deposits.filter(d => d.mailbox_id === mailbox(1)).map(d => d.door)).toEqual(["d2"]);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
  });
});

async function queueRequest(): Promise<OutboxRow> {
  registerDmOp("dm.request", {
    plan: async () => ({
      event: {
        type: "dm.request",
        eventId: "e-request",
        conversationId: "c1",
        body: new Uint8Array([5]),
      },
      peers: [BOB],
      ownCopy: false,
    }),
    onPeerJobsSettled: async (row, outcome) => {
      heard.push({ op: row.op, outcome });
    },
  });
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "dm.request",
      idempotency_key: "request-1",
      payload: { conversation_id: "c1", peer_user_id: BOB },
      conversation_id: "c1",
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

describe("a request to a co-member goes through the door it asked through", () => {
  it("the friend QR door, never the pair door a co-member also holds", async () => {
    // A co-member's pair door is a contact door; the QR door scanned is a first contact's.
    const qr: HeldDoor = {
      ...introDoor("qr"),
      handshake: { ...introDoor("qr").handshake!, paysIntroToken: false },
    };
    const script: Script = {
      peerDoors: [door("pair")],
      askingDoors: [qr],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    };
    scheduler = build(script);
    const row = await queueRequest();
    await scheduler.run(row);
    // MUTATION: the scheduler asks for any door — the request goes through the pair
    // door as a 0x05, the receiver drops it DEPOSIT_KIND_MISPLACED unopened, and the
    // scanner waits for an accept that never comes.
    expect(deposits.map(d => d.door)).toEqual(["qr"]);
    expect(script.how!.map(h => h.firstContact)).toEqual([true]);
    expect(heard).toEqual([{ op: "dm.request", outcome: "sent" }]);
  });
});

describe("an intro token refused at a deposit", () => {
  it("is handed back and the copy goes again with a fresh token, never refused for good", async () => {
    const taken: string[] = [];
    const refused: string[] = [];
    let n = 0;
    const script: Script = {
      peerDoors: [door("pair")],
      askingDoors: [introDoor("intro")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      introTokens: {
        take: async (doorId: string) => {
          taken.push(doorId);
          n += 1;
          return {
            purpose: "intro",
            keyEpoch: 202611,
            nonce: new Uint8Array(32).fill(n),
            output: new Uint8Array(64),
            tokenHash: `t${n}`,
          } as unknown as IntroToken;
        },
        landed: () => undefined,
        refused: (_doorId: string, _token: IntroToken, code: string) => {
          refused.push(code);
        },
      },
      answer: d => {
        if (d !== "intro" || refused.length > 0) return undefined;
        // A retry whose token's ten minutes passed: the mailbox may hold the copy.
        return new RpcError({ code: "INTRO_TOKEN_SPENT", message: "spent", retryable: false });
      },
    };
    scheduler = build(script);
    const row = await queueRequest();
    await scheduler.run(row);
    expect(refused).toEqual(["INTRO_TOKEN_SPENT"]);
    // MUTATION: the copy refused for good on INTRO_TOKEN_SPENT — it is never sent again.
    expect(deposits.map(d => d.door)).toEqual(["intro"]);
    expect(taken.length).toBe(2);
    expect(heard).toEqual([{ op: "dm.request", outcome: "sent" }]);
  });
});

describe("an intro token the wallet cannot issue today", () => {
  const exhaustedScript = (nextIssueAtMs: number | null): Script => ({
    peerDoors: [door("pair")],
    askingDoors: [introDoor("intro")],
    ownDoor: door("own"),
    peerDevices: [bobDevices[0]],
    ownDevices: myDevices,
    introTokens: {
      take: async () => {
        throw new TokensExhaustedError("intro", nextIssueAtMs, null);
      },
      landed: () => undefined,
      refused: () => undefined,
    },
  });

  it("is a wait by name until the wallet may issue again: no error, no attempt spent", async () => {
    const info = jest.spyOn(logger, "info");
    const error = jest.spyOn(logger, "error");
    const nextIssueAtMs = Date.now() + 6 * 3600_000;
    scheduler = build(exhaustedScript(nextIssueAtMs));
    const row = await queueRequest();
    await scheduler.run(row);
    // MUTATION: logged as `delivery.row_failed` — a red error on every pass for a budget that
    // refills on its own.
    expect(error.mock.calls.map(c => c[0])).not.toContain("delivery.row_failed");
    expect(info.mock.calls.map(c => c[0])).toContain("delivery.row_waits_intro_tokens");
    const after = await outbox.findById(row.outbox_id);
    expect(after?.status).toBe("PENDING");
    // MUTATION: an attempt spent — a day without tokens parks a first contact's send.
    expect(after?.attempts).toBe(row.attempts);
    // Released when the wallet may issue again, not on the backoff curve.
    expect(new Date(String(after?.next_attempt_at)).getTime()).toBe(nextIssueAtMs);
    expect(deposits.filter(d => d.door === "intro")).toEqual([]);
    info.mockRestore();
    error.mockRestore();
  });

  it("with no known issue time it is asked again on the backoff, still no attempt spent", async () => {
    scheduler = build(exhaustedScript(null));
    const row = await queueRequest();
    await scheduler.run(row);
    const after = await outbox.findById(row.outbox_id);
    expect(after?.status).toBe("PENDING");
    expect(after?.attempts).toBe(row.attempts);
  });
});

describe("a burst of rows runs a bounded pipeline", () => {
  async function queueSends(n: number): Promise<OutboxRow[]> {
    const rows: OutboxRow[] = [];
    for (let i = 0; i < n; i++) {
      const { outbox_id } = await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "dm.send",
          idempotency_key: `burst-${i}`,
          payload: { message_id: `burst-${i}`, conversation_id: "c1" },
          conversation_id: "c1",
        }),
      );
      await outbox.claimForStart(outbox_id);
      rows.push((await outbox.findById(outbox_id)) as OutboxRow);
    }
    return rows;
  }

  it("ten rows started at once read, seal and deposit at most PAIRWISE_STEPS_IN_FLIGHT at a time", async () => {
    let running = 0;
    let most = 0;
    // Each step is held until the bound has been reached once, so the peak does not hang on
    // 15 ms sleeps overlapping (a loaded run serialised them below the bound). Bounded by a
    // fallback, so a pipeline that can never fill fails on the count, not on the timeout.
    let filled!: () => void;
    const full = new Promise<void>(r => (filled = r));
    let held: Promise<unknown> | null = null;
    const busy = async () => {
      running += 1;
      most = Math.max(most, running);
      if (running >= PAIRWISE_STEPS_IN_FLIGHT) filled();
      held ??= Promise.race([full, sleep(2_000)]);
      await held;
      await sleep(15);
      running -= 1;
    };
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [myDevices[0], myDevices[1]],
      duringDevicesRead: busy,
      beforeCall: busy,
    });
    const rows = await queueSends(10);
    await Promise.all(rows.map(r => scheduler!.run(r)));
    // The own copies, apart from their rows, end after them.
    await until(() => deposits.length >= rows.length * 2);
    // MUTATION: no turns — every row's reads and deposits run at once (most = 20).
    expect(most).toBe(PAIRWISE_STEPS_IN_FLIGHT);
    for (const r of rows) expect(await rowStatus(r.outbox_id)).toBe("SYNCED");
    // Every row still deposits each copy once: nothing fanned out twice.
    expect(deposits).toHaveLength(rows.length * 2);
    expect(new Set(deposits.map(d => d.deposit_id)).size).toBe(rows.length * 2);
  });
});

describe("a mailbox the door refuses is read again through the door, never from what is held", () => {
  it("MAILBOX_NOT_BEHIND_DOOR asks a fresh device list and the copy goes to the device's new mailbox", async () => {
    const script: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [myDevices[0]],
      devicesReads: [],
      answer: (_d, payload) => {
        if (payload.mailbox_id !== mailbox(1)) return undefined;
        script.peerDevices = [{ deviceId: "bob-1", mailboxId: mailbox(7) }];
        return new RpcError({
          code: "MAILBOX_NOT_BEHIND_DOOR",
          message: "moved",
          retryable: false,
        });
      },
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: `fresh` dropped — the held list names the refused mailbox and the copy is lost.
    expect(script.devicesReads).toContainEqual({ userId: BOB, fresh: true });
    expect(deposits.map(d => d.mailbox_id)).toContain(mailbox(7));
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
  });
});

describe("the waits of a pairwise copy (C1-C5)", () => {
  const waitingScript = (): Script => ({
    peerDoors: [],
    ownDoor: door("own"),
    peerDevices: bobDevices,
    ownDevices: [],
    awaitsHandover: true,
  });

  it("a pairwise placeholder waiting 30 days is SELECTED and parked; the sweep never refuses it", async () => {
    scheduler = build(waitingScript());
    const row = await queueSend();
    await scheduler.run(row);
    expect(await outbox.peekDue(10)).toEqual([]);
    f.raw
      .prepare(`UPDATE deposit_jobs SET awaiting_since_ms = ? WHERE outbox_id = ?`)
      .run(Date.now() - AWAITING_DOOR_PARK_MS - 1, row.outbox_id);
    // MUTATION: the sweep unscoped — the placeholder is refused, the row refused next pass.
    expect(await scheduler.sweepAwaiting()).toBe(0);
    expect((await jobsOf(row.outbox_id)).map(j => j.state)).toEqual(["AWAITING_DOOR"]);
    // MUTATION: the cutoff dropped from AWAITS_DOOR — never selected, never parked.
    const due = await outbox.peekDue(10);
    expect(due.map(r => r.outbox_id)).toEqual([row.outbox_id]);
    expect(await outbox.countDueOrInflight()).toBe(1);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run(due[0]);
    expect(heard).toEqual([{ op: "dm.send", outcome: "parked" }]);
    const parked = await outbox.findById(row.outbox_id);
    expect(parked?.status).toBe("FAILED");
    expect(parked?.terminal).toBe(0);
  });

  it("a pairwise copy that goes to wait asks the group log for its account too (a co-member's hand-over)", async () => {
    const script = waitingScript();
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION (group acts alone): a co-member's DM-class copy waits on a dead door for good.
    expect(script.awaited).toEqual([BOB]);
    // A restart: nothing asks again until a reconnect or a return to the foreground does.
    await scheduler.stop();
    const after = waitingScript();
    scheduler = build(after);
    // Two at once: one read, one ask per account (single-flight).
    const [a, b] = await Promise.all([
      scheduler.askForWaitingPeers("connect"),
      scheduler.askForWaitingPeers("foreground"),
    ]);
    // MUTATION (not asked at reconnect): a copy waiting since before the restart is never reached.
    expect([a, b]).toEqual([1, 1]);
    expect(after.awaited).toEqual([BOB]);
  });

  it("a SYNCED group row's job waiting 30 days is still refused by the sweep", async () => {
    scheduler = build(waitingScript());
    const row = await queueSend();
    await scheduler.run(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
    f.raw
      .prepare(`UPDATE deposit_jobs SET awaiting_since_ms = ? WHERE outbox_id = ?`)
      .run(Date.now() - AWAITING_DOOR_PARK_MS - 1, row.outbox_id);
    // Another member's copy landed: the row was heard "sent" (`settleGroup`).
    f.raw
      .prepare(
        `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device, mailbox_id,
           own_copy, state, attempts, not_before_ms)
         SELECT job_id || '-landed', outbox_id, 'carol', 'carol-0', mailbox_id, 0, 'DEPOSITED', 1,
           not_before_ms FROM deposit_jobs WHERE outbox_id = ?`,
      )
      .run(row.outbox_id);
    expect(await scheduler.sweepAwaiting()).toBe(1);
    // A message heard "sent" is not undone a month later (its files not released).
    // MUTATION (the row revived): refused, FAILED, while the other devices hold it as sent.
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    expect(heard.filter(h => h.outcome === "refused")).toEqual([]);
  });

  it("a door handed over between the read that found none and the wait's write is not lost", async () => {
    // Reads 1-2 (the plan, the step) find no door; the hand-over commits before read 3. Its
    // wake ran while the job was still PLANNED (no doorsChanged here: it woke nothing).
    const script: Script = {
      ...waitingScript(),
      peerDoorsAt: n => (n >= 3 ? [door("d2")] : []),
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: no re-read after markAwaitingDoor — the copy waits for a door it holds.
    expect(deposits.map(d => d.door)).toEqual(["d2", "d2"]);
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("an intro token the wallet lacks at the seal's keys read is a wait, not the copy's attempt", async () => {
    const warn = jest.spyOn(logger, "warn");
    const script: Script = {
      peerDoors: [door("pair")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      // This device alone on the own roster: the peer's copy is the row's only job.
      ownRoster: ["me-this"],
      targetThrows: () => new TokensExhaustedError("intro", Date.now() + 3600_000, null),
    };
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION: not rethrown from sealJob — `seal_failed` and the job's attempt spent.
    expect(warn.mock.calls.map(c => c[0])).not.toContain("delivery.seal_failed");
    expect((await jobsOf(row.outbox_id)).map(j => j.attempts)).toEqual([0]);
    const after = await outbox.findById(row.outbox_id);
    expect(after?.status).toBe("PENDING");
    expect(after?.attempts).toBe(row.attempts);
    warn.mockRestore();
  });

  it("The stack's own end at the seal ends the row by shutdown — no error, no attempt", async () => {
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    const error = jest.spyOn(logger, "error");
    scheduler = build({
      peerDoors: [door("pair")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      ownRoster: ["me-this"],
      targetThrows: () => new StackClosedError("planeOf"),
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION (not rethrown from sealJob): `seal_failed` and the copy's attempt spent.
    expect(warn.mock.calls.map(c => c[0])).not.toContain("delivery.seal_failed");
    expect((await jobsOf(row.outbox_id)).map(j => j.attempts)).toEqual([0]);
    // MUTATION (no `isStackEnd` branch in the row's catch): `delivery.row_failed` ERROR, and the
    //   row's attempt spent (`scheduleRetry`).
    expect(error.mock.calls.map(c => c[0])).not.toContain("delivery.row_failed");
    expect(info.mock.calls.map(c => c[0])).toContain("delivery.row_ended_by_shutdown");
    const after = await outbox.findById(row.outbox_id);
    expect(after?.status).toBe("PENDING");
    expect(after?.attempts).toBe(row.attempts);
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });

  it("a recorded issue time already past is not due at once: never before the backoff", async () => {
    const before = Date.now();
    scheduler = build({
      peerDoors: [door("pair")],
      askingDoors: [introDoor("intro")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      introTokens: {
        take: async () => {
          throw new TokensExhaustedError("intro", before - 60_000, null);
        },
        landed: () => undefined,
        refused: () => undefined,
      },
    });
    const row = await queueRequest();
    await scheduler.run(row);
    const after = await outbox.findById(row.outbox_id);
    // MUTATION: `nextIssueAtMs ?? …` — due a minute ago, selected again at once, a spin.
    expect(new Date(String(after?.next_attempt_at)).getTime()).toBeGreaterThan(before);
    expect(after?.attempts).toBe(row.attempts);
  });

  it("a placeholder's read meets DOOR_CLOSED as the plan does: closed, the next door asked", async () => {
    const script = waitingScript();
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    script.peerDoors.push(door("d1"), door("d2"));
    script.keysClosed = ["d1"];
    await scheduler.doorsChanged(BOB);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    // MUTATION: `devicesOf` read directly — DOOR_CLOSED fails the row, an attempt per pass.
    expect(script.closed).toEqual(["d1"]);
    expect(deposits.map(d => d.door)).toEqual(["d2", "d2"]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
  });

  it("a placeholder's read meets ACCOUNT_VANISHED: the copy refused by that name, never retried", async () => {
    const script = waitingScript();
    scheduler = build(script);
    const row = await queueSend();
    await scheduler.run(row);
    script.peerDoors.push(door("d1"));
    script.keysVanished = ["d1"];
    await scheduler.doorsChanged(BOB);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
    expect(refusals).toEqual(["account-vanished"]);
  });
});

describe("an account this device erased under its verified vanish", () => {
  const vanishedAt = (verified: string | null) =>
    f.raw
      .prepare(`INSERT INTO purged_users (user_id, purged_at, vanish_verified_at) VALUES (?, ?, ?)`)
      .run(BOB, "2026-11-21T10:00:00.000Z", verified);
  const realJudge = () =>
    makePeerVanished({
      db: f.db,
      rosters: { heldRoster: async () => null },
      // The erase deleted the roster: nothing is held to reach one from.
      rosterAt: async () => null,
    } as never);
  const vanishedAnswer = () =>
    new RpcError({
      code: "ACCOUNT_VANISHED",
      message: "vanished",
      retryable: false,
      details: { proof: "p" },
    });

  it("a door's ACCOUNT_VANISHED for it refuses the copy by name, never retried", async () => {
    vanishedAt("2026-11-21T10:00:00.000Z");
    const warn = jest.spyOn(logger, "warn");
    let asked = 0;
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      vanished: realJudge(),
      answer: () => {
        asked += 1;
        return vanishedAnswer();
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION (the record not read): unverifiable, the copy retried on its backoff for ever.
    expect(asked).toBe(1);
    expect(heard).toEqual([{ op: "dm.send", outcome: "refused" }]);
    expect(refusals).toEqual(["account-vanished"]);
    expect(await rowStatus(row.outbox_id)).toBe("FAILED");
    expect(warn).not.toHaveBeenCalledWith("delivery.vanish_unverifiable", expect.anything());
  });

  it("on the server's word alone, an unproved claim is still retried, never believed", async () => {
    vanishedAt(null);
    const warn = jest.spyOn(logger, "warn");
    let asked = 0;
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      vanished: realJudge(),
      answer: () => {
        asked += 1;
        return vanishedAnswer();
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION (the tombstone read as the record): a server could refuse any send by its word.
    expect(refusals).toEqual([]);
    expect(asked).toBe(3);
    expect(warn).toHaveBeenCalledWith("delivery.vanish_unverifiable", expect.anything());
  });

  it("the erase's refusal settles a copy waiting on its backoff at once, by name", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      answer: () => new DoorSocketError("timeout", "no answer"),
    });
    const row = await queueSend();
    // One socket failure: the copy waits on its backoff, the row handed back with its due time.
    const first = scheduler.run(row);
    await until(async () => (await jobsOf(row.outbox_id)).some(j => j.attempts > 0));
    await scheduler.stop();
    await first;
    f.raw
      .prepare(`UPDATE outbox SET status = 'PENDING', next_attempt_at = ? WHERE outbox_id = ?`)
      .run(new Date(Date.now() + 3_600_000).toISOString(), row.outbox_id);

    const refused = await f.db.runInTransaction(tx => refuseJobsToVanished(tx, BOB));
    expect(refused).toBe(1);
    const [job] = await jobsOf(row.outbox_id);
    expect(job).toMatchObject({ state: "REFUSED", refusal: "account-vanished", blob: null });
    // MUTATION (not made due): the row settles only when an hour's backoff runs out.
    expect((await outbox.findById(row.outbox_id))?.next_attempt_at).toBeNull();

    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
    });
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run((await outbox.findById(row.outbox_id)) as OutboxRow);
    expect(deposits).toEqual([]);
    expect(refusals).toEqual(["account-vanished"]);
    expect(await rowStatus(row.outbox_id)).toBe("FAILED");
  });

  it("a parked row whose copies the erase refused is put back now, not at the next boot", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      answer: () => new DoorSocketError("timeout", "no answer"),
    });
    const row = await queueSend();
    await scheduler.run(row);
    // Out of attempts: PARKED (FAILED, terminal = 0), its copy still SEALED.
    expect((await outbox.findById(row.outbox_id))?.status).toBe("FAILED");
    await f.db.runInTransaction(tx => refuseJobsToVanished(tx, BOB));
    const after = await outbox.findById(row.outbox_id);
    // MUTATION (PENDING only): the row stays parked until a boot revives it.
    expect(after).toMatchObject({ status: "PENDING", attempts: 0, next_attempt_at: null });
  });

  it("a seal the erase overtook ends quietly on the copy's refusal", async () => {
    const warn = jest.spyOn(logger, "warn");
    const info = jest.spyOn(logger, "info");
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      // The erase commits between the job's read and its seal's transaction.
      duringTargetRead: async () => {
        await f.db.runInTransaction(tx => refuseJobsToVanished(tx, BOB));
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(deposits).toEqual([]);
    expect(refusals).toEqual(["account-vanished"]);
    // MUTATION (the job not re-read): `delivery.seal_failed` for a copy that is simply over.
    expect(warn).not.toHaveBeenCalledWith("delivery.seal_failed", expect.anything());
    expect(info).toHaveBeenCalledWith("delivery.seal_moot", expect.anything());
  });

  it("a deposit in the air when the erase refused its copy answers into nothing", async () => {
    const error = jest.spyOn(logger, "error");
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [],
      beforeCall: async () => {
        await f.db.runInTransaction(tx => refuseJobsToVanished(tx, BOB));
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    // MUTATION (markDeposited unguarded): DEPOSITED with a refusal named, the CHECK throws.
    expect(deposits).toHaveLength(1);
    expect(refusals).toEqual(["account-vanished"]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("what a row's door requests are for", () => {
  it("every event type is placed: a message is the person's, a receipt and a hand-over can wait", () => {
    // MUTATION: `message.new` placed as background — the person's message waits behind presence.
    expect(DOOR_CLASS_OF_EVENT["message.new"]).toBe("interactive");
    expect(DOOR_CLASS_OF_EVENT["dm.request"]).toBe("interactive");
    expect(DOOR_CLASS_OF_EVENT.receipt).toBe("background");
    expect(DOOR_CLASS_OF_EVENT["door.handover"]).toBe("background");
    expect(DOOR_CLASS_OF_EVENT["profile.changed"]).toBe("background");
  });

  it("a message's reads, seals and deposits ask as the person's, each with the turn it holds", async () => {
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [myDevices[0]],
      asks: [],
      raised: [],
      released: [],
    };
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    // The row's own run asked only for the recipient's copy: every ask is the person's. The own
    // placeholder (no sibling listed) is the runner's, read in the background.
    await ownCopiesAnswered(row.outbox_id);
    const person = s.asks!.filter(a => a.cls === "interactive");
    expect(person.length).toBeGreaterThanOrEqual(3);
    // MUTATION: the row's class not passed (every request background) — it waits behind them.
    for (const a of person) expect(a).toMatchObject({ cls: "interactive", turn: true });
    expect(new Set(person.map(a => a.step))).toEqual(new Set(["plan", "seal", "deposit"]));
    // MUTATION: the act's class for an own copy — its read queues beside the person's.
    expect(s.asks!.filter(a => a.cls !== "interactive")).toEqual([
      { step: "plan", cls: "background", turn: true },
    ]);
    // Its door is held as the person's from before its device's seal queue to its deposit.
    // MUTATION: not raised — a background seal ahead of it for the device waits the background line.
    expect(s.raised).toEqual(["d1"]);
    expect(s.released).toEqual(["d1"]);
  });

  it("a row whose deposit waits for an upgrade gives its turn back: a later row reads meanwhile", async () => {
    let open!: () => void;
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: [myDevices[0]],
      // This device alone on the own roster: a plan reads the recipient's list alone.
      ownRoster: ["me-this"],
      devicesReads: [],
      asks: [],
      poolWait: new Promise<void>(r => (open = r)),
    };
    scheduler = build(s);
    const waitingDeposits = () => s.asks!.filter(a => a.step === "deposit").length;
    const first: OutboxRow[] = [];
    for (let i = 0; i < PAIRWISE_STEPS_IN_FLIGHT; i++) first.push(await queueSend(`w${i}`));
    const runs = first.map(r => scheduler!.run(r));
    // As many deposits as there are turns now wait in the pool for their upgrades.
    await until(() => waitingDeposits() >= PAIRWISE_STEPS_IN_FLIGHT);
    expect(waitingDeposits()).toBeGreaterThanOrEqual(PAIRWISE_STEPS_IN_FLIGHT);
    const readsBefore = s.devicesReads!.length;
    const later = await queueSend("later");
    runs.push(scheduler.run(later));
    await until(() => s.devicesReads!.length >= readsBefore + 1);
    // MUTATION: the turn kept across the wait — the waiting deposits hold every turn and the
    //   later row's plan does not read until they are answered.
    expect(s.devicesReads!.length).toBe(readsBefore + 1);
    open();
    await Promise.all(runs);
    for (const r of [...first, later]) expect(await rowStatus(r.outbox_id)).toBe("SYNCED");
  });
});

describe("a request asked through a scanned code whose door is gone", () => {
  async function queueRequest(): Promise<OutboxRow> {
    registerDmOp("dm.request", {
      plan: async () => ({
        event: {
          type: "dm.request",
          eventId: "r1",
          conversationId: "c1",
          body: new Uint8Array([7]),
        },
        peers: [BOB],
        ownCopy: false,
        position: 1,
      }),
      onPeerJobsSettled: async (row, outcome, _tx, refusal) => {
        heard.push({ op: row.op, outcome });
        if (outcome === "refused") refusals.push(refusal);
      },
    });
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.request",
        idempotency_key: "req-1",
        payload: { conversation_id: "c1", peer_user_id: BOB },
        conversation_id: "c1",
      }),
    );
    await outbox.claimForStart(outbox_id);
    return (await outbox.findById(outbox_id)) as OutboxRow;
  }

  it("is refused no-door at the plan instead of waiting a month for a door none can bring", async () => {
    scheduler = build({
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      awaitsHandover: true,
      requestDoorGone: true,
    });
    const row = await queueRequest();
    await scheduler.run(row);
    // MUTATION: the rule not asked — a placeholder waits for a door for 30 days.
    expect(heard).toEqual([{ op: "dm.request", outcome: "refused" }]);
    expect(refusals).toEqual(["no-door"]);
  });

  it("is refused no-door when its door answers closed and none of its copies landed", async () => {
    const script: Script = {
      peerDoors: [],
      askingDoors: [door("qr")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      awaitsHandover: true,
      answer: () => new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false }),
    };
    scheduler = build(script);
    const row = await queueRequest();
    script.requestDoorGone = true;
    await scheduler.run(row);
    // MUTATION: the rule not asked after DOOR_CLOSED — the copy waits for a door for 30 days.
    expect(heard).toEqual([{ op: "dm.request", outcome: "refused" }]);
    expect(refusals).toEqual(["no-door"]);
  });

  it("keeps waiting when one of its copies landed: its accept brings the doors", async () => {
    const script: Script = {
      peerDoors: [],
      askingDoors: [door("qr")],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      awaitsHandover: true,
      // The first copy to go lands; the other meets the door closed by that use.
      answer: () =>
        deposits.length > 0
          ? new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false })
          : undefined,
    };
    scheduler = build(script);
    const row = await queueRequest();
    script.requestDoorGone = true;
    await scheduler.run(row);
    // MUTATION: asked whatever landed — a delivered request is closed under an accept on its way.
    expect(heard.filter(h => h.outcome === "refused")).toEqual([]);
    const peer = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 0);
    expect(peer.map(j => j.state)).toContain("DEPOSITED");
    expect(await rowStatus(row.outbox_id)).not.toBe("FAILED");
  });

  it("a request through an intro door with no door is unchanged: it waits for the hand-over", async () => {
    scheduler = build({
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      awaitsHandover: true,
      requestDoorGone: false,
    });
    const row = await queueRequest();
    await scheduler.run(row);
    expect(heard).toEqual([]);
    const waiting = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 0);
    expect(waiting.map(j => j.state)).toEqual(["AWAITING_DOOR"]);
  });

  /** A placeholder planned while a hand-over could come, then its door read again and closed. */
  async function placeholderThenClosed(landedSibling: boolean) {
    const script: Script = {
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: bobDevices,
      ownDevices: myDevices,
      awaitsHandover: true,
      requestDoorGone: false,
    };
    scheduler = build(script);
    const row = await queueRequest();
    await scheduler.run(row);
    expect((await jobsOf(row.outbox_id)).map(j => j.state)).toEqual(["AWAITING_DOOR"]);
    if (landedSibling) {
      // Another copy of the request reached a mailbox.
      await f.db.runInTransaction(async tx => {
        await jobs.insertPlanned(tx, [
          {
            jobId: "landed-1",
            outboxId: row.outbox_id,
            recipientUserId: BOB,
            recipientDevice: "bob-9",
            mailboxId: mailbox(7),
            ownCopy: false,
            notBeforeMs: 0,
          },
        ]);
        await jobs.markDeposited("landed-1", tx);
      });
    }
    // A door arrives, and answers closed under the placeholder's re-read: the code died.
    script.askingDoors = [door("qr")];
    script.keysClosed = ["qr"];
    script.requestDoorGone = true;
    await scheduler.doorsChanged(BOB);
    const due = await outbox.peekDue(10);
    await outbox.claimForStart(row.outbox_id);
    await scheduler.run(due[0]);
    return (await jobsOf(row.outbox_id)).filter(j => j.recipient_device === "");
  }

  it("a placeholder whose door closed at its re-read is refused no-door when nothing landed", async () => {
    const [placeholder] = await placeholderThenClosed(false);
    expect(placeholder?.state ?? "settled").not.toBe("AWAITING_DOOR");
  });

  it("a placeholder whose door closed at its re-read keeps waiting when a copy landed", async () => {
    const [placeholder] = await placeholderThenClosed(true);
    // MUTATION: the landed copies not asked at the re-read — a delivered request is refused.
    expect(placeholder.state).toBe("AWAITING_DOOR");
  });
});

describe("whose copy each delivery line is about (a development build)", () => {
  it("a seal and a deposit say whether the copy is this account's own or the recipient's", async () => {
    const info = jest.spyOn(logger, "info");
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () => (await jobsOf(row.outbox_id)).length === 0);
    const said = (line: string) =>
      info.mock.calls
        .filter(([msg]) => msg === line)
        .map(([, fields]) => (fields as { own?: unknown }).own)
        .sort();
    // MUTATION: `own` not said — a recipient's copy behind an own one reads as one before it.
    expect(said("delivery.sealed")).toEqual([false, true]);
    expect(said("delivery.deposited")).toEqual([false, true]);
    info.mockRestore();
  });

  it("a socket failure and an unread target say whose copy they were", async () => {
    const info = jest.spyOn(logger, "info");
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      ownRoster: ["me-this"],
      answer: () => new DoorSocketError("timeout", "no answer"),
    });
    const row = await queueSend();
    await scheduler.run(row);
    const failed = info.mock.calls.find(([msg]) => msg === "delivery.socket_failed");
    expect((failed?.[1] as { own?: unknown }).own).toBe(false);
    info.mockClear();
    const s2 = build({
      peerDoors: [door("d2")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      ownRoster: ["me-this"],
      targetThrows: () => new DoorSocketError("timeout", "no answer"),
    });
    const row2 = await queueSend("m2");
    await s2.run(row2);
    await s2.stop();
    const unread = info.mock.calls.find(([msg]) => msg === "delivery.target_unread");
    expect((unread?.[1] as { own?: unknown }).own).toBe(false);
    info.mockRestore();
  });
});

describe("the recipient's copies never wait for an own copy", () => {
  /** Resolves `p`, or "timeout" after `ms`: a run that waits for an own copy must not hang the spec. */
  const within = <T>(p: Promise<T>, ms = 2_000): Promise<T | "timeout"> =>
    Promise.race([p, sleep(ms).then(() => "timeout" as const)]);
  const payloadOf = async (id: string) =>
    JSON.parse((await outbox.findById(id))!.payload) as {
      planned?: { body_sealed?: string };
      body_erased?: boolean;
    };

  it("an own device that never answers: the recipient's copy lands, sent and SYNCED; the own copy stays open, the event kept", async () => {
    let ownAnswer!: () => void;
    const ownHeld = new Promise<void>(r => (ownAnswer = r));
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      // The own device's deposit is never answered until released.
      beforeCall: async payload => {
        if (payload?.mailbox_id === mailbox(3)) await ownHeld;
      },
    });
    const row = await queueSend();
    // MUTATION (one queue for both; SYNCED only when own done): the run waits for the own copy.
    expect(await within(scheduler.run(row))).toBeUndefined();
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    expect(deposits.map(d => d.mailbox_id)).toEqual([mailbox(1)]);
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.state === "SEALED"),
    );
    const open = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    expect(open.map(j => [j.recipient_device, j.state])).toEqual([["me-2", "SEALED"]]);
    // MUTATION (`BODY_ERASABLE` on AWAITING_DOOR alone): the settle erases the event the own
    //   copy still seals from.
    expect(typeof (await payloadOf(row.outbox_id)).planned?.body_sealed).toBe("string");
    // The own copy lands: its jobs and the kept event go with it.
    ownAnswer();
    await until(async () => (await jobsOf(row.outbox_id)).length === 0);
    expect(deposits.map(d => d.mailbox_id)).toEqual([mailbox(1), mailbox(3)]);
    // MUTATION (no `endIfSettled`): the event stays on the settled row after its last copy.
    await until(async () => (await payloadOf(row.outbox_id)).body_erased === true);
    expect((await payloadOf(row.outbox_id)).planned?.body_sealed).toBeUndefined();
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
  });

  it("a row with no recipient's copy (an own-devices control) is stepped by its own run and settles on its own copies", async () => {
    registerDmOp("dm.control", {
      plan: async () => ({
        event: { type: "calls.seen", eventId: "e-seen", body: new Uint8Array([4]) },
        peers: [],
        ownCopy: true,
      }),
      onPeerJobsSettled: async (r, outcome) => void heard.push({ op: r.op, outcome }),
    });
    const s: Script = {
      peerDoors: [],
      ownDoor: door("own"),
      peerDevices: [],
      ownDevices: myDevices,
      asks: [],
    };
    scheduler = build(s);
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.control",
        idempotency_key: "seen-1",
        payload: { type: "calls.seen" },
      }),
    );
    await outbox.claimForStart(outbox_id);
    await scheduler.run((await outbox.findById(outbox_id)) as OutboxRow);
    // Settled by its own run, the own copy landed before it (no wait here).
    // MUTATION (own-only rows handed to the runner): settled "sent" with nothing delivered.
    expect(deposits.map(d => d.mailbox_id)).toEqual([mailbox(3)]);
    expect(heard).toEqual([{ op: "dm.control", outcome: "sent" }]);
    expect(await rowStatus(outbox_id)).toBe("SYNCED");
    expect(await jobsOf(outbox_id)).toEqual([]);
  });

  it("a recipient's copy waiting for a door with its own copy open: the row is not selected again and again", async () => {
    let ownAnswer!: () => void;
    const ownHeld = new Promise<void>(r => (ownAnswer = r));
    scheduler = build({
      peerDoors: [],
      awaitsHandover: true,
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      beforeCall: async () => ownHeld,
    });
    const row = await queueSend();
    expect(await within(scheduler.run(row))).toBeUndefined();
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.state === "SEALED"),
    );
    // The recipient's placeholder waits for its hand-over; the own copy is the runner's.
    expect(await rowStatus(row.outbox_id)).toBe("PENDING");
    // MUTATION (own copies apart counted in `AWAITS_DOOR`): the row is selected, finds nothing
    //   to do, and is handed back, again and again.
    expect(await outbox.peekDue(10)).toEqual([]);
    ownAnswer();
    await until(async () =>
      (await jobsOf(row.outbox_id)).every(j => j.own_copy === 0 || j.state === "DEPOSITED"),
    );
    // Still waiting for the recipient's door: not selected, nothing sent to them.
    expect(await outbox.peekDue(10)).toEqual([]);
    expect(heard).toEqual([]);
  });

  it("a newer act of the same thing and a child of an act are not held by its own copy", async () => {
    registerDmOp("dm.react", {
      plan: async r => ({
        event: {
          type: "reaction.set",
          eventId: `react-${r.idempotency_key}`,
          conversationId: "c1",
          body: new Uint8Array([5]),
        },
        peers: [BOB],
        ownCopy: true,
      }),
      onPeerJobsSettled: async (r, outcome) => void heard.push({ op: r.op, outcome }),
    });
    let ownAnswer!: () => void;
    const ownHeld = new Promise<void>(r => (ownAnswer = r));
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      beforeCall: async payload => {
        if (payload?.mailbox_id === mailbox(3)) await ownHeld;
      },
    });
    const react = (key: string, parent?: string) =>
      f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "dm.react",
          idempotency_key: key,
          payload: { message_id: "m1", conversation_id: "c1", peer_user_id: BOB },
          conversation_id: "c1",
          ...(parent ? { parent_outbox_id: parent } : {}),
        }),
      );
    const first = await react("r-on");
    await outbox.claimForStart(first.outbox_id);
    expect(
      await within(scheduler.run((await outbox.findById(first.outbox_id)) as OutboxRow)),
    ).toBeUndefined();
    const second = await react("r-off");
    const child = await react("r-child", first.outbox_id);
    // MUTATION (a row with open own copies still holds its key): the newer reaction waits.
    expect(await rowStatus(first.outbox_id)).toBe("SYNCED");
    expect((await outbox.peekDue(10)).map(r => r.outbox_id)).toContain(second.outbox_id);
    // MUTATION (SYNCED only when the own copies are answered): the child is never claimed.
    expect((await outbox.claimForStart(child.outbox_id)).kind).toBe("claimed");
    ownAnswer();
  });

  it("an own door with twenty copies waiting for it: one in flight at a time, in the order of the acts, no row revived", async () => {
    resetDeliveryRegistry();
    registerDmOp("dm.send", {
      plan: async r => ({
        event: {
          type: "message.new",
          eventId: `${r.idempotency_key}:v1`,
          conversationId: "c1",
          body: new Uint8Array([Number(r.idempotency_key.slice(1))]),
        },
        peers: [BOB],
        ownCopy: true,
        position: 1,
      }),
      onPeerJobsSettled: async (r, outcome) => void heard.push({ op: r.op, outcome }),
    });
    let inFlight = 0;
    let most = 0;
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: null,
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      sealedBodies: [],
      beforeCall: async payload => {
        if (payload?.mailbox_id !== mailbox(3)) return;
        most = Math.max(most, ++inFlight);
        await sleep(2);
        inFlight -= 1;
      },
    };
    scheduler = build(s);
    const rows: OutboxRow[] = [];
    for (let i = 0; i < 20; i++) rows.push(await queueSend(`m${i}`));
    for (const r of rows) await scheduler.run(r);
    await until(async () => {
      const all = await Promise.all(rows.map(r => jobsOf(r.outbox_id)));
      return all.every(js => js.some(j => j.own_copy === 1 && j.state === "AWAITING_DOOR"));
    });
    for (const r of rows) expect(await rowStatus(r.outbox_id)).toBe("SYNCED");
    // The own door arrives.
    s.ownDoor = door("own");
    await scheduler.doorsChanged(ME);
    await until(() => deposits.filter(d => d.mailbox_id === mailbox(3)).length === 20, 10_000);
    // MUTATION (rows revived): every settled message is selected again by the own door.
    for (const r of rows) expect(await rowStatus(r.outbox_id)).toBe("SYNCED");
    // MUTATION (all stepped at once): twenty deposits to one own device in the air together.
    expect(most).toBe(1);
    // In the order the acts were made.
    expect(s.sealedBodies!.filter(b => b.deviceId === "me-2").map(b => b.body)).toEqual(
      rows.map((_, i) => i),
    );
  });

  it("an own copy out of attempts parks no row, is said, and tries afresh with the next stack", async () => {
    const warn = jest.spyOn(logger, "warn");
    const failing: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      answer: d =>
        d === "own"
          ? new RpcError({ code: "SERVICE_UNAVAILABLE", message: "down", retryable: true })
          : undefined,
    };
    scheduler = build(failing);
    const row = await queueSend();
    await scheduler.run(row);
    await until(() => warn.mock.calls.some(c => c[0] === "delivery.own_copy_parked"));
    // MUTATION (`exhausted` over every job): the message its recipient holds is parked.
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    const [own] = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    expect(own.attempts).toBe(3);
    await scheduler.stop();
    // The next stack: tried afresh, and the row's jobs and event go with it.
    scheduler = build({ ...failing, answer: undefined });
    await until(async () => (await jobsOf(row.outbox_id)).length === 0);
    expect(deposits.filter(d => d.mailbox_id === mailbox(3))).toHaveLength(1);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    warn.mockRestore();
  });

  it("an own copy that waited 30 days for an own door is refused, and the row's jobs and kept event go with it", async () => {
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: null,
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.state === "AWAITING_DOOR"),
    );
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    f.raw
      .prepare(`UPDATE deposit_jobs SET awaiting_since_ms = ? WHERE outbox_id = ? AND own_copy = 1`)
      .run(Date.now() - AWAITING_DOOR_PARK_MS - 1, row.outbox_id);
    await scheduler.sweepAwaiting();
    // The copy alone ends: the act stays sent.
    expect(heard).toEqual([{ op: "dm.send", outcome: "sent" }]);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    expect(await jobsOf(row.outbox_id)).toEqual([]);
    // MUTATION (not ended at the expiry): the planned event stays on the row for its week.
    expect((await payloadOf(row.outbox_id)).body_erased).toBe(true);
  });
});

describe("the own-copy runner keeps going, and is held by what it waits for", () => {
  afterEach(() => jest.restoreAllMocks());
  const ownJob = async (id: string) =>
    (await jobsOf(id)).find(j => j.own_copy === 1 && j.recipient_device === "me-2");
  const ownLanded = () => deposits.filter(d => d.mailbox_id === mailbox(3)).length;

  it("a restart of the earlier stack's copies that fails still starts the runner", async () => {
    jest
      .spyOn(DepositJobRepository.prototype, "restartExhaustedOwn")
      .mockRejectedValueOnce(new Error("the database's turn"));
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    });
    await scheduler.run(await queueSend());
    // MUTATION (started only after the restart): every wake is dropped for the stack's life.
    await until(() => ownLanded() === 1);
    expect(ownLanded()).toBe(1);
  });

  it("a pass that failed leaves a wake behind it", async () => {
    const real = DepositJobRepository.prototype.ownCopiesDue;
    let failUntil = 0;
    jest.spyOn(DepositJobRepository.prototype, "ownCopiesDue").mockImplementation(async function (
      this: DepositJobRepository,
      ...args
    ) {
      if (Date.now() < failUntil) throw new Error("the database's turn");
      return real.apply(this, args);
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    });
    // Every pass the send's own wakes start fails, for a while.
    failUntil = Date.now() + 150;
    await scheduler.run(await queueSend());
    // MUTATION (no wake after a failed pass): nothing looks again, the copy never goes.
    await until(() => ownLanded() === 1);
    expect(ownLanded()).toBe(1);
  });

  it("nothing is stepped while the connection is down; its return sends at once", async () => {
    let up = false;
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      connected: () => up,
    });
    const row = await queueSend();
    await scheduler.run(row);
    await sleep(150);
    // MUTATION (stepped while down): the copy is tried, fails and backs off every few seconds.
    expect(ownLanded()).toBe(0);
    expect(
      (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1).map(j => j.attempts),
    ).toEqual([0]);
    up = true;
    scheduler.connectionBack();
    await until(() => ownLanded() === 1);
    expect(ownLanded()).toBe(1);
  });

  it("waiting failures in a row wait longer each time, spending no attempt", async () => {
    const waits: number[] = [];
    const deferTo = DepositJobRepository.prototype.deferTo;
    jest.spyOn(DepositJobRepository.prototype, "deferTo").mockImplementation(async function (
      this: DepositJobRepository,
      jobId,
      at,
    ) {
      waits.push(at - Date.now());
      return deferTo.call(this, jobId, at);
    });
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      ownKeysThrow: () => new DoorSocketError("unopened", "the socket failed"),
    });
    await scheduler.run(await queueSend());
    await until(() => waits.length >= 3);
    // MUTATION (a fixed backoff): an own device away is asked every few seconds for ever.
    expect(waits[2]).toBeGreaterThan(waits[0] + 5);
  });

  it("a copy whose event meets the closed vault waits for the unlock, spending no attempt", async () => {
    let locked = false;
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: null,
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      openThrows: () => (locked ? new HistoryLockedError("history") : null),
    };
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    expect(await rowStatus(row.outbox_id)).toBe("SYNCED");
    // The vault closes; the own door arrives.
    locked = true;
    s.ownDoor = door("own");
    await scheduler.doorsChanged(ME);
    await until(
      async () => ((await ownJob(row.outbox_id))?.next_attempt_ms ?? 0) > Date.now() + 60_000,
    );
    // MUTATION (an attempt spent): a locked phone parks its own copies.
    expect((await ownJob(row.outbox_id))!.attempts).toBe(0);
    expect(ownLanded()).toBe(0);
    locked = false;
    // MUTATION (not made due at the unlock): the copy waits out its recheck.
    scheduler.historyUnlocked();
    await until(() => ownLanded() === 1);
    expect(ownLanded()).toBe(1);
  });

  it("a copy in its backoff goes when its due time comes, with no other wake", async () => {
    let failed = false;
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: null,
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      answer: d => {
        if (d !== "own" || failed) return undefined;
        failed = true;
        return new RpcError({ code: "SERVICE_UNAVAILABLE", message: "down", retryable: true });
      },
    };
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    s.ownDoor = door("own");
    await scheduler.doorsChanged(ME);
    // MUTATION (no due-time wake): the copy waits for an unrelated event after its backoff.
    await until(() => ownLanded() === 1);
    expect(failed).toBe(true);
    expect(ownLanded()).toBe(1);
  });

  it("the drain before the app sleeps counts a copy due or in flight, never one waiting for a door", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: null,
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      beforeCall: async payload => {
        if (payload?.mailbox_id === mailbox(3)) await held;
      },
    };
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () => (await jobsOf(row.outbox_id)).some(j => j.state === "AWAITING_DOOR"));
    // Waiting for an own door: nothing would land in the window (once the passes ended).
    // MUTATION (a copy waiting for a door counted): the drain holds the app to its deadline.
    await until(async () => !(await scheduler!.ownCopiesGoing()));
    expect(await scheduler.ownCopiesGoing()).toBe(false);
    s.ownDoor = door("own");
    await scheduler.doorsChanged(ME);
    // Due, then in flight: still going.
    // MUTATION (not counted): the app is suspended with the copy on its way.
    expect(await scheduler.ownCopiesGoing()).toBe(true);
    release();
    await until(() => ownLanded() === 1);
    await until(async () => !(await scheduler!.ownCopiesGoing()));
    expect(await scheduler.ownCopiesGoing()).toBe(false);
  });

  it("an own copy of a live row that lost its body ends nothing of the recipient's", async () => {
    scheduler = build({
      peerDoors: [],
      awaitsHandover: true,
      ownDoor: null,
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
    });
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () => (await jobsOf(row.outbox_id)).every(j => j.state === "AWAITING_DOOR"));
    // A live (unsettled) row whose payload says its body went.
    f.raw
      .prepare(
        `UPDATE outbox SET payload = json_set(payload, '$.body_erased', json('true')) WHERE outbox_id = ?`,
      )
      .run(row.outbox_id);
    await scheduler.doorsChanged(ME);
    await sleep(100);
    // MUTATION (the row's jobs deleted whatever its state): the recipient's copy is gone.
    expect((await jobsOf(row.outbox_id)).filter(j => j.own_copy === 0)).toHaveLength(1);
  });

  it("a message refused while its own copy is still on its way keeps no body", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      answer: d =>
        d === "d1"
          ? new RpcError({ code: "RECIPIENT_REFUSED" as never, message: "no", retryable: false })
          : undefined,
      beforeCall: async payload => {
        if (payload?.mailbox_id === mailbox(3)) await held;
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    expect(await rowStatus(row.outbox_id)).toBe("FAILED");
    // MUTATION (jobs deleted after `markFailed`): the refused message's text stays on the row.
    const payload = JSON.parse((await outbox.findById(row.outbox_id))!.payload);
    expect(payload.body_erased).toBe(true);
    release();
  });

  it("a copy in flight arms no wake that spins: the due read waits for it to end", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const reads = jest.spyOn(DepositJobRepository.prototype, "ownCopiesDue");
    scheduler = build({
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      beforeCall: async payload => {
        if (payload?.mailbox_id === mailbox(3)) await held;
      },
    });
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () => (await ownJob(row.outbox_id))?.state === "SEALED");
    await sleep(50);
    const atHold = reads.mock.calls.length;
    await sleep(300);
    // MUTATION (copies due now counted in the next due time): a wake at 0 ms, a pass, again —
    //   hundreds of reads of the write connection while one copy is in the air.
    expect(reads.mock.calls.length - atHold).toBeLessThanOrEqual(1);
    release();
    await until(() => ownLanded() === 1);
  });

  it("an own list read refused for good spends an attempt of each placeholder, on the backoff", async () => {
    const s: Script = {
      peerDoors: [door("d1")],
      ownDoor: door("own"),
      peerDevices: [bobDevices[0]],
      ownDevices: myDevices,
      devicesReads: [],
      // A read takes a turn of the event loop, as a network read does: a loop of reads with no
      // delay then lets the timers run and fails on the count instead of hanging the run.
      duringDevicesRead: async () => {
        await new Promise<void>(r => setTimeout(r, 1));
      },
      ownKeysThrow: () =>
        new RpcError({ code: "VALIDATION_FAILED" as never, message: "no", retryable: false }),
    };
    scheduler = build(s);
    const row = await queueSend();
    await scheduler.run(row);
    await until(async () =>
      (await jobsOf(row.outbox_id)).some(j => j.own_copy === 1 && j.attempts >= 1),
    );
    const [placeholder] = (await jobsOf(row.outbox_id)).filter(j => j.own_copy === 1);
    expect(placeholder.recipient_device).toBe("");
    expect(placeholder.next_attempt_ms).not.toBeNull();
    await sleep(300);
    // MUTATION (rethrown): the own list is read again and again with no delay, for ever.
    // Read once per attempt, then left for the next stack.
    expect(s.devicesReads!.filter(r => r.userId === ME).length).toBeLessThanOrEqual(3);
    expect((await jobsOf(row.outbox_id)).find(j => j.own_copy === 1)!.attempts).toBe(3);
  });
});
