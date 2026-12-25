/**
 * The mailbox puller and its pipeline: this device's
 * deposits, read, opened, judged and applied — and acknowledged only after.
 *
 * The REAL puller, pipeline and repositories over SQLite (local migration
 * 0207), and REAL deposits (`sealDeposit` to this device's delivery key, opened
 * by `openDeposit`). The seams past the outer seal — the session open and the
 * certificate (`DepositOpener`), the sender's roster (`SenderRosters`), the
 * event's applier — are scripted, as the spec pins them.
 */
import { DEPOSIT_CLASS_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { RpcError } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import {
  MAILBOX_STATE_CHANGED,
  MailboxStateRepository,
} from "@/data/repositories/MailboxStateRepository";
import { DepositPipeline, positionAhead } from "@/infrastructure/delivery/depositPipeline";
import { MAILBOX_PULL } from "@/config/deliveryTiming";
import { MAILBOX_DEPOSITS_LOST, MailboxPuller } from "@/infrastructure/delivery/MailboxPuller";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type ControlRead,
  type OpenOutcome,
  type OpenedDmEvent,
} from "@/infrastructure/delivery/interfaces";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { releaseHeldOf } from "@/data/repositories/DepositWaitingRepository";
import { logger } from "@/infrastructure/logger";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);

/**
 * A real deposit from Bob to this device's mailbox; `marker` names it in the
 * scripts. It tells MESSAGE, as the `message.new` the scripts open it to would
 * (`eventOf`): the puller itself never reads the tell.
 */
function depositFrom(marker: number, kind: number = DEPOSIT_KIND.RATCHET): string {
  return toBase64(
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
      body: new Uint8Array([kind & 0x0f, marker]),
      tell: DEPOSIT_TELL.MESSAGE,
    }),
  );
}

let f: LocalDbFixture;
let state: MailboxStateRepository;
let waiting: DepositWaitingRepository;
let applied: number[];
let networkBacks: string[];
let opened: number[];
let acks: number[];
let unknownSenders: string[];
let emitted: Array<{ topic: string; payload?: Record<string, unknown> }>;
/** The payload of every `mailbox.register` the puller sent. */
let registers: Array<Record<string, unknown>>;
/** The peek key's public half the puller registers (iPhone extension). */
const PEEK_PUB = "peek-public-key-b64";
/** The server's mailbox: what `mailbox.pull` serves and `mailbox.ack` deletes. */
let server: FakeMailboxServer;
/** What the opener makes of the deposit with each marker; default: an event. */
let outcomeOf: (marker: number, seq: number) => OpenOutcome;
let rosterFresh: boolean;
/** What each freshness question named: the deposit's sender device and minute. */
let freshAsked: Array<{ userId: string; sender?: { deviceId: string; pulledAtMs: number } }>;
/** What the sender's roster read throws, when set (a door out of reads). */
let rosterReadThrows: Error | null;
let rosterViaDoor: boolean;
let applyFails: Set<number>;
/** What the puller told its teller, in order (`told`). */
let told: string[];

function eventOf(marker: number, seq: number, over: Partial<OpenedDmEvent> = {}): OpenOutcome {
  return {
    kind: "event",
    event: {
      type: "message.new",
      eventId: `ev-${marker}`,
      conversationId: "dm-1",
      position: Date.now() * 1024,
      // The marker rides the decoded event's plaintext: the pipeline never reads the body.
      body: {
        type: "dm.close",
        eventId: null,
        conversationId: null,
        fields: null,
        inner: null,
        plaintext: new Uint8Array([marker]),
        suite: 1,
      },
      sender: { userId: BOB, deviceId: BOB_DEVICE },
      depositedMin: NOW_MIN,
      mailboxSeq: seq,
      depositKind: DEPOSIT_KIND.RATCHET,
      ...over,
    },
  };
}

function build(
  over: {
    acksPerPull?: number;
    pageLimit?: number;
    /** The pipeline handed without its measure (a pipeline that does not measure). */
    unmeasured?: boolean;
    appState?: () => string;
    firstRoundEnded?: () => void;
  } = {},
) {
  // Bound late, as the wiring binds it: the puller is built after the pipeline it feeds.
  // eslint-disable-next-line prefer-const
  let puller: MailboxPuller;
  const pipeline = new DepositPipeline({
    db: f.db,
    opener: {
      open: async ({ deposit, mailboxSeq }) => {
        const marker = deposit.body[1];
        opened.push(marker);
        return outcomeOf(marker, mailboxSeq);
      },
      reverify: async ({ sealedPlaintext, mailboxSeq }) =>
        outcomeOf(Number(sealedPlaintext.split(":")[1]), mailboxSeq),
    },
    senderUnknown: sender => unknownSenders.push(sender),
    rosters: {
      isFresh: async (userId, sender) => {
        freshAsked.push({ userId, sender });
        return rosterFresh;
      },
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => {
        if (rosterReadThrows) throw rosterReadThrows;
        return rosterViaDoor;
      },
      // A door is held when a read through one answers (or fails on the network).
      holdsReadDoor: async () => rosterViaDoor || rosterReadThrows !== null,
      readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
    },
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    // Reversible and unreadable at rest, as the real seal is: a kept sender key is not in the clear.
    ownSeal: {
      seal: async bytes => `own:${Buffer.from(bytes.map(b => b ^ 0x5a)).toString("base64")}`,
      open: async sealed =>
        new Uint8Array(Buffer.from(sealed.slice(4), "base64").map(b => b ^ 0x5a)),
    },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: seqs => puller.readHeld(seqs),
    currentMailbox: async () => (await state.current())?.mailbox_id ?? null,
  });
  puller = new MailboxPuller({
    networkBack: () => void networkBacks.push("back"),
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "mailbox.register") {
          registers.push(payload);
          return { mailbox_id: MAILBOX };
        }
        const answer = server.handle(op, payload);
        if (answer === undefined) throw new Error(`unexpected op ${op}`);
        if (op === "mailbox.ack") acks.push(Number(payload.through_seq));
        return answer;
      },
    } as never,
    db: f.db,
    state,
    pipeline: over.unmeasured
      ? {
          processPage: (m, page) => pipeline.processPage(m, page),
          serverAnswered: () => pipeline.serverAnswered(),
        }
      : pipeline,
    appState: over.appState,
    firstRoundEnded: over.firstRoundEnded,
    waiting,
    acksPerPull: over.acksPerPull,
    pageLimit: over.pageLimit,
    peekPublicKey: async () => PEEK_PUB,
    emitter: { emit: (topic, payload) => emitted.push({ topic, payload }) },
    told: {
      before: async () => void told.push("before"),
      after: async reason =>
        void told.push(`after:${reason}:applied=${applied.length}:acks=${acks.length}`),
      // Judged in the cursor's transaction, which already holds the moved cursor.
      inCommit: async tx => {
        const row = await tx.get<{ after_seq: number }>(`SELECT after_seq FROM mailbox_state`);
        told.push(`inCommit:after_seq=${row?.after_seq ?? null}`);
      },
    },
  });
  return { puller, pipeline };
}

beforeEach(async () => {
  f = await makeLocalDb();
  state = new MailboxStateRepository(f.db as never);
  waiting = new DepositWaitingRepository(f.db as never);
  applied = [];
  networkBacks = [];
  opened = [];
  acks = [];
  unknownSenders = [];
  emitted = [];
  registers = [];
  server = new FakeMailboxServer(MAILBOX);
  rosterFresh = true;
  freshAsked = [];
  rosterReadThrows = null;
  rosterViaDoor = false;
  applyFails = new Set();
  told = [];
  outcomeOf = eventOf;
  registerDmEvent("message.new", {
    apply: async e => {
      const marker = (e.body as ControlRead).plaintext[0];
      if (applyFails.has(marker)) throw new Error(`apply ${marker} failed`);
      applied.push(marker);
    },
  });
});
afterEach(async () => {
  resetDeliveryRegistry();
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

const serve = (...markers: number[]) => {
  for (const m of markers) {
    server.deposits.push({
      seq: server.nextSeq,
      blob: depositFrom(m),
      deposited_min: NOW_MIN,
      door_kind: "contact",
    });
  }
};
const cursor = async () => (await state.current())?.after_seq;

describe("mailbox.page_read says where a page's time went", () => {
  const pageRead = (info: jest.SpyInstance) =>
    info.mock.calls.filter(([e]) => e === "mailbox.page_read").map(([, x]) => x);

  it("every step, the retry pass and the app's state", async () => {
    const info = jest.spyOn(logger, "info");
    const { puller } = build({ appState: () => "background" });
    await puller.register();
    serve(1);
    await puller.pull("interval");
    // MUTATION (the measure not read): every step null.
    expect(pageRead(info)).toEqual([
      expect.objectContaining({
        deposits: 1,
        keys_ms: expect.any(Number),
        open_ms: expect.any(Number),
        proof_ms: expect.any(Number),
        sender_ms: expect.any(Number),
        tx_wait_ms: expect.any(Number),
        tx_ms: expect.any(Number),
        retry_pass_running: false,
        app_state: "background",
      }),
    ]);
    info.mockRestore();
  });

  it("a step nobody measured is null, never zero", async () => {
    const info = jest.spyOn(logger, "info");
    const { puller } = build({ unmeasured: true });
    await puller.register();
    serve(1);
    await puller.pull("interval");
    // MUTATION (absent reported as 0): the log reads "no time spent" for what was never timed.
    expect(pageRead(info)).toEqual([
      expect.objectContaining({
        keys_ms: null,
        open_ms: null,
        proof_ms: null,
        sender_ms: null,
        tx_wait_ms: null,
        tx_ms: null,
        retry_pass_running: null,
        app_state: null,
      }),
    ]);
    info.mockRestore();
  });
});

describe("what a pull lays in is told", () => {
  it("for every reason a pull runs: marked before it reads, told after the page committed", async () => {
    const { puller } = build();
    await puller.register();
    serve(1, 2);
    // MUTATION: told only for a wake or a push — the minute's pull, or the
    // connect's, lays a request in and nobody hears of it.
    await puller.pull("interval");
    expect(told).toEqual(["before", "inCommit:after_seq=2", "after:interval:applied=2:acks=0"]);
    // A pull that reads nothing still asks: a telling that failed is owed again.
    await puller.pull("connect");
    expect(told.slice(3)).toEqual(["before", "after:connect:applied=2:acks=1"]);
  });

  it("what a page owes is judged inside the transaction that moves the cursor over it", async () => {
    const { puller } = build();
    await puller.register();
    serve(1, 2);
    await puller.pull("push");
    // MUTATION: not judged in the commit — the teller's reads each wait a turn on the lane.
    expect(told).toEqual(["before", "inCommit:after_seq=2", "after:push:applied=2:acks=0"]);
    // A pass that moves no cursor judges nothing: its `after` reads for itself.
    await puller.pull("connect");
    expect(told.slice(3)).toEqual(["before", "after:connect:applied=2:acks=1"]);
  });

  it("a connect's pull tells the door sockets the network is back; no other pull does", async () => {
    const { puller } = build();
    await puller.register();
    await puller.pull("interval");
    expect(networkBacks).toEqual([]);
    // MUTATION: not told — an outage's upgrade failures outlive it, and a healthy door still
    //   backing off is closed once a sibling opens.
    await puller.pull("connect");
    expect(networkBacks).toEqual(["back"]);
  });
});

describe("the register's first round", () => {
  it("ends once its first page is stored, before the rest of the catch-up", async () => {
    const rounds: string[] = [];
    const { puller } = build({
      pageLimit: 2,
      firstRoundEnded: () => void rounds.push(`round:applied=${applied.length}`),
    });
    await puller.register();
    serve(1, 2, 3, 4, 5);
    await puller.pull("register");
    // MUTATION: at the pull's end — the group log waits for the whole catch-up.
    expect(rounds).toEqual(["round:applied=2"]);
    // Once per register pull: a later pull ends no round.
    serve(6);
    await puller.pull("interval");
    expect(rounds).toHaveLength(1);
  });

  it("an empty first answer ends it, and so does a pull that fails", async () => {
    const rounds: number[] = [];
    const { puller } = build({ firstRoundEnded: () => void rounds.push(1) });
    await puller.register();
    await puller.pull("register");
    expect(rounds).toEqual([1]);
    jest.spyOn(server, "handle").mockImplementationOnce(() => {
      throw new RpcError({ code: "TIMEOUT", message: "no answer", retryable: true });
    });
    // MUTATION: no backstop — a failed first pull never starts the group log.
    await expect(puller.pull("register")).rejects.toThrow("no answer");
    expect(rounds).toEqual([1, 1]);
  });
});

describe("the peek key (iPhone notification extension)", () => {
  it("every register carries the device's peek public key, so a mailbox registered before this build gets one", async () => {
    const { puller } = build();
    // MUTATION: `{}` as before — the server never learns the key, and the extension's peek is refused.
    await puller.register();
    await puller.register();
    expect(registers).toEqual([{ peek_pub: PEEK_PUB }, { peek_pub: PEEK_PUB }]);
  });

  it("a register that cannot give its peek key throws: no mailbox is registered without one", async () => {
    const { puller } = build();
    (puller as unknown as { deps: { peekPublicKey: () => Promise<string> } }).deps.peekPublicKey =
      async () => {
        throw new Error("keychain refused");
      };
    await expect(puller.register()).rejects.toThrow("keychain refused");
    expect(registers).toEqual([]);
  });
});

describe("the mailbox state announces its change after the commit (the extension's told_through)", () => {
  it("register, the cursor moving and a recorded loss each emit mailbox_state_changed", async () => {
    const topics: string[] = [];
    f.emitter.on(MAILBOX_STATE_CHANGED, () => void topics.push("changed"));
    const { puller } = build();
    await puller.register();
    expect(topics.length).toBeGreaterThan(0);
    topics.length = 0;
    serve(1, 2);
    await puller.pull("wake");
    // MUTATION: `advance` without its tx.emit — the extension keeps telling what the app already laid in.
    expect(topics.length).toBeGreaterThan(0);
    topics.length = 0;
    server.deposits = [
      { seq: 9, blob: depositFrom(9), deposited_min: NOW_MIN, door_kind: "contact" },
    ];
    server.prunedBelow = 9;
    await puller.pull("foreground");
    expect(topics.length).toBeGreaterThan(0);
  });
});

describe("pull and ack", () => {
  it("applies a page in order and acknowledges it after the commit", async () => {
    const { puller } = build();
    await puller.register();
    serve(1, 2, 3);
    await puller.pull("wake");
    expect(applied).toEqual([1, 2, 3]);
    expect(await cursor()).toBe(3);
    expect(acks).toEqual([3]);
  });

  it("acknowledges only what committed: a failed apply stops the page there, and it comes again", async () => {
    const { puller } = build();
    await puller.register();
    serve(1, 2, 3);
    applyFails.add(2);
    await puller.pull("wake");
    // MUTATION: the ack sent for the whole page — deposit 2 is deleted on the
    // server and never applied here.
    expect(applied).toEqual([1]);
    expect(await cursor()).toBe(1);
    expect(acks).toEqual([1]);
    applyFails.clear();
    await puller.pull("connect");
    expect(applied).toEqual([1, 2, 3]);
    expect(acks).toEqual([1, 3]);
  });

  it("a deposit nobody can open is dropped, by name, and settled", async () => {
    const { puller } = build();
    await puller.register();
    server.deposits.push({
      seq: 1,
      blob: toBase64(new Uint8Array(DEPOSIT_CLASS_BYTES)),
      deposited_min: NOW_MIN,
      door_kind: "contact",
    });
    serve(2);
    await puller.pull("wake");
    expect(applied).toEqual([2]);
    expect(acks).toEqual([2]);
  });

  it("names a loss: the positions pruned before this device read them, and moves past them", async () => {
    const { puller } = build();
    await puller.register();
    server.deposits = [
      { seq: 7, blob: depositFrom(7), deposited_min: NOW_MIN, door_kind: "contact" },
    ];
    server.prunedBelow = 7;
    await puller.pull("foreground");
    const row = await state.current();
    // MUTATION: the loss check dropped — the gap reads as nothing having come.
    expect({ from: row?.lost_from, to: row?.lost_to }).toEqual({ from: 1, to: 6 });
    expect(emitted).toEqual([{ topic: MAILBOX_DEPOSITS_LOST, payload: { from: 1, to: 6 } }]);
    expect(applied).toEqual([7]);
    expect(await cursor()).toBe(7);
  });

  it("refuses a page whose deposit states no deposit id, or one that is not 32 lowercase hex", async () => {
    for (const bad of [undefined, "", "A".repeat(32), "a".repeat(31)]) {
      const { puller } = build();
      await puller.register();
      server.deposits = [
        {
          seq: 1,
          blob: depositFrom(1),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          deposit_id: bad as string,
        },
      ];
      // The fake server names an id of its own when the spec names none: strip it as a server
      // of another shape would.
      const handle = server.handle.bind(server);
      server.handle = (op, payload) => {
        const answer = handle(op, payload) as { deposits?: Record<string, unknown>[] } | undefined;
        if (op === "mailbox.pull" && answer?.deposits) {
          for (const d of answer.deposits) d.deposit_id = bad;
        }
        return answer;
      };
      // MUTATION: the id not required — a page the device reads without it finds no declined ring.
      await expect(puller.pull("wake")).rejects.toThrow(/another shape/);
      expect(opened).toEqual([]);
    }
  });

  it("reads nothing before the device's mailbox is registered", async () => {
    const { puller } = build();
    serve(1);
    await puller.pull("wake");
    expect(opened).toEqual([]);
    expect(acks).toEqual([]);
  });
});

describe("what waits", () => {
  it("a sender this device holds no roster for, and no door to: HELD on the server, opened later from it", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    rosterFresh = false;
    serve(1);
    await puller.pull("wake");
    // MUTATION: opened anyway — the ratchet steps for a sender nobody can judge.
    expect(opened).toEqual([]);
    // The window is acknowledged, the unjudgeable deposit named held: it stays on the server.
    // MUTATION: `held` left empty — the deposit is deleted and only a local copy (or nothing) is left.
    expect(server.acks).toEqual([{ after_seq: 0, through_seq: 1, held: [1], release: [] }]);
    expect(server.holds(1)).toBe(true);
    const rows = f.raw.prepare(`SELECT form, reason, mailbox_id FROM deposits_waiting`).all();
    expect(rows).toEqual([{ form: "held", reason: "sender-unknown", mailbox_id: MAILBOX }]);
    // MUTATION: the wait not told — a private group's co-member that is no contact is learned
    // only through the group's doors, and the wake that waits is the one that says so.
    expect(unknownSenders).toEqual([BOB]);

    rosterFresh = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // Read back by its seq, and opened as it would have been at first.
    expect(server.heldReads).toEqual([[1]]);
    expect(applied).toEqual([1]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    // Settled: its release is owed, and the next ordinary pull's ack deletes it — never an ack of
    // its own right after the pass.
    // MUTATION: no release — the settled deposit sits on the server for its whole retention.
    // MUTATION: acknowledged at the end of the retry pass — the server ties the release to the
    //   review that made it due, by the clock.
    expect(server.acks).toHaveLength(1);
    // Nor on the next pull that brings nothing: a release rides a window.
    // MUTATION: a release-only ack on every pull — the foreground minute sends the seqs a review
    //   released alone, within a minute of the review.
    await puller.pull("interval");
    expect(server.acks).toHaveLength(1);
    expect(server.holds(1)).toBe(true);
    serve(2);
    await puller.pull("wake");
    expect(server.acks.at(-1)).toEqual({ after_seq: 1, through_seq: 2, held: [], release: [1] });
    expect(server.holds(1)).toBe(false);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM mailbox_releases`).get()).toEqual({ n: 0 });
  });

  it("releases that pile up or age leave alone, on a pull that brings nothing", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    rosterFresh = false;
    serve(1);
    await puller.pull("wake");
    rosterFresh = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // One fresh release: it waits for a window.
    await puller.pull("interval");
    expect(server.acks).toHaveLength(1);
    // Hours later, nothing came: it leaves alone, so the door it kept full drains.
    // MUTATION: never alone — the deposit this device settled stays on the server, counted
    //   against its door, until other traffic or the 30-day prune.
    f.raw
      .prepare(`UPDATE mailbox_releases SET created_ms = ?`)
      .run(Date.now() - MAILBOX_PULL.releasesAloneAfterMs);
    await puller.pull("interval");
    expect(server.acks.at(-1)).toEqual({ after_seq: 1, through_seq: 1, held: [], release: [1] });
    expect(server.holds(1)).toBe(false);
    // A pile of fresh ones (a block, a cap) leaves alone at the count, a full list at a time.
    serve(...Array.from({ length: 140 }, (_, i) => 10 + i));
    await puller.pull("wake");
    const at = server.acks.length;
    const put = f.raw.prepare(
      `INSERT OR IGNORE INTO mailbox_releases (mailbox_id, seq, reason, created_ms) VALUES (?, ?, 'blocked', ?)`,
    );
    for (let seq = 2; seq < 2 + MAILBOX_PULL.releasesAloneAtCount - 1; seq++) {
      put.run(MAILBOX, seq, Date.now());
    }
    await puller.pull("interval");
    // One short of the count: nothing alone.
    expect(server.acks).toHaveLength(at);
    put.run(MAILBOX, 2 + MAILBOX_PULL.releasesAloneAtCount - 1, Date.now());
    await puller.pull("interval");
    expect(server.acks).toHaveLength(at + 1);
    expect(server.acks.at(-1)!.release).toHaveLength(MAILBOX_PULL.releasesAloneAtCount);
  });

  it("asks whether the sender's keys could have seen the deposit's own device, by when this device received it", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    rosterFresh = false;
    serve(1);
    const before = Date.now();
    await puller.pull("wake");
    rosterFresh = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // MUTATION (the sender device not passed): a sibling admitted a moment ago is judged by keys
    // read before it published, and its ask refused NOT_STANDING.
    // The page asks twice with the hinted device (whether to start the sender's read, then at
    // the judge); the retry first asks of the account alone, holding no bytes (`prejudge`), then
    // judges the deposit it read with its own hinted device.
    expect(freshAsked.map(a => [a.userId, a.sender?.deviceId])).toEqual([
      [BOB, BOB_DEVICE],
      [BOB, BOB_DEVICE],
      [BOB, undefined],
      [BOB, BOB_DEVICE],
    ]);
    // This device's clock at the page and at the retry pass, never the deposit's minute.
    for (const a of freshAsked.filter(a => a.sender)) {
      expect(a.sender!.pulledAtMs).toBeGreaterThanOrEqual(before);
    }
  });

  it("a sender's door out of reads files the deposit as waiting, and the page goes on", async () => {
    const { puller } = build();
    await puller.register();
    rosterFresh = false;
    rosterReadThrows = new RpcError({
      code: "RATE_LIMITED",
      message: "door_keys",
      retryable: true,
    });
    serve(1, 2);
    await puller.pull("wake");
    // MUTATION (a page stop on RATE_LIMITED): the page stops at the first deposit, nothing is
    // acknowledged, and every later sender waits behind it for an hour.
    expect(acks).toEqual([2]);
    expect(server.acks[0].held).toEqual([1, 2]);
    const rows = f.raw.prepare(`SELECT form, reason FROM deposits_waiting`).all();
    expect(rows).toEqual([
      { form: "held", reason: "sender-unknown" },
      { form: "held", reason: "sender-unknown" },
    ]);
    // A known sender out of reads is not "unknown": nobody is asked about it.
    expect(unknownSenders).toEqual([]);
  });

  it("a group deposit waiting for its sender's key is `group-key-pending`, not `sender-unknown`", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    outcomeOf = () => ({ kind: "wait", reason: "awaiting-key", senderUserId: BOB });
    serve(5);
    await puller.pull("wake");
    // MUTATION: filing a key wait under `sender-unknown` makes "a key is coming" and "a sender
    // nobody knows" the same bytes again.
    expect(f.raw.prepare(`SELECT form, reason FROM deposits_waiting`).all()).toEqual([
      { form: "held", reason: "group-key-pending" },
    ]);
    // A roster behind a group deposit, before it opened, is still the sender's wait.
    f.raw.prepare(`DELETE FROM deposits_waiting`).run();
    outcomeOf = () => ({ kind: "wait", reason: "roster-ahead", senderUserId: BOB });
    serve(6);
    await puller.pull("wake");
    expect(f.raw.prepare(`SELECT form, reason FROM deposits_waiting`).all()).toEqual([
      { form: "held", reason: "sender-unknown" },
    ]);
    outcomeOf = eventOf;
    void pipeline;
  });

  it("opened under a roster this device does not hold yet: kept OPENED, and applied when it does", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    outcomeOf = marker => ({
      kind: "keep",
      reason: "roster-ahead",
      senderUserId: BOB,
      senderDeviceId: BOB_DEVICE,
      sealedPlaintext: `sealed:${marker}`,
    });
    serve(4);
    await puller.pull("wake");
    expect(opened).toEqual([4]);
    expect(applied).toEqual([]);
    expect(f.raw.prepare(`SELECT form, reason FROM deposits_waiting`).all()).toEqual([
      { form: "opened", reason: "roster-ahead" },
    ]);
    outcomeOf = eventOf;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // Judged again, never opened again: the session stepped once.
    expect(opened).toEqual([4]);
    expect(applied).toEqual([4]);
  });
});

describe("a control that names a state this device has not reached (local 0215)", () => {
  /** The head the keys name; the applier answers "ahead" until a link has moved it. */
  let headMoved: boolean;
  let keyApplied: number[];
  const SECRET = new Uint8Array([0xc0, 0xff, 0xee, 0x13, 0x37]);

  beforeEach(() => {
    headMoved = false;
    keyApplied = [];
    registerDmEvent("group.sender-key" as never, {
      apply: async e => {
        const marker = (e.body as ControlRead).plaintext[0];
        if (!headMoved) return { park: "group-state-ahead" };
        keyApplied.push(marker);
        return undefined;
      },
    });
    outcomeOf = (marker, seq) =>
      eventOf(marker, seq, {
        type: "group.sender-key" as never,
        body: {
          type: "dm.close",
          eventId: null,
          conversationId: null,
          fields: null,
          inner: SECRET,
          plaintext: new Uint8Array([marker]),
          suite: 1,
        } as never,
      });
  });

  it("is kept OPENED under its own reason, sealed, acked, and applied when a link moves the head", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    serve(7);
    await puller.pull("wake");
    // MUTATION: the park is dropped (the applier's answer ignored) — the key is gone for the epoch.
    expect(f.raw.prepare(`SELECT form, reason FROM deposits_waiting`).all()).toEqual([
      { form: "opened", reason: "group-state-ahead" },
    ]);
    // Acknowledged and NOT held: the chain stepped, the server's copy can never be opened again
    // here, so the sealed row is the only copy there is.
    // MUTATION: an opened row named held — the server keeps a deposit nobody will ever read.
    expect(acks).toEqual([1]);
    expect(server.acks[0].held).toEqual([]);
    expect(server.holds(1)).toBe(false);
    // The chain key never rests in the clear.
    const payload = (
      f.raw.prepare(`SELECT payload FROM deposits_waiting`).get() as { payload: string }
    ).payload;
    expect(payload).not.toContain(Buffer.from(SECRET).toString("base64"));
    expect(keyApplied).toEqual([]);

    // Still ahead when asked: it stays, and keeps its first arrival's age (the retention bounds it).
    const created = (
      f.raw.prepare(`SELECT created_ms FROM deposits_waiting`).get() as { created_ms: number }
    ).created_ms;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    expect(f.raw.prepare(`SELECT reason, created_ms FROM deposits_waiting`).all()).toEqual([
      { reason: "group-state-ahead", created_ms: created },
    ]);
    expect(keyApplied).toEqual([]);

    // A link moves the head: the row is due, and the key is applied from what was kept.
    headMoved = true;
    expect(await waiting.makeDueForReason("group-state-ahead", Date.now())).toBe(1);
    await pipeline.retryWaiting();
    expect(keyApplied).toEqual([7]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
  });

  it("a parked event is not marked applied: its run later is not read as a replay", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    serve(8);
    await puller.pull("wake");
    // MUTATION: the replay mark kept — the retry is dropped as a replay and the key never lands.
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM dm_events_seen`).get()).toEqual({ n: 0 });
    headMoved = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    expect(keyApplied).toEqual([8]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM dm_events_seen`).get()).toEqual({ n: 1 });
  });

  it("a row past the retention is dropped by name, not kept for ever", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    serve(9);
    await puller.pull("wake");
    f.raw.prepare(`UPDATE deposits_waiting SET created_ms = 1, next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    expect(keyApplied).toEqual([]);
  });
});

describe("the transport's rules over an opened event", () => {
  it("an erased conversation stores nothing — checked AFTER the open, so the session stays in line", async () => {
    const { puller } = build();
    await puller.register();
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at)
         VALUES ('dm-1', 'me', 'deleted', '2026-11-08T00:00:00.000Z')`,
      )
      .run();
    serve(5);
    await puller.pull("wake");
    expect(opened).toEqual([5]);
    // MUTATION: the closed check dropped — the erased chat gets its message back.
    expect(applied).toEqual([]);
    expect(acks).toEqual([1]);
  });

  it("a position past its deposit's minute and the window is dropped (POSITION_AHEAD)", async () => {
    const ahead = (NOW_MIN * 60_000 + 60_000 + ACCEPT_WINDOW_MS + 1) * 1024;
    expect(positionAhead(ahead, NOW_MIN)).toBe(true);
    expect(positionAhead(ahead - 1024, NOW_MIN)).toBe(false);
    const { puller } = build();
    await puller.register();
    outcomeOf = (marker, seq) => eventOf(marker, seq, { position: ahead });
    serve(6);
    await puller.pull("wake");
    // MUTATION: the bound removed — a sender's clock moves a message to the future.
    expect(applied).toEqual([]);
    expect(acks).toEqual([1]);
  });

  it("an event applied once is a replay the second time", async () => {
    const { puller } = build();
    await puller.register();
    outcomeOf = (_m, seq) => eventOf(8, seq);
    serve(8, 9);
    await puller.pull("wake");
    // MUTATION: the seen table not consulted — the request is applied twice.
    expect(applied).toEqual([8]);
    expect(acks).toEqual([2]);
  });

  it("a first contact through a contact door, or a message through an intro door, opens nothing", async () => {
    const { puller } = build();
    await puller.register();
    server.deposits = [
      {
        seq: 1,
        blob: depositFrom(11, DEPOSIT_KIND.RATCHET),
        deposited_min: NOW_MIN,
        door_kind: "intro",
      },
      {
        seq: 2,
        blob: depositFrom(12, DEPOSIT_KIND.RATCHET),
        deposited_min: NOW_MIN,
        door_kind: "qr",
      },
      { seq: 3, blob: depositFrom(13), deposited_min: NOW_MIN, door_kind: "contact" },
    ];
    await puller.pull("wake");
    // MUTATION: the door kind not judged — a stranger's door carries a ratchet
    // message, and the session steps for it.
    expect(opened).toEqual([13]);
    expect(applied).toEqual([13]);
    expect(acks).toEqual([3]);
  });

  it("a request that did not come as an intro handshake is misplaced, and dropped", async () => {
    registerDmEvent("dm.request", {
      apply: async () => {
        applied.push(-1);
      },
    });
    const { puller } = build();
    await puller.register();
    outcomeOf = (marker, seq) => eventOf(marker, seq, { type: "dm.request" });
    serve(10);
    await puller.pull("wake");
    expect(applied).toEqual([]);
  });
});

describe("the selective acknowledgement: what cannot be judged yet stays on the server", () => {
  const sessionWaitFor = (waiting: Set<number>) => (marker: number, seq: number) =>
    waiting.has(marker)
      ? ({ kind: "wait", reason: "awaiting-session", senderUserId: BOB } as OpenOutcome)
      : eventOf(marker, seq);

  it("a held deposit never blocks the deposits after it", async () => {
    const { puller } = build();
    await puller.register();
    outcomeOf = sessionWaitFor(new Set([1]));
    serve(1, 2, 3);
    await puller.pull("wake");
    // MUTATION: the page stopped at the deposit it cannot judge — 2 and 3 wait behind it.
    expect(applied).toEqual([2, 3]);
    expect(await cursor()).toBe(3);
    // MUTATION: the ack never names held seqs — 1 is deleted with its window.
    expect(server.acks).toEqual([{ after_seq: 0, through_seq: 3, held: [1], release: [] }]);
    expect(server.deposits.map(d => d.seq)).toEqual([1]);
    // A later window never touches it.
    serve(4);
    await puller.pull("wake");
    expect(server.acks.at(-1)).toEqual({ after_seq: 3, through_seq: 4, held: [], release: [] });
    expect(server.deposits.map(d => d.seq)).toEqual([1]);
  });

  it("an unjudgeable deposit opens later, from the server, when its fact arrives", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    const shut = new Set([1, 2]);
    outcomeOf = sessionWaitFor(shut);
    serve(1, 2);
    await puller.pull("wake");
    expect(applied).toEqual([]);
    // The session lands: its waits are due, read back and opened in mailbox order.
    shut.clear();
    expect(await waiting.makeSessionWaitsDue(BOB, Date.now())).toBe(2);
    await pipeline.retryWaiting();
    expect(server.heldReads).toEqual([[1, 2]]);
    expect(applied).toEqual([1, 2]);
    serve(3);
    await puller.pull("interval");
    expect(server.acks.at(-1)?.release).toEqual([1, 2]);
    expect(server.deposits).toEqual([]);
  });

  it("a flood of unjudgeable deposits from one sender costs no local storage and never stops the page", async () => {
    const { puller } = build();
    await puller.register();
    rosterFresh = false;
    serve(...Array.from({ length: 300 }, (_, i) => (i % 250) + 1));
    await puller.pull("wake");
    // Every page read, the cursor at the end: nobody behind this sender waits for it.
    // MUTATION: a per-sender cap with a page stop — the 257th deposit stops everyone's mail.
    expect(await cursor()).toBe(300);
    const rows = f.raw
      .prepare(`SELECT COUNT(*) AS n, MAX(LENGTH(payload)) AS longest FROM deposits_waiting`)
      .get() as { n: number; longest: number };
    expect(rows.n).toBe(300);
    // MUTATION: the blob stored — 300 deposits of 12 KiB each sit on the phone.
    expect(rows.longest).toBeLessThan(100);
    expect(server.deposits).toHaveLength(300);
    for (const a of server.acks) expect(a.held.length).toBeLessThanOrEqual(128);
  });

  it("a window with more held than one ack lists is cut into consecutive acks", async () => {
    const { puller } = build({ acksPerPull: 8 });
    await puller.register();
    rosterFresh = false;
    serve(...Array.from({ length: 200 }, (_, i) => (i % 250) + 1));
    // The acks of the pages are lost: the window to acknowledge is the whole 200.
    const real = server.handle.bind(server);
    let refuse = true;
    server.handle = (op, payload) => {
      if (op === "mailbox.ack" && refuse) throw new Error("socket closed");
      return real(op, payload);
    };
    await expect(puller.pull("wake")).rejects.toThrow("socket closed");
    for (let i = 0; i < 4; i++) await puller.pull("wake").catch(() => undefined);
    refuse = false;
    await puller.pull("interval");
    // MUTATION: one ack with every held seq — past the server's bound, refused for good.
    expect(server.acks.map(a => [a.after_seq, a.through_seq, a.held.length])).toEqual([
      [0, 128, 128],
      [128, 200, 72],
    ]);
    expect(server.deposits).toHaveLength(200);
  });

  it("a blocked sender's held deposits are released, and the server deletes them", async () => {
    const { puller } = build();
    await puller.register();
    rosterFresh = false;
    serve(1, 2);
    await puller.pull("wake");
    expect(server.deposits).toHaveLength(2);
    const released = await f.db.runInTransaction(tx =>
      releaseHeldOf(tx, BOB, "unjudged", "blocked", Date.now()),
    );
    expect(released).toBe(2);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    rosterFresh = true;
    serve(3);
    await puller.pull("interval");
    // MUTATION: deleted here only — the server keeps the blocked contact's deposits a month.
    expect(server.acks.at(-1)?.release).toEqual([1, 2]);
    expect(server.deposits).toEqual([]);
  });

  it("a held deposit the retention pruned is a named fact, and its wait ends", async () => {
    const warn = jest.spyOn(logger, "warn");
    const { puller, pipeline } = build();
    await puller.register();
    rosterFresh = false;
    serve(1, 2);
    await puller.pull("wake");
    // The hourly prune takes the held 1 and moves the line past it.
    server.deposits = server.deposits.filter(d => d.seq !== 1);
    server.prunedBelow = 2;
    rosterFresh = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // MUTATION: missing read as "still waiting" — the wait is asked for a month for nothing; or
    //   removed in silence — the lost deposit reads as never sent.
    expect(warn).toHaveBeenCalledWith(
      "mailbox.held_deposit_pruned",
      expect.objectContaining({ seq: 1, reason: "sender-unknown" }),
    );
    expect(applied).toEqual([2]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    // Nothing to release for the pruned one.
    expect(f.raw.prepare(`SELECT seq FROM mailbox_releases`).all()).toEqual([{ seq: 2 }]);
    warn.mockRestore();
  });

  it("a held deposit past the retention is released by name", async () => {
    const warn = jest.spyOn(logger, "warn");
    const { puller, pipeline } = build();
    await puller.register();
    rosterFresh = false;
    serve(1);
    await puller.pull("wake");
    f.raw.prepare(`UPDATE deposits_waiting SET created_ms = 1`).run();
    await pipeline.retryWaiting();
    expect(warn).toHaveBeenCalledWith(
      "mailbox.deposit_waiting_expired",
      expect.objectContaining({ seq: 1, form: "held", why: "deposit-waiting-expired" }),
    );
    rosterFresh = true;
    serve(2);
    await puller.pull("interval");
    expect(server.acks.at(-1)?.release).toEqual([1]);
    expect(server.deposits).toEqual([]);
    warn.mockRestore();
  });

  it("an ack names the mailbox its window was read from: a replaced mailbox refuses it, and nothing is deleted", async () => {
    const warn = jest.spyOn(logger, "warn");
    const { puller } = build();
    await puller.register();
    serve(1, 2);
    // The mailbox is replaced between the page's read and its ack (the device removed and
    // admitted again under the same id): the server's mailbox is another one by then.
    const real = server.handle.bind(server);
    server.handle = (op, payload) => {
      if (op === "mailbox.ack") server.mailboxId = "f".repeat(32);
      return real(op, payload);
    };
    // MUTATION: the window not bound to its mailbox — it deletes the new mailbox's unread deposits.
    // MUTATION: the refusal thrown — every pull fails before its page read can take the new one.
    await puller.pull("wake");
    expect(server.acks).toEqual([]);
    expect(server.deposits.map(d => d.seq)).toEqual([1, 2]);
    expect((await state.current())?.acked_through).toBe(0);
    expect(warn).toHaveBeenCalledWith("mailbox.ack_mailbox_replaced", {});
    warn.mockRestore();
  });

  it("the acks a pull sends are bounded per PULL, across its pages", async () => {
    const { puller } = build({ acksPerPull: 2, pageLimit: 1 });
    await puller.register();
    serve(1, 2, 3, 4);
    await puller.pull("wake");
    // MUTATION: the bound counted per call — a pull of four pages sends four acks.
    expect(server.acks).toHaveLength(2);
    expect(await cursor()).toBe(4);
    // The rest is owed, and the next pull sends it.
    await puller.pull("interval");
    expect(server.acks.at(-1)?.through_seq).toBe(4);
  });

  it("a held read is bounded: four reads of sixteen a pass, and a pass that settled asks once more", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    rosterFresh = false;
    serve(...Array.from({ length: 100 }, (_, i) => (i % 250) + 1));
    await puller.pull("wake");
    rosterFresh = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // MUTATION: a read per row — 100 reads; or no second round — 36 wait for the timer.
    expect(server.heldReads.every(r => r.length <= 16)).toBe(true);
    expect(server.heldReads.length).toBe(7);
    expect(applied).toHaveLength(100);
  });
});
