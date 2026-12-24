/**
 * An account asks the server for a conversation's sender keys and history only
 * once the SERVER has confirmed it a member.
 *
 * On phones: accepting a DM request logged
 * `senderKeyReconcile.failed … not a participant` and
 * `messages.history_failed … not a participant`; a public group's join requester
 * logged the same before the approval. The earlier gate read the local
 * participant row's `acceptance_status`, which turns ACCEPTED at the TAP, before
 * the server has the op. `server_seq` cannot tell the tap from the acceptance —
 * the PENDING row an account is invited with is already stamped and the tap
 * leaves the stamp alone (the first case below holds that down) — so the row
 * carries `accepted_seq` (migration 0171): the seq of the event that made it
 * ACCEPTED, written only where the server's word is applied.
 *
 * The REAL gate, the REAL repository and the REAL accept handler over real
 * SQLite; the CompositionRoot drain is read as source (it cannot be built here)
 * for its ORDER. The history side of the same gate is
 * `messages-history-server-acceptance.test.ts`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  ConversationParticipantRepository,
  type ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import { senderKeyReconcileGate } from "@/infrastructure/sync/senderKeyReconcileGate";
import {
  applyMessageRequestAccepted,
  applyParticipantUpserted,
  applyParticipantsAdded,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";

const ROOT = resolve(__dirname, "..", "..");
const CONV = "dm-1";
const ME = "bob";

let f: LocalDbFixture;
let participants: ConversationParticipantRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  participants = new ConversationParticipantRepository(f.db as never);
});
afterEach(async () => {
  await f.close();
});

const gate = () => senderKeyReconcileGate(f.db as never, CONV, ME);

const wire = (
  over: Partial<ParticipantSyncInput> & { server_seq: number },
): ParticipantSyncInput => ({
  participant_id: `${CONV}:${ME}`,
  conversation_id: CONV,
  user_id: ME,
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: "t0",
  left_at: null,
  invited_by: "alice",
  requested_by: null,
  last_read_at: null,
  last_read_message_id: null,
  last_read_seq: null,
  join_seq: null,
  last_seen_reaction_at: null,
  last_seen_mention_at: null,
  ghost_trail_exempt: 0,
  ...over,
});

/** A synced event applied the way the SyncEngine applies it. */
const applyWire = (over: Partial<ParticipantSyncInput> & { server_seq: number }) =>
  f.db.runInTransaction(tx => participants.upsertFromSync(wire(over), tx));

/** The recipient taps accept: the use case's local write. */
const tap = () =>
  f.db.runInTransaction(tx =>
    participants.updateAcceptanceLocal(`${CONV}:${ME}`, "ACCEPTED", "t-tap", tx),
  );

const row = () =>
  f.raw
    .prepare(
      `SELECT acceptance_status, server_seq, accepted_seq, left_at FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CONV, ME) as {
    acceptance_status: string | null;
    server_seq: number | null;
    accepted_seq: number | null;
    left_at: string | null;
  };

describe("why server_seq is not the mark", () => {
  it("the invited row is stamped already, and the tap leaves the stamp alone", async () => {
    await applyWire({ server_seq: 4 }); // conversation.created embeds the participants at the conversation's seq
    await tap();
    // The finding that sent the design to a new field: after the tap the row is
    // ACCEPTED and carries a seq, exactly like a row the server accepted.
    expect(row()).toEqual({
      acceptance_status: "ACCEPTED",
      server_seq: 4,
      accepted_seq: null,
      left_at: null,
    });
  });
});

describe("the gate, from the participant row", () => {
  it("no participant row waits, and says there is none", async () => {
    // MUTATION: a missing row read as "not judged, start" — the join requester
    // and a not-yet-echoed creation ask the server for what it will refuse.
    expect(await gate()).toEqual({
      start: false,
      why: "no_participant_row",
      acceptanceStatus: null,
      acceptedSeq: null,
      serverSeq: null,
    });
  });

  it("an invitation or a join request (PENDING) waits as not accepted", async () => {
    await applyWire({ server_seq: 4 });
    expect(await gate()).toEqual({
      start: false,
      why: "not_accepted",
      acceptanceStatus: "PENDING",
      acceptedSeq: null,
      serverSeq: 4,
    });
  });

  it("a declined request waits as not accepted too", async () => {
    await applyWire({ server_seq: 4, acceptance_status: "DECLINED" });
    expect(await gate()).toMatchObject({
      start: false,
      why: "not_accepted",
      acceptanceStatus: "DECLINED",
    });
  });

  it("a TAP-accepted row (local ACCEPTED, server_seq set, op still in the outbox) waits as unconfirmed", async () => {
    await applyWire({ server_seq: 4 });
    await tap();
    // MUTATION: the gate reads acceptance_status only (the earlier gate) —
    // the recipient asks for keys and history before the server has the accept.
    expect(await gate()).toEqual({
      start: false,
      why: "acceptance_unconfirmed",
      acceptanceStatus: "ACCEPTED",
      acceptedSeq: null,
      serverSeq: 4,
    });
  });

  it("the server's acceptance stamps the row and the gate opens", async () => {
    await applyWire({ server_seq: 4 });
    await tap();
    await applyWire({ server_seq: 9, acceptance_status: "ACCEPTED" }); // message-request.accepted
    expect(row()).toMatchObject({ acceptance_status: "ACCEPTED", server_seq: 9, accepted_seq: 9 });
    // MUTATION: accepted_seq never written by the sync path — a confirmed member
    // never gets its sender keys.
    expect(await gate()).toEqual({ start: true });
  });

  it("a confirmed member starts at once", async () => {
    await applyWire({ server_seq: 7, acceptance_status: "ACCEPTED" });
    expect(await gate()).toEqual({ start: true });
  });

  it("a row with no status is an accepted member (the server's COALESCE)", async () => {
    await applyWire({ server_seq: 7, acceptance_status: "ACCEPTED" });
    f.raw.exec(`UPDATE conversation_participants SET acceptance_status = NULL`);
    expect(await gate()).toEqual({ start: true });
  });

  it("a confirmed member who later left waits as left", async () => {
    await applyWire({ server_seq: 7, acceptance_status: "ACCEPTED" });
    await applyWire({ server_seq: 12, acceptance_status: "ACCEPTED", left_at: "t-left" });
    // MUTATION: the left rule dropped — a removed member asks the server for a
    // conversation it no longer counts them in.
    expect(await gate()).toMatchObject({ start: false, why: "left" });
  });

  it("a replay of the invitation does not take the tap's acceptance back, nor confirm it", async () => {
    await applyWire({ server_seq: 4 });
    await tap();
    await applyWire({ server_seq: 4 }); // conversation.created applied again
    expect(row()).toMatchObject({ acceptance_status: "ACCEPTED", accepted_seq: null });
    expect(await gate()).toMatchObject({ start: false, why: "acceptance_unconfirmed" });
  });

  it("a stale replay of the invitation does not take a confirmed acceptance away", async () => {
    await applyWire({ server_seq: 9, acceptance_status: "ACCEPTED" });
    await applyWire({ server_seq: 4 }); // conversation.created replayed at its original, lower seq
    // MUTATION: accepted_seq taken from every event, not only the strictly newer
    // state — the replay shuts a member out of its own keys.
    expect(row()).toMatchObject({ acceptance_status: "ACCEPTED", server_seq: 9, accepted_seq: 9 });
    expect(await gate()).toEqual({ start: true });
  });

  it("a newer event that is not an acceptance takes the confirmation away", async () => {
    await applyWire({ server_seq: 9, acceptance_status: "ACCEPTED" });
    await applyWire({ server_seq: 15 }); // re-invited after a removal: PENDING at a newer seq
    expect(row()).toMatchObject({ acceptance_status: "PENDING", accepted_seq: null });
    expect(await gate()).toMatchObject({ start: false, why: "not_accepted" });
  });

  it("a tap on a row that was confirmed before is unconfirmed again", async () => {
    await applyWire({ server_seq: 9, acceptance_status: "ACCEPTED" });
    await f.db.runInTransaction(tx =>
      participants.updateAcceptanceLocal(`${CONV}:${ME}`, "DECLINED", "t-tap", tx),
    );
    await tap();
    // MUTATION: updateAcceptanceLocal leaves accepted_seq — the old confirmation
    // vouches for a tap the server has not heard.
    expect(row()).toMatchObject({ acceptance_status: "ACCEPTED", accepted_seq: null });
    expect(await gate()).toMatchObject({ start: false, why: "acceptance_unconfirmed" });
  });

  it("a request written again by this device (insertLocal) is unconfirmed, whatever the row held", async () => {
    await applyWire({ server_seq: 9, acceptance_status: "ACCEPTED" });
    await f.db.runInTransaction(tx =>
      participants.insertLocal(
        {
          participant_id: `${CONV}:${ME}`,
          conversation_id: CONV,
          user_id: ME,
          role: "MEMBER",
          acceptance_status: "ACCEPTED",
          joined_at: "t1",
          left_at: null,
          invited_by: null,
          requested_by: null,
        },
        tx,
      ),
    );
    // MUTATION: insertLocal's conflict branch leaves accepted_seq.
    expect(row().accepted_seq).toBeNull();
    expect(await gate()).toMatchObject({ start: false, why: "acceptance_unconfirmed" });
  });

  it("the server's own row copied over a tap (reconcileFromServer) confirms it", async () => {
    await applyWire({ server_seq: 4 });
    await tap();
    expect(await gate()).toMatchObject({ start: false, why: "acceptance_unconfirmed" });
    // The server's row, copied verbatim (the compensation of a refused op).
    await f.db.runInTransaction(tx =>
      participants.reconcileFromServer(
        {
          participant_id: `${CONV}:${ME}`,
          conversation_id: CONV,
          user_id: ME,
          role: "MEMBER",
          acceptance_status: "ACCEPTED",
          joined_at: "t0",
          left_at: null,
          invited_by: null,
          requested_by: null,
          ghost_trail_exempt: 0,
          server_seq: 11,
        },
        tx,
      ),
    );
    expect(await gate()).toEqual({ start: true });
  });

  it("a request this device made is not the server's acceptance", async () => {
    // A public group's join request: insertLocal writes it PENDING; the creator's
    // own row is written ACCEPTED by the creation, before the server hears of it.
    await f.db.runInTransaction(tx =>
      participants.insertLocal(
        {
          participant_id: `${CONV}:${ME}`,
          conversation_id: CONV,
          user_id: ME,
          role: "OWNER",
          acceptance_status: "ACCEPTED",
          joined_at: "t0",
          left_at: null,
          invited_by: null,
          requested_by: null,
        },
        tx,
      ),
    );
    expect(await gate()).toMatchObject({ start: false, why: "acceptance_unconfirmed" });
    // The creation's echo (conversation.created, embedded participants) is the
    // server's word.
    await applyWire({ server_seq: 3, acceptance_status: "ACCEPTED", role: "OWNER" });
    expect(await gate()).toEqual({ start: true });
  });
});

describe("the join requester of a public group", () => {
  const join = (over: Partial<ParticipantSyncInput> & { server_seq: number }) =>
    applyWire({ requested_by: ME, invited_by: null, ...over });

  it("asks nothing before the approval, at any step of the request", async () => {
    // Nothing yet (the request is only in the outbox).
    expect(await gate()).toMatchObject({ start: false, why: "no_participant_row" });
    // The tap: useJoinRequest writes the row PENDING.
    await f.db.runInTransaction(tx =>
      participants.insertLocal(
        {
          participant_id: `${CONV}:${ME}`,
          conversation_id: CONV,
          user_id: ME,
          role: "MEMBER",
          acceptance_status: "PENDING",
          joined_at: "t0",
          left_at: null,
          invited_by: null,
          requested_by: ME,
        },
        tx,
      ),
    );
    expect(await gate()).toMatchObject({ start: false, why: "not_accepted" });
    // join-request.created: the server's row, still PENDING.
    await join({ server_seq: 5 });
    expect(await gate()).toMatchObject({ start: false, why: "not_accepted", serverSeq: 5 });
  });

  it("starts when the approval lands", async () => {
    await join({ server_seq: 5 });
    await join({ server_seq: 8, acceptance_status: "ACCEPTED" }); // join-request.approved-self
    expect(await gate()).toEqual({ start: true });
  });
});

describe("where it stands in the drain", () => {
  it("is asked after the erased-conversation check and before the network, and says why by name", () => {
    const src = readFileSync(resolve(ROOT, "src/infrastructure/CompositionRoot.ts"), "utf8");
    const drain = src.slice(src.indexOf("const reconcileSenderKeysOnSettle"));
    const closed = drain.indexOf("isConversationClosed(");
    const gateAt = drain.indexOf("senderKeyReconcileGate(");
    const reconcile = drain.indexOf("groupCrypto.reconcile(");
    expect(closed).toBeGreaterThan(-1);
    // MUTATION: the call removed, or moved after the reconcile.
    expect(gateAt).toBeGreaterThan(closed);
    expect(reconcile).toBeGreaterThan(gateAt);
    const between = drain.slice(gateAt, reconcile);
    expect(between).toContain("senderKeyReconcile.waits_for_server_acceptance");
    expect(between).toContain("senderKeyReconcileWaitFields(conversationId, gate)");
    // The group is left before its reconcile (each group is its own call of the loop).
    expect(between).toContain("return;");
  });
});

describe("what starts it again: the event that stamps the row records the reconcile", () => {
  const deps = (enqueued: string[]) =>
    ({
      participantRepo: participants,
      userRepo: { upsertFromSync: async () => undefined },
      conversationRepo: {},
      enqueueKeyReconcile: (id: string) => enqueued.push(id),
      noteConversationAuthorized: () => undefined,
      selfUserId: () => ME,
    }) as never;

  const data = (status: string, seq?: number) => ({
    participant_id: `${CONV}:${ME}`,
    conversation_id: CONV,
    user_id: ME,
    role: "MEMBER",
    acceptance_status: status,
    joined_at: "t0",
    ...(seq === undefined ? {} : { server_seq: seq }),
  });

  const event = (type: string, seq: number) =>
    ({ seq, topic: `conversation/${CONV}`, type }) as never;

  it("tap-accept: nothing starts; message-request.accepted lands: the gate opens and the reconcile is recorded", async () => {
    await applyWire({ server_seq: 4 });
    await tap();
    expect(await gate()).toMatchObject({ start: false });

    const enqueued: string[] = [];
    await f.db.runInTransaction(tx =>
      applyMessageRequestAccepted(deps(enqueued))(
        data("ACCEPTED", 9),
        tx,
        event("message-request.accepted", 9),
      ),
    );
    // MUTATION: the enqueue dropped — a gate that skipped the unconfirmed row
    // would never be retried, and the accepted chat never gets its keys.
    expect(enqueued).toEqual([CONV]);
    expect(await gate()).toEqual({ start: true });
  });

  it("participants.added (an invitation accepted by the server's add) confirms the row", async () => {
    const enqueued: string[] = [];
    await f.db.runInTransaction(tx =>
      applyParticipantsAdded(deps(enqueued))(
        { conversation_id: CONV, participants: [data("ACCEPTED", 6)] },
        tx,
        event("participants.added", 6),
      ),
    );
    expect(enqueued).toEqual([CONV]);
    expect(await gate()).toEqual({ start: true });
  });

  it("join-request.approved-self confirms a requester's row", async () => {
    await applyWire({ server_seq: 5, requested_by: ME, invited_by: null });
    expect(await gate()).toMatchObject({ start: false });
    const enqueued: string[] = [];
    await f.db.runInTransaction(tx =>
      applyParticipantUpserted(deps(enqueued))(
        data("ACCEPTED", 8),
        tx,
        event("join-request.approved-self", 8),
      ),
    );
    expect(enqueued).toEqual([CONV]);
    expect(await gate()).toEqual({ start: true });
  });

  it("join-request.created (still PENDING) records the intent and the gate still says no", async () => {
    const enqueued: string[] = [];
    await f.db.runInTransaction(tx =>
      applyParticipantUpserted(deps(enqueued))(
        { ...data("PENDING", 5), requested_by: ME },
        tx,
        event("join-request.created", 5),
      ),
    );
    // The intent is recorded and the drain's gate drops it with a log line: the
    // approval records it again.
    expect(enqueued).toEqual([CONV]);
    expect(await gate()).toMatchObject({ start: false, why: "not_accepted" });
  });
});
