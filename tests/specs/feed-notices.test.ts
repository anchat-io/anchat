/**
 * A feed copy of a message says it exists; it does not carry it.
 *
 * A member's feed carries `message.notice` / `message.edit-notice` and the
 * device takes the body from where it lives: the owed queue (`delivery.owed`)
 * for a DM or a private group, the conversation's history (`messages.history`)
 * for a public group, remembered in `message_fetches_owed` until a page settles
 * it. These hold the client half on real SQLite:
 *   - a notice writes no message row, and records the public group's fetch in
 *     the transaction that applies it;
 *   - the bodies land through `writeSyncedMessage`, with every rule the live
 *     apply owes, and the chat list re-sorts when they land;
 *   - a closed chat catches up every message, and a message whose conversation
 *     event was pruned still arrives — from the row;
 *   - the drain sends the acknowledgements already queued before it asks.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { MessageFetchesOwedRepository } from "@/data/repositories/MessageFetchesOwedRepository";
import { fetchOwedArchiveBodies } from "@/infrastructure/sync/messageBodyFetcher";
import {
  applyMessageEditNotice,
  applyMessageNotice,
  MESSAGE_FETCHES_OWED,
  type MessageNoticeDeps,
} from "@/infrastructure/sync/applyHandlers/messageNotices";

const T0 = "2026-11-06T10:00:00.000Z";
const T1 = "2026-11-06T10:01:00.000Z";
const T2 = "2026-11-06T10:02:00.000Z";
const SELF_DEVICE = "my-device";

let f: LocalDbFixture;
let heard: string[];
beforeEach(async () => {
  f = await makeLocalDb();
  heard = [];
  for (const topic of [MESSAGE_FETCHES_OWED, "conversations_changed"]) {
    f.emitter.on(topic, () => heard.push(topic));
  }
  f.raw.exec(`INSERT INTO conversations
      (conversation_id, conversation_type, created_by, created_at, updated_at, last_message_at, crypto_model)
    VALUES ('dm', 'DIRECT', 'bob', '${T0}', '${T0}', '${T0}', 'direct'),
           ('pub', 'GROUP', 'bob', '${T0}', '${T0}', '${T0}', 'archive');
    INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
    VALUES ('dm:me', 'dm', 'me', '${T0}'), ('pub:me', 'pub', 'me', '${T0}');`);
});
afterEach(() => f.close());

const all = (sql: string) => f.raw.prepare(sql).all() as Array<Record<string, unknown>>;
const messages = () => all(`SELECT message_id FROM messages ORDER BY message_id`);
const fetches = () =>
  all(`SELECT conversation_id, from_seq, to_seq FROM message_fetches_owed ORDER BY from_seq`);
const lastMessageAt = (cid: string) =>
  (
    f.raw
      .prepare(`SELECT last_message_at FROM conversations WHERE conversation_id = ?`)
      .get(cid) as {
      last_message_at: string;
    }
  ).last_message_at;
/** The emits of a commit fire after it, through a microtask and a tick. */
const settled = () => new Promise<void>(r => setTimeout(r, 0));

function noticeDeps(followed: string[] = []): MessageNoticeDeps {
  return {
    messageRepo: new MessageRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    selfUserId: () => "me",
    followsConversation: cid => followed.includes(cid),
  };
}

const notice = (id: string, cid: string, seq: number, extra: Record<string, unknown> = {}) => ({
  message_id: id,
  conversation_id: cid,
  sender_id: "bob",
  version_id: "",
  sent_at: T1,
  crypto_model: cid === "pub" ? "archive" : "direct",
  server_seq: seq,
  created_seq: seq,
  server_timestamp: 1,
  ...extra,
});

const feedEvent = (data: Record<string, unknown>, type = "message.notice") =>
  ({ topic: "user/me/feed", seq: 7, type, data, server_timestamp: 1 }) as never;

async function applyNotice(
  data: Record<string, unknown>,
  deps = noticeDeps(),
  type: "message.notice" | "message.edit-notice" = "message.notice",
) {
  const handler =
    type === "message.notice" ? applyMessageNotice(deps) : applyMessageEditNotice(deps);
  await f.db.runInTransaction(tx => handler(data, tx, feedEvent(data, type)));
  await settled();
}

async function storeRow(id: string, cid: string, seq: number) {
  await f.db.runInTransaction(tx =>
    new MessageRepository(f.db as never).upsertFromSync(
      {
        message_id: id,
        conversation_id: cid,
        sender_id: "bob",
        encrypted_content: `held-${id}`,
        content_type: "TEXT",
        encryption_version: 3,
        sent_at: T0,
        server_seq: seq,
        created_seq: seq,
        server_timestamp: 0,
        version_id: "",
      },
      tx,
    ),
  );
}

describe("a notice", () => {
  it("of a DM is refused by name: a DM is a deposit, never a server event", async () => {
    // MUTATION: a notice of a conversation the server does not host read as an owed body.
    await expect(applyNotice(notice("m1", "dm", 4))).rejects.toThrow(/does not host/);
    expect(messages()).toEqual([]);
    expect(fetches()).toEqual([]);
    expect(heard).toEqual([]);
    // MUTATION: the list moved on the notice — a newer position, an older preview.
    expect(lastMessageAt("dm")).toBe(T0);
  });

  it("of a public group records its fetch in the notice's own transaction, merged", async () => {
    await applyNotice(notice("p5", "pub", 5));
    await applyNotice(notice("p6", "pub", 6));
    await applyNotice(notice("p9", "pub", 9));

    expect(messages()).toEqual([]);
    // Adjacent positions are one row; a gap is two.
    expect(fetches()).toEqual([
      { conversation_id: "pub", from_seq: 5, to_seq: 6 },
      { conversation_id: "pub", from_seq: 9, to_seq: 9 },
    ]);
    expect(heard).toEqual([MESSAGE_FETCHES_OWED, MESSAGE_FETCHES_OWED, MESSAGE_FETCHES_OWED]);

    // Rolled back with the page that carried it: nothing owed, nothing asked.
    heard = [];
    await expect(
      f.db.runInTransaction(async tx => {
        await applyMessageNotice(noticeDeps())(
          notice("p7", "pub", 7),
          tx,
          feedEvent(notice("p7", "pub", 7)),
        );
        throw new Error("the page failed");
      }),
    ).rejects.toThrow("the page failed");
    await settled();
    // MUTATION: the fetch recorded outside the page's transaction.
    expect(fetches()).toHaveLength(2);
    expect(heard).toEqual([]);
  });

  it("is nothing for a row held at its version, a followed conversation, a purged sender or an erased chat", async () => {
    await storeRow("m1", "dm", 4);
    await applyNotice(notice("m1", "dm", 4)); // the sender's own echo
    await applyNotice(notice("p1", "pub", 5), noticeDeps(["pub"])); // the chat is open
    f.raw.exec(`INSERT INTO purged_users (user_id, purged_at) VALUES ('mallory', '${T0}')`);
    await applyNotice(notice("m2", "dm", 6, { sender_id: "mallory" }));
    f.raw
      .exec(`INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
                VALUES ('pub', 'other-user', 'left', NULL, '${T0}')`);
    await applyNotice(notice("p2", "pub", 8));

    // MUTATION: any of the four guards dropped — a second download, or a fetch
    // for what nothing will keep.
    expect(fetches()).toEqual([]);
    expect(heard).toEqual([]);
  });

  it("of an edit asks only for a row this device holds, at an older version", async () => {
    const edit = (seq: number, extra: Record<string, unknown> = {}) => {
      const { sender_id: _s, sent_at: _t, ...rest } = notice("m1", "pub", seq, extra);
      return { ...rest, created_seq: 4, edited_at: T2 };
    };
    // Not held: the edit arrives with the history, if it is ever this member's.
    await applyNotice(edit(9), noticeDeps(), "message.edit-notice");
    expect(heard).toEqual([]);

    await storeRow("m1", "pub", 4);
    await applyNotice(edit(9), noticeDeps(), "message.edit-notice");
    expect(heard).toEqual([MESSAGE_FETCHES_OWED]);
    // MUTATION: an edit notice writing the row.
    expect(
      all(`SELECT encrypted_content, server_seq FROM messages WHERE message_id = 'm1'`),
    ).toEqual([{ encrypted_content: "held-m1", server_seq: 4 }]);

    // Already at that version or past it.
    heard = [];
    await applyNotice(edit(4), noticeDeps(), "message.edit-notice");
    expect(heard).toEqual([]);
  });

  it("that does not say where its message stands is refused, loudly", async () => {
    await expect(applyNotice(notice("m1", "dm", 4, { created_seq: undefined }))).rejects.toThrow(
      "without a position",
    );
  });
});

/** The infra the drains and the fetcher read, on the fixture's database. */
function infra(answer: (op: string, payload: Record<string, unknown>) => unknown) {
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const outboxRepo = new OutboxRepository(f.db as never, "me");
  const kicks: number[] = [];
  const value = {
    noteRetryFact: async () => undefined,
    db: f.db,
    messageRepo: new MessageRepository(f.db as never),
    messageFetchesOwedRepo: new MessageFetchesOwedRepository(f.db as never),
    outboxRepo,
    outboxFlusher: { kick: () => kicks.push(calls.length) },
    devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: SELF_DEVICE }) },
    emitter: { runCoalesced: async (fn: () => Promise<void>) => fn(), emit: () => undefined },
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        calls.push({ op, payload });
        return answer(op, payload);
      },
    },
    messageOpenStateRepo: { record: async () => undefined, clear: async () => undefined },
    attachmentRepo: {
      upsertFromSync: async () => undefined,
      markUnpinnedOfMessage: async () => false,
    },
    receiptRepo: { upsertFromSync: async () => undefined },
    messagePinRepo: { upsertFromSync: async () => undefined },
    enqueueSenderKeyPull: () => undefined,
  };
  return { infra: value as never, calls, kicks, outboxRepo };
}

const served = (id: string, cid: string, seq: number, sentAt: string) => ({
  message_id: id,
  conversation_id: cid,
  sender_id: "bob",
  encrypted_content: `body-${id}`,
  content_type: "TEXT",
  encryption_version: 3,
  sent_at: sentAt,
  server_seq: seq,
  created_seq: seq,
  version_id: "",
  owed_at: 1000 + seq,
});

describe("a public group's owed fetches", () => {
  const history = (rows: Array<Record<string, unknown>>, from: number, to: number) => ({
    messages: rows,
    from_seq: from,
    to_seq: to,
  });

  it("are read from the history and settled in the page's transaction — even with the conversation's events pruned", async () => {
    await applyNotice(notice("p5", "pub", 5));
    await applyNotice(notice("p6", "pub", 6));
    // Nothing of conversation/pub's log is asked for: its events may be long
    // pruned, the rows are what the page reads.
    const { infra: i, calls } = infra((op, payload) => {
      expect(op).toBe("messages.history");
      expect(payload).toMatchObject({ conversation_id: "pub", after_seq: 4, limit: 100 });
      return history([served("p6", "pub", 6, T2), served("p5", "pub", 5, T1)], 5, 6);
    });

    await fetchOwedArchiveBodies(i);
    await settled();

    expect(calls.map(c => c.op)).toEqual(["messages.history"]);
    expect(messages()).toEqual([{ message_id: "p5" }, { message_id: "p6" }]);
    expect(fetches()).toEqual([]);
    // The page's interval is held, and the list moved when the rows landed.
    expect(
      all(`SELECT from_seq, to_seq FROM message_ranges WHERE conversation_id = 'pub'`),
    ).toEqual([{ from_seq: 5, to_seq: 6 }]);
    expect(lastMessageAt("pub")).toBe(T2);
  });

  it("survive a failed fetch, and the next run takes them", async () => {
    await applyNotice(notice("p5", "pub", 5));
    const failing = infra(() => {
      throw new Error("socket closed");
    });
    await expect(fetchOwedArchiveBodies(failing.infra)).rejects.toThrow("1 conversation(s)");
    // MUTATION: the row deleted before the page landed — the body is lost.
    expect(fetches()).toEqual([{ conversation_id: "pub", from_seq: 5, to_seq: 5 }]);

    const { infra: i } = infra(() => history([served("p5", "pub", 5, T1)], 5, 5));
    await fetchOwedArchiveBodies(i);
    expect(fetches()).toEqual([]);
    expect(messages()).toEqual([{ message_id: "p5" }]);
  });

  it("are moved past what a page covered, and fetched on until the end", async () => {
    await applyNotice(notice("p5", "pub", 5));
    await applyNotice(notice("p6", "pub", 6));
    await applyNotice(notice("p7", "pub", 7));
    const pages = [
      history([served("p5", "pub", 5, T1)], 5, 5),
      history([served("p7", "pub", 7, T2), served("p6", "pub", 6, T1)], 6, 7),
    ];
    const seen: Array<{ after: unknown; owed: unknown }> = [];
    const { infra: i } = infra((_op, payload) => {
      seen.push({ after: payload.after_seq, owed: fetches() });
      return pages.shift();
    });

    await fetchOwedArchiveBodies(i);

    // MUTATION: the row left where it was after a partial page — the same page again.
    expect(seen).toEqual([
      { after: 4, owed: [{ conversation_id: "pub", from_seq: 5, to_seq: 7 }] },
      { after: 5, owed: [{ conversation_id: "pub", from_seq: 6, to_seq: 7 }] },
    ]);
    expect(fetches()).toEqual([]);
    expect(messages()).toHaveLength(3);
  });

  it("are not settled by a page from before a newer notice", async () => {
    await applyNotice(notice("p5", "pub", 5));
    const { infra: i } = infra(async () => {
      // A notice for the same group lands while the page is in flight.
      await applyNotice(notice("p6", "pub", 6));
      return history([served("p5", "pub", 5, T1)], 5, 5);
    });
    const pages: number[] = [];
    const real = (i as { rpc: { invoke: (...a: never[]) => Promise<unknown> } }).rpc.invoke;
    (i as { rpc: { invoke: (...a: unknown[]) => Promise<unknown> } }).rpc.invoke = async (
      ...a: unknown[]
    ) => {
      pages.push(pages.length);
      if (pages.length === 1) return real(...(a as never[]));
      return history([served("p6", "pub", 6, T2), served("p5", "pub", 5, T1)], 5, 6);
    };

    await fetchOwedArchiveBodies(i);

    // MUTATION: settled by conversation, whatever the row became — p6 is lost.
    expect(pages).toEqual([0, 1]);
    expect(fetches()).toEqual([]);
    expect(messages()).toEqual([{ message_id: "p5" }, { message_id: "p6" }]);
  });

  it("refuse a page that does not reach the owed position", async () => {
    await applyNotice(notice("p9", "pub", 9));
    for (const page of [history([], 9, 8), history([served("p7", "pub", 7, T1)], 5, 7)]) {
      let asked = 0;
      const { infra: i } = infra(() => {
        // MUTATION: no check — the same page asked for forever (stopped here).
        if (++asked > 3) throw new Error("asked again and again");
        return page;
      });
      await expect(fetchOwedArchiveBodies(i)).rejects.toThrow("1 conversation(s)");
      expect(asked).toBe(1);
      expect(fetches()).toEqual([{ conversation_id: "pub", from_seq: 9, to_seq: 9 }]);
    }
  });

  it("of a conversation erased from this device are dropped, nothing stored", async () => {
    await applyNotice(notice("p5", "pub", 5));
    f.raw
      .exec(`INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
                VALUES ('pub', 'other-user', 'left', NULL, '${T0}')`);
    const { infra: i } = infra(() => history([served("p5", "pub", 5, T1)], 5, 5));

    await fetchOwedArchiveBodies(i);

    expect(messages()).toEqual([]);
    // MUTATION: the erased conversation's row kept — fetched on every connect for ever.
    expect(fetches()).toEqual([]);
  });
});
