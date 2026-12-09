/**
 * Lanes do not wait for each other.
 *
 * A pass used to read its batch once and end only when its slowest lane did: a row queued in
 * any conversation after the pass began waited for that one call, up to the round trip, and
 * for every hanging row of the account lane after it. Now a scan starts a lane per key that is
 * not running and never waits for one; a lane leaves the running set when it ends and asks the
 * next scan. The bound of four counts awaited CALLS in the air, not lanes.
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport is scripted. Every
 * wait below is for a fact (a call made, a row's status), bounded by a count of turns of the
 * event loop, never by a clock.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import {
  ACCOUNT_LANE,
  DELIVERY_LANE,
  LANE_SQL,
  STANDALONE_ACCOUNT_OPS,
  laneOf,
} from "@/infrastructure/sync/outboxLanes";
import { DELIVERY_OPS } from "@/infrastructure/delivery/interfaces";
import { ORDERED_OPS, UNORDERED } from "@/infrastructure/sync/outboxOrder";
import type { OutboxRow } from "@/infrastructure/sync/types";

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
let seq = 0;

beforeEach(async () => {
  seq = 0;
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "info").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});

/** Turns of the event loop, a timer's each: what a fact below may take, never a clock. */
async function until(check: () => boolean, turns = 2_000): Promise<void> {
  for (let i = 0; i < turns && !check(); i++) await new Promise(r => setTimeout(r, 1));
}
/** A few turns, for "nothing more happens". */
const turns = (n: number) => until(() => false, n);

async function enqueue(
  op: string,
  conversationId: string | null,
  payload: Record<string, unknown> = {},
): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      idempotency_key: `k-${++seq}`,
      conversation_id: conversationId,
      payload: { conversation_id: conversationId, message_id: `m-${seq}`, ...payload },
    } as never),
  );
  return outbox_id;
}

const statusOf = (id: string) =>
  (f.raw.prepare(`SELECT status FROM outbox WHERE outbox_id = ?`).get(id) as { status: string })
    .status;

/** A call that answers when the test says. */
function gate() {
  let open: (v?: unknown) => void = () => {};
  const promise = new Promise<unknown>(r => (open = r));
  return { promise, open: () => open({}) };
}

type Invoke = (op: string, payload: Record<string, unknown>) => Promise<unknown>;

function startFlusher(
  invoke: Invoke,
  extra: Record<string, unknown> = {},
  opts: Record<string, unknown> = {},
): Promise<void> {
  const made = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...made.deps,
      outbox,
      rpc: { ...made.deps.rpc, invoke },
      db: f.db,
      ...extra,
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1, ...opts },
  );
  return flusher.start();
}

describe("a call that hangs holds its own lane and nothing else", () => {
  it("a row in another conversation, queued after the call began, is answered while it hangs", async () => {
    const hung = gate();
    const sent: string[] = [];
    await enqueue("message.delete", "conv-a");
    await startFlusher(async (_op, p) => {
      sent.push(String(p.conversation_id));
      return p.conversation_id === "conv-a" ? hung.promise : {};
    });
    await until(() => sent.includes("conv-a"));
    const b = await enqueue("message.delete", "conv-b");
    flusher!.kick();
    // MUTATION: the scan awaits its lanes — conv-b waits for conv-a's call.
    await until(() => statusOf(b) === "SYNCED");
    expect(statusOf(b)).toBe("SYNCED");
    expect(sent).toEqual(["conv-a", "conv-b"]);
    hung.open();
  });

  it("a DM is started while four awaited calls hang", async () => {
    const hung = gate();
    const started: string[] = [];
    for (const c of ["conv-1", "conv-2", "conv-3", "conv-4"]) await enqueue("message.delete", c);
    let inAir = 0;
    await startFlusher(
      async () => {
        inAir += 1;
        return hung.promise;
      },
      {
        deliveries: {
          run: async (row: OutboxRow) => {
            started.push(row.op);
          },
          stop: async () => {},
        },
      },
    );
    await until(() => inAir === 4);
    await enqueue("dm.send", "conv-5");
    flusher!.kick();
    // MUTATION: the bound taken per lane — the fifth conversation waits for a worker.
    await until(() => started.length > 0);
    expect(started).toEqual(["dm.send"]);
    expect(inAir).toBe(4);
    hung.open();
  });

  it("a hung lane with more due rows than a batch holds does not hide another lane", async () => {
    const hung = gate();
    for (let i = 0; i < 60; i++) await enqueue("message.delete", "conv-a");
    const b = await enqueue("message.delete", "conv-b");
    await startFlusher(async (_op, p) => (p.conversation_id === "conv-a" ? hung.promise : {}));
    // No kick after the start: the scan that started conv-a's lane reads again on its own.
    // MUTATION: no re-read in the scan — conv-b waits for the next kick or the idle timer.
    // MUTATION: the selector does not leave running lanes out — 50 rows of conv-a fill
    // every batch and conv-b is never read.
    await until(() => statusOf(b) === "SYNCED");
    expect(statusOf(b)).toBe("SYNCED");
    hung.open();
  });

  it("never has two rows of one conversation in the air, and sends them in order, under repeated kicks", async () => {
    const ids = [
      await enqueue("message.delete", "conv-a"),
      await enqueue("message.delete", "conv-a"),
      await enqueue("message.delete", "conv-a"),
    ];
    const order: string[] = [];
    let inAir = 0;
    let most = 0;
    const gates: ReturnType<typeof gate>[] = [];
    await startFlusher(async (_op, p) => {
      order.push(String(p.message_id));
      inAir += 1;
      most = Math.max(most, inAir);
      const g = gate();
      gates.push(g);
      await g.promise;
      inAir -= 1;
      return {};
    });
    for (let i = 0; i < 3; i++) {
      await until(() => gates.length === i + 1);
      for (let k = 0; k < 5; k++) {
        flusher!.kick();
        await turns(2);
      }
      gates[i].open();
    }
    await until(() => ids.every(id => statusOf(id) === "SYNCED"));
    // MUTATION: the lane not kept in the running set — a second lane of conv-a sends its
    // next row while the first is in the air.
    expect(most).toBe(1);
    expect(order).toEqual(["m-1", "m-2", "m-3"]);
  });

  it("asks for no scan when a lane only passed rows over", async () => {
    // A child whose parent waits out a long backoff is passed over by every lane that holds it.
    const parent = await enqueue("participant.add", "conv-a", { user_ids: ["x"] });
    f.raw
      .prepare(`UPDATE outbox SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE outbox_id = ?`)
      .run(parent);
    const { outbox_id: child } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "archivekey.distribute",
        idempotency_key: "child",
        conversation_id: "conv-a",
        parent_outbox_id: parent,
        payload: { conversation_id: "conv-a" },
      } as never),
    );
    const reads: number[] = [];
    const peekDue = outbox.peekDue.bind(outbox);
    outbox.peekDue = async (...args) => {
      reads.push(1);
      return peekDue(...args);
    };
    await startFlusher(async () => ({}));
    await turns(60);
    // MUTATION: a scan asked at every lane's end — the passed-over child is read again and
    // again for as long as its parent backs off.
    expect(reads.length).toBeLessThanOrEqual(2);
    expect(statusOf(child)).toBe("PENDING");
  });
});

describe("a lane's follow-ups", () => {
  it("go at once when the lane settled something, even with a kick in its run", async () => {
    const sent: string[] = [];
    let second: string | null = null;
    await enqueue("message.delete", "conv-a");
    // A debounce longer than the test: only the microtask path can send the follow-up.
    await startFlusher(
      async (_op, p) => {
        sent.push(String(p.message_id));
        if (p.message_id === "m-1") {
          // Released by this send, in the lane's own conversation, with a kick beside it.
          second = await enqueue("message.delete", "conv-a");
          flusher!.kick();
        }
        return {};
      },
      {},
      { kickDebounceMs: 60_000 },
    );
    await until(() => second !== null && statusOf(second) === "SYNCED");
    // MUTATION: the kick's debounce taken before the progressed path — the follow-up waits
    // for the debounce (here, past the test).
    expect(sent).toEqual(["m-1", "m-2"]);
  });
});

describe("stop and drain see every lane", () => {
  it("stop() while a lane waits for a send turn: nothing is claimed after it", async () => {
    const hung = gate();
    const sent: string[] = [];
    const a = await enqueue("message.delete", "conv-a");
    const b = await enqueue("message.delete", "conv-b");
    await startFlusher(
      async (_op, p) => {
        sent.push(String(p.conversation_id));
        return p.conversation_id === "conv-a" ? hung.promise : {};
      },
      {},
      { parallelism: 1 },
    );
    await until(() => sent.includes("conv-a"));
    // conv-b's lane holds no turn: the one turn is conv-a's.
    await turns(5);
    const stopped = flusher!.stop();
    hung.open();
    await stopped;
    flusher = null;
    // The call in the air was settled before stop() returned, never after.
    // MUTATION: stop() waits for the scan alone — conv-a's SYNCED lands after it.
    expect(statusOf(a)).toBe("SYNCED");
    // MUTATION: `running` not asked again after the turn — conv-b is claimed and sent while
    // the database closes.
    expect(sent).toEqual(["conv-a"]);
    expect(statusOf(b)).toBe("PENDING");
  });

  it("drainDue does not report drained while a lane settles what it sent", async () => {
    const tail = gate();
    let tailStarted = false;
    // An admission carrying its link: after SYNCED the link is kept locally, outside any
    // transaction, and only then does the lane end.
    await enqueue("participant.add", "conv-a", {
      user_ids: ["x"],
      group_state_link: { seq: 2, link_blob: "b", author_sig: "s", created_at: "t" },
    });
    await startFlusher(async () => ({ server_seq: 3 }), {
      recordOwnAdmissionLink: async () => {
        tailStarted = true;
        await tail.promise;
        return { kind: "skipped", reason: "no-account" };
      },
    });
    await until(() => tailStarted);
    let drained: boolean | null = null;
    void flusher!.drainDue(60_000).then(r => (drained = r.drained));
    // Past the drain's 100 ms poll, more than once.
    await until(() => drained !== null, 400);
    // MUTATION: lanes not counted — drained while the lane is in its post-SYNCED work.
    expect(drained).toBeNull();
    tail.open();
    await until(() => drained !== null);
    expect(drained).toBe(true);
  });

  it("a lane that ends while a scan is mid-read has what it released sent by the scan after", async () => {
    const first = gate();
    const sent: string[] = [];
    const firstId = await enqueue("message.delete", "conv-a");
    // The scan the test kicks reads with conv-a still running, and is held there.
    const reading = gate();
    let held = false;
    let heldRead = false;
    const peekDue = outbox.peekDue.bind(outbox);
    outbox.peekDue = async (...args) => {
      if (held && !heldRead) {
        heldRead = true;
        const running = args[1];
        await reading.promise;
        return peekDue(args[0], running);
      }
      return peekDue(...args);
    };
    await startFlusher(async (_op, p) => {
      sent.push(String(p.message_id));
      return p.message_id === "m-1" ? first.promise : {};
    });
    await until(() => sent.includes("m-1"));
    const second = await enqueue("message.delete", "conv-a");
    held = true;
    flusher!.kick();
    await until(() => heldRead);
    // The lane ends (and asks for a scan) while that scan is still reading.
    first.open();
    await until(() => statusOf(firstId) === "SYNCED");
    await turns(5);
    expect(sent).toEqual(["m-1"]);
    reading.open();
    // MUTATION: no rescan — the second row waits for the idle timer.
    await until(() => statusOf(second) === "SYNCED");
    expect(statusOf(second)).toBe("SYNCED");
  });
});

describe("the lane of a row", () => {
  // Every op the outbox knows of: the order catalogue, the delivery plane and the table.
  const OPS = [
    ...new Set([
      ...ORDERED_OPS,
      ...Object.keys(UNORDERED),
      ...DELIVERY_OPS,
      ...Object.keys(STANDALONE_ACCOUNT_OPS),
      "grp.log-append",
      "attachment.upload",
      "account-record.put",
      "prekeys.publish",
    ]),
  ];

  it("is the same in SQL and in code, for every op with and without a conversation", () => {
    const rows = OPS.flatMap(op => [
      { op, conversation_id: null },
      { op, conversation_id: "conv-1" },
    ]);
    const stmt = f.raw.prepare(
      `SELECT ${LANE_SQL("o")} AS lane FROM (SELECT ? AS op, ? AS conversation_id) o`,
    );
    for (const row of rows) {
      const { lane } = stmt.get(row.op, row.conversation_id) as { lane: string };
      // MUTATION: one of the two changed — the selector leaves out a lane other than the one
      // running, and that lane gets a second runner.
      expect([row.op, row.conversation_id, lane]).toEqual([
        row.op,
        row.conversation_id,
        laneOf(row),
      ]);
    }
  });

  it("puts the account's deliveries, each stand-alone op and the serial rest apart", () => {
    expect(laneOf({ op: "dm.request", conversation_id: null })).toBe(DELIVERY_LANE);
    expect(laneOf({ op: "group-card.publish", conversation_id: null })).toBe(
      `${ACCOUNT_LANE}:group-card.publish`,
    );
    expect(laneOf({ op: "prekeys.publish", conversation_id: null })).toBe(ACCOUNT_LANE);
    expect(laneOf({ op: "group-card.publish", conversation_id: "c" })).toBe("c");
  });
});
