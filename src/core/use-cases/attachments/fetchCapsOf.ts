/**
 * The fetch caps a download uses, and what happens when there are none to use
 * (the caps are bound to the file).
 *
 * A recipient downloads a sealed file relayed, with one of its fetch caps and
 * no credential. The caps came inside the message's sealed body and sit on the
 * attachment's row (`message_attachments.fetch_caps`). They live as long as the
 * file is kept (`lifetime: "file"`): nothing expires. A device
 * that holds none (an own device added later, a body sealed without them) or
 * whose caps the gateway refused (revoked) is in the named state
 * FETCH_CAPS_WANTED. The download does not happen; caps are asked for, and the
 * row's change (`setFetchCaps`) brings the bubble back to download with them.
 *
 *   - A PUBLIC group's file is the server's to hand out: `attachment.fetch-caps`
 *     (members only), answered at once.
 *   - A DM's or a private group's file is its author's: the DM event
 *     `attachment.caps-want` to the author, answered by any author device with
 *     `attachment.caps` (`capsWant.ts`). The download waits for that answer.
 *   - A file THIS account wrote is minted here, at once, under the session: the account owns the stored object, and a want to itself
 *     would go only to its OTHER devices — none, on a phone that is the account's
 *     only device, so its own file could never be downloaded again.
 */

import type { LocalDb } from "@/infrastructure/db";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import {
  FetchCapsWantedError,
  decodeRowCaps,
  encodeRowCaps,
  readServerCaps,
  type FetchCaps,
} from "@/data/crypto/v2/fetchCaps";
import { logger } from "@/infrastructure/logger";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { queueCapsWant } from "./capsWant";
import { CRYPTO_MODEL_NOT_STORED, cryptoModelOf } from "@/infrastructure/crypto/cryptoModelOf";
import { mintCapsOf, type CapsIntoSendDeps } from "./capsIntoSend";

/** The server's op for a public group's caps (S-C, `attachment-fetch-caps`). */
export const ATTACHMENT_FETCH_CAPS_OP = "attachment.fetch-caps";

export interface FetchCapsDeps {
  /** `getFresh` / `runInTransaction`: the row is read as it was just written. */
  db: Pick<LocalDb, "getFresh" | "runInTransaction">;
  attachmentRepo: Pick<AttachmentRepository, "setFetchCaps">;
  rpc: { invoke<Req, Res>(op: string, payload: Req): Promise<Res> };
  /** Where a want to the author is queued (a DM, a private group). */
  outbox: Pick<OutboxRepository, "enqueue">;
  /** The account signed in, whose own files are minted here; null when none is. */
  selfUserId: string | null;
  /** The storage's mint, under the session (`POST /v1/storage/fetch-caps`). */
  mintCaps: CapsIntoSendDeps["mintCaps"];
  now: () => number;
}

/** The row's caps and the conversation its message is in. */
const CAPS_ROW_SQL = `SELECT a.fetch_caps, a.encrypted_file_url, a.thumbnail_url, m.sender_id,
            m.conversation_id
       FROM message_attachments a
       JOIN messages m ON m.message_id = a.message_id
      WHERE a.attachment_id = ?`;

interface CapsRow {
  fetch_caps: string | null;
  encrypted_file_url: string;
  thumbnail_url: string | null;
  sender_id: string;
  conversation_id: string;
}

/**
 * The tokens to download `attachmentId`'s file (or thumbnail) with, or
 * `FetchCapsWantedError` after fresh ones were asked for. Never a credential:
 * there is no other way to download an attachment.
 */
export async function fetchCapsFor(
  attachmentId: string,
  role: "file" | "thumbnail",
  deps: FetchCapsDeps,
): Promise<{ attachmentId: string; tokens: string[] }> {
  const row = await deps.db.getFresh<CapsRow>(CAPS_ROW_SQL, [attachmentId]);
  if (!row) throw new FetchCapsWantedError(attachmentId, "absent");
  const held = decodeRowCaps(row.fetch_caps);
  const tokens = held ? tokensOf(held, role) : undefined;
  if (tokens) return { attachmentId, tokens };
  const why = "absent";
  const fresh = await askForFreshCaps(attachmentId, row, why, deps);
  const freshTokens = fresh ? tokensOf(fresh, role) : undefined;
  if (freshTokens) return { attachmentId, tokens: freshTokens };
  throw new FetchCapsWantedError(attachmentId, why);
}

function tokensOf(caps: FetchCaps, role: "file" | "thumbnail"): string[] | undefined {
  return role === "file" ? caps.caps : caps.thumbCaps;
}

/**
 * A public group, or one of its rooms: the members' op on the account plane.
 * Judged by the conversation's crypto model as `cryptoModelOf` tells it, so a
 * room whose own conversation row has not landed takes its parent group's: it
 * asks the server, never an author who may not be reachable from here. A DM, a
 * private group (or its room) and a conversation this device does not hold go to
 * the author.
 */
async function isPublicGroup(conversationId: string, deps: FetchCapsDeps): Promise<boolean> {
  const rowOf = (id: string) =>
    deps.db.getFresh<{ conversation_type: string | null; crypto_model: string | null }>(
      `SELECT conversation_type, crypto_model FROM conversations WHERE conversation_id = ?`,
      [id],
    );
  const own = await rowOf(conversationId);
  if (own?.conversation_type === "DIRECT") return false;
  const model = await cryptoModelOf(
    {
      findConversation: async id => (id === conversationId ? own : rowOf(id)),
      parentGroupOf: async id =>
        (
          await deps.db.getFresh<{ parent_group_id: string }>(
            `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
            [id],
          )
        )?.parent_group_id ?? null,
    },
    conversationId,
  );
  return model !== "sender-keys" && model !== CRYPTO_MODEL_NOT_STORED;
}

/**
 * Ask for fresh caps after the gateway refused the held ones, or when none is
 * live. A public group's come from the server, stored here and returned; the
 * rest is the author's to answer: a want is queued to it (once an hour per file)
 * and null returned — the answer lands on the row later.
 */
async function askForFreshCaps(
  attachmentId: string,
  row: Omit<CapsRow, "fetch_caps">,
  why: FetchCapsWantedError["why"],
  deps: FetchCapsDeps,
): Promise<FetchCaps | null> {
  const publicGroup = await isPublicGroup(row.conversation_id, deps);
  if (!publicGroup && deps.selfUserId !== null && row.sender_id === deps.selfUserId) {
    if (!row.encrypted_file_url) throw new FetchCapsWantedError(attachmentId, why);
    const minted = await mintCapsOf(
      [{ attachment_id: attachmentId, ...row }],
      deps.selfUserId,
      deps,
      () => {},
    );
    const own = minted.get(attachmentId) as FetchCaps;
    await deps.db.runInTransaction(tx =>
      deps.attachmentRepo.setFetchCaps(attachmentId, encodeRowCaps(own), tx),
    );
    logger.info("attachment.fetch_caps_refreshed", { plane: "own", why });
    return own;
  }
  if (!publicGroup) {
    await deps.db.runInTransaction(tx =>
      queueCapsWant(tx, deps.outbox, {
        attachmentId,
        authorUserId: row.sender_id,
        nowMs: deps.now(),
        refused: why === "refused",
      }),
    );
    logger.info("attachment.fetch_caps_asked", { plane: "author", why });
    return null;
  }
  const answer = await deps.rpc.invoke<
    { conversation_id: string; attachment_id: string },
    Record<string, unknown>
  >(ATTACHMENT_FETCH_CAPS_OP, {
    conversation_id: row.conversation_id,
    attachment_id: attachmentId,
  });
  const caps = readServerCaps(answer, row.thumbnail_url !== null && row.thumbnail_url !== "");
  await deps.db.runInTransaction(tx =>
    deps.attachmentRepo.setFetchCaps(attachmentId, encodeRowCaps(caps), tx),
  );
  logger.info("attachment.fetch_caps_refreshed", { plane: "server", why });
  return caps;
}

/**
 * After the gateway refused every cap a download tried: fresh ones are asked for,
 * by the row's plane (a public group's replace the row's at once).
 */
export async function capsRefused(attachmentId: string, deps: FetchCapsDeps): Promise<void> {
  const row = await deps.db.getFresh<CapsRow>(CAPS_ROW_SQL, [attachmentId]);
  if (row) await askForFreshCaps(attachmentId, row, "refused", deps);
}
