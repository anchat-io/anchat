/**
 * A contact's event that overtakes its own accept waits for it.
 *
 * The scar: a friendship by QR. The iPhone asked (`dm.request`), the Seeker accepted (`dm.accept`)
 * and, as a new contact, announced its wallet addresses (`wallets`). The iPhone applied the
 * announcement BEFORE the accept, while it still held the relation `requested_out`; the applier
 * answered "not a contact" and dropped it. The Seeker announces again only when its addresses
 * change, so the iPhone never held them.
 *
 * The rule (`contactStanding`): a contact-only event from the party this account ASKED is "not
 * yet", kept OPENED (`contact-pending`, its session already stepped) and applied when the accept
 * is applied; a relation that ends instead refuses it by name at that apply; anyone else is
 * refused at once, as before.
 *
 * The REAL pipeline, waiting and replay repositories over the asker's SQLite, and the REAL contact
 * appliers and planners of two parties (`w1Party`); the opener is scripted (it hands back the
 * event the acceptor's planner made for each seq).
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { announceWallets } from "@/core/use-cases/wallets/contactWallets";
import { announceTierChanged } from "@/core/use-cases/dm/contactSignals";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { CONTACT_WAITS_DUE } from "@/data/repositories/DepositWaitingRepository";
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type ControlRead,
  type DmEventType,
  type OpenedDmEvent,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { projectRecord } from "@/infrastructure/records/recordProjections";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  contactState,
  deliver,
  goLive,
  makeParty,
  testOwnSeal,
  type Party,
} from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const MAILBOX = "0123456789abcdef0123456789abcdef";
const SENDER_DEVICE = "b".repeat(64);
const SOL = "So1anaAddre55So1anaAddre55So1anaAddre55";
const ETH = "0x00000000000000000000000000000000000000aa";
const keys = deliveryKeyFromSecrets(
  1,
  new Uint8Array(32).fill(0x41),
  new Uint8Array(64).fill(0x42),
);
const NOW_MIN = Math.floor(Date.now() / 60_000);

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

/** The test codec read back (`w1Party`'s): a JSON control as its fields. */
function readBody(type: DmEventType, bytes: Uint8Array): ControlRead {
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  return {
    type: type as ControlRead["type"],
    eventId: (parsed.event_id as string | undefined) ?? null,
    conversationId: (parsed.conversation_id as string | undefined) ?? null,
    fields: parsed,
    inner: null,
    plaintext: bytes,
    suite: 1,
  };
}

/** The events `from` queued for `to` and not delivered, as its planner makes them, in queue order. */
async function plannedFor(from: Party, to: Party): Promise<OpenedDmEvent[]> {
  const out: OpenedDmEvent[] = [];
  for (const q of from.queued) {
    if (q.delivered || !from.planners.has(q.op)) continue;
    if ((q.payload as { peer_user_id?: string }).peer_user_id !== to.userId) continue;
    q.delivered = true;
    const row = {
      outbox_id: q.outbox_id,
      op: q.op,
      idempotency_key: q.idempotency_key,
      payload: JSON.stringify(q.payload),
      conversation_id: q.conversation_id ?? null,
      user_id: from.userId,
    };
    const plan = await from.db.runInTransaction(tx =>
      from.planners.get(q.op)!.plan(row as never, tx as never),
    );
    out.push({
      type: plan.event.type,
      eventId: plan.event.eventId,
      conversationId: plan.event.conversationId,
      body: readBody(plan.event.type as DmEventType, plan.event.body),
      sender: { userId: from.userId, deviceId: from.deviceId },
      depositedMin: NOW_MIN,
      mailboxSeq: 0,
      depositKind: DEPOSIT_KIND.RATCHET,
      doorKind: "contact",
    } as OpenedDmEvent);
  }
  return out;
}

/** The asker's pipeline: the real one over its database, the opener handing back `bySeq`. */
function pipelineOf(A: Party, senderUserId: string, bySeq: Map<number, OpenedDmEvent>) {
  return new DepositPipeline({
    db: A.db as never,
    opener: {
      open: async ({ mailboxSeq }) => ({
        kind: "event",
        event: { ...bySeq.get(mailboxSeq)!, mailboxSeq },
      }),
      reverify: async () => {
        throw new Error("a kept contact event is applied again, never reverified");
      },
    },
    senderUnknown: () => {
      throw new Error("the sender's roster is held");
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => true,
      readReplyDoor: async () => ({ userId: senderUserId, rosterCurrent: true }),
    },
    waiting: new DepositWaitingRepository(A.db as never),
    seen: new DmEventsSeenRepository(A.db as never),
    ownSeal: testOwnSeal,
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async () => {
      throw new Error("nothing is held unopened here");
    },
    currentMailbox: async () => MAILBOX,
  });
}

function page(p: DepositPipeline, senderUserId: string, seqs: number[]) {
  return p.processPage(
    MAILBOX,
    seqs.map(seq => ({
      seq,
      blob: toBase64(
        sealDeposit({
          suite: 1,
          mailboxId: MAILBOX,
          recipient: {
            x25519Pub: keys.x25519Pub,
            mlkemPub: keys.mlkemPub,
            deliveryKeysHash: keys.hash,
          },
          kind: DEPOSIT_KIND.RATCHET,
          senderUserId,
          senderDeviceId: SENDER_DEVICE,
          body: new Uint8Array([ENVELOPE_RATCHET, 7]),
          tell: DEPOSIT_TELL.NOTHING,
        }),
      ),
      deposited_min: NOW_MIN,
      door_kind: "contact",
    })) as never,
  );
}

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAROL = "44444444-4444-4444-8444-444444444444";

const walletsOf = (p: Party, of: string) =>
  p.db.raw
    .prepare(`SELECT chain_type, wallet_address FROM wallets WHERE user_id = ? ORDER BY chain_type`)
    .all(of) as Array<{ chain_type: string; wallet_address: string }>;
const waits = (p: Party) =>
  p.db.raw
    .prepare(`SELECT form, reason, sender_user_id, created_ms FROM deposits_waiting`)
    .all() as Array<{ form: string; reason: string; sender_user_id: string; created_ms: number }>;
const said = (level: "info" | "warn", line: string, fields: Record<string, unknown>) =>
  (logger[level] as jest.Mock).mock.calls.some(
    ([l, f]) => l === line && Object.entries(fields).every(([k, v]) => f?.[k] === v),
  );

/** Bob's own addresses and settings, as signup left them: what his announcement says. */
function giveAddresses(B: Party): void {
  const ins = B.db.raw.prepare(
    `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES (?, ?, ?, ?, ?, 't')`,
  );
  ins.run("w1", B.userId, "SOL", SOL, 1);
  ins.run("w2", B.userId, "ETH", ETH, 0);
  B.db.raw
    .prepare(`INSERT INTO user_settings (user_id, wallet_cloak_enabled) VALUES (?, 0)`)
    .run(B.userId);
}

const announce = (B: Party) =>
  announceWallets({
    db: B.db as never,
    outbox: B.deps.outbox,
    doors: B.doors,
    selfUserId: B.userId,
    own: { tier: async () => "PREMIUM" },
  });

describe("a contact's event ahead of its accept", () => {
  let A: Party;
  let B: Party;
  let conversationId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    resetDeliveryRegistry();
    A = makeParty(ALICE);
    B = makeParty(BOB);
    await goLive(A);
    await goLive(B);
    for (const [type, applier] of A.appliers) registerDmEvent(type, applier);
    ({ conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    ));
    await deliver(A, B);
    giveAddresses(B);
    await acceptDm({ conversationId }, B.deps);
    // The new contact announces: its addresses go out beside the accept.
    expect(await announce(B)).toEqual({ told: 1, unchanged: 0 });
  });
  afterEach(() => resetDeliveryRegistry());

  /** Bob's deposits, numbered so that his announcement comes FIRST, then the accept's rows. */
  async function announcementFirst(): Promise<{
    bySeq: Map<number, OpenedDmEvent>;
    seqs: number[];
  }> {
    const events = await plannedFor(B, A);
    const wallets = events.filter(e => e.type === "wallets");
    expect(wallets).toHaveLength(1);
    const ordered = [...wallets, ...events.filter(e => e.type !== "wallets")];
    expect(ordered.map(e => e.type)).toContain("dm.accept");
    const bySeq = new Map(ordered.map((e, i) => [i + 1, e] as const));
    return { bySeq, seqs: [...bySeq.keys()] };
  }

  it("the announcement applied before the accept is kept, then stored when the accept lands", async () => {
    const { bySeq, seqs } = await announcementFirst();
    const p = pipelineOf(A, B.userId, bySeq);
    // The announcement alone first: the relation is still the one Alice asked for.
    await page(p, B.userId, [seqs[0]]);
    expect(contactState(A, B.userId)?.state).toBe("requested_out");
    // MUTATION (contactStanding answers `requested_out` as not-a-contact): dropped, no row, and
    //   the addresses below never arrive.
    expect(waits(A)).toEqual([
      expect.objectContaining({ form: "opened", reason: "contact-pending", sender_user_id: BOB }),
    ]);
    expect(said("info", "dm_event.awaits_accept", { type: "wallets" })).toBe(true);
    expect(said("warn", "dm_event.not_permitted", { type: "wallets" })).toBe(false);
    expect(walletsOf(A, B.userId)).toEqual([]);

    // The accept and its hand-over land: the kept announcement is made due in that transaction,
    // and the transport is told to apply the parked lane.
    await page(p, B.userId, seqs.slice(1));
    expect(contactState(A, B.userId)?.state).toBe("active");
    // MUTATION (not released in the accept's handler): no command, the row waits out the round.
    expect(A.db.emitted.some(e => e.topic === CONTACT_WAITS_DUE)).toBe(true);
    // What `wireDelivery` does on the command.
    await p.applyParked();
    expect(walletsOf(A, B.userId)).toEqual([
      { chain_type: "ETH", wallet_address: ETH },
      { chain_type: "SOL", wallet_address: SOL },
    ]);
    expect(waits(A)).toEqual([]);
  });

  it("a burst from one sender keeps ONE row per type: the highest wallets version, the latest of the rest", async () => {
    // Bob's addresses change and he announces again (a higher version), and his tier moves.
    const NEW_SOL = "NewSo1anaAddre55NewSo1anaAddre55NewSo1";
    B.db.raw
      .prepare(`UPDATE wallets SET wallet_address = ? WHERE user_id = ? AND chain_type = 'SOL'`)
      .run(NEW_SOL, B.userId);
    expect(await announce(B)).toEqual({ told: 1, unchanged: 0 });
    await announceTierChanged({ db: B.db as never, outbox: B.deps.outbox, doors: B.doors });
    const events = await plannedFor(B, A);
    const [older, newer] = events.filter(e => e.type === "wallets");
    const versionOf = (e: OpenedDmEvent) => (e.body as ControlRead).fields!.version as number;
    expect(versionOf(newer)).toBeGreaterThan(versionOf(older));
    const tier = events.find(e => e.type === "tier.changed")!;
    const want = (n: number): OpenedDmEvent => ({
      ...tier,
      type: "wallets.want",
      eventId: `${n}`.repeat(32).slice(0, 32),
      body: readBody("wallets.want", new TextEncoder().encode(JSON.stringify({}))),
    });
    const again = (e: OpenedDmEvent, n: number): OpenedDmEvent => ({
      ...e,
      eventId: `${n}`.repeat(32).slice(0, 32),
    });
    // The newer answer first, the older one overtaken on the way after it, then repeats.
    const burst = [newer, older, tier, again(tier, 7), want(8), want(9)];
    const rest = events.filter(e => e.type !== "wallets" && e.type !== "tier.changed");
    const bySeq = new Map([...burst, ...rest].map((e, i) => [i + 1, e] as const));
    const p = pipelineOf(A, B.userId, bySeq);
    await page(p, B.userId, [1, 2, 3, 4, 5, 6]);
    const kept = A.db.raw
      .prepare(
        `SELECT json_extract(payload, '$.contact_slot.type') AS type,
                json_extract(payload, '$.contact_slot.version') AS version, mailbox_seq
           FROM deposits_waiting WHERE reason = 'contact-pending' ORDER BY type`,
      )
      .all();
    // MUTATION (every event kept, `takeContactSlot` answering keep): six rows, re-sealed every
    //   round for the retention.
    // MUTATION (the newest by arrival): the older wallets (seq 2) replaces the newer (seq 1).
    expect(kept).toEqual([
      { type: "tier.changed", version: null, mailbox_seq: 4 },
      { type: "wallets", version: versionOf(newer), mailbox_seq: 1 },
      { type: "wallets.want", version: null, mailbox_seq: 6 },
    ]);
    expect(said("info", "mailbox.event_dropped", { why: "contact-pending-superseded" })).toBe(true);
    // The accept lands: the newest answer's addresses are the ones stored.
    await page(p, B.userId, [...bySeq.keys()].slice(6));
    await p.applyParked();
    expect(walletsOf(A, B.userId)).toEqual([
      { chain_type: "ETH", wallet_address: ETH },
      { chain_type: "SOL", wallet_address: NEW_SOL },
    ]);
    expect(A.forgotTiers).toEqual([B.userId]);
    expect(waits(A)).toEqual([]);
  });

  it("still asked at the round, it waits again with its first arrival's age (the retention bounds it)", async () => {
    const { bySeq, seqs } = await announcementFirst();
    const p = pipelineOf(A, B.userId, bySeq);
    await page(p, B.userId, [seqs[0]]);
    const first = waits(A)[0].created_ms;
    A.db.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await p.retryWaiting();
    expect(waits(A)).toEqual([
      expect.objectContaining({ reason: "contact-pending", created_ms: first }),
    ]);
    expect(walletsOf(A, B.userId)).toEqual([]);
  });

  it("the relation closed instead: the kept announcement is refused by name, nothing stored", async () => {
    const { bySeq, seqs } = await announcementFirst();
    const p = pipelineOf(A, B.userId, bySeq);
    await page(p, B.userId, [seqs[0]]);
    expect(waits(A)).toHaveLength(1);
    // Alice cancels her request before the accept reaches her.
    await closeDm({ conversationId, reason: "cancelled" }, A.deps);
    expect(contactState(A, B.userId)?.state).not.toBe("requested_out");
    A.db.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await p.retryWaiting();
    // MUTATION (a closed relation read as awaiting-accept): it is kept again, for the retention.
    expect(waits(A)).toEqual([]);
    expect(said("warn", "dm_event.not_permitted", { type: "wallets" })).toBe(true);
    expect(walletsOf(A, B.userId)).toEqual([]);
  });
});

describe("anyone else is refused at once, as before", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetDeliveryRegistry();
  });
  afterEach(() => resetDeliveryRegistry());

  it("an account with no relation: no wait, refused by name", async () => {
    const A = makeParty(ALICE);
    for (const [type, applier] of A.appliers) registerDmEvent(type, applier);
    const event = {
      type: "wallets",
      eventId: "e".repeat(32),
      body: readBody(
        "wallets",
        new TextEncoder().encode(
          JSON.stringify({ addresses: { SOL }, version: 1, event_id: "e".repeat(32) }),
        ),
      ),
      sender: { userId: CAROL, deviceId: "dev-carol" },
      depositedMin: NOW_MIN,
      mailboxSeq: 1,
      depositKind: DEPOSIT_KIND.RATCHET,
    } as OpenedDmEvent;
    const p = pipelineOf(A, CAROL, new Map([[1, event]]));
    await page(p, CAROL, [1]);
    // MUTATION (no relation read as awaiting-accept): a stranger's events are kept for a month.
    expect(waits(A)).toEqual([]);
    expect(said("warn", "dm_event.not_permitted", { type: "wallets" })).toBe(true);
    expect(walletsOf(A, CAROL)).toEqual([]);
  });

  it("the transport applies the parked lane on the accept's command, and unsubscribes", () => {
    const wire = require("fs").readFileSync(
      require("path").join(__dirname, "../../src/infrastructure/delivery/wireDelivery.ts"),
      "utf8",
    ) as string;
    // MUTATION: no subscription — the kept announcement waits out the ten-minute round.
    expect(wire).toContain("declareCommand(CONTACT_WAITS_DUE)");
    expect(wire).toMatch(/on\(CONTACT_WAITS_DUE[\s\S]*applyParked\(\)/);
    expect(wire).toContain("offContact()");
  });
});

describe("a relation laid active by the contact record releases the waits (a sibling's accept)", () => {
  const keptRow = (db: TestDb, sender: string) =>
    db.raw
      .prepare(
        `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload,
            sender_user_id, reason, next_try_ms, created_ms)
         VALUES ('w1', 1, 1, 'opened', NULL, ?, ?, 'contact-pending', ?, 1)`,
      )
      .run(
        JSON.stringify({ sealed_event: "s", contact_slot: { type: "wallets", version: 1 } }),
        sender,
        Number.MAX_SAFE_INTEGER,
      );
  const lay = (db: TestDb, state: string) =>
    db.runInTransaction(tx =>
      projectRecord(
        {
          recordId: "r1",
          kind: "contact",
          key: BOB,
          version: 1,
          setAt: 1,
          // A co-member's conversation id names no DM: nothing of a DM is laid beside it.
          body: {
            conversation_id: "co-member:x",
            generation: 1,
            state,
            state_at: 1,
            doors_from_peer: [],
            doors_to_peer: [],
          } as never,
        },
        ALICE,
        {} as never,
        tx as never,
        "laid",
      ),
    );
  const due = (db: TestDb) =>
    (db.raw.prepare(`SELECT next_try_ms FROM deposits_waiting`).get() as { next_try_ms: number })
      .next_try_ms;

  it("laid active: the peer's kept events are due in that transaction, and the parked lane is told", async () => {
    const db = makeTestDb();
    keptRow(db, BOB);
    await lay(db, "active");
    // MUTATION (not released in the projection): the row waits for the ten-minute round.
    expect(due(db)).toBeLessThanOrEqual(Date.now());
    expect(db.emitted.some(e => e.topic === CONTACT_WAITS_DUE)).toBe(true);
  });

  it("laid still asked: nothing is released", async () => {
    const db = makeTestDb();
    keptRow(db, BOB);
    await lay(db, "requested_out");
    expect(due(db)).toBe(Number.MAX_SAFE_INTEGER);
    expect(db.emitted.some(e => e.topic === CONTACT_WAITS_DUE)).toBe(false);
  });
});
