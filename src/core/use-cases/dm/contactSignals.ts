/**
 * Two signals a contact sends about itself on the delivery plane:
 *
 * - `privacy.exempt { conversation_id, ghost_trail, wallet_cloak, set_at }`: the
 *   exceptions this account lifted for one contact. The server holds no DM, so
 *   `conversation.privacy-exception-set` cannot carry a DM's exception any
 *   more: the decision is the account's own record (`contact.exempt`), the
 *   presence it shows is the door flags, and the contact's devices learn it from
 *   this deposit — kept as that contact's exception row, the same row a group
 *   member's exception is, read by the same screens. A DM's Voice Mask
 *   exception is the record and the local row alone (`setVoiceMaskExempt`):
 *   the contact is never told of it.
 * - `tier.changed {}`: this account's tier moved. The contact's devices hold the
 *   tier `door.profile` answered (the tier cache); the signal drops it so the next
 *   read asks the door again. The answer is the door's, never the signal's.
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type {
  ConversationPrivacyExceptionRepository,
  PrivacyExceptionFlag,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import {
  DM_CONTROL_OP,
  blockedByRecord,
  newEventId,
  readContact,
  type ContactBody,
  type DoorKeeper,
} from "@/infrastructure/delivery/doorKeeper";
import { contactStanding } from "./contactStanding";

interface Outbox {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
}

function queueControl(
  tx: Tx,
  outbox: Outbox,
  peerUserId: string,
  type: "privacy.exempt" | "tier.changed",
  body: Record<string, unknown>,
): Promise<{ outbox_id: string }> {
  const eventId = newEventId();
  return outbox.enqueue(tx, {
    op: DM_CONTROL_OP,
    idempotency_key: eventId,
    payload: { type, peer_user_id: peerUserId, event_id: eventId, own_copy: false, body },
  });
}

// ── privacy.exempt ──────────────────────────────────────────────────────────

/** Tell the contact what this account lifted for it, as the record now says. */
export function queuePrivacyExempt(
  tx: Tx,
  outbox: Outbox,
  peerUserId: string,
  contact: ContactBody,
): Promise<{ outbox_id: string }> {
  return queueControl(tx, outbox, peerUserId, "privacy.exempt", {
    conversation_id: contact.conversation_id,
    ghost_trail: contact.exempt.ghost_trail,
    wallet_cloak: contact.exempt.wallet_cloak,
    set_at: contact.exempt.set_at,
  });
}

export interface GhostTrailExemptDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  records: Pick<AccountRecords, "put">;
  outbox: Outbox;
  doors: Pick<DoorKeeper, "listContacts">;
  selfUserId: string;
  privacyExceptions: Pick<ConversationPrivacyExceptionRepository, "writeOwnExempt">;
  now?: () => number;
}

/**
 * Grant or take back the Ghost Trail exception of the DM `conversationId`: the record's `exempt.ghost_trail` (LWW on `set_at`), the local
 * exception row the settings screens read, and the `privacy.exempt` the
 * contact's devices are owed — one transaction. The doors' presence flags are
 * not touched: online status and last seen follow Ghost Trail alone, for every
 * contact (`DoorKeeper.showsPresenceTo`).
 */
export async function setGhostTrailExempt(
  input: { conversationId: string; value: boolean },
  deps: GhostTrailExemptDeps,
): Promise<void> {
  const at = deps.now?.() ?? Date.now();
  await deps.db.runInTransaction(async tx => {
    const held = (
      await deps.doors.listContacts(["active", "requested_in", "requested_out"], tx)
    ).find(h => h.contact.conversation_id === input.conversationId);
    if (!held)
      throw new Error(`ghost-trail-exempt: ${input.conversationId} is no relation held here`);
    const { peerUserId, contact } = held;
    const next: ContactBody = {
      ...contact,
      exempt: { ...contact.exempt, ghost_trail: input.value, set_at: at },
    };
    await deps.records.put("contact", peerUserId, next, tx);
    await deps.privacyExceptions.writeOwnExempt(
      input.conversationId,
      deps.selfUserId,
      next.exempt,
      tx,
    );
    await queuePrivacyExempt(tx, deps.outbox, peerUserId, next);
    logger.info("ghost_trail.exempt_set", { value: input.value });
  });
}

/**
 * Whether an exception is the account's own record (a DM's) rather than
 * the server's `conversation.privacy-exception-set` (a group's). One answer for
 * every flag, so no flag of a DM is left on the server path, which refuses it:
 * the server holds no DM. Wallet Cloak is granted to a DM only.
 */
export function exceptionIsAccountRecord(
  flag: PrivacyExceptionFlag,
  conversationType: string | null,
): boolean {
  return flag === "walletCloakExempt" || conversationType === "DIRECT";
}

/**
 * Grant or take back the Voice Mask exception of the DM `conversationId`: the
 * record's `exempt.voice_mask` (LWW on `set_at`, so this account's other
 * devices learn it with the record) and the local exception row the recorder
 * reads (`getVoiceMaskSnapshot`) — one transaction, and nothing else.
 *
 * No `privacy.exempt`, unlike the other two. The mask is applied while this
 * device RECORDS, so lifting it changes only what this account produces; the
 * contact has nothing to honour, and a deposit would tell it that an exception
 * exists, which is the one thing it must not learn. Nor does a
 * Ghost Trail or Wallet Cloak deposit carry it: `queuePrivacyExempt` names its
 * fields. The server holds no DM, so `conversation.privacy-exception-set` is
 * not the way either; a group's exception still is.
 */
export async function setVoiceMaskExempt(
  input: { conversationId: string; value: boolean },
  deps: GhostTrailExemptDeps,
): Promise<void> {
  const at = deps.now?.() ?? Date.now();
  await deps.db.runInTransaction(async tx => {
    const held = (
      await deps.doors.listContacts(["active", "requested_in", "requested_out"], tx)
    ).find(h => h.contact.conversation_id === input.conversationId);
    if (!held)
      throw new Error(`voice-mask-exempt: ${input.conversationId} is no relation held here`);
    const { peerUserId, contact } = held;
    const next: ContactBody = {
      ...contact,
      exempt: { ...contact.exempt, voice_mask: input.value, set_at: at },
    };
    // MUTATION: the record not put — this account's other devices keep masking
    // in a chat it lifted the mask for, and a recovery forgets the choice.
    await deps.records.put("contact", peerUserId, next, tx);
    await deps.privacyExceptions.writeOwnExempt(
      input.conversationId,
      deps.selfUserId,
      next.exempt,
      tx,
    );
    logger.info("voice_mask.exempt_set", { value: input.value });
  });
}

/** The fields of a `privacy.exempt`, or null when they are not its shape. */
function readExempt(fields: Record<string, unknown> | null): {
  conversationId: string;
  ghostTrail: boolean;
  walletCloak: boolean;
  setAt: number;
} | null {
  if (!fields) return null;
  const { conversation_id, ghost_trail, wallet_cloak, set_at } = fields;
  if (
    typeof conversation_id !== "string" ||
    conversation_id === "" ||
    typeof ghost_trail !== "boolean" ||
    typeof wallet_cloak !== "boolean" ||
    typeof set_at !== "number" ||
    !Number.isSafeInteger(set_at) ||
    set_at < 0
  ) {
    return null;
  }
  return {
    conversationId: conversation_id,
    ghostTrail: ghost_trail,
    walletCloak: wallet_cloak,
    setAt: set_at,
  };
}

export type PrivacyExemptOutcome = "stored" | "stale" | "not-a-contact" | "malformed";

/**
 * The `privacy.exempt` applier: the contact's exceptions for the DM it names,
 * kept as its exception row (newer `set_at` wins). Only from a contact this
 * account holds for THAT conversation, not blocked; the voice-mask flag is the
 * contact's own device's matter and is never written from here.
 */
export async function applyPrivacyExempt(
  e: OpenedControlFields,
  tx: Tx,
  deps: {
    selfUserId: string;
    privacyExceptions: Pick<ConversationPrivacyExceptionRepository, "findInTx" | "upsertFromSync">;
  },
  fields: Record<string, unknown> | null,
): Promise<PrivacyExemptOutcome> {
  const peer = e.sender.userId;
  if (peer === deps.selfUserId) return "not-a-contact";
  const exempt = readExempt(fields);
  if (!exempt) return "malformed";
  const contact = await readContact(tx, peer);
  // MUTATION: the conversation not matched to the sender's relation — a contact
  // writes its exception onto another conversation's row.
  if (
    !contact ||
    contact.state === "closed" ||
    contact.conversation_id !== exempt.conversationId ||
    (await blockedByRecord(tx, peer))
  ) {
    return "not-a-contact";
  }
  const stored = await deps.privacyExceptions.findInTx(exempt.conversationId, peer, tx);
  if (stored && Date.parse(stored.updated_at) >= exempt.setAt) return "stale";
  await deps.privacyExceptions.upsertFromSync(
    {
      conversation_id: exempt.conversationId,
      user_id: peer,
      ghost_trail_exempt: exempt.ghostTrail ? 1 : 0,
      voice_mask_exempt: stored?.voice_mask_exempt ?? 0,
      wallet_cloak_exempt: exempt.walletCloak ? 1 : 0,
      updated_at: new Date(exempt.setAt).toISOString(),
      server_seq: stored?.server_seq ?? null,
    },
    tx,
  );
  return "stored";
}

// ── tier.changed ────────────────────────────────────────────────────────────

/**
 * This account's tier moved: one `tier.changed` to every active contact, in one
 * transaction. Returns how many were queued.
 */
export async function announceTierChanged(deps: {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  outbox: Outbox;
  doors: Pick<DoorKeeper, "listContacts">;
}): Promise<number> {
  return deps.db.runInTransaction(async tx => {
    const contacts = await deps.doors.listContacts(["active"], tx);
    for (const { peerUserId } of contacts) {
      await queueControl(tx, deps.outbox, peerUserId, "tier.changed", {});
    }
    return contacts.length;
  });
}

/**
 * The `tier.changed` applier: drop what this device holds of the contact's
 * tier (`forgetTier`), so the next read asks its door; the readers are woken
 * after the commit. From an active contact only; from the party this account
 * asked, it waits for the accept (`contactStanding`).
 */
export async function applyTierChanged(
  e: OpenedControlFields,
  tx: Tx,
  deps: { selfUserId: string; forgetTier(userId: string): void },
): Promise<"forgotten" | "not-a-contact" | "awaiting-accept"> {
  const peer = e.sender.userId;
  const standing = await contactStanding(tx, deps.selfUserId, peer);
  if (standing.kind !== "active") return standing.kind;
  // MUTATION: the cache kept — the contact's badge shows the old tier until the
  // five-minute cache runs out, or for as long as a list stays mounted.
  deps.forgetTier(peer);
  tx.emit("users_changed", { userId: peer });
  return "forgotten";
}
