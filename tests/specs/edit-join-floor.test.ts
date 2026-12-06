/**
 * A member who joins a private conversation later is not handed its past —
 * not through an edit of an old message either.
 *
 * `applyMessageEdited` placed a row this device never held, so a newcomer was
 * shown the edited text of what was said before they came in, readable
 * whenever they held the current group key. The server no longer sends such an
 * edit; this is the device's own line, in the same terms: where the message was
 * CREATED against where the member joined.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { applyMessageEdited } from "@/infrastructure/sync/applyHandlers/messages";
import type { Tx } from "@/infrastructure/db";

const T0 = "2026-10-20T10:00:00.000Z";
const ME = "me";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(() => f.close());

function seed(
  id: string,
  model: "sender-keys" | "archive",
  joinSeq: number,
  leftAt: string | null = null,
) {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', ?, 'owner', ?, ?, ?)`,
    )
    .run(id, `name-${id}`, T0, T0, model);
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, server_seq, join_seq, left_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(`${id}:${ME}`, id, ME, T0, joinSeq, leftAt);
}

const mayHold = (conv: string, createdSeq: number | null) =>
  f.db.runInTransaction(tx =>
    new ConversationParticipantRepository(f.db as never).mayHoldMessage(conv, ME, createdSeq, tx),
  );

describe("whether a member may hold a message", () => {
  it("in a private conversation, only what was created after the join", async () => {
    seed("g", "sender-keys", 50);
    // MUTATION: `>=` — the message that was the join's own position handed over.
    expect(await mayHold("g", 50)).toBe(false);
    expect(await mayHold("g", 40)).toBe(false);
    expect(await mayHold("g", 51)).toBe(true);
  });

  it("in a public group, everything", async () => {
    seed("p", "archive", 50);
    // MUTATION: the floor applied to an archive — a public group's history withheld.
    expect(await mayHold("p", 1)).toBe(true);
  });

  it("not when the rule cannot be applied", async () => {
    seed("g", "sender-keys", 50);
    seed("gone", "sender-keys", 0, T0);
    // MUTATION: an unknown position read as "after the join".
    expect(await mayHold("g", null)).toBe(false);
    // MUTATION: a departed member, or no membership at all, still fed.
    expect(await mayHold("gone", 99)).toBe(false);
    expect(await mayHold("nowhere", 99)).toBe(false);
  });
});

describe("an edit of a message this device does not hold", () => {
  function harness(policy: (createdSeq: number | null) => boolean, held = false) {
    const opens: string[] = [];
    const upserts: string[] = [];
    const recorded: string[] = [];
    const tx = {
      get: async () => null,
      getAll: async () => [],
      execute: async () => ({ rowsAffected: 0 }),
      emit: () => {},
    } as unknown as Tx;
    const deps = {
      messageRepo: {
        findVersionById: async () => (held ? { encrypted_content: "x", edited_at: null } : null),
        upsertFromSync: async (row: { message_id: string }) => {
          upserts.push(row.message_id);
        },
        landOpenedContent: async () => {},
      },
      participantRepo: {
        mayHoldMessage: async (_c: string, _u: string, createdSeq: number | null) =>
          policy(createdSeq),
      },
      messageOpenStateRepo: {
        record: async (r: { messageId: string }) => {
          recorded.push(r.messageId);
        },
        clear: async () => {},
      },
      deliveryAcks: { note: async () => {} },
      attachmentRepo: { upsertFromSync: async () => {} },
      directCrypto: {
        open: async ({ payload }: { payload: string }) => {
          opens.push(payload);
          return {
            ok: true as const,
            text: "edited text",
            senderDeviceId: "peer-device",
            commit: async () => async () => {},
          };
        },
        sealForSelf: async (text: string) => `anc3:${text}`,
      },
      selfUserId: () => ME,
    } as never;
    return { tx, deps, opens, upserts, recorded };
  }

  const edit = (createdSeq: number) =>
    ({
      message_id: "old-1",
      conversation_id: "g",
      sender_id: "peer",
      // A body the server's 30-day cap already took: the open path records it as
      // expired and writes the row, with no crypto to stand in for. (A DM's fan-out payload
      // never rides this plane: it is dropped by name, so it
      // could not show whether the guard placed the row.)
      encrypted_content: "",
      content_type: "TEXT",
      encryption_version: 4,
      sent_at: T0,
      edited_at: "2026-10-20T11:00:00.000Z",
      is_edited: true,
      created_seq: createdSeq,
    }) as Record<string, unknown>;
  const event = { seq: 60, server_timestamp: 1_792_000_000_000 } as never;

  it("is not placed, nor opened, when the member joined after the message", async () => {
    const h = harness(seq => seq !== null && seq > 50);
    await applyMessageEdited(h.deps)(edit(40), h.tx, event);
    // MUTATION: the guard removed — the newcomer is shown the old message.
    expect(h.upserts).toEqual([]);
    // And the open never ran: it would spend session state for nothing.
    expect(h.opens).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it("is placed when the member may hold it", async () => {
    const h = harness(seq => seq !== null && seq > 50);
    await applyMessageEdited(h.deps)(edit(55), h.tx, event);
    expect(h.upserts).toEqual(["old-1"]);
  });

  it("of a row this device holds, is applied whatever the position says", async () => {
    // A member since before the message: the row is here, the edit is theirs.
    const h = harness(() => false, true);
    await applyMessageEdited(h.deps)(edit(40), h.tx, event);
    expect(h.upserts).toEqual(["old-1"]);
  });
});
