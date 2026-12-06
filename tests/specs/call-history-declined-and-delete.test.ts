/**
 * Two things the Calls list owed the callee, on real
 * SQLite:
 *
 *  - A call the callee DECLINED drew as a red "Missed". Declined and missed are
 *    stored apart (status DECLINED / MISSED, and the badge counts MISSED only);
 *    the list folded them into one flag. It says which one happened now.
 *  - A row the user did not start (incoming, missed, declined) could not be
 *    deleted: `deleteCallEntry` skipped anything the user was not the initiator
 *    of, silently, and the screen dropped the row anyway. Every row the list
 *    shows is the user's to delete.
 */
import { deleteCallEntry, getCallHistory } from "@/calling/services/CallHistoryService";
import {
  CallHistoryRepository,
  type CallStatus,
} from "@/data/repositories/PendingTxCallHistoryRepositories";
import { callMetaLabel, toCallEntry } from "@/features/calls/callEntry";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let mockInfra: unknown;
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra,
}));
jest.mock("@/calling/managers/CallManager", () => ({ peekCallManager: () => null }));
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/features/subscription", () => ({ getNftCollectionColor: () => null }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ME = "me-1";
const PEER = "peer-1";
const STRANGER = "stranger-1";

let f: LocalDbFixture;
let repo: CallHistoryRepository;
const emitted: string[] = [];
beforeEach(async () => {
  emitted.length = 0;
  f = await makeLocalDb();
  repo = new CallHistoryRepository(f.db as never);
  f.emitter.on("call_history_changed", () => emitted.push("call_history_changed"));
  mockInfra = {
    db: f.db,
    callHistoryRepo: repo,
    outboxRepo: new OutboxRepository(f.db as never, ME),
  };
});
afterEach(async () => {
  await f.close();
});

function addCall(id: string, initiator: string, callee: string, status: CallStatus) {
  f.raw
    .prepare(
      `INSERT INTO call_history
         (call_id, conversation_id, call_type, initiator_user_id, participants,
          started_at, ended_at, duration_seconds, status)
       VALUES (?, 'conv-1', 'AUDIO', ?, ?, '2026-11-04T10:00:00.000Z',
               '2026-11-04T10:00:05.000Z', 0, ?)`,
    )
    .run(id, initiator, JSON.stringify([initiator, callee]), status);
}

const idsLeft = () =>
  (f.raw.prepare(`SELECT call_id FROM call_history ORDER BY call_id`).all() as any[]).map(
    r => r.call_id,
  );

async function entryOf(id: string) {
  const rows = (await getCallHistory(ME)) as any[];
  return toCallEntry(rows.find(r => r.callId === id));
}

describe("#16c: a declined call is not a missed one", () => {
  it("the callee's declined call is typed and worded Declined, and is not missed", async () => {
    addCall("declined", PEER, ME, "DECLINED");

    const raw = ((await getCallHistory(ME)) as any[])[0];
    expect(raw.wasMissed).toBe(false);
    expect(raw.wasDeclined).toBe(true);

    const call = await entryOf("declined");
    // MUTATION: wasMissed folding DECLINED back in — the red "Missed".
    expect(call.type).toBe("declined");
    expect(callMetaLabel(call)).toBe("Declined · Audio");
  });

  it("a call the callee never answered stays Missed", async () => {
    addCall("missed", PEER, ME, "MISSED");

    const call = await entryOf("missed");
    expect(call.type).toBe("missed");
    expect(callMetaLabel(call)).toBe("Missed · Audio");
  });

  it("the missed badge counts the missed call and not the declined one", async () => {
    addCall("missed", PEER, ME, "MISSED");
    addCall("declined", PEER, ME, "DECLINED");

    expect(await repo.countUnseenMissed(ME)).toBe(1);
  });

  it("a call the user placed is not marked declined or missed on their own list", async () => {
    addCall("out", ME, PEER, "DECLINED");

    const raw = ((await getCallHistory(ME)) as any[])[0];
    expect(raw.wasMissed).toBe(false);
    expect(raw.wasDeclined).toBe(false);
  });
});

describe("#16a: every row the list shows can be deleted", () => {
  it.each([
    ["an incoming call", "COMPLETED"],
    ["a missed call", "MISSED"],
    ["a declined call", "DECLINED"],
  ] as const)("deletes %s the user did not start", async (_name, status) => {
    addCall("in-1", PEER, ME, status);
    addCall("other", PEER, ME, "COMPLETED");

    await deleteCallEntry("in-1", ME);

    // MUTATION: the old initiator-only guard — the row stays and nothing says so.
    expect(idsLeft()).toEqual(["other"]);
    await new Promise(r => setImmediate(r));
    expect(emitted).toContain("call_history_changed");
  });

  it("still deletes a call the user started, by the same path", async () => {
    addCall("out-1", ME, PEER, "COMPLETED");
    await deleteCallEntry("out-1", ME);
    expect(idsLeft()).toEqual([]);
  });

  it("a row already gone is already deleted", async () => {
    await expect(deleteCallEntry("nope", ME)).resolves.toBeUndefined();
  });

  it("is this device's only: nothing is sent anywhere", async () => {
    addCall("in-1", PEER, ME, "COMPLETED");

    await deleteCallEntry("in-1", ME);

    // MUTATION: an op queued again — the history would leave the device.
    expect(f.raw.prepare(`SELECT * FROM outbox`).all()).toEqual([]);
    expect(idsLeft()).toEqual([]);
  });

  it("refuses, loudly, a call the user is no party of", async () => {
    addCall("theirs", PEER, STRANGER, "COMPLETED");

    await expect(deleteCallEntry("theirs", ME)).rejects.toThrow(/not in this account's history/);
    expect(idsLeft()).toEqual(["theirs"]);
    expect(f.raw.prepare(`SELECT * FROM outbox`).all()).toEqual([]);
  });
});
