/**
 * What this device does with a direct message: the DEPOSIT is the
 * one road a DM's events come by, and the server plane carries none.
 *
 * This file used to pin how the server plane's apply handler opened a v2
 * direct message — once per VERSION, however many topics delivered it (two
 * shipped bugs: a second delivery that failed on the spent one-time prekey,
 * and an edit taken for a repeat because it reused the id). Those properties
 * are the deposit path's now (`dmEventApplier`, `writeSyncedMessage`'s author
 * input), and they are pinned here on it, on real SQLite. The server plane
 * keeps one rule about a direct envelope: it never opens one.
 */
import { applyMessageNew, applyMessageEdited } from "@/infrastructure/sync/applyHandlers/messages";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import type { DepositApplier } from "@/infrastructure/delivery/interfaces";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { decodeDmEvent, encodeDmMessage, type DmContentEventType } from "@/data/crypto/v2/dmEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const CONV = "conv-1";
const SENDER = "peer-user";
const MESSAGE = "msg-1";

/** A direct fan-out payload, as the server plane once carried it. */
const FANOUT = JSON.stringify({ type: "direct", v: 5, to: { "my-device": "AAAA" } });

function harness(
  initial?: { ok: false; reason: string; detail?: string },
  opts: { seqGuard?: boolean } = {},
) {
  let outcome = initial;
  const opens: string[] = [];
  const rows = new Map<
    string,
    {
      encrypted_content: string;
      edited_at: string | null;
      server_seq?: number | null;
      version_id?: string | null;
    }
  >();
  const upserts: Array<{ encrypted_content: string; edited_at: string | null }> = [];
  const openStates = new Map<string, string>();
  const openVersions = new Map<string, string | null>();
  const acks: Array<{ message_id: string; version_id: string }> = [];
  const pending: Array<{ messageId: string; versionId: string; seq: number }> = [];
  const addressed: Array<{
    messageId: string;
    versionId: string;
    devices: Array<{ deviceId: string; sessionId: string | null }>;
  }> = [];

  const tx = {
    // Only `purged_users` is read through raw SQL on this path.
    get: async () => null,
    getAll: async () => [],
    execute: async () => ({ rowsAffected: 0 }),
    emit: () => {},
  } as unknown as Tx;

  const deps = {
    messageRepo: {
      findVersionById: async (messageId: string) => rows.get(messageId) ?? null,
      upsertFromSync: async (row: {
        message_id: string;
        encrypted_content: string;
        edited_at: string | null;
        server_seq: number | null;
        version_id: string;
      }) => {
        upserts.push({ encrypted_content: row.encrypted_content, edited_at: row.edited_at });
        const had = rows.get(row.message_id);
        // As the real one: last-writer-wins on server_seq, so the same event
        // delivered again writes nothing over the row it stored.
        if (
          opts.seqGuard &&
          had &&
          had.server_seq != null &&
          row.server_seq != null &&
          !(row.server_seq > had.server_seq)
        ) {
          return;
        }
        rows.set(row.message_id, {
          encrypted_content: row.encrypted_content,
          edited_at: row.edited_at ?? null,
          server_seq: row.server_seq,
          version_id: row.version_id,
        });
      },
      landOpenedContent: async (
        messageId: string,
        conversationId: string,
        versionId: string,
        content: string,
      ) => {
        // As the real UPDATE: the same message, conversation and version.
        const had = rows.get(messageId);
        if (had && conversationId === CONV && had.version_id === versionId) {
          rows.set(messageId, { ...had, encrypted_content: content });
        }
      },
    },
    attachmentRepo: { upsertFromSync: async () => {} },
    deliveryAcks: {
      note: async (_tx: unknown, ack: { message_id: string; version_id: string }) => {
        acks.push(ack);
      },
    },
    messageOpenStateRepo: {
      record: async ({
        messageId: id,
        state,
        versionId,
      }: {
        messageId: string;
        state: string;
        versionId: string | null;
      }) => {
        openStates.set(id, state);
        openVersions.set(id, versionId);
      },
      recorded: async (id: string) =>
        openStates.has(id)
          ? { state: openStates.get(id)!, versionId: openVersions.get(id) ?? null }
          : null,
      clear: async (id: string) => {
        openStates.delete(id);
        openVersions.delete(id);
      },
    },
    directCrypto: {
      open: async ({ payload }: { payload: string }) => {
        opens.push(payload);
        if (outcome) return outcome;
        return {
          ok: true as const,
          // The opened text is derived from the payload so a stale open is
          // visible in what got stored, not just in a call count.
          text: `plain:${payload.length}`,
          senderDeviceId: "peer-device",
          addressed: ["my-device", "peer-other"],
          commit: async () => async () => {},
        };
      },
      sealForSelf: async (text: string) => `anc3:${text}`,
      sealAttachmentKey: async (hex: string) => `anc3:${hex}`,
    },
    messageRetryRepo: {
      notePendingVersion: async (v: { messageId: string; versionId: string; seq: number }) => {
        pending.push(v);
      },
    },
    addressedDevices: {
      record: async (
        messageId: string,
        versionId: string,
        devices: Array<{ deviceId: string; sessionId: string | null }>,
      ) => {
        // As the real one: only for a stored row.
        if (rows.has(messageId)) addressed.push({ messageId, versionId, devices });
      },
    },
    // A member who may hold the row an edit names: the edit reaches its open.
    participantRepo: { mayHoldMessage: async () => true },
    selfUserId: () => "me",
  } as never;

  return {
    tx,
    deps,
    addressed,
    opens,
    upserts,
    openStates,
    acks,
    pending,
    rows,
    setOutcome: (next?: { ok: false; reason: string; detail?: string }) => {
      outcome = next;
    },
  };
}

const event = { seq: 1, server_timestamp: 1_700_000_000_000 } as never;
/** An edit's delivery: a later place in the server's order than the create's. */
const editEvent = (seq = 2) => ({ seq, server_timestamp: 1_700_000_000_000 }) as never;

function newMessage(payload = FANOUT) {
  return {
    message_id: MESSAGE,
    conversation_id: CONV,
    sender_id: SENDER,
    encrypted_content: payload,
    content_type: "TEXT",
    encryption_version: 4,
    sent_at: "2026-09-21T09:00:00.000Z",
    version_id: CREATED_VERSION,
  } as Record<string, unknown>;
}

/** The created version's id. */
const CREATED_VERSION = "c".repeat(32);
/** An edit's own version id — one per edit, here made from its time. */
const versionAt = (editedAt: string) => editedAt.replace(/\D/g, "").padEnd(32, "0").slice(0, 32);

function editedMessage(payload: string, editedAt: string) {
  return {
    ...newMessage(payload),
    edited_at: editedAt,
    is_edited: true,
    version_id: versionAt(editedAt),
  };
}

describe("the server plane never opens a direct envelope", () => {
  it.each([
    ["message.new", applyMessageNew, () => newMessage(), event],
    [
      "message.edited",
      applyMessageEdited,
      () => editedMessage(FANOUT, "2026-09-21T09:01:00.000Z"),
      editEvent(),
    ],
  ] as const)(
    "refuses one on %s by name: nothing opened, stored or acknowledged",
    async (_n, apply, data, ev) => {
      const { tx, deps, opens, upserts, acks } = harness();
      const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
      await apply(deps)(data(), tx, ev);
      // MUTATION: a direct open put back — a pairwise session steps outside the
      // deposit that owns it.
      expect(opens).toHaveLength(0);
      // MUTATION (the shape test dropped): the payload is written as a row
      // the v1 reader calls "written by the v1 stack" — "a DM envelope where none may
      // be" and "a v1 row" one representation.
      expect(upserts).toHaveLength(0);
      expect(acks).toHaveLength(0);
      expect(
        error.mock.calls.some(([name]) => name === "applyMessage.direct_payload_on_server_plane"),
      ).toBe(true);
    },
  );
});

describe("a body the server no longer holds", () => {
  it("is recorded expired, not handed to the decrypt to fail as 🔒", async () => {
    const { tx, deps, opens, openStates } = harness();
    await applyMessageNew(deps)(newMessage(""), tx, event);
    // MUTATION: the empty body left unjudged — the screen draws "unable to
    // decrypt" for a message that simply aged out while the device was away.
    expect(openStates.get(MESSAGE)).toBe("expired");
    expect(opens).toHaveLength(0);
  });

  it("is not expired when it was deleted, or is a server notice with no ciphertext", async () => {
    const deleted = harness();
    await applyMessageNew(deleted.deps)(
      { ...newMessage(""), deleted_at: "2026-10-20T00:00:00.000Z" },
      deleted.tx,
      event,
    );
    // MUTATION: a deletion read as an expiry — "expired" over "deleted".
    expect(deleted.openStates.has(MESSAGE)).toBe(false);

    const notice = harness();
    await applyMessageNew(notice.deps)(
      { ...newMessage(""), content_type: "SYSTEM", encryption_version: 0 },
      notice.tx,
      event,
    );
    expect(notice.openStates.has(MESSAGE)).toBe(false);
  });

  it("never marks a message this device already opened", async () => {
    const { tx, deps, openStates, rows } = harness();
    rows.set(MESSAGE, { encrypted_content: "anc3:hello", edited_at: null, server_seq: 1 });
    await applyMessageNew(deps)(newMessage(""), tx, event);
    // MUTATION: recorded over a readable copy — a stale verdict beside its text.
    expect(openStates.has(MESSAGE)).toBe(false);
  });
});

// ── The deposit road: once per version, on real SQLite ─────────────────────

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const DM = "33333333-3333-4333-8333-333333333333";
const T = Date.parse("2026-10-28T10:00:00.000Z");
const P = T * POSITION_PER_MS;

describe("a DM version is written once, by its version, whatever lands when", () => {
  let f: LocalDbFixture;
  let seals: string[];

  beforeEach(async () => {
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(DM, ME);
    for (const user of [ME, PEER]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
           VALUES (?, ?, ?, 't')`,
        )
        .run(`p-${user}`, DM, user);
    }
    seals = [];
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await f.close();
  });

  function appliers(): Map<DmContentEventType, DepositApplier> {
    const infra = {
      messageRepo: new MessageRepository(f.db as never),
      attachmentRepo: new AttachmentRepository(f.db as never),
      reactionRepo: new MessageReactionRepository(f.db as never),
      messagePinRepo: new MessagePinRepository(f.db as never),
      participantRepo: new ConversationParticipantRepository(f.db as never),
      directCrypto: {
        sealForSelf: async (text: string) => {
          seals.push(text);
          return `self:${text}`;
        },
        sealAttachmentKey: async (hex: string) => hex,
      },
    };
    return new Map(dmContentAppliers({ infra: () => infra as never, selfUserId: () => ME }));
  }

  const body = (
    purpose: "message" | "edit",
    position: number,
    versionId: string,
    text: string,
    sentAtMs = T,
    sender = PEER,
  ) =>
    encodeDmMessage(
      {
        suite: CURRENT_SUITE.id,
        senderUserId: sender,
        conversationId: DM,
        messageId: "m-1",
        versionId,
        purpose,
        sentAtMs,
        addressed: [],
        rosterVersions: [],
      },
      { text, position, meta: { contentType: "TEXT", replyToMessageId: null, metadata: null } },
    );

  async function deliver(
    type: "message.new" | "message.edited",
    bytes: Uint8Array,
    sender = PEER,
  ): Promise<void> {
    await f.db.runInTransaction(tx =>
      appliers()
        .get(type)!
        .apply(
          {
            type,
            eventId: "e".repeat(32),
            depositKind: 0x02,
            body: decodeDmEvent(bytes, 1),
            sender: { userId: sender, deviceId: "dev-1" },
            depositedMin: Math.floor(T / 60_000) + 5,
            mailboxSeq: 1,
          },
          tx,
        ),
    );
  }

  const row = () =>
    f.raw
      .prepare(`SELECT encrypted_content, version_id, server_seq, edited_at FROM messages`)
      .get() as {
      encrypted_content: string;
      version_id: string;
      server_seq: number;
      edited_at: string | null;
    };

  it("writes a message once however many times its deposit lands", async () => {
    await deliver("message.new", body("message", P, "a".repeat(32), "hi"));
    await deliver("message.new", body("message", P, "a".repeat(32), "hi"));
    // MUTATION: the held-version guard dropped — the second landing seals and
    // writes again.
    expect(seals).toEqual(["hi"]);
    expect(row()).toMatchObject({ encrypted_content: "self:hi", version_id: "a".repeat(32) });
  });

  it("writes an edit, because an edit is a new version under the same id", async () => {
    await deliver("message.new", body("message", P, "a".repeat(32), "hi"));
    await deliver("message.edited", body("edit", P + 10, "b".repeat(32), "hi!", T + 1000));
    expect(row()).toMatchObject({
      encrypted_content: "self:hi!",
      version_id: "b".repeat(32),
      server_seq: P + 10,
    });
  });

  it("writes a second edit made in the same millisecond — a version is its id and place, not its time", async () => {
    await deliver("message.new", body("message", P, "a".repeat(32), "hi"));
    await deliver("message.edited", body("edit", P + 10, "b".repeat(32), "one", T + 1000));
    await deliver("message.edited", body("edit", P + 11, "c".repeat(32), "two", T + 1000));
    expect(row()).toMatchObject({ encrypted_content: "self:two", version_id: "c".repeat(32) });
  });

  it("never writes an older version over a newer one, whichever lands last", async () => {
    await deliver("message.new", body("message", P, "a".repeat(32), "hi"));
    await deliver("message.edited", body("edit", P + 20, "c".repeat(32), "newer", T + 2000));
    await deliver("message.edited", body("edit", P + 10, "b".repeat(32), "older", T + 1000));
    // MUTATION: the version order not judged — the older edit's text comes back.
    expect(row()).toMatchObject({ encrypted_content: "self:newer", version_id: "c".repeat(32) });
    expect(seals).not.toContain("older");
  });

  it("keeps this account's own copy when another of its devices' copy of the same version lands", async () => {
    // This device's own message, as it stands after its plan: its version, sealed for itself.
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type,
           encryption_version, sent_at, client_status, server_seq, created_seq, version_id)
         VALUES ('m-1', ?, ?, 'self:mine', 'TEXT', 4, ?, 'SENT', ?, ?, ?)`,
      )
      .run(DM, ME, new Date(T).toISOString(), P, P, "a".repeat(32));
    await deliver("message.new", body("message", P, "a".repeat(32), "mine", T, ME), ME);
    expect(seals).toEqual([]);
    expect(row().encrypted_content).toBe("self:mine");
  });
});
