/**
 * A conversation's lane goes on with the rows its own sends released, in the
 * same pass — never after the slowest call of another lane.
 *
 * Seen on devnet: a public group created with a member. The creation and its
 * first admission went in one pass; the key hand-overs behind them were held by
 * the creation when the pass picked its rows, so they were not in it. Another
 * lane of that pass sent a call whose answer never came (the socket died with
 * the app in the background), and the pass — which ends only when every lane
 * ends — held the next one for minutes. The member's first message waited for a
 * key that sat queued on the creator's phone until the creator opened the app.
 *
 * These run the real use case, the real outbox table and selector, and the real
 * flusher; only the network is scripted.
 */
import { createGroup } from "@/core/use-cases/groups";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { makeDeps, makeOutbox } from "../helpers/outbox";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(7));
const ME = "user-me";
const FRIEND = "user-friend";

let db: TestDb;
let outbox: OutboxRepository;

/**
 * The test database with its transactions taken one at a time, as the app's
 * write lane takes them: the flusher's lanes run side by side.
 */
function oneTransactionAtATime(raw: TestDb): TestDb {
  let tail: Promise<unknown> = Promise.resolve();
  const runInTransaction = <T>(fn: Parameters<TestDb["runInTransaction"]>[0]): Promise<T> => {
    const run = tail.then(() => raw.runInTransaction(fn as never)) as Promise<T>;
    tail = run.catch(() => undefined);
    return run;
  };
  return new Proxy(raw, {
    get: (target, key, receiver) =>
      key === "runInTransaction" ? runInTransaction : Reflect.get(target, key, receiver),
  });
}

beforeEach(() => {
  db = oneTransactionAtATime(makeTestDb());
  outbox = new OutboxRepository(db, ME);
  jest.spyOn(logger, "info").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
  jest.spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  db.close();
});

const groupDeps = () =>
  ({
    db: {
      runInTransaction: <T>(fn: (tx: never) => Promise<T>) => db.runInTransaction(fn as never),
    },
    conversationRepo: new ConversationRepository(db),
    participantRepo: new ConversationParticipantRepository(db),
    roomRepo: new GroupRoomRepository(db),
    outbox,
    groupStateRepo: new GroupStateRepository(db),
    accountIdentity: identity,
    creatorAccountPublicKey: identity.publicKey,
    groupCrypto: { mintArchiveKeyForGroup: async () => {} },
  }) as never;

/** A write in another conversation, queued before the group: a lane of its own. */
async function queueOtherWrite(): Promise<void> {
  await db.runInTransaction(tx =>
    outbox.enqueue(
      tx as never,
      {
        op: "conversation.update",
        idempotency_key: "other-1",
        conversation_id: "conv-other",
        payload: { conversation_id: "conv-other", name: "x" },
      } as never,
    ),
  );
}

const status = (op: string) =>
  db.raw.prepare(`SELECT status FROM outbox WHERE op = ? ORDER BY rowid`).all(op) as {
    status: string;
  }[];

async function runBesideHungCall(opts: { ownerWritesFirst?: boolean } = {}) {
  await queueOtherWrite();
  const { conversationId } = await createGroup(
    { creatorUserId: ME, name: "Testpub", memberUserIds: [FRIEND], isPublic: true },
    groupDeps(),
  );
  if (opts.ownerWritesFirst) {
    // The owner's first write in the group, queued before anything was sent.
    await db.runInTransaction(tx =>
      outbox.enqueue(
        tx as never,
        {
          op: "conversation.update",
          idempotency_key: "owner-first",
          conversation_id: conversationId,
          payload: { conversation_id: conversationId, name: "Testpub!" },
        } as never,
      ),
    );
  }
  const sent: string[] = [];
  let releaseHung: () => void = () => {};
  const hung = new Promise<unknown>(resolve => {
    releaseHung = () => resolve({});
  });
  const { deps } = makeDeps(makeOutbox([]), async (op, payload) => {
    const other = payload.conversation_id === "conv-other";
    sent.push(other ? "other" : op);
    // The answer that never comes while the app is away.
    if (other) return hung;
    return { server_seq: 1 };
  });
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      // The admission goes as it is (no chain to sign on, for this test).
      signAdmission: async () => ({ kind: "unlinked", reason: "no-chain" }),
      recordOwnAdmissionLink: async () => {},
      prepareArchiveHandOver: async (input: { conversationId: string }) => ({
        kind: "send",
        wire: { conversation_id: input.conversationId, key_id: "k", entries: [] },
      }),
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  // Waited for what the group's lane sends while the other call hangs (both hand-overs, and the
  // owner's write when there is one), against a deadline of wall time: a fixed 150 ms was
  // outlasted by the lane's own rescans under the full suite's load.
  const sentAll = () =>
    sent.filter(op => op === "archivekey.distribute").length >= 2 &&
    (!opts.ownerWritesFirst || sent.includes("conversation.update"));
  const deadline = Date.now() + 3_000;
  while (!sentAll() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
  // A beat for a send that must not follow (a third hand-over) to show.
  await new Promise(r => setTimeout(r, 30));
  const whileHung = [...sent];
  releaseHung();
  await flusher.stop();
  return { whileHung };
}

describe("a new public group's key hand-overs, beside a call whose answer never comes", () => {
  it("are sent in the pass their creation and admission settled in", async () => {
    const { whileHung } = await runBesideHungCall();
    expect(whileHung).toContain("participant.add");
    // MUTATION: the lane ends with its batch — the hand-overs wait for the hung
    // call of another lane, and the member's first message waits with them.
    expect(whileHung.filter(op => op === "archivekey.distribute")).toHaveLength(2);
    expect(status("archivekey.distribute")).toEqual([{ status: "SYNCED" }, { status: "SYNCED" }]);
  });

  it("still go after the admission, never ahead of it", async () => {
    const { whileHung } = await runBesideHungCall();
    const add = whileHung.indexOf("participant.add");
    const create = whileHung.indexOf("conversation.create-group");
    const handOvers = whileHung
      .map((op, i) => (op === "archivekey.distribute" ? i : -1))
      .filter(i => i >= 0);
    expect(create).toBeGreaterThanOrEqual(0);
    expect(handOvers.every(i => i > create)).toBe(true);
    // The admission's own hand-over follows the admission.
    expect(Math.max(...handOvers)).toBeGreaterThan(add);
  });

  it("go with the owner's first write in the group, in its order, in the same pass", async () => {
    const { whileHung } = await runBesideHungCall({ ownerWritesFirst: true });
    expect(whileHung).toContain("other");
    const write = whileHung.indexOf("conversation.update");
    expect(write).toBeGreaterThan(whileHung.indexOf("participant.add"));
    expect(whileHung.filter(op => op === "archivekey.distribute")).toHaveLength(2);
    expect(status("conversation.update").map(r => r.status)).toContain("SYNCED");
  });
});
