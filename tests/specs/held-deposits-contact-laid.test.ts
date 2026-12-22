/**
 * A new contact's first message opens on the account's other device as soon as the contact's
 * record arrives there.
 *
 * Seen on two phones: account A on an iPhone and a Pixel (in the background). A asked B to be
 * friends; B accepted and wrote first. The Pixel received B's deposits (hand-overs, the accept,
 * the first message) BEFORE it knew B, and held them `no-roster`, asked again at the ten-minute
 * sweep. Seconds later it laid the contact record the iPhone wrote, carrying B's doors — and
 * nothing asked the held deposits again: the message showed ten minutes late.
 *
 *  - the `contact` projection raises `DOORS_CHANGED` for the peer when a record laid from
 *    another device brings an open door this device did not hold, and only then;
 *  - every retry pass, the first of a process included, wakes the waits filed with no door of
 *    their sender whose contact record, laid since they were last asked, holds an open one: a
 *    wake that died with the process is answered at once;
 *  - `mailbox.retry_pass` says the held rows standing and when the next one is asked.
 *
 * The real records sync, repository and projections over each device's SQLite, the real pipeline
 * and waiting repository on the Pixel; the records server is a map, the opener scripted.
 */
import type { ContactBody, DoorFromPeer } from "@/data/crypto/v2/accountRecord";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { DOORS_CHANGED } from "@/infrastructure/delivery/doorKeeper";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { projectRecord, type ProjectedRecord } from "@/infrastructure/records/recordProjections";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const A = "user-a-0000000000000000000000000001";
const B = "22222222-2222-4222-8222-222222222222";
const B_DEVICE = "b".repeat(64);
const DM = "dm-ab-0000-4000-8000-000000000001";
const MAILBOX = "0123456789abcdef0123456789abcdef";
const ROUND_MS = 10 * 60 * 1000;
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));

/** The Pixel's clock: it never moves toward the sweep in these specs. */
const T0 = Date.now();
const NOW_MIN = Math.floor(T0 / 60_000);

const door = (id: string, over: Partial<DoorFromPeer> = {}): DoorFromPeer => ({
  door_id: id,
  token: `tok-${id}`,
  expires_min: NOW_MIN + 7 * 24 * 60,
  issuer_device: B_DEVICE,
  received_at: T0,
  ...over,
});

const contactOf = (doors: DoorFromPeer[], state: ContactBody["state"] = "active"): ContactBody =>
  ({
    conversation_id: DM,
    generation: 1,
    state,
    state_at: T0,
    doors_from_peer: doors,
    doors_to_peer: [],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  }) as ContactBody;

/** The server's `account-records.*`: one row per record id, compare-and-set on its version. */
function recordServer(): Pick<RpcClient, "invoke"> & {
  rows: Map<string, { version: number; blob: string }>;
} {
  const rows = new Map<string, { version: number; blob: string }>();
  return {
    rows,
    invoke: (async (op: string, p: Record<string, unknown>) => {
      if (op === "account-record.put") {
        const id = p.record_id as string;
        const cur = rows.get(id);
        if ((cur?.version ?? 0) !== p.expected_version) {
          throw new RpcError({
            code: "RECORD_VERSION_CONFLICT" as never,
            message: "version",
            retryable: false,
            details: cur ? { version: cur.version, blob: cur.blob } : { version: 0 },
          });
        }
        const version = (cur?.version ?? 0) + 1;
        rows.set(id, { version, blob: p.blob as string });
        return { version };
      }
      if (op === "account-records.list") {
        const after = (p.after_record_id as string | undefined) ?? "";
        const ids = [...rows.keys()].filter(id => id > after).sort();
        const page = ids.slice(0, p.limit as number);
        return {
          records: page.map(id => ({ record_id: id, ...rows.get(id)! })),
          more: ids.length > page.length,
        };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
}

/** Every waiting record row of `h`, sent the way the flusher hands them over. */
async function flushRecords(f: LocalDbFixture, h: RecordsHarness): Promise<void> {
  const rows = f.raw
    .prepare(`SELECT * FROM outbox WHERE op = 'account-record.put' AND status = 'PENDING'`)
    .all() as unknown as OutboxRow[];
  for (const row of rows) {
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

/** The account's two devices over one records server. */
interface Account {
  server: ReturnType<typeof recordServer>;
  iphone: { f: LocalDbFixture; rec: RecordsHarness; clock: number };
  pixel: { f: LocalDbFixture; rec: RecordsHarness; clock: number };
  /** The `DOORS_CHANGED` the Pixel's commits raised, by the account they name. */
  doorsChanged: string[];
}

async function account(): Promise<Account> {
  const server = recordServer();
  const fi = await makeLocalDb();
  const fp = await makeLocalDb();
  const acc: Account = {
    server,
    iphone: { f: fi, rec: undefined as never, clock: T0 + 1_000 },
    pixel: { f: fp, rec: undefined as never, clock: T0 },
    doorsChanged: [],
  };
  acc.iphone.rec = makeRecords(fi, {
    userId: A,
    deviceId: "device-iphone",
    rpc: server,
    now: () => acc.iphone.clock,
  });
  acc.pixel.rec = makeRecords(fp, {
    userId: A,
    deviceId: "device-pixel",
    rpc: server,
    now: () => acc.pixel.clock,
  });
  fp.emitter.on(DOORS_CHANGED, payload => {
    acc.doorsChanged.push((payload as { userId: string }).userId);
  });
  // Both phones serve the account: their records are fetched.
  acc.iphone.rec.sync.start();
  acc.pixel.rec.sync.start();
  await acc.iphone.rec.settle();
  await acc.pixel.rec.settle();
  return acc;
}

/** The iPhone writes the contact record of B; the Pixel fetches the change and lays it. */
async function iphoneWrites(acc: Account, body: ContactBody): Promise<void> {
  await acc.iphone.f.db.runInTransaction(tx => acc.iphone.rec.sync.put("contact", B, body, tx));
  await flushRecords(acc.iphone.f, acc.iphone.rec);
  const recordId = [...acc.server.rows.keys()][0];
  await acc.pixel.rec.sync.noteChanged(recordId, acc.server.rows.get(recordId)!.version);
  await acc.pixel.rec.settle();
}

let info: jest.SpyInstance;
const logged = (name: string) => info.mock.calls.filter(([e]) => e === name).map(([, x]) => x);

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("a contact record laid from another device raises DOORS_CHANGED when it brings a door", () => {
  let acc: Account;
  beforeEach(async () => {
    acc = await account();
  });
  afterEach(async () => {
    await acc.iphone.f.close();
    await acc.pixel.f.close();
  });

  it("the first record with an open door raises it once for the peer; the same doors laid again raise nothing", async () => {
    await iphoneWrites(acc, contactOf([door("d1")]));
    // MUTATION (not raised): the held deposits of B wait out the ten-minute sweep.
    expect(acc.doorsChanged).toEqual([B]);

    // The iPhone changes the record but not its doors from B (the relation's state moves).
    acc.iphone.clock += 1_000;
    await iphoneWrites(acc, { ...contactOf([door("d1")]), state_at: T0 + 2_000 });
    expect(await acc.pixel.rec.sync.read("contact", B)).toMatchObject({ state_at: T0 + 2_000 });
    // MUTATION (raised on every lay, or the held body not passed to the projection): raised
    //   again for doors this device already held.
    expect(acc.doorsChanged).toEqual([B]);

    // A second door from B: a gain again.
    acc.iphone.clock += 1_000;
    await iphoneWrites(acc, contactOf([door("d1"), door("d2")]));
    expect(acc.doorsChanged).toEqual([B, B]);
  });

  it("a record that brings only a closed or expired door raises nothing", async () => {
    await iphoneWrites(acc, contactOf([]));
    expect(acc.doorsChanged).toEqual([]);
    acc.iphone.clock += 1_000;
    await iphoneWrites(
      acc,
      contactOf([door("d1", { closed_at: NOW_MIN }), door("d2", { expires_min: NOW_MIN - 1 })]),
    );
    // MUTATION (any door a gain): a door that cannot be read wakes what waits on its sender.
    expect(acc.doorsChanged).toEqual([]);
  });

  it("a local put raises nothing from the projection: the act that stored the door raises it", async () => {
    await acc.pixel.f.db.runInTransaction(tx =>
      acc.pixel.rec.sync.put("contact", B, contactOf([door("d1")]), tx),
    );
    // MUTATION (raised for a local put too): the door's own act and its projection raise it twice.
    expect(acc.doorsChanged).toEqual([]);
  });

  it("the projection alone: a gain over the body held before raises, the same body does not", async () => {
    const f = acc.pixel.f;
    const lay = (rec: Partial<ProjectedRecord>, origin: "laid" | "local" = "laid") =>
      f.db.runInTransaction(tx =>
        projectRecord(
          {
            recordId: "r1",
            kind: "contact",
            key: B,
            version: 1,
            setAt: T0 * 1024,
            body: contactOf([door("d1")]),
            ...rec,
          },
          A,
          {
            privacyExceptions: {
              writeOwnExempt: async () => undefined,
              deleteFromSync: async () => undefined,
            },
          } as never,
          tx,
          origin,
        ),
      );
    await lay({ before: contactOf([door("d1")]) });
    expect(acc.doorsChanged).toEqual([]);
    // A door held closed before and open in the record is not one: a closed door stays closed
    // (the merge keeps `closed_at`), so only a door id new among the open ones counts.
    await lay({ before: contactOf([]) }, "local");
    expect(acc.doorsChanged).toEqual([]);
    await lay({ before: contactOf([]) });
    expect(acc.doorsChanged).toEqual([B]);
    await lay({ before: null, version: 2 });
    expect(acc.doorsChanged).toEqual([B, B]);
  });
});

describe("deposits held before the contact was known open when its record is laid", () => {
  let acc: Account;
  let server: FakeMailboxServer;
  let applied: number[];
  let doorAnswers: boolean;
  let refreshes: number;

  const blob = toBase64(
    sealDeposit({
      suite: 1,
      mailboxId: MAILBOX,
      recipient: {
        x25519Pub: keys.x25519Pub,
        mlkemPub: keys.mlkemPub,
        deliveryKeysHash: keys.hash,
      },
      kind: DEPOSIT_KIND.RATCHET,
      senderUserId: B,
      senderDeviceId: B_DEVICE,
      body: new Uint8Array([ENVELOPE_RATCHET, 7]),
      tell: DEPOSIT_TELL.NOTHING,
    }),
  );

  /** Whether the Pixel holds an open door of B: its contact record, as the door keeper reads it. */
  const pixelHoldsDoor = () => {
    const row = acc.pixel.f.raw
      .prepare(`SELECT body FROM account_records_local WHERE kind = 'contact' AND key = ?`)
      .get(B) as { body: string } | undefined;
    if (!row) return false;
    const body = JSON.parse(row.body) as ContactBody;
    return body.doors_from_peer.some(d => d.closed_at === undefined && d.expires_min > NOW_MIN);
  };

  /** The Pixel's pipeline: one per process. */
  function pixelPipeline(): DepositPipeline {
    let fresh = false;
    return new DepositPipeline({
      db: acc.pixel.f.db,
      opener: {
        open: async ({ mailboxSeq, depositedMin, deposit }): Promise<OpenOutcome> => ({
          kind: "event",
          event: {
            type: "message.new",
            eventId: `e${mailboxSeq}`,
            body: {} as never,
            sender: { userId: B, deviceId: B_DEVICE },
            depositedMin,
            mailboxSeq,
            depositKind: deposit.kind,
          },
        }),
        reverify: async () => {
          throw new Error("nothing was kept opened");
        },
      },
      senderUnknown: () => undefined,
      rosters: {
        isFresh: async () => fresh,
        issuedClosedDoor: async () => false,
        // B's roster is read through the door its contact record holds, when one answers.
        refreshViaHeldDoor: async () => {
          refreshes++;
          if (!pixelHoldsDoor() || !doorAnswers) return false;
          fresh = true;
          return true;
        },
        holdsReadDoor: async () => pixelHoldsDoor(),
        readReplyDoor: async () => ({ userId: B, rosterCurrent: true }),
      },
      waiting: new DepositWaitingRepository(acc.pixel.f.db as never),
      seen: new DmEventsSeenRepository(acc.pixel.f.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: keys, previous: null }),
      readHeld: async (seqs: readonly number[]) =>
        server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
      now: () => acc.pixel.clock,
    });
  }

  function pageOf(p: DepositPipeline, seqs: number[]) {
    const deposits = seqs.map(
      seq => ({ seq, blob, deposited_min: NOW_MIN, door_kind: "contact" }) as ServedDeposit,
    );
    server.deposits.push(...deposits);
    return p.processPage(MAILBOX, deposits as never);
  }

  const held = () =>
    acc.pixel.f.raw
      .prepare(
        `SELECT mailbox_seq AS seq, json_extract(payload, '$.why') AS why,
                woken_ms IS NOT NULL AS woken
           FROM deposits_waiting ORDER BY mailbox_seq`,
      )
      .all() as Array<{ seq: number; why: string; woken: number }>;

  /**
   * What the app wires (`wireDelivery`): a contact's doors changed, its waiting deposits are
   * made due and the retry pass runs.
   */
  function wireDoorsChanged(p: DepositPipeline): { passes: Promise<void>[] } {
    const out = { passes: [] as Promise<void>[] };
    const waiting = new DepositWaitingRepository(acc.pixel.f.db as never);
    acc.pixel.f.emitter.on(DOORS_CHANGED, payload => {
      const peer = (payload as { userId: string }).userId;
      out.passes.push(
        waiting
          .makeSenderWaitsDueFor(peer, acc.pixel.clock)
          .then(n => (n > 0 ? p.retryWaiting() : undefined)),
      );
    });
    return out;
  }

  beforeEach(async () => {
    acc = await account();
    server = new FakeMailboxServer(MAILBOX);
    applied = [];
    doorAnswers = true;
    refreshes = 0;
    resetDeliveryRegistry();
    registerDmEvent("message.new", {
      apply: async e => {
        applied.push(e.mailboxSeq);
      },
    });
  });
  afterEach(async () => {
    resetDeliveryRegistry();
    await acc.iphone.f.close();
    await acc.pixel.f.close();
  });

  it("filed no-roster, then the sibling's record laid with B's door: they open at once, no clock moved", async () => {
    const p = pixelPipeline();
    const wired = wireDoorsChanged(p);
    expect(await pageOf(p, [10, 11])).toBe(11);
    expect(held()).toEqual([
      { seq: 10, why: "no-roster", woken: 0 },
      { seq: 11, why: "no-roster", woken: 0 },
    ]);

    await iphoneWrites(acc, contactOf([door("d1")]));
    await Promise.all(wired.passes);
    // MUTATION (the projection raises nothing): both wait for the ten-minute sweep.
    expect(applied).toEqual([10, 11]);
    expect(held()).toEqual([]);
    expect(acc.pixel.clock).toBe(T0);
  });

  it("the record's event lost with the process: the new process's first retry pass opens them", async () => {
    const before = pixelPipeline();
    expect(await pageOf(before, [10, 11])).toBe(11);
    // Nothing listens: the event dies with the process that laid the record.
    await iphoneWrites(acc, contactOf([door("d1")]));
    expect(acc.doorsChanged).toEqual([B]);
    expect(applied).toEqual([]);
    expect(held().map(r => r.woken)).toEqual([0, 0]);

    // A new process over the same database: its first pass.
    const after = pixelPipeline();
    await after.retryWaiting();
    // MUTATION (no wake by the record at the pass): they wait for the sweep after every restart.
    expect(applied).toEqual([10, 11]);
    expect(held()).toEqual([]);
    expect(logged("mailbox.held_door_laid")).toEqual([{ count: 2 }]);
    expect(acc.pixel.clock).toBe(T0);
  });

  it("a wait asked after the record laid, its door not answering, is not asked again every pass", async () => {
    const p = pixelPipeline();
    expect(await pageOf(p, [10])).toBe(10);
    await iphoneWrites(acc, contactOf([door("d1")]));
    doorAnswers = false;
    acc.pixel.clock = T0 + 2_000;
    await p.retryWaiting();
    // Woken by the record and asked: its door did not answer, so it waits by that name.
    expect(refreshes).toBe(1);
    expect(held()).toEqual([{ seq: 10, why: "no-roster", woken: 0 }]);

    acc.pixel.clock = T0 + 3_000;
    await p.retryWaiting();
    await p.retryWaiting();
    // MUTATION (no "since last asked"): the door is read again at every pass.
    expect(refreshes).toBe(1);
    expect(held()).toEqual([{ seq: 10, why: "no-roster", woken: 0 }]);
  });

  it("a wait whose sender's doors are all closed or expired is not woken by the record", async () => {
    const p = pixelPipeline();
    expect(await pageOf(p, [10])).toBe(10);
    await iphoneWrites(acc, contactOf([door("d1", { closed_at: NOW_MIN })]));
    await p.retryWaiting();
    // MUTATION (closed doors counted): woken, and asked for nothing to answer.
    expect(refreshes).toBe(0);
    expect(held()).toEqual([{ seq: 10, why: "no-roster", woken: 0 }]);

    acc.iphone.clock += 1_000;
    await iphoneWrites(acc, contactOf([door("d2", { expires_min: NOW_MIN - 1 })]));
    await p.retryWaiting();
    // MUTATION (expired doors counted): the same.
    expect(refreshes).toBe(0);
    expect(held()).toEqual([{ seq: 10, why: "no-roster", woken: 0 }]);
  });

  it("only the waits filed with no door or roster of the sender are woken by its record", async () => {
    const waiting = new DepositWaitingRepository(acc.pixel.f.db as never);
    const whys = ["no-roster", "roster-unreadable", "sender-unverified", "awaiting-session"];
    await acc.pixel.f.db.runInTransaction(async tx => {
      for (const [i, why] of whys.entries()) {
        await waiting.insert(tx, {
          wait_id: `w${i}`,
          mailbox_seq: 20 + i,
          deposited_min: NOW_MIN,
          form: "held",
          mailbox_id: MAILBOX,
          payload: JSON.stringify({ deposit_kind: DEPOSIT_KIND.RATCHET, why }),
          sender_user_id: B,
          reason: "sender-unknown",
          next_try_ms: T0 + ROUND_MS,
          created_ms: T0,
          tries: 1,
        });
      }
    });
    await iphoneWrites(acc, contactOf([door("d1")]));
    // MUTATION (every held wait of the sender): a wait for a review or a session is read for a
    //   door that cannot answer it.
    expect(await waiting.wakeContactDoorWaits(acc.pixel.clock)).toBe(2);
    expect(held()).toEqual([
      { seq: 20, why: "no-roster", woken: 1 },
      { seq: 21, why: "roster-unreadable", woken: 1 },
      { seq: 22, why: "sender-unverified", woken: 0 },
      { seq: 23, why: "awaiting-session", woken: 0 },
    ]);
    expect(await waiting.wakeContactDoorWaits(acc.pixel.clock)).toBe(0); // woken once
  });

  it("the retry pass says the held rows standing and when the next is asked", async () => {
    const p = pixelPipeline();
    await p.retryWaiting();
    // MUTATION (not said): a pass that read nothing hides what still waits.
    expect(logged("mailbox.retry_pass").at(-1)).toMatchObject({
      held_reads: 0,
      held_standing: 0,
      next_due_in_ms: null,
    });

    expect(await pageOf(p, [10, 11])).toBe(11);
    acc.pixel.clock = T0 + 60_000;
    await p.retryWaiting();
    expect(logged("mailbox.retry_pass").at(-1)).toMatchObject({
      held_reads: 0,
      held_standing: 2,
      next_due_in_ms: ROUND_MS - 60_000,
    });

    // A woken row is due now.
    acc.pixel.f.raw
      .prepare(`UPDATE deposits_waiting SET woken_ms = ? WHERE mailbox_seq = 11`)
      .run(acc.pixel.clock);
    const standing = await new DepositWaitingRepository(acc.pixel.f.db as never).heldStanding(
      acc.pixel.clock,
    );
    expect(standing).toEqual({ standing: 2, nextDueInMs: 0 });
  });
});
