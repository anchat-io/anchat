/**
 * A private group's rooms are written by the log's projection of its head. A head that adds,
 * removes, renames or reorders a room says so on the group's room topic, as every other room
 * writer does, so the room strip and the notification directory read the rooms again; a head
 * with the same rooms says nothing.
 */
import { projectPrivateGroupHead } from "@/infrastructure/grouplog/projection";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(async () => {
  db = await makeTestDb();
});
afterEach(() => db.close());

const member = (userId: string, role: string) => ({
  userId,
  accountPublicKey: new Uint8Array(32),
  role,
  status: "ACCEPTED",
  joinedAtSeq: 0,
});

const room = (roomId: string, name: string, sortOrder: number) => ({
  roomId,
  conversationId: `conv-${roomId}`,
  name,
  description: "",
  emoji: "",
  isDefault: false,
  sortOrder,
});

const head = (rooms: ReturnType<typeof room>[]) => ({
  suite: 1,
  conversationId: "g1",
  seq: 1,
  prevStateHash: new Uint8Array(32),
  kind: "create",
  members: [member("me", "OWNER")],
  settings: {
    name: "G",
    description: "",
    avatar: null,
    screenshotBlock: false,
    memberListHidden: false,
    backgroundId: "",
    settingsJson: "",
  },
  rooms,
  tierCerts: [],
  proof: null,
  authorUserId: "me",
  createdAt: "2026-12-02T10:00:00.000Z",
});

async function apply(rooms: ReturnType<typeof room>[]): Promise<number> {
  db.emitted.length = 0;
  await db.runInTransaction(tx =>
    projectPrivateGroupHead("g1", head(rooms) as never, null, "me", tx as never, {
      atMs: new Map(),
      formerMembers: new Map(),
      nowMs: Date.now(),
      missedSinceMs: null,
    }),
  );
  return db.emitted.filter(e => e.topic === "rooms_changed:g1").length;
}

describe("a private group's rooms, as its head writes them", () => {
  it("a new room is told to the group's room strip at once", async () => {
    await apply([]);
    // MUTATION: the projection not telling — the room shows only when something else reloads.
    expect(await apply([room("r1", "Plans", 0)])).toBe(1);
    expect(db.emitted.some(e => e.topic === "rooms_changed")).toBe(true);
  });

  it("a rename, a reorder and a removal are told too", async () => {
    await apply([room("r1", "Plans", 0), room("r2", "Trips", 1)]);
    expect(await apply([room("r1", "Plans 2026", 0), room("r2", "Trips", 1)])).toBe(1);
    expect(await apply([room("r1", "Plans 2026", 1), room("r2", "Trips", 0)])).toBe(1);
    expect(await apply([room("r2", "Trips", 0)])).toBe(1);
  });

  it("a new description, emoji or default room is told too", async () => {
    await apply([room("r1", "Plans", 0)]);
    expect(await apply([{ ...room("r1", "Plans", 0), description: "Summer" }])).toBe(1);
    expect(await apply([{ ...room("r1", "Plans", 0), description: "Summer", emoji: "🌊" }])).toBe(
      1,
    );
    expect(
      await apply([
        { ...room("r1", "Plans", 0), description: "Summer", emoji: "🌊", isDefault: true },
      ]),
    ).toBe(1);
  });

  it("a head with the same rooms says nothing", async () => {
    await apply([room("r1", "Plans", 0)]);
    // MUTATION: told on every head — every member change reloads every room strip.
    expect(await apply([room("r1", "Plans", 0)])).toBe(0);
  });
});
