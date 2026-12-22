/**
 * A requester's cancel of its own unanswered
 * request travels through the door the request went through, and the two sides converge when an
 * accept crosses it.
 *
 * The scar: i13c cancelled a request it had sent through the Seeker's intro door. The cancel was a
 * `dm.close`, which goes through a contact door alone; i13c held none (only the intro door, while
 * the request stood), so the close was refused `no-contact-door` and the Seeker kept the request.
 * The owner accepted it later; i13c dropped the accept on the erased conversation, and the Seeker
 * wrote for good to a relation i13c had closed.
 *
 * - Sender: the cancel row is planned as `dm.cancel` (a first contact's event), through the
 *   request's door (their intro door, the scanned QR), as `0x05`, with the request's reply door.
 * - Receiver: `0x05` carries `dm.cancel` (placement), and the applier takes it only for the
 *   relation it holds from that sender — that conversation, that generation, `requested_in` (or
 *   `active`, an accept that crossed it).
 * - Convergence: an accept of a request this account cancelled is answered with the cancel again,
 *   through the door the accept's hand-over brought; the pipeline lets that accept through an
 *   erased conversation.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { closeEventTypeOf } from "@/core/use-cases/dm/dmRelation";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { pairwiseDoorFor } from "@/infrastructure/delivery/DepositScheduler";
import { transportDoorSource } from "@/infrastructure/delivery/accountDelivery";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  introHandshakeBody,
  isIntroHandshakeEvent,
  requireDepositPlacement,
  sealDeposit,
} from "@/data/crypto/v2/deposit";
import { ENVELOPE_HANDSHAKE, ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { armConversationWipe } from "@/data/repositories/conversationWipes";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type DeliveryEventType,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import {
  contactState,
  deliver,
  goLive,
  makeParty,
  markSent,
  wiped,
  type Party,
} from "../helpers/w1Party";

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

const record = (p: Party, peer: string) =>
  p.db.runInTransaction(tx => readContact(tx as never, peer));

/** The wire type the planner gives a party's queued row (what the scheduler seals). */
async function plannedType(p: Party, outboxId: string): Promise<string> {
  const q = p.queued.find(r => r.outbox_id === outboxId)!;
  return closeEventTypeOf((q.payload as { body: unknown }).body);
}

describe("the requester's cancel through its request's door", () => {
  let A: Party;
  let B: Party;

  beforeEach(async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    // The requester's outbox is its table too: its answers are queued once while one is unsent.
    A = makeParty("alice", { outboxTable: true });
    B = makeParty("bob");
    await goLive(A);
    await goLive(B);
  });
  afterEach(() => jest.restoreAllMocks());

  async function ask(): Promise<string> {
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    return conversationId;
  }

  describe("sender", () => {
    it("plans the cancel as dm.cancel, through B's intro door with the request's reply door", async () => {
      const conversationId = await ask();
      const replyDoor = (await record(A, B.userId))!.doors_to_peer[0].door_id;
      await closeDm({ conversationId, reason: "cancelled" }, A.deps);
      const row = A.ops("dm.close")[0];
      // MUTATION: planned as dm.close — no contact door, refused `no-contact-door`.
      expect(await plannedType(A, row.outbox_id)).toBe("dm.cancel");
      expect(isIntroHandshakeEvent("dm.cancel")).toBe(true);

      // The scheduler's one rule (`pairwiseDoorFor`), over the record as the tap left it.
      const doors = transportDoorSource(A.doors as never);
      const cancel = await pairwiseDoorFor(doors, B.userId, "dm.cancel");
      expect(cancel.introDoorRefused).toBe(false);
      expect(cancel.door?.doorId).toBe(introOf(B).door_id);
      expect(cancel.door?.handshake?.paysIntroToken).toBe(true);
      expect(cancel.door?.handshake?.replyDoorId).toBe(replyDoor);
      // A close of anything else still never takes a stranger's door.
      const close = await pairwiseDoorFor(doors, B.userId, "dm.close");
      expect(close).toEqual({ door: null, introDoorRefused: true });
    });

    it("a delete of the pending chat is a cancel on the wire", async () => {
      const conversationId = await ask();
      await closeDm({ conversationId, reason: "deleted" }, A.deps);
      const row = A.ops("dm.close")[0];
      // MUTATION: the tap's `deleted` sent — it goes as dm.close and finds no door.
      expect((row.payload as { body: { reason: string } }).body.reason).toBe("cancelled");
      expect(await plannedType(A, row.outbox_id)).toBe("dm.cancel");
    });

    it("a scanned request's cancel goes through the scanned QR door, not their intro door", async () => {
      const conversationId = await ask();
      // The request as a scan made it: the QR door held, and named as scanned.
      const qr = { door_id: "f".repeat(32), token: "qr-token", expires_min: 10 ** 9 };
      await A.db.runInTransaction(async tx => {
        const c = (await readContact(tx as never, B.userId))!;
        await A.records.put(
          "contact",
          B.userId,
          {
            ...c,
            scanned_qr: qr.door_id,
            doors_from_peer: [
              ...c.doors_from_peer,
              { ...qr, issuer_device: B.deviceId, received_at: 1 },
            ],
          },
          tx as never,
        );
      });
      await closeDm({ conversationId, reason: "cancelled" }, A.deps);
      const door = await A.doors.openDoorFor(B.userId, {
        firstContact: true,
        cancelsOwnRequest: true,
      });
      // MUTATION: the closed record's scanned QR read as a contact door — a ratchet through a QR
      //   door; `asOfRequest` not passed — the cancel goes to their intro door.
      expect(door?.kind).toBe("qr");
      expect(door?.doorId).toBe(qr.door_id);
    });
  });

  describe("receiver", () => {
    it("B, holding the request, closes it and erases it", async () => {
      const conversationId = await ask();
      await deliver(A, B);
      expect(contactState(B, A.userId)?.state).toBe("requested_in");
      await closeDm({ conversationId, reason: "cancelled" }, A.deps);
      await deliver(A, B);
      // MUTATION: dm.cancel not registered / not taken — B keeps the request.
      expect(contactState(B, A.userId)?.state).toBe("closed");
      expect(wiped(B, conversationId)).toBe(true);
    });

    it("is taken only for the request held from that sender, in that conversation and generation", async () => {
      const conversationId = await ask();
      await deliver(A, B);
      const held = (await record(B, A.userId))!;
      const apply = (body: Record<string, unknown>, from = A) =>
        B.db.runInTransaction(tx =>
          B.appliers.get("dm.cancel")!.apply(
            {
              type: "dm.cancel",
              eventId: "e".repeat(32),
              body: { fields: body } as never,
              sender: { userId: from.userId, deviceId: from.deviceId },
              depositedMin: 0,
              mailboxSeq: 1,
              depositKind: DEPOSIT_KIND.INTRO_HANDSHAKE,
            },
            tx as never,
          ),
        );
      const base = {
        to_user_id: B.userId,
        conversation_id: conversationId,
        generation: held.wire_gen ?? held.generation,
        reason: "cancelled",
      };
      // MUTATION: the conversation not asked — a cancel of another relation closes this one.
      await apply({ ...base, conversation_id: "c".repeat(36) });
      // MUTATION: the generation not asked — an earlier request's cancel closes this one.
      await apply({ ...base, generation: base.generation + 1 });
      // A stranger's door carries a cancel only: any other reason is no cancel.
      await apply({ ...base, reason: "deleted" });
      // Another account naming this conversation is no requester of it.
      const C = makeParty("carol");
      await apply(base, C);
      expect(contactState(B, A.userId)?.state).toBe("requested_in");
      await apply(base);
      expect(contactState(B, A.userId)?.state).toBe("closed");
    });

    it("0x05 carries dm.cancel and still nothing else of a close", () => {
      expect(() =>
        requireDepositPlacement(DEPOSIT_KIND.INTRO_HANDSHAKE, "dm.cancel"),
      ).not.toThrow();
      // Through a contact door (a co-member's pair door, a crossing accept's door) it is a ratchet.
      expect(() => requireDepositPlacement(DEPOSIT_KIND.RATCHET, "dm.cancel")).not.toThrow();
      expect(() => requireDepositPlacement(DEPOSIT_KIND.INTRO_HANDSHAKE, "dm.close")).toThrow(
        "DEPOSIT_KIND_MISPLACED",
      );
    });
  });

  describe("an accept that crosses the cancel converges both sides on closed", () => {
    it("the cancel arriving after B accepted closes B's active relation", async () => {
      const conversationId = await ask();
      await deliver(A, B);
      await closeDm({ conversationId, reason: "cancelled" }, A.deps);
      await acceptDm({ conversationId }, B.deps);
      expect(contactState(B, A.userId)?.state).toBe("active");
      await deliver(A, B);
      // MUTATION: `active` refused by the cancel — B writes for good to a relation A erased.
      expect(contactState(B, A.userId)?.state).toBe("closed");
      expect(wiped(B, conversationId)).toBe(true);
    });

    it("an accept of a cancelled request is answered with the cancel, which B applies", async () => {
      const conversationId = await ask();
      await deliver(A, B);
      await closeDm({ conversationId, reason: "cancelled" }, A.deps);
      // The cancel never reached B (an older build refused it `no-contact-door`).
      markSent(A, A.ops("dm.close")[0]);
      await acceptDm({ conversationId }, B.deps);
      await deliver(B, A);
      // A stays closed; the accept's hand-over gave it a door to answer by.
      expect(contactState(A, B.userId)?.state).toBe("closed");
      // MUTATION: `closed` refused by `mergeHandover` — the answer has no door.
      expect((await A.doors.openDoorFor(B.userId))?.kind).toBe("contact");
      const answers = A.ops("dm.close").slice(1);
      // MUTATION: the accept dropped unanswered — B holds the friendship active.
      // One answer, for the hand-over and the accept behind it (once while
      // one is unsent).
      expect(answers).toHaveLength(1);
      expect((answers[0].payload as { body: Record<string, unknown> }).body).toMatchObject({
        conversation_id: conversationId,
        reason: "cancelled",
      });
      expect(await plannedType(A, answers[0].outbox_id)).toBe("dm.cancel");
      await deliver(A, B);
      expect(contactState(B, A.userId)?.state).toBe("closed");
      expect(wiped(B, conversationId)).toBe(true);
      // B's door to A goes with the relation.
      expect(B.ops("door.revoke").length).toBeGreaterThan(0);
    });

    it("an accept from someone this account blocked is not answered (a block is never announced)", async () => {
      const conversationId = await ask();
      await deliver(A, B);
      await closeDm({ conversationId, reason: "cancelled" }, A.deps);
      markSent(A, A.ops("dm.close")[0]);
      await A.db.runInTransaction(tx =>
        A.records.put("block", B.userId, { blocked: true } as never, tx as never),
      );
      await acceptDm({ conversationId }, B.deps);
      await deliver(B, A);
      expect(A.ops("dm.close")).toHaveLength(1);
    });
  });
});

// ── The pipeline: what reaches an applier ─────────────────────────────────────

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const CONV = "33333333-3333-4333-8333-333333333333";
const keys = deliveryKeyFromSecrets(
  1,
  new Uint8Array(32).fill(0x41),
  new Uint8Array(64).fill(0x42),
);
const NOW_MIN = Math.floor(Date.now() / 60_000);

describe("the pipeline", () => {
  let f: LocalDbFixture;
  let server: FakeMailboxServer;
  let journal: string[];
  let info: jest.SpyInstance;

  beforeEach(async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    f = await makeLocalDb();
    server = new FakeMailboxServer(MAILBOX);
    journal = [];
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    resetDeliveryRegistry();
    for (const t of ["dm.cancel", "dm.close", "dm.accept"] as const) {
      registerDmEvent(t, { apply: async e => void journal.push(e.type) });
    }
  });
  afterEach(async () => {
    resetDeliveryRegistry();
    jest.restoreAllMocks();
    await f.close();
  });

  function pipeline(types: Map<number, DeliveryEventType>) {
    return new DepositPipeline({
      db: f.db,
      opener: {
        open: async ({ mailboxSeq, depositedMin, deposit }) => ({
          kind: "event",
          event: {
            type: types.get(mailboxSeq)!,
            eventId: `e${mailboxSeq}`,
            conversationId: CONV,
            body: {} as never,
            sender: { userId: BOB, deviceId: BOB_DEVICE },
            depositedMin,
            mailboxSeq,
            depositKind: deposit.kind,
          },
        }),
        reverify: async () => {
          throw new Error("nothing was kept opened");
        },
      },
      senderUnknown: () => {
        throw new Error("the sender's roster is held");
      },
      rosters: {
        isFresh: async () => true,
        issuedClosedDoor: async () => false,
        refreshViaHeldDoor: async () => true,
        readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
      },
      waiting: new DepositWaitingRepository(f.db as never),
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: keys, previous: null }),
      readHeld: async (seqs: readonly number[]) =>
        server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
    });
  }

  const blobOf = (kind: number) =>
    toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: keys.x25519Pub,
          mlkemPub: keys.mlkemPub,
          deliveryKeysHash: keys.hash,
        },
        kind,
        senderUserId: BOB,
        senderDeviceId: BOB_DEVICE,
        body:
          kind === DEPOSIT_KIND.INTRO_HANDSHAKE
            ? introHandshakeBody("reply.token", new Uint8Array([ENVELOPE_HANDSHAKE, 7]))
            : new Uint8Array([ENVELOPE_RATCHET, 7]),
        tell: DEPOSIT_TELL.NOTHING,
      }),
    );

  function page(p: DepositPipeline, seqs: Array<[number, "intro" | "contact"]>) {
    const deposits = seqs.map(
      ([seq, door]) =>
        ({
          seq,
          blob: blobOf(door === "intro" ? DEPOSIT_KIND.INTRO_HANDSHAKE : DEPOSIT_KIND.RATCHET),
          deposited_min: NOW_MIN,
          door_kind: door,
        }) as ServedDeposit,
    );
    server.deposits.push(...deposits);
    return p.processPage(MAILBOX, deposits as never);
  }

  const dropped = (why: string) =>
    info.mock.calls.some(
      ([line, fields]) => line === "mailbox.event_dropped" && fields?.why === why,
    );

  it("a cancel through the intro door reaches its applier; a close there is misplaced", async () => {
    const p = pipeline(
      new Map<number, DeliveryEventType>([
        [10, "dm.cancel"],
        [11, "dm.close"],
      ]),
    );
    await page(p, [
      [10, "intro"],
      [11, "intro"],
    ]);
    // MUTATION: dm.cancel left out of the intro handshake's events — dropped DEPOSIT_KIND_MISPLACED.
    expect(journal).toEqual(["dm.cancel"]);
    expect(dropped("DEPOSIT_KIND_MISPLACED")).toBe(true);
  });

  it("an accept of an erased conversation reaches its applier; a close of one does not", async () => {
    await f.db.runInTransaction(tx =>
      armConversationWipe(tx, {
        conversationId: CONV,
        userId: "11111111-1111-4111-8111-111111111111",
        reason: "deleted",
        markSelfLeft: true,
      }),
    );
    const p = pipeline(
      new Map<number, DeliveryEventType>([
        [10, "dm.accept"],
        [11, "dm.close"],
      ]),
    );
    await page(p, [
      [10, "contact"],
      [11, "contact"],
    ]);
    // MUTATION: dm.accept not let through — the crossing accept is never answered.
    expect(journal).toEqual(["dm.accept"]);
    expect(dropped("conversation-erased")).toBe(true);
  });
});
