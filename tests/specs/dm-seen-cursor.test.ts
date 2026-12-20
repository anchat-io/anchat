/**
 * A DM's seen cursors of mentions and reactions travel to the account's other phones as the
 * account's own sealed `group-seen` record, keyed by the conversation (the same record a
 * private group uses; the kind's name is a protocol constant).
 *
 *   1. marking a DM's reactions seen puts the record and queues no server op;
 *   2. the record laid on another phone advances its own row, never rewinds it, and tells the
 *      chat list only when a row moved;
 *   3. a record that reached a phone before its DM row existed is laid when `projectDm`
 *      writes the row.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";
import { routeSeenCursor } from "@/core/use-cases/conversations/seenCursor";
import { advanceConversationSeen } from "@/core/use-cases/groups/groupAccountRecords";
import { projectDm } from "@/core/use-cases/dm/dmRelation";
import { applyRecordChanged } from "@/infrastructure/records/AccountRecordSync";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";

const ME = "me";
const PEER = "peer";
const DM = "dm-1";
const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-02T10:00:00.000Z";

/** The records server: put by compare-and-set, list by id. */
function recordServer() {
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

async function flush(f: LocalDbFixture, h: RecordsHarness) {
  const rows = f.raw
    .prepare(`SELECT * FROM outbox WHERE op LIKE 'account-record.%' AND status = 'PENDING'`)
    .all() as unknown as OutboxRow[];
  for (const row of rows) {
    f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(row.outbox_id);
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

const dmRow = (f: LocalDbFixture) =>
  f.db.runInTransaction(tx =>
    projectDm(tx, {
      selfUserId: ME,
      peerUserId: PEER,
      conversationId: DM,
      state: "active",
      at: T1,
    }),
  );

const seenOf = (f: LocalDbFixture) =>
  f.raw
    .prepare(
      `SELECT last_seen_mention_at AS m, last_seen_reaction_at AS r
         FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(DM, ME);

/** Every topic the database told after its commits, in order. */
function heard(f: LocalDbFixture, topics: string[]): string[] {
  const got: string[] = [];
  for (const t of topics) f.emitter.on(t, () => got.push(t));
  return got;
}

const TOPICS = [
  "reactions_changed_global",
  `participants_changed:${DM}`,
  `reactions_changed_conv:${DM}`,
];

describe("a DM's seen cursors across the account's phones", () => {
  const server = recordServer();
  let fa: LocalDbFixture;
  let fb: LocalDbFixture;
  let a: RecordsHarness;
  let b: RecordsHarness;
  beforeEach(async () => {
    server.rows.clear();
    fa = await makeLocalDb();
    fb = await makeLocalDb();
    a = makeRecords(fa, { userId: ME, rpc: server });
    b = makeRecords(fb, { userId: ME, rpc: server, deviceId: "device-b" });
    // B serves the account (its listing: nothing yet).
    b.sync.start();
    await b.settle();
  });
  afterEach(async () => {
    await fa.close();
    await fb.close();
  });

  /** B fetches every record A flushed, as the records topic tells it. */
  const follow = async () => {
    for (const [id, row] of server.rows) {
      await fb.db.runInTransaction(tx =>
        applyRecordChanged(b.sync)({ record_id: id, version: row.version }, tx, {} as never),
      );
    }
    await b.settle();
  };

  const markSeenOnA = async (field: "mention" | "reaction", at: string) => {
    const route = await fa.db.runInTransaction(tx =>
      routeSeenCursor(
        tx,
        { outbox: a.outbox, records: a.sync },
        { conversationId: DM, userId: ME, field, at },
      ),
    );
    await flush(fa, a);
    return route;
  };

  it("marking a DM's reactions seen puts the record keyed by the conversation and queues no server op", async () => {
    await dmRow(fa);
    // MUTATION: the private-group check restored — the DM's cursor stays on this phone.
    expect(await markSeenOnA("reaction", T1)).toBe("account-record");
    expect(await a.sync.read("group-seen", DM)).toEqual({ mention_at: null, reaction_at: T1 });
    const ops = (fa.raw.prepare(`SELECT op FROM outbox`).all() as Array<{ op: string }>).map(
      r => r.op,
    );
    expect(ops).not.toContain("participant.seen-cursor");
    expect(server.rows.size).toBe(1);
  });

  it("laid on another phone it advances the own row, never rewinds it, and tells the list only when a row moved", async () => {
    await dmRow(fa);
    await dmRow(fb);
    const got = heard(fb, TOPICS);

    await markSeenOnA("reaction", T2);
    await follow();
    expect(seenOf(fb)).toEqual({ m: null, r: T2 });
    // MUTATION: the global emit removed — the list badge on the other phone stays.
    expect(got.sort()).toEqual([...TOPICS].sort());

    // An older record laid over it (a replay, a merge the other way round): nothing moves,
    // nothing is told.
    got.length = 0;
    await fb.db.runInTransaction(async tx => {
      const { layConversationSeen } =
        await import("@/data/repositories/ParticipantRoomRepositories");
      await layConversationSeen(tx, ME, DM, { mention_at: null, reaction_at: T1 });
    });
    expect(seenOf(fb)).toEqual({ m: null, r: T2 });
    // MUTATION: emitted whenever a record is laid — every replay reloads the whole list.
    expect(got).toEqual([]);

    // A mention cursor alone: the open chat and the list are told, the reactions are not.
    await markSeenOnA("mention", T2);
    await follow();
    expect(seenOf(fb)).toEqual({ m: T2, r: T2 });
    expect(got.sort()).toEqual(["reactions_changed_global", `participants_changed:${DM}`].sort());
  });

  it("a record laid before the DM's row exists is applied when projectDm writes the row", async () => {
    await fa.db.runInTransaction(tx =>
      advanceConversationSeen({ records: a.sync }, { conversationId: DM, reactionAt: T2 }, tx),
    );
    await flush(fa, a);
    await follow();
    // B holds the record but no row to lay it on.
    expect(await b.sync.read("group-seen", DM)).toEqual({ mention_at: null, reaction_at: T2 });
    expect(seenOf(fb)).toBeUndefined();

    await dmRow(fb);
    // MUTATION: the call in projectDm removed — the reaction seen on the other phone is a
    // badge here for good.
    expect(seenOf(fb)).toEqual({ m: null, r: T2 });
  });
});
