/**
 * A relation is ONE record per peer, and its chat is drawn and erased with it:
 * seen on a phone, a friend QR scanned again left the shown side listing the friend once per scan,
 * the scanner holding no friendship, and the extra chats refusing deletion.
 *
 *   - a request that arrives while the peer is `active` replaces the relation: the old chat is
 *     erased in that transaction, so exactly one DM with the peer is held;
 *   - an accept of a request the scanner replaced by a new scan is answered with a cancel
 *     (`dm.cancel`), never dropped in silence;
 *   - a DM no record names (a duplicate left before this fix) can be deleted;
 *   - a sibling that only hears the new record erases the older DM too, and a NEWER DM it laid
 *     before that record (an own copy that came first) stays.
 *
 * Over the in-memory delivery double of tests/helpers/w1Party.ts, each device on a real SQLite.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { applyIncomingClose, closeDm } from "@/core/use-cases/dm/closeDm";
import { eraseDm, layDmFromRecord, projectDm } from "@/core/use-cases/dm/dmRelation";
import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { newContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { logger } from "@/infrastructure/logger";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { contactState, deliver, goLive, makeParty, wiped, type Party } from "../helpers/w1Party";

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

/** The DIRECT chats `p` holds with `peer` and has not erased: what the chat list shows. */
const heldDms = (p: Party, peer: string): string[] =>
  (
    p.db.raw
      .prepare(
        `SELECT c.conversation_id FROM conversations c
           JOIN conversation_participants x
             ON x.conversation_id = c.conversation_id AND x.user_id = ?
          WHERE c.conversation_type = 'DIRECT'
            AND c.conversation_id NOT IN (SELECT conversation_id FROM conversation_wipes)
          ORDER BY c.conversation_id`,
      )
      .all(peer) as Array<{ conversation_id: string }>
  ).map(r => r.conversation_id);

let A: Party;
let B: Party;

beforeEach(async () => {
  jest.clearAllMocks();
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

async function befriend(): Promise<string> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  return conversationId;
}

/** A scan by A of a fresh code B shows. */
/**
 * A's relation rows mirrored into its real outbox table, as the app's outbox keeps them (the
 * party's own outbox is a list): what `askedConversation` reads.
 */
function mirroredDeps(p: Party): Party["deps"] {
  const real = new OutboxRepository(p.db as never, p.userId);
  return {
    ...p.deps,
    outbox: {
      enqueue: async (tx: never, op: OutboxOpInput) => {
        await real.enqueue(tx, op);
        return p.deps.outbox.enqueue(tx, op);
      },
    },
  } as Party["deps"];
}

async function scan(opts: { startOver?: boolean; deps?: Party["deps"] } = {}): Promise<void> {
  const qr = await B.doors.mintQrDoor();
  await requestByFriendQr(
    {
      userId: B.userId,
      deviceId: B.deviceId,
      door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
      secret: qr.secret,
      fingerprint: "AAAA",
    },
    opts.deps ?? A.deps,
    null,
    { startOver: opts.startOver === true },
  );
}

describe("a request while active (the shown side)", () => {
  it("replaces the relation: exactly one DM with the peer is held", async () => {
    const first = await befriend();
    // A starts over without B hearing the end (a lost close, an account that lost its records).
    await closeDm({ conversationId: first, reason: "deleted" }, A.deps);
    for (const q of A.queued) q.delivered = true;
    const { conversationId: second } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);

    expect(contactState(B, A.userId)).toEqual({ state: "requested_in", conversation_id: second });
    // MUTATION: the replaced chat kept (no `eraseDm` in `while_active`) — two chats with A.
    expect(wiped(B, first)).toBe(true);
    expect(heldDms(B, A.userId)).toEqual([second]);
  });
});

describe("a scan started over while the first accept was on its way (the scanner)", () => {
  it("answers the late accept of the replaced request with a cancel", async () => {
    const deps = mirroredDeps(A);
    await scan({ deps });
    const firstConv = contactState(A, B.userId)!.conversation_id;
    await deliver(A, B);
    // B accepted the first scan at once; its accept has not reached A.
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: firstConv });

    await scan({ deps });
    const secondConv = contactState(A, B.userId)!.conversation_id;
    expect(secondConv).not.toBe(firstConv);
    expect(wiped(A, firstConv)).toBe(true);

    await deliver(B, A);
    // MUTATION: dropped as erased — no answer, B keeps a friendship A never sees.
    const closes = A.ops("dm.close").map(
      q => (q.payload as { body: { conversation_id: string; reason: string } }).body,
    );
    expect(closes).toContainEqual(
      expect.objectContaining({ conversation_id: firstConv, reason: "cancelled" }),
    );
    expect(logger.info).toHaveBeenCalledWith("dm_accept.after_supersede_answered", {
      held_state: "requested_out",
    });
    // The new request is untouched by the answer.
    expect(contactState(A, B.userId)).toEqual({
      state: "requested_out",
      conversation_id: secondConv,
    });
  });

  it("a device that never asked in that conversation answers nothing", async () => {
    // The same supersede, with no request row of A's in its outbox: a sibling, as far as the
    // accept can tell (the device that asked answers it).
    await scan();
    const firstConv = contactState(A, B.userId)!.conversation_id;
    await deliver(A, B);
    await scan();
    await deliver(B, A);
    // MUTATION: `askedConversation` not asked — every device answers any erased lower generation.
    const closes = A.ops("dm.close").map(
      q => (q.payload as { body: { conversation_id: string } }).body.conversation_id,
    );
    expect(closes).not.toContain(firstConv);
  });
});

describe("a DM no record names", () => {
  const layOrphan = (p: Party, peer: string, id: string, atMs: number) =>
    p.db.runInTransaction(tx =>
      projectDm(tx as never, {
        selfUserId: p.userId,
        peerUserId: peer,
        conversationId: id,
        state: "active",
        at: new Date(atMs).toISOString(),
      }),
    );

  it("can be deleted when a newer relation replaced it: erased here, nothing is said", async () => {
    await befriend();
    const orphan = "dm-orphan-0001";
    await layOrphan(B, A.userId, orphan, B.clock.now - 60_000);
    const before = B.queued.length;
    // MUTATION: refused DM_NOT_A_RELATION — the duplicate friend can never be removed.
    await closeDm({ conversationId: orphan, reason: "deleted" }, B.deps);
    expect(wiped(B, orphan)).toBe(true);
    expect(B.queued.length).toBe(before);
    // The relation the record names is untouched.
    expect(contactState(B, A.userId)?.state).toBe("active");
  });

  it("a chat laid ahead of its record (newer than the record's relation) is refused", async () => {
    await befriend();
    await layOrphan(B, A.userId, "dm-ahead-0001", B.clock.now + 60_000);
    // MUTATION: erased unproven — the newest friendship, laid before its record, is lost.
    await expect(
      closeDm({ conversationId: "dm-ahead-0001", reason: "deleted" }, B.deps),
    ).rejects.toMatchObject({ code: "DM_NOT_A_RELATION" });
    expect(wiped(B, "dm-ahead-0001")).toBe(false);
  });

  it("a chat with a peer this device holds no record of is refused", async () => {
    await layOrphan(B, "carol", "dm-carol-0001", B.clock.now - 60_000);
    await expect(
      closeDm({ conversationId: "dm-carol-0001", reason: "deleted" }, B.deps),
    ).rejects.toMatchObject({ code: "DM_NOT_A_RELATION" });
    expect(wiped(B, "dm-carol-0001")).toBe(false);
  });

  it("a conversation that is no DM here is still refused by name", async () => {
    await expect(
      closeDm({ conversationId: "nothing-here", reason: "deleted" }, B.deps),
    ).rejects.toMatchObject({ code: "DM_NOT_A_RELATION" });
  });
});

describe("two devices of the shown side converge", () => {
  const T = Date.UTC(2026, 10, 27, 3, 55);
  const lay = (p: Party, conversationId: string, at: string) =>
    p.db.runInTransaction(tx =>
      projectDm(tx as never, {
        selfUserId: p.userId,
        peerUserId: A.userId,
        conversationId,
        state: "active",
        at,
      }),
    );
  const layRecord = (p: Party, conversationId: string, stateAt: number) =>
    p.db.runInTransaction(tx =>
      layDmFromRecord(tx as never, {
        selfUserId: p.userId,
        peerUserId: A.userId,
        contact: newContact({
          conversationId,
          generation: 2,
          state: "active",
          at: stateAt,
          previous: null,
        }),
      }),
    );

  it("the sibling that hears only the new record erases the older chat", async () => {
    await lay(B, "dm-old", new Date(T).toISOString());
    await layRecord(B, "dm-new", T + 60_000);
    // MUTATION: no erase on the lay — the sibling lists the friend twice.
    expect(heldDms(B, A.userId)).toEqual(["dm-new"]);
    expect(wiped(B, "dm-old")).toBe(true);
  });

  it("a newer chat laid before its record (an own copy first) is not erased by an older record", async () => {
    await lay(B, "dm-later", new Date(T + 120_000).toISOString());
    await layRecord(B, "dm-earlier", T + 60_000);
    // MUTATION: the time not asked — the newer relation's chat is erased, and its record, when
    //   it lands, finds it erased for good.
    expect(heldDms(B, A.userId)).toEqual(["dm-earlier", "dm-later"]);
  });
});

describe("an active relation whose chat this phone does not hold (the iPhone)", () => {
  it("a scan is refused by name, and a confirmed start-over makes them friends again", async () => {
    const first = await befriend();
    // The chat erased here under a record still `active`: what no writer may leave any more.
    await A.db.runInTransaction(tx =>
      eraseDm(tx as never, { selfUserId: A.userId, conversationId: first, reason: "deleted" }),
    );

    // MUTATION: started over unasked — a sibling's live friendship ends with no confirmation.
    await expect(scan()).rejects.toMatchObject({ code: "DM_ACTIVE_NOT_HELD" });
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: first });

    // MUTATION: DM_ALREADY_CONTACT even when confirmed — the friend can never be added again.
    await scan({ startOver: true });
    const second = contactState(A, B.userId)!;
    expect(second.state).toBe("requested_out");
    expect(second.conversation_id).not.toBe(first);

    await deliver(A, B);
    expect(contactState(B, A.userId)).toEqual({
      state: "active",
      conversation_id: second.conversation_id,
    });
    expect(heldDms(B, A.userId)).toEqual([second.conversation_id]);
    await deliver(B, A);
    expect(contactState(A, B.userId)).toEqual({
      state: "active",
      conversation_id: second.conversation_id,
    });
    expect(heldDms(A, B.userId)).toEqual([second.conversation_id]);
  });

  it("a friend whose chat is held is still 'already friends'", async () => {
    await befriend();
    await expect(scan()).rejects.toMatchObject({ code: "DM_ALREADY_CONTACT" });
  });

  it("a sibling's own close copy that arrives before its record moves the record with the chat", async () => {
    const first = await befriend();
    await A.db.runInTransaction(tx =>
      applyIncomingClose(
        {
          type: "dm.close",
          eventId: "e".repeat(32),
          body: { to_user_id: B.userId, conversation_id: first, generation: 1, reason: "deleted" },
          sender: { userId: A.userId, deviceId: "dev-alice-2" },
          depositedMin: Math.floor(A.clock.now / 60_000),
          mailboxSeq: 1,
        } as never,
        tx as never,
        A.deps,
      ),
    );
    expect(wiped(A, first)).toBe(true);
    // MUTATION: the record not moved — `active` over an erased chat.
    expect(contactState(A, B.userId)?.state).toBe("closed");
  });
});

describe("a request made before the friendship it would replace", () => {
  it("is dropped by name, and the live friendship stays", async () => {
    const first = await befriend();
    await closeDm({ conversationId: first, reason: "deleted" }, A.deps);
    for (const q of A.queued) q.delivered = true;
    // A's clock behind the moment B accepted: the request reads as made before the friendship.
    A.clock.now = B.clock.now - 60_000;
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    // MUTATION: no staleness guard — a late copy of an old ask erases the live chat.
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: first });
    expect(wiped(B, first)).toBe(false);
    expect(logger.info).toHaveBeenCalledWith("dm_request.stale_while_active", { generation: 2 });
  });
});
