/**
 * What a group call answered on this phone outlives this phone's stay in the call: a
 * handshake of the first stay, delivered again in a second stay of the same call, is refused
 * as answered before — even though the second stay starts on new signaling.
 *
 * The REAL MeshSignaling, CallSessionStore and registry, over a scripted CallCrypto whose
 * handshake records the handshake it answered (as the real open does).
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MeshSignaling } from "@/calling/mesh/MeshSignaling";
import {
  ANSWERED_MARKS_TTL_MS,
  answeredMarksOf,
  clearAnsweredMarks,
  depositAnsweredMarks,
  endAnsweredMarks,
} from "@/calling/mesh/answeredMarks";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
import { logger } from "@/infrastructure/logger";

const CALL = "g1";

/** A handshake frame of `handshakeId` from c's device; opening it records the handshake. */
const handshake = (handshakeId: string, n: number) => ({
  userId: "c",
  data: {
    handshakeId,
    event: { call_id: CALL, n, type: "group.media", body: { audio: true, video: false } },
  },
});

function crypto() {
  return {
    targetsFor: async (u: string) => [{ userId: u, deviceId: `${u}-dev` }],
    seal: async () => ({ frame: {}, refused: [] }),
    open: async (
      store: CallSessionStore,
      frame: { handshakeId: string; event: Record<string, unknown> },
      sender: string,
      expect: string,
    ) => {
      if (expect !== "handshake") return { ok: false, reason: "unexpected-envelope" };
      store.save(sender, `${sender}-dev`, { sessionId: frame.handshakeId } as never, [
        { spkId: "1", sessionId: frame.handshakeId, handshakeId: frame.handshakeId },
      ]);
      return { ok: true, data: frame.event, senderDeviceId: `${sender}-dev` };
    },
  };
}

function stay() {
  return new MeshSignaling(
    CALL,
    new CallSessionStore(),
    () => crypto() as never,
    async () => undefined,
  );
}

beforeEach(() => {
  clearAnsweredMarks();
  jest.clearAllMocks();
});

it("a first-stay handshake delivered again in a second stay is refused, not adopted", async () => {
  const first = stay();
  await first.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  expect(await first.receive(handshake("h1", 1))).toHaveLength(1);
  // This phone leaves: its signaling of the call is cleared.
  first.clear();

  // Added again to the same call: new signaling, the same party under the same join.
  const second = stay();
  await second.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  // MUTATION: no registry — the old handshake opens as new and its session is adopted.
  expect(await second.receive(handshake("h1", 1))).toEqual([]);
  expect(logger.info).toHaveBeenCalledWith(
    "call.frame_replayed",
    expect.objectContaining({ reason: "a handshake this call answered before" }),
  );
  // A new handshake of the second stay opens.
  expect(await second.receive(handshake("h2", 1))).toHaveLength(1);
});

it("the marks go when the server says the call ended, and are not kept again", () => {
  depositAnsweredMarks(CALL, { answered: ["1|h1"], ids: ["h1"] }, 1_000);
  expect(answeredMarksOf(CALL, 1_000)).toEqual({ answered: ["1|h1"], ids: ["h1"] });
  // MUTATION: kept for ever — a call id's marks outlive the call.
  endAnsweredMarks(CALL, 2_000);
  expect(answeredMarksOf(CALL, 2_000)).toBeNull();
  depositAnsweredMarks(CALL, { answered: ["1|h2"], ids: ["h2"] }, 3_000);
  expect(answeredMarksOf(CALL, 3_000)).toBeNull();
});

it("the marks of a call older than the server's sweep go", () => {
  depositAnsweredMarks(CALL, { answered: ["1|h1"], ids: ["h1"] }, 0);
  expect(answeredMarksOf(CALL, ANSWERED_MARKS_TTL_MS)).not.toBeNull();
  expect(answeredMarksOf(CALL, ANSWERED_MARKS_TTL_MS + 1)).toBeNull();
});
