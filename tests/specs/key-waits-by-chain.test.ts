/**
 * Key waits are woken by the chain the key is of, on real SQLite: a key
 * for one group (or epoch, or sender device) wakes no wait for another, so those waits are not
 * read back and their tries do not move; a door change wakes only what a door can answer. And the
 * retry pass says what its held rows cost (held_judge_ms, held_tx_wait_ms, held_tx_ms), null when
 * nothing reached that step.
 *
 * RULE: every assertion traces to a sentence of `DepositWaitingRepository`
 * (`makeKeyWaitsDueForChain`, `makeSenderWaitsDueFor`), `wireDelivery.ts` (`keyLandedWake`, the
 * DOORS_CHANGED listener), `senderKeyLanded.ts` or `depositPipeline.ts` (`PassSaid`).
 */
import { readFileSync } from "fs";
import { join } from "path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { DepositPipeline, type HeldRead } from "@/infrastructure/delivery/depositPipeline";
import { keyLandedWake } from "@/infrastructure/delivery/wireDelivery";
import { senderKeyLandedOf } from "@/infrastructure/delivery/senderKeyLanded";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const G1 = "g-1";
const G2 = "g-2";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);
const FAR = Date.now() + 3_600_000;

let f: LocalDbFixture;
let waiting: DepositWaitingRepository;
let server: FakeMailboxServer;
/** The group each seq's deposit is of; its key is held when the group is in `keyed`. */
let groupOf: Map<number, string>;
let keyed: Set<string>;
let info: jest.SpyInstance;

const blob = toBase64(
  sealDeposit({
    suite: 1,
    mailboxId: MAILBOX,
    recipient: { x25519Pub: keys.x25519Pub, mlkemPub: keys.mlkemPub, deliveryKeysHash: keys.hash },
    // A pairwise frame: the opener below stands for the group's (the pipeline routes on its outcome).
    kind: DEPOSIT_KIND.RATCHET,
    senderUserId: BOB,
    senderDeviceId: BOB_DEVICE,
    body: new Uint8Array([ENVELOPE_RATCHET, 7]),
    tell: DEPOSIT_TELL.NOTHING,
  }),
);

async function keyWait(
  seq: number,
  groupId: string,
  chain: { senderDeviceId: string; epoch: number } | null,
  reason: "group-key-pending" | "sender-unknown" = "group-key-pending",
) {
  groupOf.set(seq, groupId);
  server.deposits.push({
    seq,
    blob,
    deposited_min: NOW_MIN,
    door_kind: "contact",
  } as ServedDeposit);
  await f.db.runInTransaction(tx =>
    waiting.insert(tx, {
      wait_id: `${seq}`.padStart(32, "0"),
      mailbox_seq: seq,
      deposited_min: NOW_MIN,
      form: "held",
      mailbox_id: MAILBOX,
      payload: JSON.stringify({
        deposit_kind: DEPOSIT_KIND.RATCHET,
        why: reason === "group-key-pending" ? "awaiting-key" : "sender-unverified",
        group_id: groupId,
        ...(chain
          ? { sender_device_id: chain.senderDeviceId, epoch: chain.epoch, message_number: seq }
          : {}),
      }),
      sender_user_id: BOB,
      reason,
      next_try_ms: FAR,
      woken_ms: null,
      tries: 1,
      created_ms: Date.now(),
    }),
  );
}

const row = (seq: number) =>
  f.raw.prepare(`SELECT tries, woken_ms FROM deposits_waiting WHERE mailbox_seq = ?`).get(seq) as
    { tries: number; woken_ms: number | null } | undefined;

function pipeline() {
  return new DepositPipeline({
    db: f.db,
    opener: {
      open: async ({ mailboxSeq, depositedMin }) => {
        const groupId = groupOf.get(mailboxSeq)!;
        if (!keyed.has(groupId)) {
          return {
            kind: "wait",
            reason: "awaiting-key",
            senderUserId: BOB,
            groupId,
            keyChain: { senderDeviceId: BOB_DEVICE, epoch: 1, messageNumber: mailboxSeq },
          } as OpenOutcome;
        }
        return {
          kind: "event",
          event: {
            type: "message.new",
            eventId: `e${mailboxSeq}`,
            body: {} as never,
            sender: { userId: BOB, deviceId: BOB_DEVICE },
            depositedMin,
            mailboxSeq,
            depositKind: DEPOSIT_KIND.RATCHET,
          },
        } as OpenOutcome;
      },
      reverify: async () => {
        throw new Error("nothing kept");
      },
    },
    senderUnknown: () => undefined,
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => true,
      holdsReadDoor: async () => true,
      readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
    },
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      server.handle("mailbox.pull", { seqs: [...seqs] }) as HeldRead,
    currentMailbox: async () => MAILBOX,
  });
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
beforeEach(async () => {
  f = await makeLocalDb();
  waiting = new DepositWaitingRepository(f.db as never);
  server = new FakeMailboxServer(MAILBOX);
  groupOf = new Map();
  keyed = new Set();
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  resetDeliveryRegistry();
  registerDmEvent("message.new", { apply: async () => undefined });
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

const landed = (groupId: string, epoch = 1, senderDeviceId = BOB_DEVICE) => ({
  userId: BOB,
  groupId,
  senderDeviceId,
  epoch,
});

describe("a landed key wakes the waits of its chain alone", () => {
  it("a key for G1 wakes no G2 row, and the G2 rows' tries do not move but for the read's cover", async () => {
    await keyWait(10, G1, { senderDeviceId: BOB_DEVICE, epoch: 1 });
    // Forty messages of G2 still waiting for G2's key.
    for (let seq = 100; seq < 140; seq++) {
      await keyWait(seq, G2, { senderDeviceId: BOB_DEVICE, epoch: 1 });
    }
    keyed.add(G1);
    expect(await keyLandedWake(waiting, landed(G1), Date.now())).toBe(1);
    // MUTATION (keyLandedWake: `makeDueFor(sender)`): 41 woken, every G2 row read back and tried.
    expect(row(100)!.woken_ms).toBeNull();
    await pipeline().retryWaiting();
    // G1's message opened by its key.
    expect(row(10)).toBeUndefined();
    // G2's were not woken: the only ones read back are the read's cover (`coverHeld`: a read of
    // G1's one deposit is filled to its batch with held rows least recently asked, so a read
    // never names one sender's deposits alone) — at most a batch less G1's, the rest untouched.
    const tried = Array.from({ length: 40 }, (_, i) => row(100 + i)!.tries).filter(t => t > 1);
    expect(tried.length).toBeLessThanOrEqual(15);
    expect(tried.length).toBeLessThan(40);
  });

  it("another epoch or another device of the sender is another chain; a wait that named none is woken", async () => {
    await keyWait(20, G1, { senderDeviceId: BOB_DEVICE, epoch: 2 });
    await keyWait(21, G1, { senderDeviceId: "c".repeat(64), epoch: 1 });
    await keyWait(22, G1, null);
    expect(await keyLandedWake(waiting, landed(G1, 1), Date.now())).toBe(1);
    expect(row(20)!.woken_ms).toBeNull();
    expect(row(21)!.woken_ms).toBeNull();
    expect(row(22)!.woken_ms).not.toBeNull();
  });

  it("a payload that names no chain in full wakes nothing", () => {
    expect(keyLandedWake(waiting, { userId: BOB }, Date.now())).toBeNull();
    expect(senderKeyLandedOf({ ...landed(G1), epoch: 1.5 })).toBeNull();
    expect(senderKeyLandedOf(landed(G1))).toEqual(landed(G1));
  });
});

describe("a door change wakes what a door can answer, never a key wait", () => {
  it("the sender-unknown family woken, the key waits left", async () => {
    await keyWait(30, G1, { senderDeviceId: BOB_DEVICE, epoch: 1 });
    await keyWait(31, G1, null, "sender-unknown");
    // MUTATION (makeSenderWaitsDueFor without its reason filter): 2 — the key wait re-read.
    expect(await waiting.makeSenderWaitsDueFor(BOB, Date.now())).toBe(1);
    expect(row(30)!.woken_ms).toBeNull();
    expect(row(31)!.woken_ms).not.toBeNull();
  });

  it("the wiring: DOORS_CHANGED and SENDER_KEY_LANDED wake by those rules, the emitters name the chain", () => {
    const root = join(__dirname, "..", "..", "src", "infrastructure", "delivery");
    const wire = readFileSync(join(root, "wireDelivery.ts"), "utf8");
    // MUTATION (DOORS_CHANGED back on `makeDueFor`): a door change re-reads every key wait.
    expect(wire).toMatch(/on\(DOORS_CHANGED[\s\S]*?makeSenderWaitsDueFor\(peerUserId/);
    expect(wire).toMatch(/on\(SENDER_KEY_LANDED[\s\S]*?keyLandedWake\(waiting, payload/);
    expect(wire).not.toMatch(/\.makeDueFor\(/);
    for (const file of ["senderKeyCarrier.ts", "groupKeyWant.ts"]) {
      expect(readFileSync(join(root, file), "utf8")).toMatch(
        /tx\.emit\(SENDER_KEY_LANDED, \{[\s\S]*?groupId[\s\S]*?senderDeviceId[\s\S]*?epoch[\s\S]*?\} satisfies SenderKeyLanded\)/,
      );
    }
  });
});

describe("the retry pass says what its held rows cost", () => {
  const passes = () =>
    info.mock.calls.filter(([name]) => name === "mailbox.retry_pass").map(([, x]) => x);

  it("null with no held row read; numbers once one was judged and opened", async () => {
    const p = pipeline();
    await p.retryWaiting();
    // MUTATION (an absent measurement reported as 0): 0 where nothing was measured.
    expect(passes()[0]).toMatchObject({
      held_judge_ms: null,
      held_tx_wait_ms: null,
      held_tx_ms: null,
    });
    await keyWait(40, G1, { senderDeviceId: BOB_DEVICE, epoch: 1 });
    keyed.add(G1);
    await keyLandedWake(waiting, landed(G1), Date.now());
    await p.retryWaiting();
    const said = passes()[passes().length - 1] as Record<string, unknown>;
    for (const field of ["held_judge_ms", "held_tx_wait_ms", "held_tx_ms"]) {
      expect(typeof said[field]).toBe("number");
    }
    expect(row(40)).toBeUndefined();
  });
});
