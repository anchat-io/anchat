/**
 * FETCH CAPS OF A DM'S OR A PRIVATE GROUP'S FILE, ASKED OF ITS AUTHOR
 * (the caps are bound to the file).
 *
 * A file's caps ride in the message's sealed body and live as long as the file is
 * kept (`lifetime: "file"`): nothing renews them. A device that
 * holds none — a body sealed without them, a device added to the account after
 * the message, caps the gateway refused (revoked) — asks: FETCH_CAPS_WANTED.
 * Only an account that owns the stored file can mint caps for it, and nothing
 * on the server knows a DM's or a private group's file belongs to anyone. So the
 * device asks the message's AUTHOR, on the pair's door (a contact, a co-member,
 * or this account's own other devices when the author is this account):
 *
 *   `attachment.caps-want {attachment_id}`  →  the author's device, which checks
 *     that it wrote the message and that the asker is in its conversation, then —
 *     AFTER the deposit's transaction has committed (`CAPS_WANTED`, minting is a
 *     network call) — mints and queues
 *   `attachment.caps {attachment_id, caps, thumb_caps?}`  →  the
 *     asker, which keeps them on the row (`setFetchCaps`) if the sender is the
 *     message's author; the row's change brings the bubble back to download.
 *
 * Both tell nothing (`DEPOSIT_TELL.NOTHING`). An answer lost (a kill between the
 * commit and the mint) is asked again: the asker re-asks at most once an hour per
 * file (`CAPS_WANT_KEY`), and the answering device answers one peer at most
 * `CAPS_ANSWER_BUDGET_PER_HOUR` times an hour (per device, in memory: a restart
 * forgives, which costs mints, never a file).
 *
 * A PRIVATE GROUP'S FILE IS ANSWERED TO THE GROUP ONLY WHEN THE AUTHOR HOLDS NO
 * CAPS: the author would
 * otherwise learn who opens which file, one by one, each with a mint. What
 * decides is the caps the author's own row holds (`message_attachments.fetch_caps`:
 * written at the upload's completion and by every mint here, so it survives a
 * restart):
 *   - it holds some: the asker (a member's device added since, a member admitted
 *     since) gets THOSE caps, alone, with no mint (`answered-again`) — they live
 *     as long as the file;
 *   - it holds none: minted ONCE, kept on the own row, and the answer queued, in
 *     one transaction, to every current member (and the asker, which may be this
 *     account's own other device): the members whose bubbles re-arm on it never
 *     ask (`answered-group`).
 * An asker that says the gateway refused its caps (`refused`) is believed unverified, so a
 * forced re-mint answered to the whole group is bounded per file: at most one
 * every `FORCED_GROUP_MINT_EVERY_MS`, remembered on the own row (`caps_forced_at_ms`). Within that
 * bound the asker ALONE is answered: with the caps the own row holds, which are the forced
 * mint's own (`answered-again`), or, when those are gone, a fresh mint sent to the asker only
 * (`answered`). Never a second fan-out.
 * Not a sender-key group event: the answer rides the co-member route as a DM's
 * does, one deposit per member, from one mint. A DM's want is minted afresh and
 * answered to the asker (its caps are the ones the asker found dead).
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import {
  decodeRowCaps,
  encodeRowCaps,
  readWireCaps,
  type FetchCaps,
} from "@/data/crypto/v2/fetchCaps";
import { logger } from "@/infrastructure/logger";
import { mintCapsOf, type CapsIntoSendDeps } from "./capsIntoSend";

/** The post-commit event an accepted want raises: `{ attachmentId, askerUserId, refused }`. */
export const CAPS_WANTED = "attachment_caps_wanted";
/** Answers one device gives one peer in an hour. */
export const CAPS_ANSWER_BUDGET_PER_HOUR = 30;
const HOUR_MS = 3_600_000;
/** A forced re-mint of one file is answered to the group at most this often. */
export const FORCED_GROUP_MINT_EVERY_MS = 6 * HOUR_MS;
/** The longest attachment id a want names (a UUID). */
const ATTACHMENT_ID = /^[A-Za-z0-9-]{1,64}$/;

type Outbox = { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };

/** One want per file per hour: a bubble that fails on every render asks once. */
const CAPS_WANT_KEY = (attachmentId: string, nowMs: number) =>
  `caps-want:${attachmentId}:${Math.floor(nowMs / HOUR_MS)}`;

function control(
  peerUserId: string,
  type: "attachment.caps-want" | "attachment.caps",
  idempotencyKey: string,
  body: Record<string, unknown>,
): OutboxOpInput {
  return {
    op: DM_CONTROL_OP,
    idempotency_key: idempotencyKey,
    payload: { type, peer_user_id: peerUserId, event_id: newEventId(), own_copy: false, body },
  };
}

/**
 * Ask the author of `attachmentId`'s message for fresh caps, in `tx` (no network).
 * An author that is this account is asked on its own other devices.
 */
export async function queueCapsWant(
  tx: Tx,
  outbox: Outbox,
  input: { attachmentId: string; authorUserId: string; nowMs: number; refused?: boolean },
): Promise<void> {
  await outbox.enqueue(
    tx,
    control(
      input.authorUserId,
      "attachment.caps-want",
      CAPS_WANT_KEY(input.attachmentId, input.nowMs),
      // `refused`: the gateway would not honour caps still within their minute (revoked with
      // the device that minted them): the author mints afresh, never hands the held ones again.
      { attachment_id: input.attachmentId, ...(input.refused ? { refused: true } : {}) },
    ),
  );
}

interface HeldFile {
  /** The caps this device holds for the file (the author's own, on its own row). */
  fetch_caps: string | null;
  sender_id: string;
  conversation_id: string;
  encrypted_file_url: string;
  thumbnail_url: string | null;
  /** The conversation's type: 'DIRECT' or 'GROUP' (a public group asks the server instead). */
  conversation_type: string;
  /** The author's last forced re-mint of the file answered to the group. */
  caps_forced_at_ms: number | null;
}

async function heldFile(tx: Tx, attachmentId: string): Promise<HeldFile | null> {
  return tx.get<HeldFile>(
    `SELECT a.fetch_caps, m.sender_id, m.conversation_id, a.encrypted_file_url, a.thumbnail_url,
            c.conversation_type, a.caps_forced_at_ms
       FROM message_attachments a
       JOIN messages m ON m.message_id = a.message_id
       JOIN conversations c ON c.conversation_id = m.conversation_id
      WHERE a.attachment_id = ? AND m.deleted_at IS NULL`,
    [attachmentId],
  );
}

/** The current accepted members of a conversation (the predicate `applyCapsWant` judges by). */
async function currentMembers(tx: Tx, conversationId: string): Promise<string[]> {
  const rows = await tx.getAll<{ user_id: string }>(
    `SELECT user_id FROM conversation_participants
      WHERE conversation_id = ? AND left_at IS NULL
        AND COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'`,
    [conversationId],
  );
  return rows.map(r => r.user_id);
}

function answerBody(attachmentId: string, caps: FetchCaps): Record<string, unknown> {
  return {
    attachment_id: attachmentId,
    caps: caps.caps,
    ...(caps.thumbCaps ? { thumb_caps: caps.thumbCaps } : {}),
  };
}

function attachmentIdOf(fields: Record<string, unknown> | null): string | null {
  const id = fields?.attachment_id;
  return typeof id === "string" && ATTACHMENT_ID.test(id) ? id : null;
}

/**
 * The `attachment.caps-want` applier, in the deposit's transaction: only for a
 * file of a message THIS account wrote and that is stored, asked by this account
 * or by a current member of the message's conversation. Raises `CAPS_WANTED`,
 * which fires after the commit; the mint happens there.
 */
export async function applyCapsWant(
  e: OpenedControlFields,
  tx: Tx,
  deps: { selfUserId: string },
): Promise<"wanted" | "not-ours" | "not-a-party" | "malformed"> {
  const attachmentId = attachmentIdOf(e.body);
  if (!attachmentId) return "malformed";
  const file = await heldFile(tx, attachmentId);
  if (!file || file.sender_id !== deps.selfUserId || !file.encrypted_file_url) return "not-ours";
  const asker = e.sender.userId;
  if (asker !== deps.selfUserId) {
    const member = await tx.get<{ c: number }>(
      `SELECT 1 AS c FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
          AND COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'`,
      [file.conversation_id, asker],
    );
    if (!member) return "not-a-party";
  }
  tx.emit(CAPS_WANTED, { attachmentId, askerUserId: asker, refused: e.body?.refused === true });
  return "wanted";
}

export interface CapsAnswerDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  outbox: Outbox;
  mintCaps: CapsIntoSendDeps["mintCaps"];
  /** Where a fresh mint is kept: the author's own row, read by the next want. */
  attachmentRepo: Pick<AttachmentRepository, "setFetchCaps" | "setCapsForcedAt">;
  selfUserId: string;
  now: () => number;
}

/**
 * The answerer of `CAPS_WANTED`, after the deposit committed: the per-peer budget,
 * the mint (network, outside any transaction), and the answer queued. One per
 * account's stack (its budget is its memory).
 */
export function capsAnswerer(deps: CapsAnswerDeps) {
  const answered = new Map<string, number[]>();
  const withinBudget = (peer: string, nowMs: number): boolean => {
    const recent = (answered.get(peer) ?? []).filter(t => nowMs - t < HOUR_MS);
    if (recent.length >= CAPS_ANSWER_BUDGET_PER_HOUR) {
      answered.set(peer, recent);
      return false;
    }
    answered.set(peer, [...recent, nowMs]);
    return true;
  };
  const queueAnswer = (
    to: readonly string[],
    attachmentId: string,
    caps: FetchCaps,
    keep: boolean,
    forcedAtMs: number | null = null,
  ) =>
    deps.db.runInTransaction(async tx => {
      // A fresh mint is kept on the own row in the answer's transaction: the next want reads it.
      if (keep) await deps.attachmentRepo.setFetchCaps(attachmentId, encodeRowCaps(caps), tx);
      // A forced group re-mint is remembered with it, the bound's clock.
      if (forcedAtMs !== null) {
        await deps.attachmentRepo.setCapsForcedAt(attachmentId, forcedAtMs, tx);
      }
      for (const peer of to) {
        await deps.outbox.enqueue(
          tx,
          control(peer, "attachment.caps", newEventId(), answerBody(attachmentId, caps)),
        );
      }
    });
  return async (input: {
    attachmentId: string;
    askerUserId: string;
    /** The asker's caps were refused by the gateway: the held ones are not handed again. */
    refused?: boolean;
  }): Promise<"answered" | "answered-group" | "answered-again" | "over-budget" | "gone"> => {
    const nowMs = deps.now();
    if (!withinBudget(input.askerUserId, nowMs)) return "over-budget";
    const file = await deps.db.runInTransaction(tx => heldFile(tx, input.attachmentId));
    if (!file) return "gone";
    const group = file.conversation_type !== "DIRECT";
    // A refusal the author forced a group re-mint for within the bound: the asker alone is
    // answered, from what the own row holds — those caps ARE that mint's.
    // MUTATION: no bound — every `refused: true` mints and fans out to the whole group.
    const forcedRecently =
      group &&
      input.refused === true &&
      file.caps_forced_at_ms !== null &&
      nowMs - file.caps_forced_at_ms < FORCED_GROUP_MINT_EVERY_MS;
    const held = group && (!input.refused || forcedRecently) ? heldCaps(file) : null;
    // MUTATION: the held caps not handed again — every asker of a group's file costs the
    // author a mint and a fan-out, though the caps it holds live as long as the file.
    if (held) {
      // MUTATION: answered to the group — every want of a 256-member group's file fans out to
      // every member; minted again — each costs the author a mint.
      await queueAnswer([input.askerUserId], input.attachmentId, held, false);
      return "answered-again";
    }
    const minted = await mintCapsOf(
      [{ attachment_id: input.attachmentId, ...file }],
      deps.selfUserId,
      deps,
      () => {},
    );
    const caps = minted.get(input.attachmentId) as FetchCaps;
    if (!group || forcedRecently) {
      // A DM's want, or a forced one past the bound: a fresh mint to the asker only.
      await queueAnswer([input.askerUserId], input.attachmentId, caps, true);
      return "answered";
    }
    // Every current member but this account, and the asker (this account's own other device
    // when it is this account): one mint, one answer each, in one transaction.
    const members = await deps.db.runInTransaction(tx => currentMembers(tx, file.conversation_id));
    const to = new Set(members.filter(m => m !== deps.selfUserId));
    to.add(input.askerUserId);
    await queueAnswer(
      [...to],
      input.attachmentId,
      caps,
      true,
      input.refused === true ? nowMs : null,
    );
    return "answered-group";
  };
}

/**
 * The caps the author's own row holds, or null: none, or a text that is not caps (said — the
 * want is then answered with a fresh mint, as for none).
 */
function heldCaps(file: HeldFile): FetchCaps | null {
  try {
    return decodeRowCaps(file.fetch_caps);
  } catch (err) {
    logger.warn("attachment.own_caps_unreadable", {
      detail: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * The `attachment.caps` applier: fresh caps kept on the row, only when their
 * sender is the author of the message the file belongs to.
 */
export async function applyCaps(
  e: OpenedControlFields,
  tx: Tx,
  deps: { attachmentRepo: Pick<AttachmentRepository, "setFetchCaps"> },
): Promise<"stored" | "not-the-author" | "malformed"> {
  const attachmentId = attachmentIdOf(e.body);
  if (!attachmentId || !e.body) return "malformed";
  let caps: FetchCaps | null;
  try {
    caps = readWireCaps(e.body);
  } catch {
    return "malformed";
  }
  if (!caps) return "malformed";
  const file = await heldFile(tx, attachmentId);
  if (!file || file.sender_id !== e.sender.userId) return "not-the-author";
  await deps.attachmentRepo.setFetchCaps(attachmentId, encodeRowCaps(caps), tx);
  return "stored";
}
