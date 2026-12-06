/**
 * A join request the server refused must not stay "pending".
 *
 * requestToJoinGroup writes a PENDING self-request locally before the server
 * sees it. The server can refuse it for good — TIER_GATE when the group does not
 * admit this tier — and until now nothing undid the local row: the button kept
 * reading "Cancel request", the owner never saw a request, and nothing told the
 * user why. These run the real compensation against the real schema.
 *
 * RULE FOR THIS FILE: every assertion traces to that shipped bug or to an
 * invariant stated in the source.
 */
import {
  isDefinitiveJoinRejection,
  rollbackRejectedJoinRequest,
} from "@/core/use-cases/groups/rollbackRejectedJoinRequest";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const NOW = "2026-09-14T10:00:00.000Z";
const LATER = new Date("2026-09-14T10:05:00.000Z");
const GROUP = "group-1";
const ME = "user-me";
const OWNER = "user-owner";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public, join_allowed_tiers)
       VALUES (?, 'GROUP', ?, ?, ?, 1, 'VIP')`,
    )
    .run(GROUP, OWNER, NOW, NOW);
});
afterEach(() => db.close());

function participant(over: Record<string, string | null>) {
  const row = {
    participant_id: `${GROUP}:${ME}`,
    user_id: ME,
    role: "MEMBER",
    acceptance_status: "PENDING",
    requested_by: ME,
    invited_by: null,
    left_at: null,
    ...over,
  };
  db.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, invited_by, requested_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.participant_id,
      GROUP,
      row.user_id,
      row.role,
      row.acceptance_status,
      NOW,
      row.left_at,
      row.invited_by,
      row.requested_by,
    );
}

function pendingJoinRequestInOutbox() {
  db.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, user_id, op, idempotency_key, payload, status, attempts, conversation_id, enqueued_at)
       VALUES ('ob-2', ?, 'join-request.create', 'join-request:2', '{}', 'PENDING', 0, ?, ?)`,
    )
    .run(ME, GROUP, NOW);
}

const leftAt = (userId: string) =>
  (
    db.raw
      .prepare(
        `SELECT left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(GROUP, userId) as { left_at: string | null }
  ).left_at;

const run = () =>
  rollbackRejectedJoinRequest(GROUP, ME, {
    db: { runInTransaction: fn => fn(db.tx() as never) },
    participantRepo: new ConversationParticipantRepository(db as never),
    now: () => LATER,
  });

it("withdraws my still-pending self-request, the way my own cancel does", async () => {
  participant({});

  expect(await run()).toBe(true);

  // left_at, not a delete: useJoinRequest.cancelRequestToJoin withdraws with
  // left_at and insertLocal clears it on the next request, so the group stays
  // re-requestable after an upgrade.
  expect(leftAt(ME)).toBe(LATER.toISOString());
});

it("tells the member list and chat list to re-read", async () => {
  participant({});

  await run();

  const topics = db.emitted.map(e => e.topic);
  expect(topics).toContain(`participants_changed:${GROUP}`);
  expect(topics).toContain("conversations_changed");
});

it("never touches an accepted membership", async () => {
  participant({ acceptance_status: "ACCEPTED" });

  expect(await run()).toBe(false);
  expect(leftAt(ME)).toBeNull();
});

it("never touches an invitation — that is not a request this user sent", async () => {
  participant({ requested_by: null, invited_by: OWNER });

  expect(await run()).toBe(false);
  expect(leftAt(ME)).toBeNull();
});

it("leaves an already-withdrawn request exactly as it was", async () => {
  participant({ left_at: NOW });

  expect(await run()).toBe(false);
  expect(leftAt(ME)).toBe(NOW);
});

it("leaves a newer attempt alone while it is still on its way to the server", async () => {
  participant({});
  pendingJoinRequestInOutbox();

  // The refused attempt is FAILED; a later request for the same group is still
  // queued and may be admitted (the tier may have changed). Withdrawing the row
  // would contradict the request that is actually in flight.
  expect(await run()).toBe(false);
  expect(leftAt(ME)).toBeNull();
});

describe("which failures may withdraw the request at all", () => {
  it("withdraws on a refusal join-request-create returns before it writes anything", () => {
    for (const code of ["TIER_GATE", "AUTH_FORBIDDEN", "NOT_FOUND", "VALIDATION_FAILED"]) {
      expect(isDefinitiveJoinRejection(code)).toBe(true);
    }
  });

  it("never withdraws when retries ran out — the request may be on the server with only the ack lost", () => {
    // OutboxFlusher emits outbox_op_failed on retry exhaustion too, carrying the
    // transient error's code (or MAX_ATTEMPTS for an unknown error).
    for (const code of ["SERVER_ERROR", "STORAGE_ERROR", "MAX_ATTEMPTS"]) {
      expect(isDefinitiveJoinRejection(code)).toBe(false);
    }
  });
});
