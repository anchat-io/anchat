/**
 * A room opened before its own `room.create` landed stayed on the
 * loader until the user left the group's chat and came back.
 *
 * Creating a room takes the creator into it at once, while `room.create` is
 * still in the outbox. Everything the screen asks for in that window is refused
 * because the room does not exist on the server yet (the subscription, the
 * topic pull, the history, the sender keys), and each refusal has an expiry
 * date. The fix is that the creator's own `room.created` makes the engine ask
 * again, whichever of the two came first.
 *
 * The REAL SyncEngine and the REAL `room.created` apply handler; the server and
 * the repositories are fakes. The history latch and the key reconcile are the
 * two other consumers of the same fact, asserted at their seams (the
 * `messages_changed` emit that releases the latch, the reconcile queue).
 */
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import {
  applyRoomCreated,
  applyRoomUpdated,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { makeSyncState, makeDb, makeEmitter, makeRpc } from "../helpers/sync";

const ME = "me";
const GROUP = "g1";
const ROOM_CONV = "rc1";
const GROUP_TOPIC = `conversation/${GROUP}`;
const ROOM_TOPIC = `conversation/${ROOM_CONV}`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

function roomEvent(type: "room.created" | "room.updated", createdBy: string) {
  return {
    event_id: `e-${type}`,
    topic: GROUP_TOPIC,
    seq: 1,
    type,
    data: {
      room_id: "room-1",
      parent_group_id: GROUP,
      conversation_id: ROOM_CONV,
      name: "new room",
      created_by: createdBy,
      created_at: "2026-10-30T10:00:00.000Z",
      server_seq: 1,
    },
    server_timestamp: 1,
  };
}

function build(
  opts: { createdBy?: string; type?: "room.created" | "room.updated"; tombstoneSeq?: number } = {},
) {
  const createdBy = opts.createdBy ?? ME;
  const type = opts.type ?? "room.created";
  // The server: the room exists once `roomExists` flips, and from then on the
  // creator may read its conversation. `published` is the group topic's log.
  const server = { roomExists: false, published: false };
  const subscribes: string[] = [];
  const asked = { reconcile: [] as string[] };
  const { emitter, delivered } = makeEmitter([`messages_changed:${ROOM_CONV}`]);
  const db = makeDb(emitter);
  const rpc = makeRpc(async (topic, since) => {
    if (topic === GROUP_TOPIC) {
      return server.published && since < 1
        ? { events: [roomEvent(type, createdBy)], latest_seq: 1, has_more: false }
        : { events: [], latest_seq: server.published ? 1 : 0, has_more: false };
    }
    if (topic === ROOM_TOPIC) {
      return server.roomExists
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
  const deps = {
    roomRepo: {
      findTombstone: async () =>
        opts.tombstoneSeq === undefined ? null : { server_seq: opts.tombstoneSeq },
      upsertFromSync: async () => undefined,
    },
    conversationRepo: { findById: async () => null },
    selfUserId: () => ME,
    noteConversationAuthorized: (id: string) => engine.noteAuthorized(`conversation/${id}`),
    enqueueKeyReconcile: (id: string) => void asked.reconcile.push(id),
  } as never;
  engine.registerHandler("room.created", applyRoomCreated(deps));
  engine.registerHandler("room.updated", applyRoomUpdated(deps));

  /** The create commits on the server and the group topic announces it. */
  const createLands = async () => {
    server.roomExists = true;
    server.published = true;
    rpc.deliver(GROUP_TOPIC, {
      topic: GROUP_TOPIC,
      seq: 1,
      type,
      data: { topic: GROUP_TOPIC, seq: 1, type },
    } as never);
    await sleep(30);
  };
  const roomSubscribes = () => subscribes.filter(t => t === ROOM_TOPIC).length;
  const roomChanged = () =>
    delivered.filter(d => d.topic === `messages_changed:${ROOM_CONV}`).length;
  return { engine, rpc, server, asked, roomSubscribes, roomChanged, createLands };
}

describe("the create lands AFTER the room was opened", () => {
  it("a subscription the router refused is taken again and the room's topic is read", async () => {
    const b = build();
    b.rpc.refuseWhen = topic => topic === ROOM_TOPIC && !b.server.roomExists;
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    // The room is opened: refused on the subscribe and on the pull.
    b.engine.subscribeTopic(ROOM_TOPIC, { catchUp: true });
    await sleep(20);
    expect(b.engine.isRefused(ROOM_TOPIC)).toBe(true);
    expect(b.engine.hasSyncedTopic(ROOM_TOPIC)).toBe(false);

    await b.createLands();
    await b.engine.stop();

    expect(b.roomSubscribes()).toBe(2);
    expect(b.engine.isRefused(ROOM_TOPIC)).toBe(false);
    expect(b.engine.hasSyncedTopic(ROOM_TOPIC)).toBe(true);
  });

  it("a pull refused under a subscription the router did bridge is pulled again", async () => {
    // The subscribe and the pull of one open are served concurrently: the pull
    // can be answered before the create commits and the subscribe after it.
    const b = build();
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    b.engine.subscribeTopic(ROOM_TOPIC, { catchUp: true });
    await sleep(20);
    expect(b.engine.isRefused(ROOM_TOPIC)).toBe(false);
    expect(b.engine.hasSyncedTopic(ROOM_TOPIC)).toBe(false);

    await b.createLands();
    await b.engine.stop();

    expect(b.roomSubscribes()).toBe(1);
    expect(b.engine.hasSyncedTopic(ROOM_TOPIC)).toBe(true);
  });

  it("the history latch is released and the sender keys are asked for again", async () => {
    const b = build();
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    b.engine.subscribeTopic(ROOM_TOPIC, { catchUp: true });
    await sleep(20);
    expect(b.roomChanged()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);

    await b.createLands();
    await b.engine.stop();

    expect(b.roomChanged()).toBe(1);
    expect(b.asked.reconcile).toEqual([ROOM_CONV]);
  });
});

describe("the create lands BEFORE the room is opened", () => {
  it("opening it afterwards subscribes once, is not refused, and reads the topic", async () => {
    const b = build();
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    await b.createLands();
    expect(b.roomSubscribes()).toBe(0);

    b.rpc.refuseWhen = topic => topic === ROOM_TOPIC && !b.server.roomExists;
    b.engine.subscribeTopic(ROOM_TOPIC, { catchUp: true });
    await sleep(20);
    await b.engine.stop();

    expect(b.roomSubscribes()).toBe(1);
    expect(b.engine.isRefused(ROOM_TOPIC)).toBe(false);
    expect(b.engine.hasSyncedTopic(ROOM_TOPIC)).toBe(true);
  });

  it("a create that lands while the subscribe frame is in flight is not lost", async () => {
    // Subscribed, create applied, THEN the refusal of the earlier frame arrives:
    // the grant is newer than the subscription, so it is taken again at once.
    const b = build();
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    b.engine.subscribeTopic(ROOM_TOPIC);
    await b.createLands();
    b.rpc.unbridge([ROOM_TOPIC]);
    await sleep(30);
    await b.engine.stop();

    expect(b.roomSubscribes()).toBe(2);
    expect(b.engine.isRefused(ROOM_TOPIC)).toBe(false);
    expect(b.engine.hasSyncedTopic(ROOM_TOPIC)).toBe(true);
  });
});

describe("only the creator's own create asks again", () => {
  it("a room someone else created asks for nothing", async () => {
    const b = build({ createdBy: "someone-else" });
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    await b.createLands();
    await b.engine.stop();

    expect(b.roomChanged()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });

  it("a copy of a room the server deleted asks for nothing", async () => {
    const b = build({ tombstoneSeq: 5 });
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    await b.createLands();
    await b.engine.stop();

    expect(b.roomChanged()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });

  it("room.updated of the creator's room (a rename) asks for nothing", async () => {
    const b = build({ type: "room.updated" });
    await b.engine.start();
    b.engine.subscribeTopic(GROUP_TOPIC);
    await b.createLands();
    await b.engine.stop();

    expect(b.roomChanged()).toBe(0);
    expect(b.asked.reconcile).toEqual([]);
  });
});
