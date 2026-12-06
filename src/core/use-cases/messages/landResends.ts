/**
 * Take what senders' devices sent again to this device, and what they said
 * they will not.
 *
 * An answer lands only on a row this device asked for and still holds shut,
 * in a conversation not erased here, from the row's own sender. These are
 * checked FIRST, before anything is opened: an open spends session state.
 * Anything else is acknowledged away — it is not this device's to keep.
 *
 *   - direct: the bound body must be exactly the row's message, version and
 *     time, with a resend's purpose; it lands as a reopen does
 *     (`writeReopenedRow`). A newer version of a row this device holds opened
 *     (never sealed to it) moves the row to that version first.
 *   - group: a message key, which opens the signed ciphertext the row already
 *     holds, checked by the group reader (`landKeyAnswer`).
 *
 * The session the envelope stepped, the row, the retry's state and the
 * delivery's "opened" commit together. A decline closes the retry with the
 * sender's word. Whatever closed something frees what a full backlog held.
 *
 * An answer this device cannot judge YET — the group's chain not verified
 * now, a sender still being judged, a landing that threw — is kept: not
 * acknowledged, read again on the next fetch. Acknowledged, it would be gone
 * for good (the server closed the request when it was answered). Each answer
 * is judged on its own: one that throws holds back nothing behind it.
 */

import type { Tx } from "@/infrastructure/db";
import { isGroupV2Payload } from "@/data/crypto/v2/groupEnvelope";
import type { MessageRepository, UnopenedMessageRow } from "@/data/repositories/MessageRepository";
import type { MessageRetryRepository } from "@/data/repositories/MessageRetryRepository";
import { boundMismatch, resendExpectation, type BoundBody } from "@/data/crypto/v2/boundPlaintext";
import {
  sealReopenedBody,
  writeReopenedRow,
  type SealReopenedBodyDeps,
  type WriteReopenedRowDeps,
} from "@/infrastructure/sync/writeReopenedRow";

/**
 * What landing an answer needs: the rows and the retries it settles, the pairwise open that
 * is the pipeline's own transaction, and the writer a reopened row goes through. An answer
 * arrives as a `retry.resend` / `retry.decline` deposit; nothing is fetched.
 */
interface LandResendsDeps {
  messages: Pick<MessageRepository, "findForLanding" | "advanceToResentVersion"> &
    WriteReopenedRowDeps["messages"];
  retries: Pick<
    MessageRetryRepository,
    | "retryState"
    | "isShut"
    | "pendingVersion"
    | "markAnswered"
    | "markDeclinedBySender"
    | "releaseBacklog"
  >;
  directCrypto: SealReopenedBodyDeps["directCrypto"];
  writeDeps: Omit<WriteReopenedRowDeps, "messages">;
  isConversationClosed: (tx: Tx, conversationId: string) => Promise<boolean>;
}

/** Which answer is landing: the message, the version it carries, and who sent it. */
interface ResendTarget {
  message_id: string;
  version_id: string;
  conversation_id: string;
  sender_user_id: string;
}

interface Landable {
  row: UnopenedMessageRow;
  /** The row is at that version and shut. */
  current: boolean;
  /** A newer version recorded for the row, which the answer carries. */
  pending: Awaited<ReturnType<MessageRetryRepository["pendingVersion"]>>;
}

/**
 * Whether an answer may land at all — asked, the row there, from its own
 * sender, its conversation not erased, still shut at that version (or a newer
 * version recorded for it). Everything that is checked BEFORE anything is
 * opened, whichever plane the answer came on.
 */
async function landableRow(
  tx: Tx,
  r: ResendTarget,
  deps: Pick<LandResendsDeps, "retries" | "messages" | "isConversationClosed">,
): Promise<Landable | { why: string }> {
  if ((await deps.retries.retryState(r.message_id, r.version_id, tx)) === null) {
    return { why: "not-asked" };
  }
  const row = await deps.messages.findForLanding(r.message_id, tx);
  if (!row || row.deleted_at) return { why: "gone" };
  if (row.conversation_id !== r.conversation_id || row.sender_id !== r.sender_user_id) {
    return { why: "not-its-sender" };
  }
  if (await deps.isConversationClosed(tx, row.conversation_id)) return { why: "erased" };
  const current =
    row.version_id === r.version_id && (await deps.retries.isShut(r.message_id, r.version_id, tx));
  const pending = current ? null : await deps.retries.pendingVersion(r.message_id, tx);
  if (!current && pending?.version_id !== r.version_id) return { why: "not-shut" };
  return { row, current, pending };
}

/** A direct body, opened and checked against the row it lands on. */
interface OpenedBody {
  text: string;
  linkPreview?: Record<string, unknown>;
  attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
  /** The devices the sender meant this version for, authenticated with the body. */
  addressed: readonly string[];
}

/**
 * Write an opened direct body onto its row as a reopen does, moving the row to
 * the newer version first when the answer carries it, and close the retry.
 */
async function landDirectBody(
  tx: Tx,
  held: Landable,
  versionId: string,
  opened: OpenedBody,
  input: { nowIso: string },
  deps: Pick<LandResendsDeps, "messages" | "retries" | "directCrypto" | "writeDeps">,
): Promise<{ landed: true } | { why: string }> {
  const { row, pending } = held;
  if (pending) {
    const moved = await deps.messages.advanceToResentVersion(
      {
        messageId: row.message_id,
        fromVersionId: row.version_id ?? "",
        toVersionId: versionId,
        editedAt: pending.edited_at,
        seq: pending.seq,
      },
      tx,
    );
    if (!moved) return { why: "row-moved" };
  }
  // Sealed in the pipeline's transaction: the body was opened in it.
  const sealed = await sealReopenedBody(
    {
      text: opened.text,
      linkPreview: opened.linkPreview,
      attachmentKeys: opened.attachmentKeys,
      addressed: opened.addressed,
    },
    { directCrypto: deps.directCrypto },
  );
  const written = await writeReopenedRow(tx, { ...row, version_id: versionId }, sealed, {
    ...deps.writeDeps,
    messages: deps.messages,
  });
  if (!written) {
    // The row moved forward above, then refused its text: never commit a
    // version over the old content.
    if (pending) throw new Error("the resent version moved the row and was not written");
    return { why: "row-moved" };
  }
  await deps.retries.markAnswered(row.message_id, versionId, input.nowIso, tx);
  return { landed: true };
}

// ── The delivery plane ──

/**
 * What a contact's `retry.resend` deposit lands with: the same rules as an
 * answer fetched from the server, minus the envelope step — the pipeline
 * opened the deposit on its session, proved its sender by the certificate, and
 * commits the session in the transaction it hands here.
 */
export type LandResendDepositDeps = Pick<
  LandResendsDeps,
  "retries" | "messages" | "isConversationClosed" | "directCrypto" | "writeDeps"
> & { selfDeviceId: string };

export type LandResendDepositOutcome =
  | { kind: "landed" }
  /** Not landed, and never will be from this deposit: logged by name, the deposit settled. */
  | { kind: "dropped"; why: string };

/**
 * Land one resent body a contact's device deposited, inside the pipeline's
 * transaction. `bound` is the body C2's decode read (`DmEventRead`,
 * `retry.resend`); `sender` the certificate's. A group message is never
 * answered on this plane (its class stays the server's), so a resend
 * onto a group row is refused by name.
 */
export async function landResendDeposit(
  tx: Tx,
  e: { bound: BoundBody; sender: { userId: string; deviceId: string } },
  input: { nowIso: string },
  deps: LandResendDepositDeps,
): Promise<LandResendDepositOutcome> {
  const f = e.bound.fields;
  const target: ResendTarget = {
    message_id: f.messageId,
    version_id: f.versionId,
    conversation_id: f.conversationId,
    // The certificate's sender, never the body's claim: the body must name it.
    sender_user_id: e.sender.userId,
  };
  const held = await landableRow(tx, target, deps);
  if ("why" in held) return { kind: "dropped", why: held.why };
  if (isGroupV2Payload(held.row.encrypted_content)) return { kind: "dropped", why: "group-row" };
  // The checks `open` makes of a fetched answer, made of the body as decoded:
  // the same message, version and time as the row, a resend's purpose, its
  // sender the certificate's, and addressed to this device.
  const mismatch = boundMismatch(
    f,
    resendExpectation({
      suite: f.suite,
      senderUserId: e.sender.userId,
      conversationId: held.row.conversation_id,
      messageId: held.row.message_id,
      versionId: target.version_id,
      sentAt: held.row.sent_at,
      editedAt: held.pending ? held.pending.edited_at : held.row.edited_at,
    }),
  );
  // MUTATION: no check — a body for another message, or a message replayed as
  // its resend, lands on this row.
  if (mismatch) return { kind: "dropped", why: `bound:${mismatch}` };
  if (!f.addressed.includes(deps.selfDeviceId)) return { kind: "dropped", why: "bound:addressed" };
  const landed = await landDirectBody(
    tx,
    held,
    target.version_id,
    {
      text: e.bound.body.text,
      linkPreview: e.bound.body.linkPreview,
      attachmentKeys: e.bound.body.attachmentKeys,
      addressed: f.addressed,
    },
    input,
    deps,
  );
  return "why" in landed ? { kind: "dropped", why: landed.why } : { kind: "landed" };
}

/**
 * A contact's device said it will not send these again (`retry.decline`): each
 * retry this device holds for that sender closes with the sender's word.
 */
export async function landDeclineDeposit(
  tx: Tx,
  body: {
    conversation_id: string;
    reason: string;
    items: Array<{ message_id: string; version_id: string }>;
  },
  sender: { userId: string },
  input: { nowIso: string },
  deps: Pick<LandResendsDeps, "retries" | "messages">,
): Promise<number> {
  let closed = 0;
  for (const item of body.items) {
    const row = await deps.messages.findForLanding(item.message_id, tx);
    // Only the row's own sender, in its own conversation, declines it.
    // MUTATION: no sender check — any contact closes another's retries.
    if (!row || row.sender_id !== sender.userId || row.conversation_id !== body.conversation_id) {
      continue;
    }
    await deps.retries.markDeclinedBySender(
      item.message_id,
      item.version_id,
      body.reason,
      input.nowIso,
      tx,
    );
    closed++;
  }
  return closed;
}
