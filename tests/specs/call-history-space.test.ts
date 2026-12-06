/**
 * A Space in the Calls history, on real SQLite.
 *
 * It appeared as an unknown contact, typed audio, with a call-back button that
 * did nothing: the entry looked for "the other user" of a row that names only
 * the host, found nobody, and the screen defaulted what was left.
 *
 * Held here: a Space is identified by its group's name and avatar, is typed
 * "Space", and carries no person and no call-back. The call
 * history is local to the device the call was on: a Space is in the history of
 * a device that hosted or joined it (its own row, written by the join), and a
 * `space.started` this device only heard writes nothing.
 */
import { getCallHistory } from "@/calling/services/CallHistoryService";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { applySpaceStarted } from "@/infrastructure/sync/applyHandlers/spaces";
import { callMetaLabel, toCallEntry, UNNAMED_GROUP_LABEL } from "@/features/calls/callEntry";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let mockInfra: unknown;
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra,
}));
jest.mock("@/calling/managers/CallManager", () => ({ peekCallManager: () => null }));
jest.mock("@react-native-async-storage/async-storage", () => ({}));
// The tier module pulls in the notification stack; only the colour lookup is used.
jest.mock("@/features/subscription", () => ({ getNftCollectionColor: () => null }));

const ME = "me-1";
const CONV = "group-1";
const STARTED_AT = "2026-10-27T10:00:00.000Z";
const mockWarn = jest.fn();
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    warn: (...a: unknown[]) => mockWarn(...a),
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

let f: LocalDbFixture;
let repo: CallHistoryRepository;
beforeEach(async () => {
  mockWarn.mockClear();
  f = await makeLocalDb();
  repo = new CallHistoryRepository(f.db as never);
  mockInfra = {
    db: f.db,
    callHistoryRepo: repo,
  };
});
afterEach(async () => {
  await f.close();
});

function addGroup(name: string | null, avatarUrl: string | null) {
  f.raw
    .prepare(
      `INSERT INTO conversations
         (conversation_id, conversation_type, name, avatar_url, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', ?, ?, ?, ?, ?)`,
    )
    .run(CONV, name, avatarUrl, ME, STARTED_AT, STARTED_AT);
}

/** This device joined the Space: its own row, as the join writes it (`storeSpace`). */
async function startedLive(spaceId: string) {
  await f.db.runInTransaction(tx =>
    repo.insertLocal(
      {
        call_id: spaceId,
        conversation_id: CONV,
        call_type: "SPACE",
        initiator_user_id: ME,
        participants: JSON.stringify([ME]),
        started_at: STARTED_AT,
        ended_at: null,
        duration_seconds: null,
        status: "ACTIVE",
      },
      null,
      tx,
    ),
  );
}

/** The `space.started` event on this device's own feed: heard, not joined. */
async function heardStarted(spaceId: string) {
  const data = {
    space_id: spaceId,
    conversation_id: CONV,
    host_user_id: ME,
    host_tier: "PREMIUM",
    started_at: STARTED_AT,
  };
  const handler = applySpaceStarted({
    spaceRepo: { upsertSpace: async () => {} } as never,
    callHistoryRepo: repo as never,
    selfUserId: () => ME,
    noteSpaceIntent: () => {},
  });
  await f.db.runInTransaction(tx =>
    handler(data, tx, {
      event_id: "e1",
      topic: `user/${ME}/feed`,
      seq: 1,
      type: "space.started",
      data,
      server_timestamp: 0,
    }),
  );
}

it("a Space entry is the group's name and avatar, with no person behind it", async () => {
  addGroup("Book club", "bafy-avatar");
  await startedLive("sp-1");

  const [entry] = (await getCallHistory(ME)) as any[];

  expect(entry).toMatchObject({
    isSpace: true,
    callType: "SPACE",
    groupName: "Book club",
    groupAvatar: "bafy-avatar",
    conversationId: CONV,
    otherUserId: null,
    otherName: null,
  });
  // A Space has no direction, answer or miss: none of them may be invented.
  expect(entry).not.toHaveProperty("direction");
  expect(entry).not.toHaveProperty("wasAnswered");
  expect(entry).not.toHaveProperty("wasMissed");
});

it("the screen draws it as a Space, by its group, with nothing to call back", async () => {
  addGroup("Book club", "bafy-avatar");
  await startedLive("sp-1");

  const call = toCallEntry(((await getCallHistory(ME)) as any[])[0]);

  expect(call.callType).toBe("space");
  expect(call.type).toBe("space");
  expect(call.groupName).toBe("Book club");
  expect(call.groupAvatarUrl).toBe("bafy-avatar");
  expect(call.user.id).toBe("");
  expect(callMetaLabel(call)).toBe("Space");
});

it("its length shows as for any call, under the word Space", () => {
  const call = toCallEntry({
    isSpace: true,
    logId: "sp-1",
    conversationId: CONV,
    groupName: "Book club",
    startedAt: STARTED_AT,
    duration: 1800,
  });
  expect(callMetaLabel(call)).toBe("Space · 30:00");
});

it("a Space this device only heard start is in none of its history", async () => {
  addGroup("Book club", null);
  // MUTATION: space.started writing a row again — every member's device keeps
  // a Space it never sat in.
  await heardStarted("sp-heard");
  expect(await getCallHistory(ME)).toEqual([]);
  await startedLive("sp-joined");
  const entries = (await getCallHistory(ME)) as any[];
  expect(entries.map(e => e.callId)).toEqual(["sp-joined"]);
  // The row lists only its host: no head-count is invented from it.
  expect(entries[0].participantCount).toBeNull();
});

it("a Space whose group has no name is called what the chat list calls it", async () => {
  addGroup(null, null);
  await startedLive("sp-1");

  const call = toCallEntry(((await getCallHistory(ME)) as any[])[0]);

  expect(call.groupName).toBe(UNNAMED_GROUP_LABEL);
});

it("a Space whose group is not stored here says so in the log", async () => {
  await startedLive("sp-1");

  const [entry] = (await getCallHistory(ME)) as any[];

  expect(entry.groupName).toBeNull();
  expect(mockWarn).toHaveBeenCalledWith("calls.space_group_missing", { conversationId: CONV });
});

it("a 1:1 call is unchanged beside a Space", () => {
  const call = toCallEntry({
    logId: "c-1",
    conversationId: "dm-1",
    callType: "VIDEO",
    direction: "OUTGOING",
    wasAnswered: true,
    wasMissed: false,
    startedAt: STARTED_AT,
    duration: 65,
    otherUserId: "u-2",
    otherName: "Ana",
    isGroupCall: false,
  });
  expect(call.type).toBe("outgoing");
  expect(call.callType).toBe("video");
  expect(call.user.displayName).toBe("Ana");
  expect(callMetaLabel(call)).toBe("Video · 01:05");
});
