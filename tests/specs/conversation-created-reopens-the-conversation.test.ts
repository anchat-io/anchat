/**
 * A NEW GROUP (or a new direct chat) opened before its own
 * `conversation.create-group` / `.create-direct` landed stayed on the skeleton.
 *
 * Creating a conversation takes the creator into it at once, while the create is
 * still in the outbox. Everything the screen asks for in that window is refused
 * because the conversation does not exist on the server yet (the subscription,
 * the topic pull, the history, the sender keys), and each refusal has an expiry
 * date. Device log, Pixel: the history said "not a participant", and 3.3 s
 * later `applying conversation.created` — after which nothing asked again. The
 * fix is that the creator's own `conversation.created` makes the engine ask
 * again, whichever of the two came first (part 1 did the same for `room.created`,
 * see room-created-reopens-the-room.test.ts).
 *
 * The REAL SyncEngine and the REAL `conversation.created` / `.updated` apply
 * handler; the server and the repositories are fakes. The history latch and the
 * key reconcile are the two other consumers of the same fact, asserted at their
 * seams (the `messages_changed` emit that releases the latch, the reconcile
 * queue). The copy reaches the creator on its own feed: the conversation's own
 * topic is the one it cannot read yet.
 */
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { applyConversationUpserted } from "@/infrastructure/sync/applyHandlers/conversations";
import { makeSyncState, makeDb, makeEmitter, makeRpc } from "../helpers/sync";

const ME = "me";
const CONV = "c1";
const CONV_TOPIC = `conversation/${CONV}`;
const FEED = `user/${ME}/feed`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

type Kind = "GROUP" | "DIRECT";

function conversationEvent(
  type: "conversation.created" | "conversation.updated",
  createdBy: string,
  kind: Kind,
) {
  return {
    event_id: `e-${type}`,
    topic: FEED,
    seq: 1,
    type,
    data: {
      conversation_id: CONV,
      conversation_type: kind,
      name: kind === "GROUP" ? "new group" : null,
      created_by: createdBy,
      created_at: "2026-10-31T10:00:00.000Z",
      deleted_at: null,
      server_seq: 1,
      participants: [
        { participant_id: `${CONV}:${ME}`, conversation_id: CONV, user_id: ME },
        { participant_id: `${CONV}:peer`, conversation_id: CONV, user_id: "peer" },
      ],
    },
    server_timestamp: 1,
  };
}

function build(
  opts: {
    createdBy?: string;
    type?: "conversation.created" | "conversation.updated";
    kind?: Kind;
    locallyDeleted?: boolean;
  } = {},
) {
  const createdBy = opts.createdBy ?? ME;
  const type = opts.type ?? "conversation.created";
  const kind = opts.kind ?? "GROUP";
  // The server: the conversation exists once `exists` flips, and from then on
  // the creator may read it. The feed publishes the copy at the same moment.
  const server = { exists: false, published: false };
  const subscribes: string[] = [];
  const asked = { reconcile: [] as string[] };
  const { emitter, delivered } = makeEmitter([`messages_changed:${CONV}`]);
  const db = makeDb(emitter);
  const rpc = makeRpc(async (topic, since) => {
    if (topic === FEED) {
      return server.published && since < 1
        ? { events: [conversationEvent(type, createdBy, kind)], latest_seq: 1, has_more: false }
        : { events: [], latest_seq: server.published ? 1 : 0, has_more: false };
    }
    if (topic === CONV_TOPIC) {
      return server.exists
        ? { events: [], latest_seq: 0, has_more: false }
        : { events: [], latest_seq: 0, has_more: false, authorized: false };
    }
    return { events: [], latest_seq: 0, has_more: false };
  });
  const realSubscribe = rpc.subscribe;
  rpc.subscribe = (topic, cb) => {
    subscribes.push(topic);
    return realSubscribe(topic, cb);
  };
  const engine = new SyncEngine({
    rpc,
    db,
    syncState: makeSyncState(),
    emitter,
    deviceId: async () => "dev-this",
    onCaughtUp: async () => undefined,
    catchUp: async () => undefined,
  } as never);
  const upserts: string[] = [];
  const deps = {
    conversationRepo: {
      findById: async () =>
        opts.locallyDeleted ? { deleted_at: "2026-10-30T00:00:00.000Z", status: "DELETED" } : null,
      upsertFromSync: async (row: { conversation_id: string }) =>
        void upserts.push(row.conversation_id),
    },
    participantRepo: { upsertFromSync: async () => undefined },
    userRepo: { upsertProfileFromSync: async () => undefined },
    selfUserId: () => ME,
    noteConversationAuthorized: (id: string) => engine.noteAuthorized(`conversation/${id}`),
    enqueueKeyReconcile: (id: string) => void asked.reconcile.push(id),
  } as never;
  const handler = applyConversationUpserted(deps);
  engine.registerHandler("conversation.created", handler);
  engine.registerHandler("conversation.updated", handler);

  /** The create commits on the server and the creator's feed announces it. */
  const createLands = async () => {
    server.exists = true;
    server.published = true;
    rpc.deliver(FEED, {
      topic: FEED,
      seq: 1,
      type,
      data: { topic: FEED, seq: 1, type },
    } as never);
    await sleep(30);
  };
  const subscribesOfConversation = () => subscribes.filter(t => t === CONV_TOPIC).length;
  const changed = () => delivered.filter(d => d.topic === `messages_changed:${CONV}`).length;
  return { engine, rpc, server, asked, upserts, subscribesOfConversation, changed, createLands };
}

describe.each<Kind>(["GROUP", "DIRECT"])(
  "a new %s — the create lands AFTER the conversation was opened",
  kind => {
    it("a subscription the router refused is taken again and the topic is read", async () => {
      const b = build({ kind });
      b.rpc.refuseWhen = topic => topic === CONV_TOPIC && !b.server.exists;
      await b.engine.start();
      b.engine.subscribeTopic(FEED);
      // The conversation is opened: refused on the subscribe and on the pull.
      b.engine.subscribeTopic(CONV_TOPIC, { catchUp: true });
      await sleep(20);
      expect(b.engine.isRefused(CONV_TOPIC)).toBe(true);
      expect(b.engine.hasSyncedTopic(CONV_TOPIC)).toBe(false);

      await b.createLands();
      await b.engine.stop();

      expect(b.subscribesOfConversation()).toBe(2);
      expect(b.engine.isRefused(CONV_TOPIC)).toBe(false);
      expect(b.engine.hasSyncedTopic(CONV_TOPIC)).toBe(true);
    });

    it("a pull refused under a subscription the router did bridge is pulled again", async () => {
      const b = build({ kind });
      await b.engine.start();
      b.engine.subscribeTopic(FEED);
      b.engine.subscribeTopic(CONV_TOPIC, { catchUp: true });
      await sleep(20);
      expect(b.engine.isRefused(CONV_TOPIC)).toBe(false);
      expect(b.engine.hasSyncedTopic(CONV_TOPIC)).toBe(false);

      await b.createLands();
      await b.engine.stop();

      expect(b.subscribesOfConversation()).toBe(1);
      expect(b.engine.hasSyncedTopic(CONV_TOPIC)).toBe(true);
    });

    it("the history latch is released and the sender keys are asked for again", async () => {
      const b = build({ kind });
      await b.engine.start();
      b.engine.subscribeTopic(FEED);
      b.engine.subscribeTopic(CONV_TOPIC, { catchUp: true });
      await sleep(20);
      expect(b.changed()).toBe(0);
      expect(b.asked.reconcile).toEqual([]);

      await b.createLands();
      await b.engine.stop();

      expect(b.changed()).toBe(1);
      expect(b.asked.reconcile).toEqual([CONV]);
    });
  },
);

describe("the create lands BEFORE the conversation is opened", () => {
  it("opening it afterwards subscribes once, is not refused, and reads the topic", async () => {
    const b = build();
    await b.engine.start();
    b.engine.subscribeTopic(FEED);
    await b.createLands();
    expect(b.subscribesOfConversation()).toBe(0);

    b.rpc.refuseWhen = topic => topic === CONV_TOPIC && !b.server.exists;
    b.engine.subscribeTopic(CONV_TOPIC, { catchUp: true });
    await sleep(20);
    await b.engine.stop();

    expect(b.subscribesOfConversation()).toBe(1);
    expect(b.engine.isRefused(CONV_TOPIC)).toBe(false);
    expect(b.engine.hasSyncedTopic(CONV_TOPIC)).toBe(true);
  });

  it("a create that lands while the subscribe frame is in flight is not lost", async () => {
    // Subscribed, create applied, THEN the refusal of the earlier frame arrives:
    // the grant is newer than the subscription, so it is taken again at once.
    const b = build();
    await b.engine.start();
    b.engine.subscribeTopic(FEED);
    b.engine.subscribeTopic(CONV_TOPIC);
    await b.createLands();
    b.rpc.unbridge([CONV_TOPIC]);
    await sleep(30);
    await b.engine.stop();

    expect(b.subscribesOfConversation()).toBe(2);
    expect(b.engine.isRefused(CONV_TOPIC)).toBe(false);
    expect(b.engine.hasSyncedTopic(CONV_TOPIC)).toBe(true);
  });
});

describe("only the creator's own create asks again", () => {
  it("a group someone else created asks for nothing", async () => {
    const b = build({ createdBy: "someone-else" });
    await b.engine.start();
    b.engine.subscribeTopic(FEED);
    await b.createLands();
    await b.engine.stop();

    expect(b.upserts).toEqual([CONV]);
    expect(b.changed()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });

  it("a direct chat someone else started asks for nothing", async () => {
    const b = build({ createdBy: "peer", kind: "DIRECT" });
    await b.engine.start();
    b.engine.subscribeTopic(FEED);
    await b.createLands();
    await b.engine.stop();

    expect(b.upserts).toEqual([CONV]);
    expect(b.changed()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });

  it("a copy that writes nothing (a group deleted here) asks for nothing", async () => {
    const b = build({ locallyDeleted: true });
    await b.engine.start();
    b.engine.subscribeTopic(FEED);
    await b.createLands();
    await b.engine.stop();

    expect(b.upserts).toEqual([]);
    expect(b.changed()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });

  it("conversation.updated of the creator's group (a rename) asks for nothing", async () => {
    const b = build({ type: "conversation.updated" });
    await b.engine.start();
    b.engine.subscribeTopic(FEED);
    await b.createLands();
    await b.engine.stop();

    expect(b.upserts).toEqual([CONV]);
    expect(b.changed()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });
});
