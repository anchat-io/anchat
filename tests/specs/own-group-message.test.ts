/**
 * A group message this device sent never opens here, and is never shown as
 * waiting for a key.
 *
 * Its sender chain stepped past the message the moment it was sent; the text
 * lives on this device only in the sealed copy the send wrote. Asked of the
 * reader, it answered "awaiting-key" — a promise nothing keeps — and that
 * answer let an echo be written over the readable copy.
 */
jest.mock("@/core/use-cases/groups/receiveGroupMessage", () => ({
  receiveGroupMessage: jest.fn(async () => ({ ok: false, reason: "awaiting-key" })),
}));

import { receiveGroupMessage } from "@/core/use-cases/groups/receiveGroupMessage";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { encodeGroupPayload, groupPayloadSender } from "@/data/crypto/v2/groupEnvelope";
import { applyMessageNew } from "@/infrastructure/sync/applyHandlers/messages";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { makeTestDb } from "../helpers/sqlite";
import type { Tx } from "@/infrastructure/db";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { logger } from "@/infrastructure/logger";

const mockReceive = receiveGroupMessage as jest.Mock;

function payload(senderUserId: string, senderDeviceId: string): string {
  return encodeGroupPayload({
    context: {
      suite: CURRENT_SUITE.id,
      groupId: "g-1",
      epoch: 2,
      senderUserId,
      senderDeviceId,
      messageNumber: 4,
    },
    ciphertext: new Uint8Array([1, 2, 3]),
    signature: new Uint8Array(64),
  } as never);
}

describe("the group reader", () => {
  const reader = () => {
    const crypto = new GroupMessageCryptoAdapter(
      async () => ({ selfUserId: "me", selfDeviceId: "ios-me", senderKeys: {} }) as never,
    );
    return crypto;
  };
  beforeEach(() => mockReceive.mockClear());

  it("names a message this device sent, before deriving anything", async () => {
    const opened = await reader().open({
      payload: payload("me", "ios-me"),
      conversationId: "g-1",
      senderUserId: "me",
      messageId: "m-1",
      versionId: "0".repeat(32),
      sentAt: "1970-01-01T00:00:00.000Z",
      editedAt: null,
      nowIso: "2026-10-20T12:00:00.000Z",
      nowMs: 0,
      tx: {} as Tx,
    });
    // MUTATION: no check — "awaiting-key", a key that will never come.
    expect(opened).toEqual({ ok: false, reason: "sent-by-this-device", retryable: false });
    expect(mockReceive).not.toHaveBeenCalled();
  });

  it("reads this account's OTHER devices' messages as usual", async () => {
    await reader().open({
      payload: payload("me", "android-other"),
      conversationId: "g-1",
      senderUserId: "me",
      messageId: "m-1",
      versionId: "0".repeat(32),
      sentAt: "1970-01-01T00:00:00.000Z",
      editedAt: null,
      nowIso: "2026-10-20T12:00:00.000Z",
      nowMs: 0,
      tx: {} as Tx,
    });
    // MUTATION: the user alone compared — a sibling's messages never open.
    expect(mockReceive).toHaveBeenCalledTimes(1);
  });

  it("does not believe a payload naming this device in another member's row", async () => {
    // A member forges "sent by this device" into a message of its own.
    await reader().open({
      payload: payload("me", "ios-me"),
      conversationId: "g-1",
      senderUserId: "mallory",
      messageId: "m-1",
      versionId: "0".repeat(32),
      sentAt: "1970-01-01T00:00:00.000Z",
      editedAt: null,
      nowIso: "2026-10-20T12:00:00.000Z",
      nowMs: 0,
      tx: {} as Tx,
    });
    // MUTATION: the payload alone believed — "📤 Sent from this device" in
    // mallory's bubble, a claim of authorship the forger controls.
    expect(mockReceive).toHaveBeenCalledTimes(1);
  });

  it("asks the same question in the reconcile, and labels the row once", async () => {
    const recorded: Array<[string, string]> = [];
    const crypto = new GroupMessageCryptoAdapter(
      async () =>
        ({
          selfUserId: "me",
          selfDeviceId: "ios-me",
          senderKeys: {},
          messages: {
            listAwaitingGroupKey: async () => [
              {
                message_id: "m-own",
                conversation_id: "g-1",
                sender_id: "me",
                encrypted_content: payload("me", "ios-me"),
                metadata: null,
                sent_at: "t",
                server_seq: 3,
                server_timestamp: 0,
              },
            ],
          },
          openState: {
            statesFor: async () => new Map(),
            record: async ({ messageId: id, state }: { messageId: string; state: string }) => {
              recorded.push([id, state]);
            },
          },
          db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) },
        }) as never,
    );
    const reopen = (
      crypto as unknown as {
        reopenWaiting: (id: string, c: unknown, now: string) => Promise<number>;
      }
    ).reopenWaiting.bind(crypto);
    const config = await (crypto as unknown as { config: () => Promise<unknown> }).config();
    const opened = await reopen("g-1", config, "2026-10-20T12:00:00.000Z");
    expect(opened).toBe(0);
    // MUTATION: the reconcile asks the reader directly — "awaiting-key", which
    // records nothing, and the row stays behind a spinner.
    expect(mockReceive).not.toHaveBeenCalled();
    expect(recorded).toEqual([["m-own", "sent-here-not-kept"]]);
  });

  it("a row whose open throws is that row's outcome: the next rows are still read", async () => {
    const recorded: Array<[string, string, string]> = [];
    const row = (id: string) => ({
      message_id: id,
      conversation_id: "g-1",
      sender_id: "bob",
      encrypted_content: payload("bob", "ios-bob") + id,
      metadata: null,
      sent_at: "t",
      server_seq: 3,
      server_timestamp: 0,
      version_id: "0".repeat(32),
    });
    const rows = [row("m-1"), row("m-2"), row("m-3")];
    mockReceive.mockImplementation(async ({ payload: p }: { payload: string }) => {
      if (p.endsWith("m-1")) throw new Error("the chain could not be read");
      return { ok: false, reason: "awaiting-key" };
    });
    const crypto = new GroupMessageCryptoAdapter(
      async () =>
        ({
          selfUserId: "me",
          selfDeviceId: "ios-me",
          senderKeys: {},
          messages: {
            listAwaitingGroupKey: async () => rows,
            findVersionById: async (id: string) => rows.find(r => r.message_id === id) ?? null,
          },
          openState: {
            statesFor: async () => new Map(),
            record: async (v: { messageId: string; state: string; reason: string }) => {
              recorded.push([v.messageId, v.state, v.reason]);
            },
          },
          db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) },
        }) as never,
    );
    const reopen = (
      crypto as unknown as {
        reopenWaiting: (id: string, c: unknown, now: string) => Promise<number>;
      }
    ).reopenWaiting.bind(crypto);
    const config = await (crypto as unknown as { config: () => Promise<unknown> }).config();
    // MUTATION: the per-row catch removed — the pass rejects at m-1 and m-2, m-3 are never read.
    expect(await reopen("g-1", config, "2026-10-20T12:00:00.000Z")).toBe(0);
    expect(mockReceive).toHaveBeenCalledTimes(3);
    // This device's fault is not recorded as the message's refusal: nothing is written, and the row is listed again at the next pass.
    expect(recorded).toEqual([]);
    mockReceive.mockImplementation(async () => ({ ok: false, reason: "awaiting-key" }));
  });

  it("leaves a payload it cannot read to the reader, which names what is wrong", () => {
    expect(groupPayloadSender("not json")).toBeNull();
    expect(groupPayloadSender(payload("me", "ios-me"))).toEqual({
      userId: "me",
      deviceId: "ios-me",
    });
  });
});

describe("applying a message this device sent", () => {
  function harness(stored: { encrypted_content: string; edited_at: string | null } | null) {
    const upserts: string[] = [];
    const states: Array<[string, string]> = [];
    const tx = {
      get: async () => null,
      getAll: async () => [],
      execute: async () => ({ rowsAffected: 0 }),
      emit: () => {},
    } as unknown as Tx;
    const deps = {
      messageRepo: {
        findVersionById: async () =>
          stored ? { ...stored, server_seq: null, client_status: "SENT" } : null,
        upsertFromSync: async (row: { encrypted_content: string }) => {
          upserts.push(row.encrypted_content);
        },
        landOpenedContent: async () => {},
      },
      attachmentRepo: { upsertFromSync: async () => {} },
      deliveryAcks: { note: async () => {} },
      messageOpenStateRepo: {
        record: async ({ messageId: id, state }: { messageId: string; state: string }) => {
          states.push([id, state]);
        },
        clear: async () => {},
      },
      groupCrypto: {
        open: async () => ({ ok: false, reason: "sent-by-this-device", retryable: false }),
      },
      directCrypto: { sealForSelf: async (t: string) => `anc3:${t}` },
      selfUserId: () => "me",
    } as never;
    return { tx, deps, upserts, states };
  }
  const message = (content: string, editedAt: string | null) =>
    ({
      message_id: "m-1",
      conversation_id: "g-1",
      sender_id: "me",
      encrypted_content: content,
      content_type: "TEXT",
      encryption_version: 5,
      sent_at: "2026-10-20T12:00:00.000Z",
      edited_at: editedAt,
      // Every delivery names its version; one per edit time here.
      version_id: (editedAt ?? "0").replace(/\D/g, "").padEnd(32, "0").slice(0, 32),
    }) as Record<string, unknown>;
  const event = { seq: 9, server_timestamp: 0 } as never;

  it("keeps the readable copy it holds, writing nothing over it", async () => {
    // Held: this device's E3. Arriving: a version it cannot place by order.
    const h = harness({ encrypted_content: "anc3:own", edited_at: "2026-10-20T12:03:00.000Z" });
    await applyMessageNew(h.deps)(
      message(payload("me", "ios-me"), "2026-10-20T12:05:00.000Z"),
      h.tx,
      event,
    );
    // MUTATION: the copy overwritten by its own unopenable ciphertext.
    expect(h.upserts).toEqual([]);
    expect(h.states).toEqual([]);
  });

  it("with no copy here, says so — and is never left waiting for a key", async () => {
    const h = harness(null);
    const own = payload("me", "ios-me");
    await applyMessageNew(h.deps)(message(own, null), h.tx, event);
    expect(h.upserts).toEqual([own]);
    // MUTATION: recorded "awaiting-key" — a spinner forever.
    expect(h.states).toEqual([["m-1", "sent-here-not-kept"]]);
  });
});

describe("applying a message whose signer is not judged yet", () => {
  it("records it as waiting for its sender and says so without an error", async () => {
    const states: Array<[string, string]> = [];
    const tx = {
      get: async () => null,
      getAll: async () => [],
      execute: async () => ({ rowsAffected: 0 }),
      emit: () => {},
    } as unknown as Tx;
    const deps = {
      messageRepo: {
        findVersionById: async () => null,
        upsertFromSync: async () => {},
        landOpenedContent: async () => {},
      },
      attachmentRepo: { upsertFromSync: async () => {} },
      deliveryAcks: { note: async () => {} },
      messageOpenStateRepo: {
        record: async ({ messageId: id, state }: { messageId: string; state: string }) => {
          states.push([id, state]);
        },
        clear: async () => {},
      },
      groupCrypto: {
        open: async () => ({
          ok: false,
          reason: "unknown-signer",
          detail: "them/ios-new",
          retryable: false,
        }),
      },
      directCrypto: { sealForSelf: async (t: string) => `anc3:${t}` },
      selfUserId: () => "me",
    } as never;
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const info = jest.spyOn(logger, "info");
    try {
      await applyMessageNew(deps)(
        {
          message_id: "m-2",
          conversation_id: "g-1",
          sender_id: "them",
          encrypted_content: payload("them", "ios-new"),
          content_type: "TEXT",
          encryption_version: 5,
          sent_at: "2026-10-20T12:00:00.000Z",
          edited_at: null,
          version_id: "0".repeat(32),
        },
        tx,
        { seq: 9, server_timestamp: 0 } as never,
      );
      expect(states).toEqual([["m-2", "awaiting-sender"]]);
      // MUTATION: logged as a refusal — the red error screen for a message that opens later.
      expect(error).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        "applyMessage: v2 group message awaiting its sender",
        expect.objectContaining({ messageId: "m-2", reason: "unknown-signer" }),
      );
    } finally {
      error.mockRestore();
      info.mockRestore();
    }
  });
});

describe("the reconcile", () => {
  it("does not wait on a message this device sent and keeps no copy of", async () => {
    const db = makeTestDb();
    const messages = new MessageRepository(db as never);
    await db.execute(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES ('g-1', 'GROUP', 'me', 't', 't')`,
    );
    for (const id of ["m-own", "m-theirs"]) {
      await db.execute(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, encryption_version)
         VALUES (?, 'g-1', 'x', '{"type":"group"}', 't', 5)`,
        [id],
      );
    }
    await db.execute(
      `INSERT INTO message_open_state (message_id, state, detail, recorded_at)
       VALUES ('m-own', 'sent-here-not-kept', 'sent-by-this-device', 't')`,
    );
    const waiting = await messages.listAwaitingGroupKey("g-1", 5, "anc3:");
    // MUTATION: listed again — reopened on every reconcile, counted as waiting.
    expect(waiting.map(r => r.message_id)).toEqual(["m-theirs"]);
    db.close();
  });
});
