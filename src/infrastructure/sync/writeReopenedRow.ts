/**
 * What every path that opens a STORED message owes the row (the rule:
 * a writer of message rows owes what the live apply owes).
 *
 * Three paths open a row after it was stored: a group message whose sender key
 * arrived late, an archive message whose key arrived late, and a direct message
 * whose sender this device could not judge until a roster refresh. Each used to
 * write only the text. But the attachment keys travel INSIDE the body — the
 * server's descriptors deliberately carry none — so an image that arrived
 * before its key opened as text and stayed "missing key" forever, because
 * `message_attachments` never learned the key the body now revealed.
 *
 * One function, so the next thing the live apply learns to write is written
 * here once rather than remembered in three places.
 *
 * TWO HALVES, AND THE CRYPTO IS NOT IN THE WRITE. Sealing the
 * row's copy for this device and its file keys is `sealReopenedBody`; the
 * write takes what it sealed and does no crypto. A caller that opens rows
 * outside any transaction (the archive reopen) seals there too, so its write
 * turn holds the lane for the writes alone; a caller whose open must sit in
 * the transaction (it spends session or chain state: the direct and sender-key
 * reopens, a key's answer, a resend) seals between its open and the write.
 */

import type { Tx } from "@/infrastructure/db";
import { versionOf, type MessageRepository } from "@/data/repositories/MessageRepository";
import type { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import type { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import { applyEmbeddedAttachments } from "@/infrastructure/sync/applyHandlers/messages";

interface ReopenedRow {
  message_id: string;
  conversation_id: string;
  metadata: string | null;
  sent_at: string;
  server_seq: number | null;
  /** The version that was opened: written back only if the row still holds it. */
  version_id: string | null;
}

export interface ReopenedBody {
  text: string;
  /** The devices the sender meant this version for, bound in the body; direct only. */
  addressed?: readonly string[];
  linkPreview?: Record<string, unknown>;
  attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
}

/** What the write takes: the body with everything in it sealed for this device. */
export interface SealedReopenedBody {
  /** The row's new content: the body sealed for this device. */
  readonly content: string;
  readonly addressed?: readonly string[];
  /** The body's file keys as it carried them (name, caps), for the attachment rows. */
  readonly attachmentKeys?: ReopenedBody["attachmentKeys"];
  /** Each raw file key of the body, sealed for this device: raw hex → sealed. */
  readonly sealedKeys: ReadonlyMap<string, string>;
}

export interface SealReopenedBodyDeps {
  directCrypto: Pick<DirectMessageCrypto, "sealForSelf" | "sealAttachmentKey">;
}

/**
 * Seal an opened body for this device: the row's copy and every file key it
 * carries. No database: done wherever the caller's open is, and never inside a
 * write turn that does not need it.
 */
export async function sealReopenedBody(
  body: ReopenedBody,
  deps: SealReopenedBodyDeps,
): Promise<SealedReopenedBody> {
  const content = await deps.directCrypto.sealForSelf(
    body.text,
    body.linkPreview,
    body.attachmentKeys,
  );
  const sealedKeys = new Map<string, string>();
  // Every key the write may ask for (`applyEmbeddedAttachments`): each entry's
  // key, and its thumbnail key when it has one.
  for (const entry of Object.values(body.attachmentKeys ?? {})) {
    const raws = entry.thumbnailKey ? [entry.key, entry.thumbnailKey] : [entry.key];
    for (const raw of raws) {
      if (!sealedKeys.has(raw)) {
        sealedKeys.set(raw, await deps.directCrypto.sealAttachmentKey(raw));
      }
    }
  }
  return {
    content,
    ...(body.addressed ? { addressed: body.addressed } : {}),
    ...(body.attachmentKeys ? { attachmentKeys: body.attachmentKeys } : {}),
    sealedKeys,
  };
}

export interface WriteReopenedRowDeps {
  messages: Pick<MessageRepository, "replaceContent">;
  /** Who the version was meant for, from the opened body. */
  addressedDevices: Pick<MessageAddressedDeviceRepository, "record">;
  /** The verdict that kept it shut is history once it opens (migration 0060). */
  openState: Pick<MessageOpenStateRepository, "clear">;
  attachments: AttachmentRepository;
}

/**
 * Write a sealed body onto its row, inside the caller's transaction. False when
 * the row no longer holds the version opened: nothing is written.
 */
export async function writeReopenedRow(
  tx: Tx,
  row: ReopenedRow,
  sealed: SealedReopenedBody,
  deps: WriteReopenedRowDeps,
): Promise<boolean> {
  const versionId = versionOf(row);
  if (versionId === null) return false;
  // An edit that landed between the read and here keeps its own state: its
  // open state is not cleared, its attachments not touched.
  if (!(await deps.messages.replaceContent(row.message_id, versionId, sealed.content, tx))) {
    return false;
  }
  await deps.openState.clear(row.message_id, tx);
  if (sealed.addressed && sealed.addressed.length > 0) {
    await deps.addressedDevices.record(
      row.message_id,
      versionId,
      sealed.addressed.map(deviceId => ({ deviceId, sessionId: null })),
      tx,
    );
  }
  const keys = sealed.attachmentKeys;
  await applyEmbeddedAttachments(
    deps.attachments,
    row.message_id,
    row.metadata,
    row.sent_at,
    row.server_seq ?? 0,
    tx,
    keys
      ? {
          values: keys,
          seal: async raw => {
            const done = sealed.sealedKeys.get(raw);
            // `sealReopenedBody` seals every key the body carries: a key it did
            // not is a body changed between the seal and the write.
            if (done === undefined) {
              throw new Error("writeReopenedRow: a file key of the body was not sealed");
            }
            return done;
          },
        }
      : undefined,
  );
  tx.emit(`messages_changed:${row.conversation_id}`, { messageId: row.message_id });
  // The chat list draws the newest row's preview: it patches this one conversation, so a
  // chat whose history opened shows its text without waiting for the next full read.
  // MUTATION: not emitted — the list keeps the locked preview while the chat itself is open.
  tx.emit("messages_changed_global", { conversationId: row.conversation_id });
  return true;
}
