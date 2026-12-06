/**
 * A group message's signed sender is the sender its row is filed under.
 *
 * The row's sender_id — the name and picture the bubble is drawn under — is
 * the server's word. Nothing compared it with the sender who signed the
 * message, so a server could show a real message member X wrote under member
 * Y's name, verified. Every path that opens a group message is held to it.
 */
jest.mock("@/core/use-cases/groups/receiveGroupMessage", () => ({
  receiveGroupMessage: jest.fn(),
}));
jest.mock("@/core/use-cases/archive/receiveArchiveMessage", () => ({
  receiveArchiveMessage: jest.fn(),
}));

import { requireSessionSuite } from "@/data/crypto/v2/cipherSuite";
import { receiveGroupMessage } from "@/core/use-cases/groups/receiveGroupMessage";
import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import type { Tx } from "@/infrastructure/db";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const mockReceive = receiveGroupMessage as jest.Mock;
const mockArchive = receiveArchiveMessage as jest.Mock;

const VERSION = "0".repeat(32);
/** X's body, bound to the message the payload is filed as. */
const bodyFor = (payload: string) =>
  encodeBoundBody(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: "x",
      conversationId: "g-1",
      messageId: (JSON.parse(payload) as { id: string }).id,
      versionId: VERSION,
      purpose: "message",
      sentAtMs: 0,
      addressed: [],
      rosterVersions: [],
    },
    { text: "hello" },
    requireSessionSuite,
  );
const GROUP = JSON.stringify({ type: "group", v: 6, id: "m-1" });
const ARCHIVE = JSON.stringify({ type: "archive", v: 7, id: "m-1" });

/** The transaction a write-back runs in; nothing here reads a row back. */
const TX = {
  get: async () => null,
  getAll: async () => [],
  execute: async () => ({ rowsAffected: 0 }),
  emit: () => {},
};

let committed = 0;
beforeEach(() => {
  committed = 0;
  mockReceive.mockReset();
  mockArchive.mockReset();
  // X signed it.
  mockReceive.mockImplementation(async ({ payload }: { payload: string }) => ({
    ok: true,
    plaintext: bodyFor(payload),
    senderUserId: "x",
    senderDeviceId: "ios-x",
    suite: CURRENT_SUITE.id,
    commit: async () => {
      committed += 1;
    },
  }));
  // The reader compares its signer with the row it is filed under, as the real one
  // does before any lookup.
  mockArchive.mockImplementation(
    async ({ payload, rowSenderUserId }: { payload: string; rowSenderUserId: string }) =>
      rowSenderUserId !== "x"
        ? { ok: false, reason: "sender-mismatch", signedUserId: "x" }
        : {
            ok: true,
            plaintext: bodyFor(payload),
            senderUserId: "x",
            senderDeviceId: "ios-x",
            suite: CURRENT_SUITE.id,
          },
  );
});

/** What a reopened row is written back through (`writeReopenedRow`). */
function writeBack(written: string[]) {
  return {
    deliveryAcks: { note: async () => {} },
    direct: { sealForSelf: async (text: string) => `anc3:${text}` },
    attachments: { upsertFromSync: async () => {} },
    replaceContent: async (id: string) => {
      written.push(id);
      return true;
    },
  };
}

function reader(extra: Record<string, unknown> = {}) {
  return new GroupMessageCryptoAdapter(
    async () => ({ selfUserId: "me", selfDeviceId: "ios-me", senderKeys: {}, ...extra }) as never,
  );
}
const open = (crypto: GroupMessageCryptoAdapter, payload: string, filedUnder: string) =>
  crypto.open({
    payload,
    conversationId: "g-1",
    senderUserId: filedUnder,
    messageId: "m-1",
    versionId: "0".repeat(32),
    sentAt: "1970-01-01T00:00:00.000Z",
    editedAt: null,
    nowIso: "2026-10-21T10:00:00.000Z",
    nowMs: 0,
    tx: {} as Tx,
  });

describe("the live apply", () => {
  it("opens a sender-key message filed under the member who signed it", async () => {
    const opened = await open(reader(), GROUP, "x");
    expect(opened.ok).toBe(true);
  });

  it("refuses one filed under another member, without stepping the chain", async () => {
    const opened = await open(reader(), GROUP, "y");
    // MUTATION: no comparison — X's words shown, verified, under Y's name.
    expect(opened).toMatchObject({ ok: false, reason: "sender-mismatch", retryable: false });
    expect(committed).toBe(0);
  });

  it("refuses a body bound to another message, and hands back no commit", async () => {
    // The server files message m-2's ciphertext as m-1.
    const moved = JSON.stringify({ type: "group", v: 6, id: "m-2" });
    // MUTATION: the binding not checked — m-2's words shown as m-1, and the
    // chain stepped for it, so m-2 can never open where it belongs.
    expect(await open(reader(), moved, "x")).toMatchObject({
      ok: false,
      reason: "bound-field-mismatch",
      detail: "message_id does not match",
    });
    const movedArchive = JSON.stringify({ type: "archive", v: 7, id: "m-2" });
    expect(await open(reader(), movedArchive, "x")).toMatchObject({
      ok: false,
      reason: "bound-field-mismatch",
    });
  });

  it("refuses a body of another version of the same message", async () => {
    const opened = await reader().open({
      payload: GROUP,
      conversationId: "g-1",
      senderUserId: "x",
      messageId: "m-1",
      versionId: "1".repeat(32),
      sentAt: "1970-01-01T00:00:00.000Z",
      editedAt: null,
      nowIso: "2026-10-21T10:00:00.000Z",
      nowMs: 0,
      tx: {} as Tx,
    });
    // MUTATION: the version not compared — an edit's row shows the old words.
    expect(opened).toMatchObject({ ok: false, reason: "bound-field-mismatch" });
  });

  it("holds an archive message to the same", async () => {
    expect((await open(reader(), ARCHIVE, "x")).ok).toBe(true);
    // It went down the archive path, not the sender-key one.
    expect(mockArchive).toHaveBeenCalledTimes(1);
    expect(mockReceive).not.toHaveBeenCalled();
    // MUTATION: the archive path unchecked — a public group's history relabelled.
    expect(await open(reader(), ARCHIVE, "y")).toMatchObject({
      ok: false,
      reason: "sender-mismatch",
      detail: "sender-mismatch: signed by x, filed under y",
    });
    // The row's sender is what the reader is asked to hold the signer to.
    expect(mockArchive.mock.calls[1][0]).toMatchObject({ rowSenderUserId: "y" });
  });
});

describe("the reconcile", () => {
  it("leaves a row another delivery settled meanwhile — no chain step, no verdict", async () => {
    const recorded: Array<[string, string]> = [];
    const written: string[] = [];
    const back = writeBack(written);
    const listed = {
      message_id: "m-ok",
      conversation_id: "g-1",
      sender_id: "x",
      encrypted_content: JSON.stringify({ type: "group", v: 6, id: "m-ok" }),
      metadata: null,
      sent_at: "1970-01-01T00:00:00.000Z",
      edited_at: null,
      server_seq: 3,
      server_timestamp: 0,
      version_id: VERSION,
    };
    const crypto = reader({
      direct: back.direct,
      attachments: back.attachments,
      deliveryAcks: back.deliveryAcks,
      messages: {
        listAwaitingGroupKey: async () => [listed],
        replaceContent: back.replaceContent,
        // Opened by a live delivery between the list and the reopen's transaction.
        findVersionById: async () => ({ encrypted_content: "anc3:opened by the live apply" }),
      },
      openState: {
        statesFor: async () => new Map(),
        clear: async () => {},
        record: async ({ messageId: id, state }: { messageId: string; state: string }) => {
          recorded.push([id, state]);
        },
      },
      db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(TX) },
    });
    const internals = crypto as unknown as {
      config: () => Promise<unknown>;
      reopenWaiting: (id: string, c: unknown, now: string) => Promise<number>;
    };
    const opened = await internals.reopenWaiting.call(
      crypto,
      "g-1",
      await internals.config.call(crypto),
      "2026-10-21T10:00:00.000Z",
    );
    // MUTATION: no re-read — the listed bytes opened again read as a replay, and
    // "unopenable" is written over a row that is open.
    expect(opened).toBe(0);
    expect(written).toEqual([]);
    expect(recorded).toEqual([]);
    expect(committed).toBe(0);
  });

  it("opens a row filed under its signer, and refuses the one that is not", async () => {
    const recorded: Array<[string, string]> = [];
    const written: string[] = [];
    const back = writeBack(written);
    const row = (id: string, sender: string) => ({
      message_id: id,
      conversation_id: "g-1",
      sender_id: sender,
      encrypted_content: JSON.stringify({ type: "group", v: 6, id }),
      metadata: null,
      sent_at: "1970-01-01T00:00:00.000Z",
      edited_at: null,
      server_seq: 3,
      server_timestamp: 0,
      version_id: VERSION,
    });
    const crypto = reader({
      direct: back.direct,
      attachments: back.attachments,
      deliveryAcks: back.deliveryAcks,
      messages: {
        listAwaitingGroupKey: async () => [row("m-1", "y"), row("m-ok", "x")],
        replaceContent: back.replaceContent,
        // The reopen re-reads the row it listed, in its own transaction.
        findVersionById: async (id: string) => ({
          encrypted_content: JSON.stringify({ type: "group", v: 6, id }),
        }),
      },
      openState: {
        statesFor: async () => new Map(),
        clear: async () => {},
        record: async ({ messageId: id, state }: { messageId: string; state: string }) => {
          recorded.push([id, state]);
        },
      },
      db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(TX) },
    });
    const internals = crypto as unknown as {
      config: () => Promise<unknown>;
      reopenWaiting: (id: string, c: unknown, now: string) => Promise<number>;
    };
    const opened = await internals.reopenWaiting.call(
      crypto,
      "g-1",
      await internals.config.call(crypto),
      "2026-10-21T10:00:00.000Z",
    );
    // MUTATION: the reconcile unchecked — the relabelled message opens there.
    expect(recorded).toEqual([["m-1", "refused"]]);
    // MUTATION: every row refused — the late-keyed messages of a whole group
    // left shut, and no other assertion here would notice.
    expect(opened).toBe(1);
    expect(committed).toBe(1);
    expect(written).toEqual(["m-ok"]);
  });

  it("holds the archive reconcile to the same", async () => {
    const recorded: Array<[string, string]> = [];
    const rows: string[] = [];
    const back = writeBack(rows);
    let written = 0;
    const row = (id: string, sender: string) => ({
      message_id: id,
      conversation_id: "g-1",
      sender_id: sender,
      encrypted_content: JSON.stringify({ type: "archive", v: 7, id }),
      metadata: null,
      sent_at: "1970-01-01T00:00:00.000Z",
      edited_at: null,
      server_seq: 3,
      server_timestamp: 0,
      version_id: VERSION,
    });
    const crypto = reader({
      direct: back.direct,
      attachments: back.attachments,
      deliveryAcks: back.deliveryAcks,
      messages: {
        listAwaitingGroupKey: async () => [row("m-a", "y"), row("m-ok", "x")],
        replaceContent: back.replaceContent,
        // The reopen re-reads the row it listed, in its own transaction.
        findVersionById: async (id: string) => ({
          encrypted_content: JSON.stringify({ type: "group", v: 6, id }),
        }),
      },
      archiveKeys: { find: async () => null },
      signerPublicKey: async () => null,
      openState: {
        statesFor: async () => new Map(),
        clear: async () => {},
        record: async ({ messageId: id, state }: { messageId: string; state: string }) => {
          recorded.push([id, state]);
        },
      },
      db: {
        runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
          written += 1;
          return fn(TX);
        },
      },
    });
    const internals = crypto as unknown as {
      config: () => Promise<unknown>;
      reopenWaitingArchive: (id: string, c: unknown, now: string) => Promise<number>;
    };
    const opened = await internals.reopenWaitingArchive.call(
      crypto,
      "g-1",
      await internals.config.call(crypto),
      "2026-10-21T10:00:00.000Z",
    );
    // MUTATION: the archive reconcile unchecked — the relabelled row written.
    expect(recorded).toEqual([["m-a", "refused"]]);
    // The verdict for one, the row for the other — never the relabelled row.
    expect(rows).toEqual(["m-ok"]);
    expect(opened).toBe(1);
    // Both in ONE turn of the write lane.
    expect(written).toBe(1);
  });
});
