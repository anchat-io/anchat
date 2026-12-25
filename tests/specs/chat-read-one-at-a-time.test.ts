/**
 * A chat on screen reads itself one read at a time.
 *
 * An open asks for the read twice in the same moment (once when the unread
 * boundary is known, once as the window lands), and a send asks again. Each
 * request used to start its own transaction, and the later ones, judged on a read
 * connection that could not yet see the first one's write, moved nothing and still
 * held the write lane.
 *
 * A request fixes its target (the newest incoming message and its position) when it
 * is made. One whose target is the same as that of a read in flight for the same
 * conversation is that read. Anything else starts at once: a newer read never waits
 * for an older one, and an older one never leans on a newer read that may move nothing.
 */
import { OnScreenReader, type ConversationOnScreen } from "@/features/chats/onScreenRead";
import { LockStandingStore, type LockStanding } from "@/shared/presenceGate";
import { markAsRead, type ReadTarget } from "@/core/use-cases/messages/markAsRead";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

/** An app in front the whole time: these specs are about other reasons. */
const ALWAYS_ACTIVE = { isActive: () => true, subscribe: () => () => undefined };

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

interface Run {
  key: string;
  through: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

/** A reader with a store of its own and reads that settle when the spec says. */
function harness(initial: LockStanding = "no_lock") {
  const standing = new LockStandingStore();
  standing.set(initial);
  let room = "conv-1";
  const newest = new Map<string, number | null>([
    ["conv-1", 1],
    ["conv-2", 1],
  ]);
  const runs: Run[] = [];
  const failures: unknown[] = [];
  let targetFails = false;
  const reader = new OnScreenReader({
    onScreen: (): ConversationOnScreen => {
      const key = room;
      return {
        key,
        readTarget: async () => {
          if (targetFails) throw new Error("read failed");
          const seq = newest.get(key) ?? null;
          return seq === null ? null : { message_id: `${key}-m-${seq}`, created_seq: seq };
        },
        markAsRead: (target: ReadTarget) =>
          new Promise<void>((resolve, reject) => {
            runs.push({ key, through: target.created_seq, resolve, reject });
          }),
      };
    },
    standing,
    activity: ALWAYS_ACTIVE,
    onFailed: err => failures.push(err),
  });
  reader.focus();
  return {
    standing,
    reader,
    runs,
    failures,
    land: (key = room) => newest.set(key, (newest.get(key) ?? 0) + 1),
    nothingIncoming: (key = room) => newest.set(key, null),
    /** The newest incoming message goes (erased): the one before it is the newest again. */
    drop: (key = room) => newest.set(key, (newest.get(key) ?? 1) - 1),
    switchTo: (key: string) => {
      room = key;
    },
    targetFails: (on: boolean) => {
      targetFails = on;
    },
    settle: async (i: number) => {
      runs[i].resolve();
      await flush();
    },
    fail: async (i: number) => {
      runs[i].reject(new Error("db closed"));
      await flush();
    },
  };
}

describe("folding", () => {
  it("two requests in one tick start one read", async () => {
    const h = harness();
    h.reader.request();
    h.reader.request();
    await flush();
    // MUTATION: the fold dropped — two reads, two transactions at an open.
    expect(h.runs).toHaveLength(1);
  });

  it("a request during the flight with the same target starts nothing, during or after it", async () => {
    const h = harness();
    h.reader.request();
    await flush();
    h.reader.request();
    await flush();
    expect(h.runs).toHaveLength(1);
    await h.settle(0);
    expect(h.runs).toHaveLength(1);
    expect(h.failures).toEqual([]);
  });

  it("a request during the flight with a further target starts at once, through that target", async () => {
    const h = harness();
    h.reader.request();
    await flush();
    h.land();
    h.reader.request();
    await flush();
    // Not held until the first settles: a newer read is never later than it would be alone.
    expect(h.runs.map(r => r.through)).toEqual([1, 2]);
    await h.settle(0);
    await h.settle(1);
    expect(h.runs).toHaveLength(2);
  });

  it("a request during the flight with an older target starts its own read at once, through it", async () => {
    const h = harness();
    h.land(); // newest at 2
    h.reader.request();
    await flush();
    h.drop(); // the message at 2 is erased: the newest is 1 again
    h.reader.request();
    await flush();
    // MUTATION: fold on `>=` — folded into the read through 2, which may move nothing now.
    expect(h.runs.map(r => r.through)).toEqual([2, 1]);
  });

  it("three requests during the flight with the same target: still one read in all", async () => {
    const h = harness();
    h.reader.request();
    await flush();
    h.reader.request();
    h.reader.request();
    h.reader.request();
    await flush();
    await h.settle(0);
    expect(h.runs).toHaveLength(1);
  });

  it("nothing incoming starts no flight, and a later request with a target runs", async () => {
    const h = harness();
    h.nothingIncoming();
    h.reader.request();
    await flush();
    expect(h.runs).toHaveLength(0);
    h.land();
    h.reader.request();
    await flush();
    expect(h.runs.map(r => r.through)).toEqual([1]);
  });

  it("a settled flight answers no later request", async () => {
    const h = harness();
    h.reader.request();
    await flush();
    await h.settle(0);
    // The same target again, after the flight: it runs (the use case finds the cursor there).
    h.reader.request();
    await flush();
    expect(h.runs).toHaveLength(2);
  });
});

describe("a read that fails", () => {
  it("with a request folded into it is reported and run once more, for the same target", async () => {
    const h = harness();
    h.reader.request();
    h.reader.request();
    await flush();
    await h.fail(0);
    expect(h.failures).toHaveLength(1);
    expect(h.runs.map(r => r.through)).toEqual([1, 1]);
    await h.settle(1);
    expect(h.runs).toHaveLength(2);
    expect(h.failures).toHaveLength(1);
  });

  it("whose retry fails too is reported again and ends there", async () => {
    const h = harness();
    h.reader.request();
    h.reader.request();
    await flush();
    await h.fail(0);
    await h.fail(1);
    expect(h.failures).toHaveLength(2);
    expect(h.runs).toHaveLength(2);
  });

  it("with nothing folded into it is reported and not retried", async () => {
    const h = harness();
    h.reader.request();
    await flush();
    await h.fail(0);
    expect(h.failures).toHaveLength(1);
    expect(h.runs).toHaveLength(1);
  });

  it("leaves no flight behind: the next request runs", async () => {
    const h = harness();
    h.reader.request();
    await flush();
    await h.fail(0);
    h.reader.request();
    await flush();
    // MUTATION: a failed flight left registered — the next request is folded into a read
    // that is over, and never runs.
    expect(h.runs).toHaveLength(2);
  });

  it("a target that cannot be read is reported, leaves no flight, and the next request runs", async () => {
    const h = harness();
    h.targetFails(true);
    h.reader.request();
    await flush();
    expect(h.failures).toHaveLength(1);
    expect(h.runs).toHaveLength(0);
    h.targetFails(false);
    h.reader.request();
    await flush();
    expect(h.runs).toHaveLength(1);
  });

  it("a conversation that cannot be taken is reported, not thrown at the screen", async () => {
    const standing = new LockStandingStore();
    standing.set("no_lock");
    const failures: unknown[] = [];
    const reader = new OnScreenReader({
      onScreen: () => {
        throw new Error("no account");
      },
      standing,
      activity: ALWAYS_ACTIVE,
      onFailed: err => failures.push(err),
    });
    reader.focus();
    expect(() => reader.request()).not.toThrow();
    expect(failures).toHaveLength(1);
  });
});

describe("focus and the lock, as before", () => {
  it("blur during the flight: it completes, the folded request is answered, nothing is owed", async () => {
    const h = harness();
    h.reader.request();
    h.reader.request();
    await flush();
    h.reader.blur();
    h.land();
    h.reader.request(); // not in front: starts nothing, owes nothing
    await h.settle(0);
    h.reader.focus();
    await flush();
    expect(h.runs.map(r => r.through)).toEqual([1]);
  });

  it("the lock coming up during a flight: a request under it is withheld, not folded; one read goes at unlock", async () => {
    const h = harness("unlocked");
    h.reader.request();
    h.reader.request(); // folded into the open's read
    await flush();
    h.standing.lock();
    h.land(); // a message lands under the lock
    h.reader.request();
    await flush();
    expect(h.runs).toHaveLength(1);
    // The open's read fails: its retry reads through what it was asked for, never the
    // message that landed under the lock.
    await h.fail(0);
    // MUTATION: the retry reads the newest message at its own time — through 2.
    expect(h.runs.map(r => r.through)).toEqual([1, 1]);
    await h.settle(1);
    h.standing.set("unlocked");
    await flush();
    expect(h.runs.map(r => r.through)).toEqual([1, 1, 2]);
  });

  it("a room switch during the flight: the new room is not folded into the old room's read", async () => {
    const h = harness();
    h.reader.request();
    h.reader.request(); // folded
    await flush();
    h.switchTo("conv-2");
    h.reader.request(); // the same position, another conversation
    await flush();
    // MUTATION: folding across conversations — conv-2 is answered by conv-1's read.
    expect(h.runs.map(r => [r.key, r.through])).toEqual([
      ["conv-1", 1],
      ["conv-2", 1],
    ]);
    // The old room's retry runs against the old room.
    await h.fail(0);
    expect(h.runs.map(r => r.key)).toEqual(["conv-1", "conv-2", "conv-1"]);
  });
});

describe("on the real database", () => {
  const ME = "user-me";
  const PEER = "user-peer";
  const DM = "conv-dm";
  let f: LocalDbFixture;

  beforeEach(async () => {
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(DM, ME);
    for (const user of [ME, PEER]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, acceptance_status, role)
           VALUES (?, ?, ?, 't', 'ACCEPTED', 'MEMBER')`,
        )
        .run(`p-${user}`, DM, user);
    }
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
         VALUES ('m-1', ?, ?, 'TEXT', 'x', 'SENT', 30, 't')`,
      )
      .run(DM, PEER);
    f.executed.length = 0;
  });
  afterEach(async () => {
    await f.close();
  });

  it("two requests in one tick: one transaction, one receipt", async () => {
    const standing = new LockStandingStore();
    standing.set("no_lock");
    const messageRepo = new MessageRepository(f.db as never);
    const participantRepo = new ConversationParticipantRepository(f.db as never);
    const outbox = new OutboxRepository(f.db as never, ME);
    const failures: unknown[] = [];
    let done = 0;
    const reader = new OnScreenReader({
      onScreen: () => ({
        key: DM,
        readTarget: () => messageRepo.getNewestIncoming(DM, ME),
        markAsRead: async target => {
          await markAsRead(
            { conversationId: DM, userId: ME },
            { db: f.db, messageRepo, participantRepo, outbox },
            target,
          );
          done++;
        },
      }),
      standing,
      activity: ALWAYS_ACTIVE,
      onFailed: err => failures.push(err),
    });
    reader.focus();
    reader.request();
    reader.request();
    for (let i = 0; i < 50 && done === 0; i++) await new Promise(r => setImmediate(r));
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    expect(failures).toEqual([]);
    expect(done).toBe(1);
    expect(f.executed.filter(s => s === "BEGIN")).toHaveLength(1);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'dm.receipt'`).get()).toEqual(
      {
        n: 1,
      },
    );
  });
});

describe("on the real database, a private group whose newest message goes during the flight", () => {
  const ME = "user-me";
  const PEER = "user-peer";
  const OTHER = "user-other";
  const GROUP = "conv-group";
  let f: LocalDbFixture;

  beforeEach(async () => {
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', 'sender-keys')`,
      )
      .run(GROUP, ME);
    for (const user of [ME, PEER, OTHER]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, acceptance_status, role)
           VALUES (?, ?, ?, 't', 'ACCEPTED', 'MEMBER')`,
        )
        .run(`p-${user}`, GROUP, user);
    }
    for (const [id, sender, seq] of [
      ["g-10", OTHER, 10],
      ["g-20", PEER, 20],
    ] as const) {
      f.raw
        .prepare(
          `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
           VALUES (?, ?, ?, 'TEXT', 'x', 'SENT', ?, 't')`,
        )
        .run(id, GROUP, sender, seq);
    }
  });
  afterEach(async () => {
    await f.close();
  });

  it("the request for the older message reads it, and its receipt goes to its author", async () => {
    const standing = new LockStandingStore();
    standing.set("no_lock");
    const messageRepo = new MessageRepository(f.db as never);
    const participantRepo = new ConversationParticipantRepository(f.db as never);
    const outbox = new OutboxRepository(f.db as never, ME);
    const failures: unknown[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>(r => {
      releaseFirst = r;
    });
    const settled: number[] = [];
    const reader = new OnScreenReader({
      onScreen: () => ({
        key: GROUP,
        readTarget: () => messageRepo.getNewestIncoming(GROUP, ME),
        markAsRead: async target => {
          // The read through 20 waits for the lane while the message at 20 goes.
          if (target.created_seq === 20) await firstHeld;
          await markAsRead(
            { conversationId: GROUP, userId: ME },
            { db: f.db, messageRepo, participantRepo, outbox },
            target,
          );
          settled.push(target.created_seq);
        },
      }),
      standing,
      activity: ALWAYS_ACTIVE,
      onFailed: err => failures.push(err),
    });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise(r => setImmediate(r));
    };

    reader.focus();
    reader.request(); // through g-20
    // Its target is read and its read is waiting.
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    f.raw.prepare(`DELETE FROM messages WHERE message_id = 'g-20'`).run();
    reader.request(); // the newest is g-10 now
    await until(() => settled.includes(10));
    releaseFirst();
    await until(() => settled.length === 2);

    expect(failures).toEqual([]);
    expect(settled).toEqual([10, 20]);
    // MUTATION: fold on `>=` — the g-10 request is folded into the read through g-20,
    // which moves nothing, and g-10 stays unread.
    expect(
      f.raw
        .prepare(
          `SELECT last_read_message_id AS id, last_read_seq AS seq FROM conversation_participants
            WHERE conversation_id = ? AND user_id = ?`,
        )
        .get(GROUP, ME),
    ).toEqual({ id: "g-10", seq: 10 });
    const rows = (
      f.raw
        .prepare(`SELECT op, payload FROM outbox WHERE conversation_id = ?`)
        .all(GROUP) as Array<{
        op: string;
        payload: string;
      }>
    ).map(r => ({ op: r.op, ...JSON.parse(r.payload) }));
    expect(rows).toEqual([
      expect.objectContaining({ op: "grp.receipt", read_through: 10, authors: [OTHER] }),
    ]);
  });
});
