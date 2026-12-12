/**
 * Two accounts, real door keepers: a friend this phone holds no open door of is reached again
 * through the friend's intro door, the friend answers with a door, and the pair talks again.
 * The relation and its conversation are kept; a friend who holds us blocked hears nothing.
 * (`DoorKeeper.reachNow`, the hand-over pass; bug-1831.)
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { blockPerson } from "@/core/use-cases/blocks/blockPerson";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

let A: Party;
let B: Party;
let conversationId: string;

beforeEach(async () => {
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  ({ conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  ));
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
});

/** Every door of B's that A holds closed: A has nothing of B's open but B's intro door. */
async function aLosesBsDoors(): Promise<void> {
  // Two hours on: B's doors close after every door A handed was handed.
  A.clock.now += 2 * 3600_000;
  B.clock.now += 2 * 3600_000;
  const c = (await readContact(A.db as never, B.userId))!;
  await A.db.runInTransaction(tx =>
    A.records.put(
      "contact",
      B.userId,
      { ...c, doors_from_peer: c.doors_from_peer.map(d => ({ ...d, closed_at: A.clock.now })) },
      tx,
    ),
  );
  expect(await A.doors.openDoorFor(B.userId)).toMatchObject({ kind: "intro" });
}

describe("a friend with no open door is reached again", () => {
  it("A asks through B's intro door, B answers with a door, the relation and chat kept", async () => {
    await aLosesBsDoors();
    const before = (await readContact(A.db as never, B.userId))!;
    // MUTATION (no explicit reach): A holds no road to B until the epoch, a week of silence.
    expect(await A.doors.reachNow(B.userId, null)).toBe("handed-over");
    await deliver(A, B);
    // B answers the word with a door of its own (the hand-over pass, any device of B's).
    await B.doors.handoverPass();
    await deliver(B, A);
    expect((await A.doors.openDoorFor(B.userId))?.kind).toBe("contact");
    const after = (await readContact(A.db as never, B.userId))!;
    // MUTATION (started over): a new generation or conversation instead of the same friendship.
    expect(after.conversation_id).toBe(conversationId);
    expect(after.generation).toBe(before.generation);
    expect(after.state).toBe("active");
  });

  it("a friend who holds A blocked hears nothing and hands nothing back", async () => {
    await blockPerson(
      { blockedUserId: A.userId },
      {
        ...B.deps,
        now: () => B.clock.now,
        senderKeys: { markRotationOwed: async () => undefined },
        endCallsOnBlock: async () => undefined,
      },
    );
    await aLosesBsDoors();
    await A.doors.reachNow(B.userId, null);
    await deliver(A, B);
    await B.doors.handoverPass();
    await deliver(B, A);
    // MUTATION (the ask merged before the block check): B hands a door to the account it blocked.
    expect((await A.doors.openDoorFor(B.userId))?.kind).not.toBe("contact");
  });
});
