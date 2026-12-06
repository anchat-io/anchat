/**
 * A 1:1 ring over doors names no conversation (`conversationId` ""),
 * so a history row of an incoming call had none and the Calls list's call back
 * returned without a word (the XR). Both ends:
 *
 *  - the history writers (`recordCallLocal`, `recordCallDeclined`) name the row
 *    by the accepted DM between the two parties, read in the row's transaction
 *    (`ConversationRepository.findDirectBetween`, real SQLite here);
 *  - the call back (`startOneToOneCall`, every entry point's starter) reads the
 *    DM when the row has none, and says so — never silent — when there is none.
 *
 * Mutations (each noted at its site): `localHistory.ts` writing
 * `input.conversationId` as given fails the first two cases;
 * `conversationForCall` returning "" when no DM is found fails the last one.
 */

// The starter's alert is read off this one (the app's alert).
jest.mock("@/shared/alert", () => ({ showAlert: jest.fn() }));
const infraForStarter: { current: unknown } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!infraForStarter.current) throw new Error("no infra");
    return infraForStarter.current;
  },
}));
const placed: Array<{ conversationId: string; peerId: string }> = [];
jest.mock("@/calling", () => ({
  CallType: { AUDIO: "AUDIO", VIDEO: "VIDEO" },
  getCallManager: () => ({
    initiateCall: async (conversationId: string, peerId: string) => {
      placed.push({ conversationId, peerId });
      return { callId: "call-1" };
    },
  }),
}));

import { showAlert } from "@/shared/alert";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { recordCallDeclined, recordCallLocal } from "@/core/use-cases/calls";
import { startOneToOneCall } from "@/features/calls/startOneToOneCall";

const ME = "me";
const PEER = "peer";

let f: LocalDbFixture;
let conversations: ConversationRepository;
let history: CallHistoryRepository;

function dm(id: string, peer: string, opts: { peerAccepted?: boolean } = {}) {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at,
                                  updated_at, client_status, status)
       VALUES (?, 'DIRECT', ?, '2026-11-01', '2026-11-01', 'SYNCED', 'ACTIVE')`,
    )
    .run(id, ME);
  const member = f.raw.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id,
                                            acceptance_status, joined_at)
     VALUES (?, ?, ?, ?, '2026-11-01')`,
  );
  member.run(`${id}-${ME}`, id, ME, "ACCEPTED");
  member.run(`${id}-${peer}`, id, peer, opts.peerAccepted === false ? "PENDING" : "ACCEPTED");
}

const rowOf = (callId: string) =>
  f.raw.prepare(`SELECT conversation_id FROM call_history WHERE call_id = ?`).get(callId) as
    | { conversation_id: string }
    | undefined;

beforeEach(async () => {
  f = await makeLocalDb();
  conversations = new ConversationRepository(f.db as never);
  history = new CallHistoryRepository(f.db as never);
  placed.length = 0;
  (showAlert as jest.Mock).mockClear();
});
afterEach(async () => {
  infraForStarter.current = null;
  await f.close();
});

const deps = () => ({ db: f.db, callHistoryRepo: history, conversationRepo: conversations });

describe("the history row of a ring that named no conversation", () => {
  it("an incoming call over doors is recorded in the DM with its caller", async () => {
    dm("dm-peer", PEER);
    dm("dm-other", "other");
    await recordCallLocal(
      {
        callId: "c-missed",
        conversationId: "",
        callType: "AUDIO",
        initiatorUserId: PEER,
        participants: [PEER, ME],
        startedAt: "2026-11-18T10:00:00.000Z",
        endedAt: "2026-11-18T10:00:00.000Z",
        durationSeconds: 0,
        status: "MISSED",
        seenAt: null,
      },
      deps(),
    );
    expect(rowOf("c-missed")?.conversation_id).toBe("dm-peer");
  });

  it("a declined ring is recorded in the DM too; a named conversation is kept as named", async () => {
    dm("dm-peer", PEER);
    await recordCallDeclined(
      {
        callId: "c-declined",
        declinedAt: "2026-11-18T10:01:00.000Z",
        call: { conversationId: "", callerUserId: PEER, selfUserId: ME, callType: "VIDEO" },
      },
      deps(),
    );
    expect(rowOf("c-declined")?.conversation_id).toBe("dm-peer");
    await recordCallLocal(
      {
        callId: "c-named",
        conversationId: "dm-given",
        callType: "AUDIO",
        initiatorUserId: ME,
        participants: [ME, PEER],
        startedAt: "2026-11-18T10:02:00.000Z",
        endedAt: "2026-11-18T10:02:00.000Z",
        durationSeconds: 0,
        status: "MISSED",
        seenAt: "2026-11-18T10:02:00.000Z",
      },
      deps(),
    );
    expect(rowOf("c-named")?.conversation_id).toBe("dm-given");
  });

  it("a request not yet accepted is no DM: the row keeps none", async () => {
    dm("dm-pending", PEER, { peerAccepted: false });
    expect(await conversations.findDirectBetween(ME, PEER)).toBeNull();
  });
});

describe("the call back", () => {
  const router = { navigate: jest.fn() };
  const infra = () => ({ selfUserId: () => ME, conversationRepo: conversations });

  it("a row with no conversation calls in the DM read from this device", async () => {
    dm("dm-peer", PEER);
    infraForStarter.current = infra();
    router.navigate.mockClear();
    await startOneToOneCall({ peerId: PEER, conversationId: null, kind: "AUDIO" }, router);
    expect(placed).toEqual([{ conversationId: "dm-peer", peerId: PEER }]);
    expect(showAlert).not.toHaveBeenCalled();
    // The call screen is keyed on the call, the conversation rides as its own param.
    expect(router.navigate).toHaveBeenCalledWith({
      pathname: "/call/[id]",
      params: expect.objectContaining({ id: "call-1", conversationId: "dm-peer", calleeId: PEER }),
    });
  });

  it("no DM with the person: nothing is placed, and it is said", async () => {
    infraForStarter.current = infra();
    await startOneToOneCall({ peerId: PEER, conversationId: "", kind: "VIDEO" }, router);
    expect(placed).toEqual([]);
    expect(showAlert).toHaveBeenCalledTimes(1);
    expect((showAlert as jest.Mock).mock.calls[0][1]).toMatch(/only people you have a chat with/);
  });
});
