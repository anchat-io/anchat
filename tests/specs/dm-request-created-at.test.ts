/**
 * A request's `created_at` is the sender's word: it lands in
 * the conversation's and the stub user's timestamps, so the receiver reads it
 * like a position and names a refusal, instead of storing it unchecked.
 */
import { applyIncomingRequest } from "@/core/use-cases/dm/requestDm";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { DOORS_CHANGED, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import { conversationRow, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let A: Party;
let B: Party;
beforeEach(async () => {
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

const introOfA = (): HandedDoor =>
  JSON.parse(
    (
      A.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

const receive = (createdAt: unknown, depositedMin = Math.floor(B.clock.now / 60_000)) => {
  const door = introOfA();
  const e: OpenedControlFields = {
    type: "dm.request",
    eventId: "e1",
    body: {
      to_user_id: B.userId,
      conversation_id: "conv-1",
      generation: 1,
      created_at: createdAt,
      reply_door: { door_id: door.door_id, token: door.token, expires_min: door.expires_min },
    },
    sender: { userId: A.userId, deviceId: A.deviceId },
    depositedMin,
    mailboxSeq: 1,
    depositKind: 0,
  };
  return B.db.runInTransaction(tx => applyIncomingRequest(e, tx as never, B.deps as never));
};

describe("a received request's created_at", () => {
  it("an ISO time within the window is taken, and so is an earlier one", async () => {
    const now = B.clock.now;
    expect(await receive(new Date(now).toISOString())).toBe("requested-in");
    expect(await receive(new Date(now - 30 * 86_400_000).toISOString())).toBe("duplicate");
  });

  it("a value that is not an ISO time is refused by name, and nothing is written", async () => {
    // MUTATION: the value taken as sent — "soon" lands in the conversation's timestamps.
    for (const bad of ["soon", "2026-02-30T00:00:00.000Z", "1762600000000", ""]) {
      expect(await receive(bad)).toBe("dropped-created-at-invalid");
    }
    expect(conversationRow(B, "conv-1")).toBeUndefined();
  });

  it("a time past the deposit's minute and the accept window is refused by name", async () => {
    const depositedMin = Math.floor(B.clock.now / 60_000);
    const edge = depositedMin * 60_000 + 60_000 + ACCEPT_WINDOW_MS;
    // MUTATION: no bound — a request dated years ahead pins `updated_at` there for good.
    expect(await receive(new Date(edge + 1).toISOString(), depositedMin)).toBe(
      "dropped-created-at-ahead",
    );
    expect(await receive("2099-01-01T00:00:00.000Z", depositedMin)).toBe(
      "dropped-created-at-ahead",
    );
    expect(conversationRow(B, "conv-1")).toBeUndefined();
    expect(await receive(new Date(edge).toISOString(), depositedMin)).toBe("requested-in");
  });
});

describe("a received request stores the requester's reply door, and says so", () => {
  it("raises DOORS_CHANGED for the requester, as every stored door does", async () => {
    const door = introOfA();
    const emitted: Array<{ topic: string; payload: unknown }> = [];
    const e: OpenedControlFields = {
      type: "dm.request",
      eventId: "e1",
      body: {
        to_user_id: B.userId,
        conversation_id: "conv-1",
        generation: 1,
        created_at: new Date(B.clock.now).toISOString(),
        reply_door: { door_id: door.door_id, token: door.token, expires_min: door.expires_min },
      },
      sender: { userId: A.userId, deviceId: A.deviceId },
      depositedMin: Math.floor(B.clock.now / 60_000),
      mailboxSeq: 1,
      depositKind: 0,
    };
    await B.db.runInTransaction(tx => {
      const watched = Object.create(tx) as typeof tx;
      watched.emit = (topic: string, payload?: unknown) => {
        emitted.push({ topic, payload });
        tx.emit(topic, payload as never);
      };
      return applyIncomingRequest(e, watched as never, B.deps as never);
    });
    // MUTATION (not raised): what waited on the requester's doors — a device the profile pass
    //   settled unplaceable, a copy waiting for a door — is not judged again until something
    //   else moves.
    expect(emitted).toContainEqual({ topic: DOORS_CHANGED, payload: { userId: A.userId } });
  });
});
