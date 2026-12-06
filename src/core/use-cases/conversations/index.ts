/**
 * Conversation use cases — mute/unmute, pin/unpin, backgrounds, folders, delete.
 *
 * MUTES, CHAT PINS, BACKGROUNDS AND FOLDERS ARE ACCOUNT RECORDS, for
 * every conversation, groups included. They are the account's own business: the server held
 * them as rows naming the account and the conversation, and now holds sealed records it
 * cannot open. Each act is ONE `records.put` in ONE local transaction: the record is cached,
 * its projection (the table the screens read) laid, and `account-record.put` queued — all
 * there or none. A delete is a put of a tombstone (`{deleted: true}`), never a missing row,
 * so another device that has not seen it cannot put the old value back over it: the record's
 * last writer wins on its clock (`mergeRecord`), not the order requests arrive in.
 *
 */

import type { LocalDb } from "@/infrastructure/db";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import {
  EXCEPTION_FLAG_COLUMN,
  type ConversationPrivacyExceptionRepository,
  type PrivacyExceptionFlag,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { FolderItemBody } from "@/data/crypto/v2/accountRecord";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { leaveOrDeleteGroup } from "@/core/use-cases/groups";
import { DomainError } from "@/core/use-cases/messages";
import { generateUUID } from "@/shared/uuid";

const nowIso = (now?: () => Date) => (now?.() ?? new Date()).toISOString();
const nowMs = (now?: () => Date) => (now?.() ?? new Date()).getTime();

const TOMBSTONE = { deleted: true } as const;

/** What a record-writing use case needs: the local db and the account records. */
export interface AccountRecordDeps {
  db: Pick<LocalDb, "runInTransaction">;
  records: AccountRecords;
  now?: () => Date;
}

// -----------------------------------------------------------------------------
// Mute / Unmute
// -----------------------------------------------------------------------------

export type MuteDuration = "1h" | "8h" | "1d" | "7d" | "FOREVER";

const DURATION_MS: Record<Exclude<MuteDuration, "FOREVER">, number> = {
  "1h": 60 * 60 * 1000,
  "8h": 8 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

/**
 * Mute a conversation, for a while or until unmuted. The push still wakes the device; the
 * device decides from this record whether to show it.
 */
export async function muteConversation(
  input: { conversationId: string; duration: MuteDuration },
  deps: AccountRecordDeps,
): Promise<void> {
  const mutedUntil =
    input.duration === "FOREVER"
      ? null
      : new Date(nowMs(deps.now) + DURATION_MS[input.duration]).toISOString();
  await deps.db.runInTransaction(tx =>
    deps.records.put("mute", input.conversationId, { muted_until: mutedUntil }, tx),
  );
}

export async function unmuteConversation(
  input: { conversationId: string },
  deps: AccountRecordDeps,
): Promise<void> {
  await deps.db.runInTransaction(tx =>
    deps.records.put("mute", input.conversationId, TOMBSTONE, tx),
  );
}

// -----------------------------------------------------------------------------
// Pin / Unpin (the chat list's pins, not a message pin)
// -----------------------------------------------------------------------------

/** Pin a chat to the top of the list; pins are listed in the order they were made. */
export async function pinConversation(
  input: { conversationId: string },
  deps: AccountRecordDeps,
): Promise<void> {
  await deps.db.runInTransaction(tx =>
    deps.records.put(
      "conv-pin",
      input.conversationId,
      { pinned: true, order: nowMs(deps.now) },
      tx,
    ),
  );
}

export async function unpinConversation(
  input: { conversationId: string },
  deps: AccountRecordDeps,
): Promise<void> {
  await deps.db.runInTransaction(tx =>
    deps.records.put("conv-pin", input.conversationId, TOMBSTONE, tx),
  );
}

// -----------------------------------------------------------------------------
// Chat background (per user, per conversation)
// -----------------------------------------------------------------------------

/**
 * Set this account's own background for a conversation.
 *
 * Private to the account: the other participant never learns a background was chosen, and
 * now neither does the server. Groups' SHARED background is not this: it is one value on
 * the conversations row, written through `updateConversation` with its admin and tier rules.
 */
export async function setConversationBackground(
  input: { conversationId: string; backgroundId: string },
  deps: AccountRecordDeps,
): Promise<void> {
  await deps.db.runInTransaction(tx =>
    deps.records.put("background", input.conversationId, { background_id: input.backgroundId }, tx),
  );
}

// -----------------------------------------------------------------------------
// Privacy exceptions
// -----------------------------------------------------------------------------

interface SetConversationPrivacyExceptionDeps {
  db: LocalDb;
  privacyExceptionRepo: ConversationPrivacyExceptionRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

/**
 * Grant or revoke this conversation's exceptions to Ghost Trail, Voice Mask and
 * Wallet Cloak. A GROUP's only: the server holds no DM, and a DM's
 * exception is the account's own record (`exceptionIsAccountRecord`,
 * `core/use-cases/dm/contactSignals.ts`).
 *
 * Ghost Trail's exception lifts three things and only three: seen-by, mentions,
 * and appearance in member lists. Presence is NOT among them and cannot be
 * excepted — it is published once to everyone who can see it, so there is no
 * per-conversation version of it to grant.
 *
 * Private to this user, like the DM background: it rides `user/<uid>/feed` and
 * reaches only the granter's own devices. Here that is not merely tidy — the
 * other participant must never learn an exception exists. What they see is
 * indistinguishable from talking to someone who never had Ghost Trail on.
 *
 * Every flag off deletes the row rather than storing zeros; the repository owns
 * that so no caller can forget it, and the table stays a list of exactly where
 * protection has been lifted.
 *
 * A GRANT carries `base_seq`: how far this device had read the user's feed when
 * the user decided, fixed in the decision's own transaction. The
 * server refuses it, for good, when another device of the account decided that
 * flag above that position — a grant queued offline must not put back an
 * exception another device has since taken back. No client clock decides it: a
 * later timestamp does not say the grant KNEW of the revoke. A revoke carries
 * none and always applies.
 *
 * The idempotency key is a fresh id per decision, not the flags. Keying on the
 * desired state looks tidier and is wrong: add → remove → add would make the
 * third write collide with the first and be dropped as a duplicate, leaving the
 * local row set and the server empty. The id is minted once per decision and
 * survives every retry, which is exactly the property the key needs.
 */
export async function setConversationPrivacyException(
  input: {
    conversationId: string;
    userId: string;
    flag: PrivacyExceptionFlag;
    value: boolean;
  },
  deps: SetConversationPrivacyExceptionDeps,
): Promise<void> {
  const ts = nowIso(deps.now);
  const column = EXCEPTION_FLAG_COLUMN[input.flag];
  const value = input.value ? 1 : 0;

  await deps.db.runInTransaction(async tx => {
    // Merged with what is stored, flag by flag: the row holds every feature's
    // exception, and a write that restated the others could revive one another
    // device has already taken back.
    const stored = await deps.privacyExceptionRepo.findInTx(input.conversationId, input.userId, tx);
    await deps.privacyExceptionRepo.upsertLocal(
      {
        conversation_id: input.conversationId,
        user_id: input.userId,
        ghost_trail_exempt: stored?.ghost_trail_exempt ?? 0,
        voice_mask_exempt: stored?.voice_mask_exempt ?? 0,
        wallet_cloak_exempt: stored?.wallet_cloak_exempt ?? 0,
        [column]: value,
        updated_at: ts,
        server_seq: stored?.server_seq ?? null,
      },
      tx,
    );
    const baseSeq = input.value
      ? await deps.privacyExceptionRepo.feedPositionIn(input.userId, tx)
      : null;
    await deps.outbox.enqueue(tx, {
      op: "conversation.privacy-exception-set",
      idempotency_key: `${input.conversationId}:${generateUUID()}`,
      conversation_id: input.conversationId,
      // ONLY the flag that changed. The server merges it over the stored row, so
      // a device that has not seen another device's change cannot undo it.
      payload: {
        conversation_id: input.conversationId,
        user_id: input.userId,
        [column]: value,
        updated_at: ts,
        // A grant only (see above); a revoke is judged by nothing.
        ...(baseSeq === null ? {} : { base_seq: baseSeq }),
      },
    });
  });
}

// -----------------------------------------------------------------------------
// Folders
// -----------------------------------------------------------------------------

// Named on the write lane for `db.lane_waited`: a person waits on each.
const FOLDER_SAVE_TX = { origin: "folder-save" } as const;
const FOLDER_ASSIGN_TX = { origin: "folder-assign" } as const;
const FOLDER_ADD_CONVERSATIONS_TX = { origin: "folder-add-conversations" } as const;

export interface ConversationFolderDeps extends AccountRecordDeps {
  folderRepo: Pick<
    ConversationFolderRepository,
    "listFoldersInTx" | "listItemsInTx" | "maxSortOrderInTx"
  >;
}

/**
 * Create, rename or reorder a folder — one use case, because all three are the same put of
 * the folder's record and splitting them would be three names for one write.
 *
 * The caller supplies `folderId`: a new folder gets a fresh one, an edit reuses the existing.
 * No `sortOrder` means "append": the position is read inside the transaction, because a read
 * outside it can miss a folder created a moment earlier and hand two folders the same place.
 */
export async function saveConversationFolder(
  input: { folderId: string; userId: string; name: string; sortOrder?: number },
  deps: ConversationFolderDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    const order = input.sortOrder ?? (await deps.folderRepo.maxSortOrderInTx(input.userId, tx)) + 1;
    await deps.records.put("folder", input.folderId, { name: input.name, order }, tx);
  }, FOLDER_SAVE_TX);
}

/**
 * Delete a folder. Its filings go with it, in the same transaction: each conversation filed
 * there is put back in no folder, so no device keeps a filing that points at a folder nobody
 * can open.
 */
export async function deleteConversationFolder(
  input: { folderId: string },
  deps: ConversationFolderDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    for (const filing of await deps.records.list("folder-item", tx)) {
      if ((filing.body as FolderItemBody).folder_id === input.folderId) {
        await deps.records.put("folder-item", filing.key, TOMBSTONE, tx);
      }
    }
    await deps.records.put("folder", input.folderId, TOMBSTONE, tx);
  });
}

/**
 * Files a conversation into a folder, or out of every folder when folderId is null. Also
 * carries the in-folder pin: the filing IS the folder's view of the conversation, so one
 * record owns both, and a move can never leave a pin behind pointing at a folder the chat is
 * no longer in. folderPinned defaults to false, which is what a MOVE means.
 *
 * One conversation, one folder: the filing is ONE record per conversation, so a move
 * replaces it rather than adding a second.
 */
export async function assignConversationFolder(
  input: { conversationId: string; folderId: string | null; folderPinned?: boolean },
  deps: AccountRecordDeps,
): Promise<void> {
  await deps.db.runInTransaction(
    tx =>
      deps.records.put(
        "folder-item",
        input.conversationId,
        input.folderId
          ? { folder_id: input.folderId, folder_pinned: !!input.folderPinned }
          : TOMBSTONE,
        tx,
      ),
    FOLDER_ASSIGN_TX,
  );
}

/**
 * Files SEVERAL conversations into one folder — one transaction, all or nothing: a selection
 * is one decision, and half of it applied is a state nobody asked for. One transaction also
 * waits behind the sync stream once instead of once per chat (the write connection is
 * strictly serial).
 */
export async function assignConversationsFolder(
  input: { conversationIds: readonly string[]; folderId: string },
  deps: AccountRecordDeps,
): Promise<void> {
  if (input.conversationIds.length === 0) return;
  await deps.db.runInTransaction(async tx => {
    for (const conversationId of input.conversationIds) {
      // Arriving in a folder is arriving unpinned, exactly as the single assignment means it.
      await deps.records.put(
        "folder-item",
        conversationId,
        { folder_id: input.folderId, folder_pinned: false },
        tx,
      );
    }
  }, FOLDER_ADD_CONVERSATIONS_TX);
}

// -----------------------------------------------------------------------------
// Delete (a direct chat is closed; a group is left or deleted)
// -----------------------------------------------------------------------------

/** C3's close of a direct chat: a dm.close to the peer, the wipe, the record, the doors. */
export type CloseDm = (input: {
  conversationId: string;
  reason: "deleted" | "declined" | "cancelled";
}) => Promise<void>;

interface DeleteConversationDeps {
  db: LocalDb;
  conversationRepo: ConversationRepository;
  participantRepo: ConversationParticipantRepository;
  outbox: OutboxRepository;
  /** A direct chat has no server row any more: its delete is the relation's close. */
  closeDm: CloseDm;
  now?: () => Date;
}

/**
 * Whether `deleteConversation` takes this kind of conversation: a direct chat
 * (deleted on both sides) or a group (left, or deleted by its owner). A room is
 * NOT — it goes with its group, whose delete or leave removes it — so a loop
 * that deletes "everything" passes rooms by rather than asking for each.
 */
export function isDeletedByDeleteConversation(type: string | null | undefined): boolean {
  return type === "DIRECT" || type === "GROUP";
}

/**
 * Delete a conversation from the chat list.
 *
 *   - GROUP: ONE domain operation with the group-info button (`leaveOrDeleteGroup`): the
 *     owner deletes the group, everyone else leaves through participant.remove.
 *   - DIRECT: the relation closes (`closeDm`, reason "deleted"): the peer is told on the
 *     delivery plane and erases the chat as this device does, the doors handed to them are
 *     revoked, and the contact record says closed. No server row exists to mark.
 */
export async function deleteConversation(
  input: {
    conversationId: string;
    userId: string;
  },
  deps: DeleteConversationDeps,
): Promise<void> {
  const conv = await deps.conversationRepo.findById(input.conversationId);
  if (!conv) return;

  if (conv.conversation_type === "GROUP") {
    await leaveOrDeleteGroup(input, deps);
    return;
  }
  // A room is deleted with its own action and left with its group; only a
  // direct chat is deleted here.
  if (!isDeletedByDeleteConversation(conv.conversation_type)) {
    throw new DomainError(
      "NOT_ALLOWED",
      `deleteConversation: a ${conv.conversation_type} is not deleted this way`,
    );
  }
  await deps.closeDm({ conversationId: input.conversationId, reason: "deleted" });
}
