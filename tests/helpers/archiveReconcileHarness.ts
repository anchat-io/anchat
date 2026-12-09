/**
 * A public group's archive reconcile over a real message table: the reader is a stand-in
 * (`receiveArchiveMessage`, mocked by the spec, its steps installed here); the key store, the
 * signers and the server are in memory. The spec calls
 * `jest.mock("@/core/use-cases/archive/receiveArchiveMessage", ...)` itself.
 */
import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { ARCHIVE_ENCRYPTION_VERSION } from "@/data/crypto/v2/archiveEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import type { TestDb } from "./sqlite";

export const GROUP = "pub-1";
export const ME = "me";
const VERSION = "0".repeat(32);
const KEY = new Uint8Array(32).fill(1);
export const KEY_ID = toBase64(archiveKeyId(KEY));

const payloadOf = (id: string, sender: string) =>
  JSON.stringify({ type: "archive", v: 7, id, sender, key: KEY_ID });

/** Install the stand-in reader's steps: the key, the signer, the open. */
export function installReader(rowNumber: Map<string, number>): void {
  const mock = receiveArchiveMessage as jest.Mock;
  mock.mockReset();
  mock.mockImplementation(
    async (
      input: { payload: string; conversationId: string },
      deps: {
        keys: { find: (c: string, k: string) => Promise<unknown> };
        signerPublicKey: (u: string) => Promise<Uint8Array | null>;
      },
    ) => {
      const p = JSON.parse(input.payload) as { id: string; sender: string; key: string };
      if (!(await deps.keys.find(input.conversationId, p.key))) {
        return { ok: false, reason: "awaiting-key", keyId: new Uint8Array(32) };
      }
      if (!(await deps.signerPublicKey(p.sender))) {
        return {
          ok: false,
          reason: "unknown-signer",
          senderUserId: p.sender,
          senderDeviceId: `ios-${p.sender}`,
        };
      }
      return {
        ok: true,
        plaintext: encodeBoundBody(
          {
            suite: CURRENT_SUITE.id,
            senderUserId: p.sender,
            conversationId: GROUP,
            messageId: p.id,
            versionId: VERSION,
            purpose: "message",
            sentAtMs: rowNumber.get(p.id)! * 1000,
            addressed: [],
            rosterVersions: [],
          },
          { text: `words of ${p.id}` },
          requireKnownSuite,
        ),
        senderUserId: p.sender,
        senderDeviceId: `ios-${p.sender}`,
        suite: CURRENT_SUITE.id,
      };
    },
  );
}

/** Rows waiting for the key, one per author in turn. */
export function storeWaiting(
  db: TestDb,
  rowNumber: Map<string, number>,
  authors: string[],
): string[] {
  return authors.map((sender, i) => {
    const id = `m-${String(i + 1).padStart(3, "0")}`;
    rowNumber.set(id, i + 1);
    db.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
           encryption_version, sent_at, version_id, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        GROUP,
        sender,
        payloadOf(id, sender),
        ARCHIVE_ENCRYPTION_VERSION,
        new Date((i + 1) * 1000).toISOString(),
        VERSION,
        i + 1,
      );
    return id;
  });
}

export const openedOf = (db: TestDb, ids: string[]) =>
  ids.filter(id =>
    (
      db.raw.prepare(`SELECT encrypted_content FROM messages WHERE message_id = ?`).get(id) as {
        encrypted_content: string;
      }
    ).encrypted_content.startsWith("anc3:"),
  );

export function archiveReconcileHarness(db: TestDb, pinned: Set<string>) {
  const requested: string[] = [];
  const followUps: string[] = [];
  const keys = new Set<string>();
  const crypto = new GroupMessageCryptoAdapter(
    async () =>
      ({
        ownDeviceRegistration: async () => "registered",
        cryptoModelFor: async () => "archive",
        noteKeysPulledIn: async () => undefined,
        noteKeysPulled: async () => undefined,
        selfUserId: ME,
        selfDeviceId: "ios-me",
        db,
        sessions: {},
        prekeySecrets: { deleteOneTimePrekey: async () => undefined },
        sealKeyBytes: () => "sealed-key",
        openKeyBytes: () => KEY,
        emitter: { emitImmediate: () => undefined },
        senderTrust: {
          after: (userId: string) => void followUps.push(userId),
          request: (userId: string) => void requested.push(userId),
        },
        archiveKeys: {
          save: async (row: { key_id: string }) => void keys.add(row.key_id),
          missingKeyIds: async () => [],
          listForConversation: async () => [],
          // An own device's key package left nothing here: its own specs.
          eraClaimsFor: async () => [],
          openSettled: async () => false,
          find: async (_c: string, keyId: string) =>
            keys.has(keyId)
              ? { key_id: keyId, sealed_key: "sealed", group_state_hash: null }
              : null,
        },
        signerPublicKey: async (userId: string) => (pinned.has(userId) ? new Uint8Array(32) : null),
        messages: new MessageRepository(db as never),
        openState: new MessageOpenStateRepository(db as never),
        attachments: { upsertFromSync: async () => undefined },
        addressedDevices: { record: async () => undefined },
        direct: {
          sealForSelf: async (text: string) => `anc3:${text}`,
          sealAttachmentKey: async (hex: string) => `anc3:${hex}`,
        },
        queuedHandOvers: async () => [],
        wakeHandOvers: async () => 0,
        rpc: {
          invoke: async (op: string) => {
            if (op === "archivekey.fetch-shares") return { shares: [], next_cursor: null };
            if (op === "archivekey.wants") return { wants: [] };
            return {};
          },
        },
      }) as never,
  );
  jest
    .spyOn(GroupMessageCryptoAdapter.prototype as never, "chainFor")
    .mockResolvedValue({ kind: "verified", members: [], hashes: [] } as never);
  return { crypto, requested, followUps, keys, pinned };
}
