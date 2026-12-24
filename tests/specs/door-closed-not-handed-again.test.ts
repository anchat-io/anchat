/**
 * A door answered DOOR_CLOSED is never handed out again (the
 * Seeker): after an own device was removed the profile root was re-granted to every
 * contact, and the grant to one contact threw on every pass
 * `delivery: door … was closed and handed out again`.
 *
 * Two ways the same door came back, each held here with the REAL DoorKeeper behind the
 * REAL DepositScheduler (over a real LocalDb):
 *  (a) `openDoorFor` read the contact through the READ connection, which may still
 *      answer the record from before the `markClosed` that just committed on the write
 *      connection — modelled by a read connection frozen before the run;
 *  (b) the door was the peer's INTRO door (all contact doors closed, the grant is a
 *      first contact's event), and `markClosed` marked `doors_from_peer` only.
 *
 * And the plane's answer for an account that vanished: the device acts on the proof and
 * the act is refused by that name, at the plan's device read and at the seal's.
 */
import { DatabaseSync } from "node:sqlite";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { addW1Tables, RecordListDouble, RecordsDouble } from "../helpers/w1Relations";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { mergeRecord, type ContactBody as RecordContact } from "@/data/crypto/v2/accountRecord";
import { DepositScheduler } from "@/infrastructure/delivery/DepositScheduler";
import { DoorKeeper, readContact, type ContactBody } from "@/infrastructure/delivery/doorKeeper";
import { transportDoorSource } from "@/infrastructure/delivery/accountDelivery";
import {
  registerDmOp,
  resetDeliveryRegistry,
  type DeliveryDevice,
  type PeerJobsOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const NOW = Date.UTC(2026, 10, 19, 11);
const NOW_MIN = Math.floor(NOW / 60_000);
const hex = (n: number) => n.toString(16).padStart(32, "0");
const CONTACT_DOOR = hex(0xc1);
const INTRO_DOOR = hex(0x4e);
const REPLY_DOOR = hex(0xd1);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 3_000) {
  for (let i = 0; i < ms / 10 && !(await check()); i++) await sleep(10);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
let records: RecordsDouble;
let heard: PeerJobsOutcome[];
let errors: string[];
let vanished: Array<{ userId: string; proof: unknown }>;
let scheduler: DepositScheduler | null;
/** The read connection's view: null reads the live database. */
let frozen: DatabaseSync | null;

/** The read connection as the lag leaves it: a copy of the records taken at `freezeReads`. */
function freezeReads(): void {
  const copy = new DatabaseSync(":memory:");
  const ddl = f.raw
    .prepare(`SELECT sql FROM sqlite_master WHERE name = 'account_records_local'`)
    .get() as { sql: string };
  copy.exec(ddl.sql);
  const rows = f.raw.prepare(`SELECT * FROM account_records_local`).all() as Array<
    Record<string, string | number>
  >;
  for (const r of rows) {
    const cols = Object.keys(r);
    copy
      .prepare(
        `INSERT INTO account_records_local (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
      )
      .run(...cols.map(c => r[c]));
  }
  frozen = copy;
}

function readConnection() {
  const via = () => frozen;
  return {
    get: async <T>(sql: string, args: readonly (string | number | null)[] = []) => {
      const db = via();
      return db
        ? ((db.prepare(sql).get(...(args as never[])) as T | undefined) ?? null)
        : f.db.get<T>(sql, args);
    },
    getAll: async <T>(sql: string, args: readonly (string | number | null)[] = []) => {
      const db = via();
      return db ? (db.prepare(sql).all(...(args as never[])) as T[]) : f.db.getAll<T>(sql, args);
    },
  };
}

function keeper(): DoorKeeper {
  const reads = readConnection();
  return new DoorKeeper({
    db: {
      ...reads,
      getFresh: <T>(sql: string, args?: readonly (string | number | null)[]) =>
        f.db.getFresh<T>(sql, args as never),
      getAllFresh: <T>(sql: string, args?: readonly (string | number | null)[]) =>
        f.db.getAllFresh<T>(sql, args as never),
      runInTransaction: fn => f.db.runInTransaction(tx => fn(tx as never)),
    },
    records,
    recordList: new RecordListDouble(reads as never),
    rpc: { invoke: async () => Promise.reject(new Error("no rpc here")) },
    outbox: { enqueue: async () => ({ outbox_id: "unused" }) },
    selfUserId: ME,
    deviceId: "me-this",
    isPrimary: async () => true,
    ghostTrailOn: async () => false,
    republishDirectory: async () => undefined,
    recordsRoot: { withRoot: async work => work(new Uint8Array(32)) },
    ownDeviceIds: async () => new Set(["me-this"]),
    ownStanding: async () => ({ primary: true, ownDeviceIds: new Set(["me-this"]) }),
    heldPeerRosterVersion: async () => null,
    peerRosterDeviceIds: async () => null,
    timing: { doorEpochMs: 3 * 24 * 3600 * 1000 },
    now: () => NOW,
    serverNowMs: () => NOW,
    serverTimeMeasured: () => true,
  });
}

const bobDevices: DeliveryDevice[] = [{ deviceId: "bob-1", mailboxId: hex(1) }];

interface Script {
  /** Doors whose `door.keys` read (the plan's device list) answers with this error. */
  keysRefused?: Map<string, RpcError>;
  /** The seal's `door.keys` read answers with this error. */
  sealRefused?: RpcError;
  /** What the vanish judge makes of the proof; default: it verified. */
  vanishVerdict?: "vanished" | "unverifiable";
}

function build(s: Script): DepositScheduler {
  return new DepositScheduler({
    db: f.db,
    outbox,
    jobs,
    doors: transportDoorSource(keeper()),
    targets: {
      devicesOf: async (_userId, d) => {
        const refusal = d ? s.keysRefused?.get(d.doorId) : undefined;
        if (refusal) throw refusal;
        return bobDevices;
      },
      targetOf: async (userId, deviceId) => {
        if (s.sealRefused) throw s.sealRefused;
        return {
          userId,
          deviceId,
          credentialSuite: 1,
          deliveryX25519Pub: new Uint8Array(32),
          deliveryMlkemPub: new Uint8Array(1184),
          deliveryKeysHash: new Uint8Array(32),
          mailboxId: hex(1),
          prekeyBundle: {} as never,
        };
      },
    },
    sealer: {
      sealDepositFor: async (_tx, _body, _target, _self, how) => ({
        blob: new Uint8Array([1]),
        kind: how.firstContact ? DEPOSIT_KIND.INTRO_HANDSHAKE : DEPOSIT_KIND.RATCHET,
        sessionId: "s-1",
        raiseAnchor: async () => undefined,
      }),
      needsOneTimePrekey: async () => false,
      holdsUnansweredSession: async () => false,
      refusalOf: () => null,
      rosterProofFor: async () => null,
    },
    selfSealContext: async () => ({
      deviceSigningKey: new Uint8Array(64),
      ownRosterVersion: 1,
      serverNowMs: NOW,
    }),
    vanished: {
      vanished: async input => {
        vanished.push(input);
        return s.vanishVerdict ?? "vanished";
      },
    },
    introTokens: {
      take: async () => ({ token: "t" }) as never,
      landed: () => undefined,
      refused: () => undefined,
    },
    addressed: { record: async () => undefined },
    pool: { call: async () => ({ deduped: false }) },
    ownSeal: {
      seal: async bytes => Buffer.from(bytes).toString("base64"),
      open: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
    },
    selfUserId: ME,
    selfDeviceId: async () => "me-this",
    maxAttempts: 3,
    backoffMs: [5, 10, 20],
    kick: () => {},
    uniform: () => 0,
  });
}

/** BOB as the Seeker held him: an active contact, with the doors named. */
async function holdBob(opts: { contactOpen: boolean; intro: boolean }): Promise<void> {
  const contact: ContactBody = {
    conversation_id: "dm-bob",
    generation: 1,
    state: "active",
    state_at: NOW - 1000,
    doors_from_peer: [
      {
        door_id: CONTACT_DOOR,
        token: "contact.mac",
        expires_min: NOW_MIN + 5000,
        issuer_device: "bob-1",
        ...(opts.contactOpen ? {} : { closed_at: NOW - 500 }),
      },
    ],
    doors_to_peer: [
      {
        door_id: REPLY_DOOR,
        token: "reply.mac",
        expires_min: NOW_MIN + 5000,
        issued_by_device: "me-this",
        handed_at: NOW - 2000,
      },
    ],
    ...(opts.intro
      ? { peer_intro: { door_id: INTRO_DOOR, token: "intro.mac", expires_min: NOW_MIN + 5000 } }
      : {}),
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: NOW - 1000 },
  };
  await f.db.runInTransaction(tx => records.put("contact", BOB, contact, tx));
}

async function queueGrant(): Promise<OutboxRow> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "dm.control",
      idempotency_key: "g1",
      payload: { type: "profile.grant", peer_user_id: BOB },
    }),
  );
  await outbox.claimForStart(outbox_id);
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

const closedOnServer = () =>
  new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });

beforeEach(async () => {
  f = await makeLocalDb();
  addW1Tables(f.raw);
  outbox = new OutboxRepository(f.db as never, ME);
  jobs = new DepositJobRepository(f.db as never);
  records = new RecordsDouble(ME, () => NOW);
  heard = [];
  errors = [];
  vanished = [];
  scheduler = null;
  frozen = null;
  jest.spyOn(logger, "error").mockImplementation((msg: string, err?: unknown) => {
    errors.push(`${msg} ${err instanceof Error ? err.message : ""}`);
  });
  // The profile root's re-grant: one first contact's event to one peer, no own copy.
  registerDmOp("dm.control", {
    plan: async () => ({
      event: { type: "profile.grant", eventId: "g1", body: new Uint8Array([7]) },
      peers: [BOB],
      ownCopy: false,
      position: 1,
    }),
    onPeerJobsSettled: async (_row, outcome) => {
      heard.push(outcome);
    },
  });
});
afterEach(async () => {
  await scheduler?.stop();
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  frozen?.close();
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("a closed door is never handed out again", () => {
  it("(b) the peer's intro door answered DOOR_CLOSED is marked, and the grant waits for a door", async () => {
    // Every contact door already closed (a Forget closed them): the grant goes to the intro door.
    await holdBob({ contactOpen: false, intro: true });
    const row = await queueGrant();
    scheduler = build({ keysRefused: new Map([[INTRO_DOOR, closedOnServer()]]) });
    await scheduler.run(row);

    // MUTATION: `markClosed` maps `doors_from_peer` only — the intro door is handed out again
    // and the row throws `was closed and handed out again` (this spec's errors / job state fail).
    expect(errors.filter(e => e.includes("handed out again"))).toEqual([]);
    const held = await jobs.ofOutbox(row.outbox_id, "fresh");
    expect(held.map(j => j.state)).toEqual(["AWAITING_DOOR"]);
    const contact = await readContact(f.db, BOB);
    expect(contact?.peer_intro?.closed_at).toBe(NOW);
    expect((await outbox.findById(row.outbox_id))?.status).toBe("PENDING");

    // A second pass asks the closed intro door nothing: the grant still waits, said by name.
    const again = await queueAgain(row);
    await scheduler.run(again);
    expect(errors).toEqual([]);
    expect((await jobs.ofOutbox(row.outbox_id, "fresh")).map(j => j.state)).toEqual([
      "AWAITING_DOOR",
    ]);
  });

  it("(a) the door closed on the write connection is not read back from a lagging read connection", async () => {
    await holdBob({ contactOpen: true, intro: false });
    // The read connection still answers the record from before the close.
    freezeReads();
    const row = await queueGrant();
    scheduler = build({ keysRefused: new Map([[CONTACT_DOOR, closedOnServer()]]) });
    await scheduler.run(row);

    // MUTATION: `openDoorFor` reads through `this.deps.db` (the read connection) — the contact
    // door just closed comes back and the row throws `was closed and handed out again`.
    expect(errors.filter(e => e.includes("handed out again"))).toEqual([]);
    expect((await jobs.ofOutbox(row.outbox_id, "fresh")).map(j => j.state)).toEqual([
      "AWAITING_DOOR",
    ]);
  });

  it("a closed intro door stays closed through a merge: a sibling's open copy cannot reopen it", async () => {
    const intro = { door_id: INTRO_DOOR, token: "intro.mac", expires_min: NOW_MIN + 5000 };
    const base: RecordContact = {
      conversation_id: "dm-bob",
      generation: 1,
      state: "active",
      state_at: 1,
      doors_from_peer: [],
      doors_to_peer: [],
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
    };
    const closed = { ...base, peer_intro: { ...intro, closed_at: NOW } };
    const open = { ...base, peer_intro: intro };
    const ctx = { nowMs: NOW, ownDeviceId: "me-this" };
    const rec = (body: RecordContact, setAt: number) => ({
      kind: "contact" as const,
      key: BOB,
      setAt,
      body,
    });
    // MUTATION: the merge keeps the intro of the larger expiry only — the sibling's open copy
    // (newer clock, same door) wins and the closed door is asked again.
    for (const [a, b] of [
      [rec(closed, 1), rec(open, 2)],
      [rec(open, 2), rec(closed, 1)],
    ] as const) {
      expect((mergeRecord(a, b, ctx).body as RecordContact).peer_intro?.closed_at).toBe(NOW);
    }
  });
});

describe("an account that vanished is acted on, never thrown on every pass", () => {
  const vanishedAnswer = () =>
    new RpcError({
      code: "ACCOUNT_VANISHED",
      message: "vanished",
      retryable: false,
      details: { proof: { statement: "s" } },
    });

  it("at the plan's device read: the proof is handed on and the act is refused by name", async () => {
    await holdBob({ contactOpen: true, intro: false });
    const row = await queueGrant();
    scheduler = build({ keysRefused: new Map([[CONTACT_DOOR, vanishedAnswer()]]) });
    await scheduler.run(row);

    // MUTATION: ACCOUNT_VANISHED rethrown at the plan — `delivery.row_failed` on every pass.
    expect(errors).toEqual([]);
    expect(vanished).toEqual([{ userId: BOB, proof: { statement: "s" } }]);
    const settled = await outbox.findById(row.outbox_id);
    expect(settled?.status).toBe("FAILED");
    expect(settled?.failed_reason).toBe("account-vanished");
    expect(heard).toEqual(["refused"]);
  });

  it("at the seal's keys read: the proof is handed on and the copy is refused by name", async () => {
    await holdBob({ contactOpen: true, intro: false });
    const row = await queueGrant();
    scheduler = build({ sealRefused: vanishedAnswer() });
    await scheduler.run(row);
    await until(async () => (await outbox.findById(row.outbox_id))?.status === "FAILED");

    // MUTATION: the seal's ACCOUNT_VANISHED refused as a bare code — the device never learns
    // the account vanished (`vanished` stays empty).
    expect(vanished).toEqual([{ userId: BOB, proof: { statement: "s" } }]);
    expect((await outbox.findById(row.outbox_id))?.failed_reason).toBe("account-vanished");
    expect(heard).toEqual(["refused"]);
  });

  it("an unverifiable proof at the plan ends nothing: the row is retried by name, not failed", async () => {
    await holdBob({ contactOpen: true, intro: false });
    const row = await queueGrant();
    scheduler = build({
      keysRefused: new Map([[CONTACT_DOOR, vanishedAnswer()]]),
      vanishVerdict: "unverifiable",
    });
    await scheduler.run(row);
    // MUTATION: refused whatever the verdict — the server's unproved word fails the send for good.
    const after = await outbox.findById(row.outbox_id);
    expect(after?.status).not.toBe("FAILED");
    expect(after?.attempts).toBe(1);
    expect(heard).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("an unverifiable proof at the seal ends nothing: the copy spends an attempt and waits", async () => {
    await holdBob({ contactOpen: true, intro: false });
    const row = await queueGrant();
    scheduler = build({ sealRefused: vanishedAnswer(), vanishVerdict: "unverifiable" });
    const run = scheduler.run(row);
    await until(async () =>
      (await jobs.ofOutbox(row.outbox_id, "fresh")).some(j => j.attempts > 0),
    );
    // MUTATION: `markRefused` whatever the verdict — the copy is refused account-vanished.
    const held = await jobs.ofOutbox(row.outbox_id, "fresh");
    expect(held.map(j => j.state)).not.toContain("REFUSED");
    expect(held[0].attempts).toBeGreaterThan(0);
    await scheduler.stop();
    await run;
    expect((await outbox.findById(row.outbox_id))?.failed_reason).not.toBe("account-vanished");
  });
});

/** The row as the outbox hands it back for its next pass. */
async function queueAgain(row: OutboxRow): Promise<OutboxRow> {
  await outbox.claimForStart(row.outbox_id);
  return (await outbox.findById(row.outbox_id)) as OutboxRow;
}
