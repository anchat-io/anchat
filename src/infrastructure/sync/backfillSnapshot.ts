/**
 * Initial-backfill snapshot apply path.
 *
 * A fresh device (new-device login with the seed, app reinstall, local-DB
 * wipe) replays per-topic events from the Orama events log, but that log is
 * ring-buffered to 7 days (`prune-events-log`). So a new device only ever sees
 * the trailing week — older conversations never materialize and the chat
 * history diverges between devices. The `sync.backfill` serverless function
 * returns the DURABLE current state (conversations + participants + recent
 * messages + receipts + reactions) regardless
 * of age; this module applies that snapshot into local SQLite.
 *
 * It is NOT a second source of truth. Each row is written through the SAME repo
 * primitives the live SyncEngine uses, so the snapshot and the live stream
 * converge to the same local rows. Reconciliation per table:
 *   - conversations / participants / messages / receipts / reactions →
 *     `upsertFromSync`, monotonic-LWW-gated on `server_seq` (the server stamps
 *     it, so a live delta with a higher seq always wins).
 *   - users → none. The page carries no profile: a peer's
 *     profile arrives only by ProfileSync's pull, and the stub row an account gets
 *     comes from the participant writer.
 *   - mutes, chat pins, folders and backgrounds → none: they are
 *     the account's own sealed records, listed whole by the records
 *     sync, never in a server snapshot.
 * Running it twice is a no-op (every write is a pure UPSERT / insert-if-absent).
 *
 * Each conversation applies in its OWN transaction so a large page never holds
 * the single write handle long enough to starve concurrent live `sync.deltas`.
 */

import { logger } from "@/infrastructure/logger";
import type { SqlArg, Tx } from "@/infrastructure/db";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import { PARTICIPANT_ROWS_PROJECTED } from "@/data/repositories/ParticipantRoomRepositories";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import {
  conversationClosedIn,
  DepositStanding,
  userPurgedIn,
} from "@/data/repositories/depositStanding";
import { noteRestoreSnapshot } from "@/data/repositories/AccountRestoreRepository";
import {
  noteMembersStated,
  noteSnapshotDone,
  noteSnapshotResume,
  readSnapshotMarks,
  readSnapshotMarksFresh,
} from "@/data/repositories/SnapshotMarksRepository";
import { RpcError } from "@/infrastructure/sync/types";
import { claimMessageRange, conversationOfTopic } from "@/data/repositories/messageRanges";
import { addPageTips, emptyBackfillTips, seedsOf, type BackfillTips } from "./backfillTips";
import {
  closeOwnPendingTheListLeftOut,
  readOwnPendingRows,
  type OwnPendingRow,
} from "./ownPendingClosed";
import type { SeqRange } from "@/shared/seqRanges";
import {
  applyEmbeddedAttachments,
  bumpLastMessageAt,
  eventVersionOf,
  openIncomingDirect,
  recordAddressed,
} from "@/infrastructure/sync/applyHandlers/messages";
import { isGroupV2Payload } from "@/data/crypto/v2/groupEnvelope";
import { isArchivePayload } from "@/data/crypto/v2/archiveEnvelope";
import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import { acceptanceStatusOf } from "@/data/sql/acceptedMember";
import type { ConversationRow } from "@/data/repositories/ConversationRepository";
import type {
  ParticipantRow,
  ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import {
  closeUnlistedMembers,
  dropOthersOpenJoinRequests,
  recordMembersStated,
  ROOMS_CHANGED,
} from "@/data/repositories/ParticipantRoomRepositories";
import { versionOf, type ServerMessageInput } from "@/data/repositories/MessageRepository";
import { DIRECT_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/directEnvelope";
import { positionMs } from "@/infrastructure/delivery/dmClock";
import type { ReceiptRow } from "@/data/repositories/MessageReceiptRepository";
import type { ReactionRow } from "@/data/repositories/MessageReactionRepository";
import {
  endAdminTopic,
  groupAdminsTopic,
  startAdminTopic,
  type GroupBanRow,
} from "@/data/repositories/GroupBanRepository";
import type { PinRow as MessagePinRow } from "@/data/repositories/MessagePinRepository";
import type { UserSettingsSyncRow } from "@/data/repositories/UserRepositories";
import { historyDeviceId } from "@/data/crypto/v2/deviceInstallId";
import { subscriptionLineOf, upsertSubscriptionRow } from "@/data/repositories/subscriptionRows";
import { applySystemNotice, systemNoticeOf } from "@/data/repositories/SystemNoticeRepository";
import {
  clearSuspensionUpTo,
  laySuspension,
  snapshotSuspensionOf,
} from "@/data/repositories/AccountSuspensionRepository";
import { tierOverrideOf, upsertTierOverride } from "@/data/repositories/tierOverrideRows";
import {
  applyUnpinnedAttachments,
  unpinnedOf,
  type UnpinnedAttachment,
} from "@/infrastructure/sync/unpinnedAttachments";

type Infra = ReturnType<typeof getLocalFirstInfra>;
type Row = Record<string, unknown>;

/**
 * A served message row as every non-live writer takes it: the repo's input,
 * and the attachments the storage network released, which the live
 * apply learns from `attachment.freed` and a catch-up page must carry itself.
 */
type SyncedMessage = ServerMessageInput & { unpinned_attachments: readonly UnpinnedAttachment[] };

/** Shape of one `sync.backfill` page (raw server table rows). */
export interface BackfillPage {
  conversations?: Row[];
  participants?: Row[];
  messages?: Row[];
  receipts?: Row[];
  reactions?: Row[];
  message_pins?: Row[];
  pinned_messages?: Row[];
  /**
   * Room→parent mapping for CHANNEL conversations. Rooms have no
   * group_keys row of their own — they share the parent group's key, resolved
   * via parent_group_id. Without this a fresh import can't resolve room→parent
   * until pruneable `room.created` events replay → "No local key record" spam.
   */
  group_rooms?: Row[];
  /**
   * The ban lists of the page's groups, never null when present: a
   * ban is state, and the 7-day events log cannot carry state to a new or
   * recovered device. ABSENT means the server could not read them this time, which
   * is not "nobody is banned": the device keeps what it holds.
   */
  group_bans?: Row[];
  /**
   * The groups whose ban list the page STATES — the ones the caller owns or administers
   * (the list is secret at the data level, a member is served none).
   * A group named here with no row in `group_bans` is "nobody is banned"; a group of the page
   * not named is one this account may not read, and the device holds nothing of its bans.
   * Absent with `group_bans`: the server could not read them this time.
   */
  group_ban_lists?: string[];
  /**
   * The OPEN join requests of the page's groups this caller owns or administers
   * (a pending request is admins-only data, as a ban is): the
   * requester's row, PENDING, at its conversation seq. The participants read
   * carries nobody's request but the caller's own.
   */
  group_join_requests?: Row[];
  /**
   * The groups whose open requests the page STATES — the ones the caller owns or
   * administers. Named with none in `group_join_requests`: nobody is asking. A
   * group of the page not named: this account may hold no other person's request
   * there. Absent (both keys): the server could not read them this time, and the
   * device keeps what it holds.
   */
  join_request_lists?: string[];
  /**
   * The groups of the page whose member list the page states COMPLETELY: the caller is an
   * accepted member there (never a group it only asked to join, where it is served its own row
   * alone). A member this device holds active that such a list does not name, at or below the
   * conversation's tip, had left by then (`closeUnlistedMembers`). Absent (an older server): no
   * list is complete, and nothing is closed.
   */
  participant_lists?: string[];
  /** User-global sets — present only on the first page (cursor 0). The call
   *  history is not among them: it is local to the device the call was on,
   * and a new or recovered device starts empty. */
  /**
   * The caller's active subscription row(s) + their OWN settings row.
   * Present only on page 0. Without these a fresh /
   * beyond-7d-retention / 2nd device never learns its tier (subscriptions) or its
   * privacy settings (user_settings) from the DURABLE snapshot — only from the
   * prunable `subscription.created` / `user-settings.updated` events on
   * user/<uid>/{account,settings}, which a beyond-retention device never replays.
   * Both apply through the SAME idempotent, server_seq-guarded upserts the live
   * handlers use (applySubscriptionCreated / UserSettingsRepository.upsertFromSync).
   */
  subscriptions?: Row[];
  /** The account's test tier (devnet only): its row, a cleared one included. */
  tier_overrides?: Row[];
  user_settings?: Row[];
  /** AnChat's notices to the account, not expired, withdrawn ones included (page 0 only). */
  system_notices?: Row[];
  /**
   * The account's suspension (page 0 only): null when none was ever
   * made, else the row as its last event left it — {reason, until, lifted, seq}.
   * Read with the account topic's tip first; an absent key means the read
   * failed (nothing is laid or cleared).
   */
  account_suspension?: Row | null;
  /**
   * Every privacy exception the caller holds (page 0 only). They reach
   * a device otherwise only as `conversation.privacy-exception-set` events on
   * the feed, pruned after 7 days: a new device, or one whose cursor fell behind
   * that, would show an empty list while the server enforces them, and the user
   * could not revoke what the device does not list. `[]` means the account has
   * none; an absent key means the page did not carry them.
   */
  privacy_exceptions?: Row[];
  /**
   * Every conversation where this account's own row still stands (page 0 only): its
   * memberships, its own pending requests, its pending invitations, whole across the pages.
   * An own pending row this device held before it asked, in a server conversation the list
   * leaves out, has ended (`ownPendingClosed.ts`). Absent (an older server): nothing is closed.
   */
  own_open_conversations?: string[];
  /**
   * Per-user topic → current MAX seq, present only on page 0.
   * The client seeds these into local_sync_state so `sync.deltas` pulls only
   * events NEWER than the snapshot instead of replaying the whole per-topic
   * history (the feed/calls replay storm). MAX-guarded, so it never rewinds a
   * cursor a live delta already advanced.
   */
  /**
   * Per topic whose state this page read: the LOWEST tip among the reads that
   * carried it, each tip read first in the same batch as that state.
   * Folded across the pages of a run and seeded after the last one.
   */
  topic_tips?: Record<string, number>;
  /** Topics a failed read of this page covered: seeded nowhere this run. */
  topic_tips_unread?: string[];
  /**
   * Per conversation, the positional interval its `messages` cover:
   * every message of the conversation in [from_seq, to_seq] that this member
   * may read is on the page; `from_seq = 0` is the start. Absent for a
   * conversation whose messages the server could not read — then none were
   * served and nothing is claimed.
   */
  message_ranges?: Record<string, { from_seq: number; to_seq: number }>;
  /** Next page offset, or null when no more pages. */
  cursor: number | null;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * The role the server's snapshot row holds for this user. A participant row
 * always has one, so a row without it is a malformed snapshot and an error, not
 * a MEMBER: a default here would write a role the server never said,
 * and keeping the old one would restore an admin role the departure ended.
 */
function snapshotRole(
  own: Row,
  conversationId: string,
  writer: "reopen" | "invited" | "participants",
): string {
  const role = str(own.role);
  if (!role) {
    throw new Error(
      `backfillSnapshot (${writer}): the snapshot's participant row for conversation ${conversationId} carries no role`,
    );
  }
  return role;
}
/** A served ban row; one that does not say who, whom and when is a server bug, thrown. */
function banRowOf(b: Row, cid: string): GroupBanRow {
  const userId = str(b.user_id);
  const bannedBy = str(b.banned_by);
  if (!userId || !bannedBy || typeof b.banned_at !== "number") {
    throw new Error(
      `backfillSnapshot (group_bans): a ban row of conversation ${cid} is incomplete`,
    );
  }
  return {
    conversation_id: cid,
    user_id: userId,
    banned_by: bannedBy,
    banned_at: b.banned_at,
    server_seq: seqNum(b.server_seq),
  };
}

/**
 * A served open join request; one that does not say who asks, in
 * which row, at which seq, or that is not an open request of its requester, is a
 * server bug, thrown.
 */
function joinRequestRowOf(r: Row, cid: string): ParticipantSyncInput {
  const participantId = str(r.participant_id);
  const userId = str(r.user_id);
  const seq = seqNum(r.server_seq);
  if (
    !participantId ||
    !userId ||
    seq === null ||
    str(r.requested_by) !== userId ||
    acceptanceStatusOf(r.acceptance_status) !== "PENDING" ||
    str(r.left_at) !== null
  ) {
    throw new Error(
      `backfillSnapshot (group_join_requests): a request of conversation ${cid} is not an open request`,
    );
  }
  return {
    participant_id: participantId,
    conversation_id: cid,
    user_id: userId,
    role: snapshotRole(r, cid, "participants") as ParticipantRow["role"],
    acceptance_status: "PENDING",
    joined_at: str(r.joined_at) ?? new Date().toISOString(),
    left_at: null,
    invited_by: str(r.invited_by),
    requested_by: userId,
    last_read_at: null,
    last_read_message_id: null,
    last_read_seq: null,
    join_seq: null,
    last_seen_reaction_at: null,
    last_seen_mention_at: null,
    ghost_trail_exempt: null,
    server_seq: seq,
  };
}

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
/** Server stores booleans as 0/1; the message repo input wants real booleans. */
const bool = (v: unknown): boolean => v === 1 || v === true;
/**
 * Coerce a server_seq to a number. The LWW gating across every table hinges on
 * this: if the gateway serializes an INTEGER column as a JSON string, a plain
 * `typeof === "number"` check would null it out and the row would stomp a
 * fresher live row. Accept a numeric string too; non-numeric → null.
 */
const seqNum = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/**
 * A reaction row as the snapshot or a history page carries it — present, or
 * removed (`removed = 1`, at the removal's seq: the server keeps the row,
 * 0135). Both go through the repo's seq rule, so a page older than
 * what this device holds changes nothing, and a removal this device missed
 * is learned from the page.
 */
export async function applySyncedReaction(
  infra: Infra,
  rx: Row,
  conversationId: string,
  tx: Tx,
): Promise<void> {
  const reactionId = str(rx.reaction_id);
  const messageId = str(rx.message_id);
  const userId = str(rx.user_id);
  if (!reactionId || !messageId || !userId) return;
  const serverSeq = seqNum(rx.server_seq);
  if (seqNum(rx.removed) === 1) {
    // A removal the server holds is stamped by its commit; one with no seq
    // has nothing to compare and is not a removal this device can place.
    if (serverSeq === null) return;
    await infra.reactionRepo.deleteFromSync(messageId, userId, serverSeq, conversationId, tx);
    return;
  }
  const row: ReactionRow = {
    reaction_id: reactionId,
    message_id: messageId,
    user_id: userId,
    emoji: str(rx.emoji) ?? "",
    created_at: str(rx.created_at) ?? new Date().toISOString(),
    client_status: "SYNCED",
    server_seq: serverSeq,
  };
  await infra.reactionRepo.upsertFromSync(row, conversationId, tx);
}

/** Epoch ms for a message: prefer the row's server_timestamp, else parse sent_at. */
function messageServerTimestamp(row: Row): number {
  const ts = seqNum(row.server_timestamp);
  if (ts && ts > 0) return ts;
  const sentAt = str(row.sent_at);
  const parsed = sentAt ? Date.parse(sentAt) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Group rows by a string key column; rows missing the key are dropped. */
function groupBy(rows: Row[], key: string): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const r of rows) {
    const k = str(r[key]);
    if (!k) continue;
    const arr = out.get(k);
    if (arr) arr.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/**
 * Apply the page-0 user-global sets. Each guards on `Array.isArray` so it runs
 * ONLY when the server actually returned the key (page 0), never deleting on a
 * missing field. Blocks are not here: the blocks reconcile (reconcileBlocks.ts)
 * is their one authoritative writer. The call history is not here either: it is
 * local to the device the call was on.
 */
export async function applyUserGlobalSets(
  page: BackfillPage,
  infra: Infra,
  selfUserId: string,
  held: HeldRows,
): Promise<void> {
  // Subscriptions. The same writer as the live
  // `subscription.created` / `subscription.switched` (upsertSubscriptionRow) —
  // server_seq-monotonic, so a live event with a higher seq always wins over
  // this snapshot. UPSERT-only (never deletes) — an expired row simply falls
  // out of the active-window filter at read time (SubscriptionService). This is
  // how a fresh / beyond-retention device learns its paid tier from durable state.
  if (Array.isArray(page.subscriptions)) {
    const subs = page.subscriptions;
    await infra.db.runInTransaction(async tx => {
      for (const s of subs) {
        // The snapshot's own column (no writer stamps it today: null).
        await upsertSubscriptionRow(
          tx,
          subscriptionLineOf(s, "sync.backfill subscriptions", seqNum(s.server_seq)),
        );
      }
      // useSubscription reloads on `users_changed` (its subscription-topic
      // listener is dead — see useSubscription.ts), so signal tier freshness here.
      tx.emit("users_changed", { userId: selfUserId });
    });
  }

  // The account's test tier (the development tier switch, devnet only).
  // The same writer as the live `subscription.test_tier` (upsertTierOverride),
  // server_seq-monotonic: a live switch with a higher seq always wins over this
  // snapshot. Read in the subscriptions' batch, so it is present exactly when
  // they are; an account that never switched carries none.
  if (Array.isArray(page.tier_overrides)) {
    const overrides = page.tier_overrides;
    await infra.db.runInTransaction(async tx => {
      for (const o of overrides) {
        if (o.user_id !== selfUserId) {
          throw new Error("sync.backfill tier_overrides: a test tier of another account");
        }
        await upsertTierOverride(
          tx,
          tierOverrideOf(o, "sync.backfill tier_overrides", seqNum(o.server_seq)),
        );
      }
      tx.emit("subscription_changed", { userId: selfUserId });
    });
  }

  // The caller's OWN settings row. upsertFromSync is
  // server_seq-monotonic, so a live `user-settings.updated` with a higher seq
  // still wins. This lets a beyond-retention / 2nd device learn its privacy
  // settings (notifications / theme / DM background) from the
  // durable snapshot instead of a prunable settings event.
  if (Array.isArray(page.user_settings)) {
    const settingsRows = page.user_settings;
    await infra.db.runInTransaction(async tx => {
      for (const s of settingsRows) {
        const suid = str(s.user_id);
        if (!suid) continue;
        const row: UserSettingsSyncRow = {
          user_id: suid,
          notifications_enabled: num(s.notifications_enabled) ?? 1,
          invite_only_enabled: num(s.invite_only_enabled) ?? 0,
          invite_code: str(s.invite_code),
          screenshot_block_enabled: num(s.screenshot_block_enabled) ?? 0,
          touch_reveal_enabled: num(s.touch_reveal_enabled) ?? 0,
          voice_mask_enabled: num(s.voice_mask_enabled) ?? 0,
          message_preview: num(s.message_preview) ?? 1,
          typing_indicators_enabled: num(s.typing_indicators_enabled) ?? 1,
          privacy_level: str(s.privacy_level) ?? "CONTACTS_ONLY",
          allow_group_invites: num(s.allow_group_invites) ?? 1,
          theme: str(s.theme) ?? "AUTO",
          dm_background_id: str(s.dm_background_id),
          // Absent from an older snapshot → null → the stored value stays.
          wallet_cloak_enabled: num(s.wallet_cloak_enabled),
          // Whether the server holds a pair code at this version: 0 drops a code
          // accepted before it; absent (an older server) moves nothing.
          invite_code_set: num(s.invite_code_set),
          updated_at: str(s.updated_at) ?? new Date().toISOString(),
          server_seq: seqNum(s.server_seq),
        };
        await infra.userSettingsRepo.upsertFromSync(row, tx);
      }
    });
  }

  // The caller's privacy exceptions, written exactly as the live
  // `conversation.privacy-exception-set` handler writes them. UPSERT-only, like
  // the sets above: a row the snapshot does not list is not deleted here (a
  // grant still in the outbox is not on the server yet, so absence proves
  // nothing about it). One for a conversation erased from this
  // device is held, not written — a later page may carry the
  // re-join that reopens it.
  if (Array.isArray(page.privacy_exceptions)) {
    const exceptions = page.privacy_exceptions;
    await infra.db.runInTransaction(async tx => {
      for (const e of exceptions) {
        const conversationId = str(e.conversation_id);
        if (conversationId && (await isConversationClosed(tx, conversationId))) {
          held.exceptions.push(e);
          continue;
        }
        await writePrivacyException(infra, tx, e);
      }
    });
  }

  // AnChat's notices to this account: every one not expired, the
  // withdrawn ones too, through the live handlers' one order-free writer — so a
  // device back after the events log's 7 days learns a notice, and a withdrawal
  // whose event it never pulled. Upsert-only: a row the page does not list is
  // an expired one, which the writer and the list drop by their own clock.
  if (Array.isArray(page.system_notices)) {
    const notices = page.system_notices;
    await infra.db.runInTransaction(async tx => {
      for (const n of notices) {
        const notice = systemNoticeOf(n, "sync.backfill system_notices");
        if (notice.user_id !== selfUserId) {
          throw new Error("sync.backfill system_notices: a notice of another account");
        }
        await applySystemNotice(tx, notice, Date.now());
      }
      tx.emit("notices_changed");
    });
  }

  // The account's suspension, through the live handlers' writers,
  // laid by its seq: a live account.suspended / account.reinstated at or above
  // it always wins. A null clears only a row laid at or under the tip this read
  // saw the account topic at: an event the snapshot did not reflect stays.
  if ("account_suspension" in page && page.account_suspension !== undefined) {
    const state = page.account_suspension;
    const accountTopic = `user/${selfUserId}/account`;
    await infra.db.runInTransaction(async tx => {
      if (state === null) {
        const tip = page.topic_tips?.[accountTopic];
        if (typeof tip !== "number") {
          throw new Error(
            "sync.backfill account_suspension: null with no tip of the account topic",
          );
        }
        await clearSuspensionUpTo(tx, selfUserId, tip);
      } else {
        await laySuspension(tx, snapshotSuspensionOf(state, selfUserId));
      }
      tx.emit("account_suspension_changed");
    });
  }
}

/**
 * One snapshot exception row into local SQLite, as the live apply writes it.
 * A row without the membership it belongs to (`member_seq`) is
 * not one this build can apply — thrown, never defaulted to membership 0, which
 * the next leave would end as if it were from before every membership.
 */
async function writePrivacyException(infra: Infra, tx: Tx, row: Row): Promise<void> {
  const conversationId = str(row.conversation_id);
  const userId = str(row.user_id);
  const updatedAt = str(row.updated_at);
  const memberSeq = seqNum(row.member_seq);
  if (!conversationId || !userId || !updatedAt || memberSeq === null) {
    throw new Error(
      "backfill privacy exception without its conversation, user, time or member_seq",
    );
  }
  await infra.privacyExceptionRepo.upsertFromSync(
    {
      conversation_id: conversationId,
      user_id: userId,
      ghost_trail_exempt: num(row.ghost_trail_exempt) ?? 0,
      voice_mask_exempt: num(row.voice_mask_exempt) ?? 0,
      wallet_cloak_exempt: num(row.wallet_cloak_exempt) ?? 0,
      updated_at: updatedAt,
      server_seq: seqNum(row.server_seq),
      member_seq: memberSeq,
    },
    tx,
  );
}

/**
 * Apply one backfill page into local SQLite. Users are written first (one
 * transaction), then each conversation + its children in its own transaction so
 * the write handle is released between conversations. Returns the next cursor
 * (null = done).
 */

/**
 * Keep a copy this device has already made readable.
 *
 * `upsertFromSync` overwrites `encrypted_content` outright, and the server's
 * copy of a v2 message is the CIPHERTEXT — which the author of a group message
 * can never open: its sender chain stepped past that key the moment it sent.
 * So a backfill that wrote the server's row over the local one destroyed the
 * author's own message on the only device guaranteed to hold its plaintext,
 * and it looked exactly like a key that never arrived.
 *
 * This is the rule the live apply already enforces with its repeat-delivery
 * guard. The backfill is the other writer, and it did not know it — the same
 * shape as the attachment materialisation and the sender-key intent beside it.
 *
 * Keyed on the VERSION, not the id: an edit reuses the id with new ciphertext,
 * and preserving the old sealed text for it would show the edit as unchanged.
 */
async function preserveOpenedContent(
  infra: ReturnType<typeof getLocalFirstInfra>,
  row: SyncedMessage,
  tx: Parameters<typeof applyEmbeddedAttachments>[5],
): Promise<SyncedMessage> {
  if (isSealedMessageContent(row.encrypted_content)) return row;
  const stored = await infra.messageRepo.findVersionById(row.message_id, tx);
  if (
    stored &&
    isSealedMessageContent(stored.encrypted_content) &&
    row.version_id !== null &&
    versionOf(stored) === row.version_id
  ) {
    return { ...row, encrypted_content: stored.encrypted_content };
  }
  return row;
}

/**
 * A message row of a conversation in the AUTHOR's order, from a
 * deposit the pipeline has already opened: the plaintext is in hand, the
 * ratchet already stepped in the deposit's transaction, and nothing about it
 * is acknowledged to a server (there is no server row of a DM).
 */
export interface AuthorSyncedMessage {
  seqDomain: "author";
  message_id: string;
  conversation_id: string;
  /** The sender the certificate proved. */
  sender_id: string;
  content_type: string;
  reply_to_message_id: string | null;
  metadata: string | null;
  /** The version's time as its author bound it: `sent_at` for the message, ISO. */
  sent_at: string;
  edited_at: string | null;
  version_id: string;
  /** The message's position on its author's clock: `created_seq`. */
  position: number;
  /** The position of the act that made this version (the send, or the edit): `server_seq`. */
  version_position: number;
  /**
   * The reader this row is stamped for. Absent: a DM's (`DIRECT_V2_ENCRYPTION_VERSION`).
   * A private group's row is stamped as the sender's own copy of a group
   * message is, so one reader opens both.
   */
  encryption_version?: number;
  text: string;
  linkPreview?: Record<string, unknown>;
  attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
  /**
   * A private group's message: the log rev its body says it was first sealed at. Only the
   * message's own arrival names it (never an edit's): kept once, on the row (`log_rev`).
   */
  logRev?: number;
}

/**
 * WRITE ONE SYNCED MESSAGE ROW — the one writer every non-live path goes
 * through, and the mailbox's: a server row (the snapshot, a history
 * page, the owed queue) is opened here; a DM row arrives opened from its
 * deposit and owes the same rules by its own road.
 */
export function writeSyncedMessage(
  infra: Infra,
  row: AuthorSyncedMessage,
  tx: Tx,
  /** The facts the deposit's transaction already read (`DepositStanding`), when in one. */
  standing?: DepositStanding,
): Promise<boolean>;
export function writeSyncedMessage(
  infra: Infra,
  row: SyncedMessage,
  tx: Tx,
  anchorRaises: Array<() => Promise<void>>,
): Promise<boolean>;
export async function writeSyncedMessage(
  infra: Infra,
  row: AuthorSyncedMessage | SyncedMessage,
  tx: Tx,
  more?: Array<() => Promise<void>> | DepositStanding,
): Promise<boolean> {
  if ("seqDomain" in row) {
    return writeAuthorMessage(infra, row, tx, more instanceof DepositStanding ? more : undefined);
  }
  if (!Array.isArray(more)) {
    throw new Error("writeSyncedMessage: a server row raises its anchors");
  }
  return writeServerMessage(infra, row, tx, more);
}

/**
 * Every rule a writer of message rows owes, for a DM row
 * from the mailbox:
 *   - nothing for a purged sender or an erased conversation (the erase is
 *     checked AFTER the open — the session had to step — and before any write);
 *   - never over a copy this device opened: a version it holds, or an older one
 *     than it holds (the own copy of a message landing after this device's row
 *     exists lands nothing new);
 *   - landed in the transaction of the open (the caller's, always);
 *   - attachments materialised with the keys the body carried;
 *   - the held range claimed from 0 to the position: the mailbox is a DM's only
 *     source and holds everything this device will ever receive of it;
 *   - the chat list moved.
 * What the storage network released is learned on download for a DM (a 404
 * marks the attachment released): no server word on DM files exists.
 */
async function writeAuthorMessage(
  infra: Infra,
  row: AuthorSyncedMessage,
  tx: Tx,
  standing?: DepositStanding,
): Promise<boolean> {
  // Through the deposit's standing when there is one: the open and the pipeline asked the same
  // two facts in this transaction already.
  if (await userPurgedIn(tx, row.sender_id, standing)) return false;
  if (await conversationClosedIn(tx, row.conversation_id, standing)) return false;
  const stored = await infra.messageRepo.findVersionById(row.message_id, tx);
  if (
    stored &&
    (versionOf(stored) === row.version_id ||
      (stored.server_seq !== null && stored.server_seq >= row.version_position))
  ) {
    await bumpLastMessageAt(tx, { conversation_id: row.conversation_id, sent_at: row.sent_at });
    return false;
  }
  await infra.messageRepo.upsertFromSync(
    {
      message_id: row.message_id,
      conversation_id: row.conversation_id,
      sender_id: row.sender_id,
      encrypted_content: await infra.directCrypto.sealForSelf(
        row.text,
        row.linkPreview,
        row.attachmentKeys,
      ),
      content_type: row.content_type,
      reply_to_message_id: row.reply_to_message_id,
      metadata: row.metadata,
      encryption_version: row.encryption_version ?? DIRECT_V2_ENCRYPTION_VERSION,
      sent_at: row.sent_at,
      edited_at: row.edited_at,
      deleted_at: null,
      is_edited: row.edited_at !== null,
      server_seq: row.version_position,
      created_seq: row.position,
      server_timestamp: positionMs(row.version_position),
      version_id: row.version_id,
      ...(row.logRev !== undefined ? { log_rev: row.logRev } : {}),
    },
    tx,
    standing,
  );
  await claimMessageRange(tx, row.conversation_id, 0, row.position, standing);
  // A message this device did not hold yet brings its attachment rows; an edit
  // of one it holds keeps them (its descriptors are the message's).
  if (!stored) {
    await applyEmbeddedAttachments(
      infra.attachmentRepo,
      row.message_id,
      row.metadata,
      row.sent_at,
      row.version_position,
      tx,
      row.attachmentKeys
        ? { values: row.attachmentKeys, seal: hex => infra.directCrypto.sealAttachmentKey(hex) }
        : undefined,
    );
  }
  await bumpLastMessageAt(tx, { conversation_id: row.conversation_id, sent_at: row.sent_at });
  return true;
}

/**
 * A SERVER ROW (a group's) through the one writer every non-live path goes
 * through, so the rules the live apply enforces are enforced once.
 *
 * Five paths write message rows: the live apply, the backfill snapshot, the
 * history page, the pinned-message sidecar of each, and edits — and the owed
 * queue, which is how a closed chat receives its messages. Each of the
 * non-live ones was discovered separately to be missing one of these rules,
 * on a device, after it had cost something: attachments not materialised; a group message with nobody recording it was waiting for a key
 * (a skeleton until some later message happened to arrive live); a direct
 * envelope written raw and handed to the v1 reader ("Unsupported direct
 * payload version: 4"); the author's own opened copy overwritten by the
 * server's ciphertext. "Every path that writes message
 * rows owes what the live apply owes" — this is that debt, collected in one
 * function instead of remembered in four loops.
 *
 * Returns `false` when the row must not be written at all: a direct envelope
 * this device can never open, or an older version than the copy it holds (see
 * `openIncomingDirect`'s `drop`).
 */
async function writeServerMessage(
  infra: Infra,
  row: SyncedMessage,
  tx: Tx,
  anchorRaises: Array<() => Promise<void>>,
): Promise<boolean> {
  // A purged sender's message is never stored (the upsert refuses it), so it
  // must not be OPENED either: an open spends a one-time prekey and steps a
  // ratchet for a row that will not exist. The live apply skips the whole
  // handler for the same reason.
  if (await isUserPurged(tx, row.sender_id)) return false;
  const opened = await openIncomingDirect(
    infra,
    { ...row, encrypted_content: row.encrypted_content },
    tx,
    row.server_seq ?? null,
  );
  if (opened.drop) {
    // An older version than the copy held writes nothing — but the conversation
    // still sorts by its newest message, as the live apply has it.
    if (opened.alreadyOpened)
      await bumpLastMessageAt(tx, row as unknown as Record<string, unknown>);
    return false;
  }
  anchorRaises.push(...opened.raiseAnchors);
  await infra.messageRepo.upsertFromSync(
    await preserveOpenedContent(infra, { ...row, encrypted_content: opened.content }, tx),
    tx,
  );
  await recordAddressed(
    { addressedDevices: infra.messageAddressedDeviceRepo },
    row as unknown as Record<string, unknown>,
    opened,
    tx,
  );
  // A v2 group row that arrived unopened is waiting on a sender key, and
  // nothing but this line says so. Without it the row sits behind a
  // skeleton until some LATER message happens to arrive live and record the
  // intent for it.
  //
  // AN ARCHIVE ROW OWES THE SAME, and this is exactly where it would be
  // forgotten: the backfill is the other writer, and every rule the live apply
  // enforces has had to be given to it separately, after a device found the
  // gap. A member who joins a public group and reads its history reaches ALL of
  // it through this path — so a missing line here is not an edge case, it is
  // the whole feature.
  if (isGroupV2Payload(row.encrypted_content) || isArchivePayload(row.encrypted_content)) {
    infra.enqueueSenderKeyPull(row.conversation_id);
  }
  // Message_attachments is the single render source; a row without
  // its attachment rows renders "No longer stored on the network".
  //
  // WITH THE KEYS THE BODY CARRIED, exactly as the live apply writes them. A v2
  // descriptor carries none — they travel inside the encrypted body — so a
  // backfilled image written without them opened as text and stayed "missing
  // key". And NOT AGAIN for a row this device had already opened: the rewrite
  // replaces `metadata` wholesale and takes the sealed thumbnail key with it
  // (the live apply skips the same case for the same reason).
  if (!opened.alreadyOpened) {
    const keys = opened.attachmentKeys;
    await applyEmbeddedAttachments(
      infra.attachmentRepo,
      row.message_id,
      row.metadata,
      row.sent_at,
      row.server_seq,
      tx,
      keys ? { values: keys, seal: hex => infra.directCrypto.sealAttachmentKey(hex) } : undefined,
    );
  }
  // What the storage network released is marked on the rows just
  // written, whether or not this call wrote them — a catch-up page is the only
  // way a device offline past the events ring learns it (the live apply learns
  // it from `attachment.freed`). Without the mark the rows read as pinned and a
  // file this device holds, now the only copy, is left to the cache cleanup.
  await applyUnpinnedAttachments(
    infra.attachmentRepo,
    row.message_id,
    row.unpinned_attachments,
    tx,
  );
  // THE CHAT LIST RE-SORTS WHEN THE ROW LANDS. A member's feed
  // used to carry the message and its apply moved the conversation up; the feed
  // now carries a notice, and the row of a closed chat lands HERE — from the
  // owed queue or a public group's history. Moved on the row, never on the
  // notice: a list showing a newer position with an older preview is the bug.
  await bumpLastMessageAt(tx, row as unknown as Record<string, unknown>);
  return true;
}

/** One server `messages` row as the repo's sync input. */
function serverMessageInput(
  m: Row,
  messageId: string,
  conversationId: string,
  senderId: string,
): SyncedMessage {
  return {
    message_id: messageId,
    conversation_id: conversationId,
    sender_id: senderId,
    encrypted_content: str(m.encrypted_content) ?? "",
    content_type: str(m.content_type) ?? "TEXT",
    reply_to_message_id: str(m.reply_to_message_id),
    is_forwarded: bool(m.is_forwarded),
    forwarded_from_message_id: str(m.forwarded_from_message_id),
    metadata: str(m.metadata),
    encryption_version: num(m.encryption_version) ?? 3,
    sent_at: str(m.sent_at) ?? new Date().toISOString(),
    edited_at: str(m.edited_at),
    deleted_at: str(m.deleted_at),
    is_edited: bool(m.is_edited),
    server_seq: seqNum(m.server_seq) ?? 0,
    created_seq: seqNum(m.created_seq),
    server_timestamp: messageServerTimestamp(m),
    version_id: eventVersionOf(m),
    unpinned_attachments: unpinnedOf(m),
  };
}

/**
 * Room→parent mapping row. ON CONFLICT(room_id) updates the mutable
 * columns only; identity cols (conversation_id, parent_group_id, created_by,
 * created_at) are immutable.
 */
async function writeGroupRoom(tx: Tx, r: Row): Promise<void> {
  // What the live apply refuses, the snapshot refuses too (the rule:
  // every writer of a row owes what the apply owes): a room a
  // delete at or above this row's seq tombstoned, and a room of a group
  // deleted here — a group's delete drops its rooms with no delete of each.
  const refused = await tx.get<{ n: number }>(
    `SELECT (EXISTS (SELECT 1 FROM group_room_tombstones WHERE room_id = ? AND server_seq >= COALESCE(?, 0))
          OR EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND deleted_at IS NOT NULL)) AS n`,
    [str(r.room_id), seqNum(r.server_seq), str(r.parent_group_id)],
  );
  if (refused?.n === 1) return;
  await tx.execute(
    `INSERT INTO group_rooms
       (room_id, conversation_id, parent_group_id, name, description, emoji,
        is_default, sort_order, posting_admins_only, created_by, created_at, client_status, server_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?)
     ON CONFLICT(room_id) DO UPDATE SET
       name        = excluded.name,
       description = excluded.description,
       emoji       = excluded.emoji,
       is_default  = excluded.is_default,
       sort_order  = excluded.sort_order,
       posting_admins_only = excluded.posting_admins_only,
       client_status = 'SYNCED',
       server_seq  = excluded.server_seq
     -- A snapshot row never overwrites a newer live room.updated (the same
     -- guard GroupRoomRepository.upsertFromSync applies): a row held across
     -- pages (HeldRows) can land well after one.
     WHERE group_rooms.server_seq IS NULL
        OR excluded.server_seq > group_rooms.server_seq`,
    [
      str(r.room_id),
      str(r.conversation_id),
      str(r.parent_group_id),
      str(r.name) ?? "",
      str(r.description),
      str(r.emoji),
      num(r.is_default) ?? 0,
      num(r.sort_order) ?? 0,
      // Who may post: a row a server before the column served has none — the
      // room was open to every member then.
      num(r.posting_admins_only) === 1 ? 1 : 0,
      str(r.created_by) ?? "",
      str(r.created_at) ?? new Date().toISOString(),
      seqNum(r.server_seq),
    ],
  );
  tx.emit(ROOMS_CHANGED, { parentGroupId: str(r.parent_group_id) });
}

/** Rows held across a run's pages until their conversation reopens. */
export interface HeldRows {
  rooms: Row[];
  exceptions: Row[];
  /**
   * What the pages of this run reported about where each sync cursor may start
   * (`backfillTips.ts`): seeded once, after the last page.
   */
  tips: BackfillTips;
  /** Conversations this run wrote, to subscribe once their cursors are seeded. */
  conversations: Set<string>;
  /** A page of this run stated which member lists are complete (a server that says it). */
  membersStated: boolean;
  /**
   * The own pending rows this device held before it asked for page 0 (`readOwnPendingRows`),
   * judged against page 0's list; null when this run asked no page 0 (a resumed run).
   */
  ownPendingBefore: OwnPendingRow[] | null;
}

export function newHeldRows(tips: BackfillTips = emptyBackfillTips()): HeldRows {
  return {
    rooms: [],
    exceptions: [],
    tips,
    conversations: new Set(),
    membersStated: false,
    ownPendingBefore: null,
  };
}

/**
 * Write the held rows whose conversation is no longer closed; keep the rest
 * held. What stays held when the run ends belongs to a conversation that is
 * still erased here — exactly what must not be written.
 */
async function releaseHeldRows(infra: Infra, held: HeldRows): Promise<void> {
  if (held.rooms.length === 0 && held.exceptions.length === 0) return;
  await infra.db.runInTransaction(async tx => {
    const rooms = held.rooms.splice(0);
    for (const r of rooms) {
      const convId = str(r.conversation_id) as string;
      const parentId = str(r.parent_group_id) as string;
      if ((await isConversationClosed(tx, convId)) || (await isConversationClosed(tx, parentId))) {
        held.rooms.push(r);
      } else {
        await writeGroupRoom(tx, r);
      }
    }
    const exceptions = held.exceptions.splice(0);
    for (const e of exceptions) {
      if (await isConversationClosed(tx, str(e.conversation_id) as string)) {
        held.exceptions.push(e);
      } else {
        await writePrivacyException(infra, tx, e);
      }
    }
  });
}

export async function applyBackfillPage(
  page: BackfillPage,
  infra: Infra,
  selfUserId: string,
  /**
   * When the page was asked for (this device's clock, as `armed_at` is). A
   * page asked for before an erase was armed describes the membership the
   * erase ended, and reopens nothing.
   */
  requestedAt: string,
  /**
   * Rows a page carried for a conversation still erased when they arrived —
   * one set for the whole run, since the page that reopens a conversation may
   * come after the page that carried its calls or rooms.
   */
  held: HeldRows,
): Promise<number | null> {
  // User-global sets arrive only on page 0; this is a no-op on later pages.
  await applyUserGlobalSets(page, infra, selfUserId, held);
  await closeOwnPendingRowsEnded(page, infra, selfUserId, requestedAt, held);

  // Where each sync cursor may start: this
  // page's report, folded into the run's. Nothing is seeded here: a topic is
  // seeded once, at the lowest tip ANY page reported for it, after the last
  // page (`finishSnapshotRun`) — a later page read on a follower further behind
  // must still be able to lower it.
  if (!page.topic_tips) {
    // A server that reports no tips proves nothing about any cursor: nothing is
    // seeded from this page, and what it would have covered is pulled from 0.
    logger.warn("backfill.no_topic_tips", { cursor: page.cursor ?? null });
  }
  held.tips = addPageTips(held.tips, page);

  const conversations = page.conversations ?? [];

  // 1. NO PROFILES HERE. The page carries
  //    none, and a `users` array a server might still send is not read: a peer's
  //    profile reaches this device only by ProfileSync's pull. The accounts the
  //    page names get their STUB local row from the participant writer
  //    (`upsertFromSync`, the one place every participant row passes through —
  //    live apply, snapshot and reconcile alike), which also asks ProfileSync for
  //    the profile; a vanished account gets none.

  // Room→parent mapping for CHANNELs. Without this a fresh import
  // can't resolve a room's key (which lives under parent_group_id) until
  // pruneable `room.created` events replay. ON CONFLICT(room_id) updates the
  // mutable columns only; identity cols (conversation_id, parent_group_id,
  // created_by, created_at) are immutable.
  const groupRooms = page.group_rooms ?? [];
  if (groupRooms.length > 0) {
    await infra.db.runInTransaction(async tx => {
      for (const r of groupRooms) {
        const convId = str(r.conversation_id);
        const parentId = str(r.parent_group_id);
        if (!str(r.room_id) || !convId || !parentId) continue;
        // A room of a group erased from this device is held, not
        // written: its name would come back to a tombstone. A later page may
        // carry this user's re-join of the group.
        if (
          (await isConversationClosed(tx, convId)) ||
          (await isConversationClosed(tx, parentId))
        ) {
          held.rooms.push(r);
          continue;
        }
        await writeGroupRoom(tx, r);
      }
    });
  }

  // 2. Group child rows by conversation. Receipts carry conversation_id; a
  //    reaction only has message_id, so map it through its parent message.
  const participantsByConv = groupBy(page.participants ?? [], "conversation_id");
  const messagesByConv = groupBy(page.messages ?? [], "conversation_id");
  const receiptsByConv = groupBy(page.receipts ?? [], "conversation_id");
  const bansByConv =
    page.group_bans && page.group_ban_lists ? groupBy(page.group_bans, "conversation_id") : null;
  const banLists = new Set(page.group_ban_lists ?? []);
  const requestsByConv =
    page.group_join_requests && page.join_request_lists
      ? groupBy(page.group_join_requests, "conversation_id")
      : null;
  const requestLists = new Set(page.join_request_lists ?? []);
  const participantLists = new Set(page.participant_lists ?? []);
  if (page.participant_lists !== undefined) held.membersStated = true;
  const messagePinsByConv = groupBy(page.message_pins ?? [], "conversation_id");
  const pinnedMessagesByConv = groupBy(page.pinned_messages ?? [], "conversation_id");

  const convByMessage = new Map<string, string>();
  for (const m of page.messages ?? []) {
    const mid = str(m.message_id);
    const cid = str(m.conversation_id);
    if (mid && cid) convByMessage.set(mid, cid);
  }
  const reactionsByConv = new Map<string, Row[]>();
  for (const rx of page.reactions ?? []) {
    const mid = str(rx.message_id);
    const cid = mid ? convByMessage.get(mid) : undefined;
    if (!cid) continue; // reaction whose message isn't in this page — skip
    const arr = reactionsByConv.get(cid);
    if (arr) arr.push(rx);
    else reactionsByConv.set(cid, [rx]);
  }

  // 3. One transaction per conversation. Apply order: conversation → messages →
  //    participants (its last_read_message_id LWW subquery references messages,
  //    so they must land first) → receipts → reactions.
  for (const c of conversations) {
    const cid = str(c.conversation_id);
    if (!cid) continue;
    // Anchors raised AFTER the commit, never inside it: an anchor claims the
    // session advanced, and a transaction that rolls back did not.
    const anchorRaises: Array<() => Promise<void>> = [];
    const outcome = await infra.db.runInTransaction(async tx => {
      // Erased from this device: nothing of it is written — not its
      // messages (which would also be OPENED first, spending a one-time prekey
      // for a row the upsert refuses), not its receipts, reactions, pins or
      // mutes, not its name — unless this snapshot names this user in it again,
      // AND was asked for after the erase was armed (a page asked for earlier
      // is the membership the erase ended, not a new one):
      //   - an accepted, current member — a re-join: reopened below, before
      //     the messages, since every writer refuses a closed conversation and
      //     the snapshot's participant rows land only after the messages;
      //   - a pending invitee — the invitation is shown (the conversation row
      //     and this user's pending row) and nothing else: still closed until
      //     the acceptance moves the seq.
      const own = (participantsByConv.get(cid) ?? []).find(p => str(p.user_id) === selfUserId);
      let rejoin: { kind: "reopen" | "invited"; role: string } | null = null;
      if (await isConversationClosed(tx, cid)) {
        const wipe = await tx.get<{ armed_at: string }>(
          `SELECT armed_at FROM conversation_wipes WHERE conversation_id = ?`,
          [cid],
        );
        const status = own ? acceptanceStatusOf(own.acceptance_status) : null;
        if (!wipe || wipe.armed_at >= requestedAt || !own || str(own.left_at) != null) {
          return "closed" as const;
        }
        if (status === "ACCEPTED") {
          rejoin = { kind: "reopen", role: snapshotRole(own, cid, "reopen") };
        } else if (status === "PENDING") {
          rejoin = { kind: "invited", role: snapshotRole(own, cid, "invited") };
        } else return "closed" as const;
      }
      // Vanish tombstone: skip re-creating a DIRECT (DM) conversation
      // whose peer is a purged user. self is never purged, so any purged
      // participant is the peer. Returning skips the whole conv (row + messages +
      // participants + receipts + reactions) — otherwise the empty DM reappears
      // (self's own participant row keeps it in the INNER-JOIN chat list, showing
      // the peer as "Unknown"). The live apply path guards the same in
      // applyConversationUpserted; this covers the backfill, which upserts the
      // conversation row directly.
      if (str(c.conversation_type) === "DIRECT") {
        for (const p of participantsByConv.get(cid) ?? []) {
          const pid = str(p.user_id);
          if (pid && (await isUserPurged(tx, pid))) return;
        }
      }
      // Local-delete tombstone guard. The backfill upserts the
      // conversation row DIRECTLY (not via applyConversationUpserted), so it
      // bypasses that handler's tombstone guard — without this, a re-login
      // RESURRECTS a DIRECT/GROUP the user deleted (or a group they own-deleted)
      // whenever the server still lists it active (a delete that never converged
      // server-side). Mirror the handler's guard: if the SERVER row carries no
      // deleted_at (it thinks the conv is active) but the LOCAL row is tombstoned,
      // skip the whole conversation (row + messages + participants + …). The
      // membership reconcile re-sends the delete to converge the server; this
      // stops the reappearance in the meantime and for any stale replay.
      // Re-invite-safe: a member re-invite revives via the participant axis
      // (left_at cleared by participants.added), never by clearing deleted_at.
      if (str(c.deleted_at) == null) {
        const localConv = await tx.get<{ deleted_at: string | null; status: string | null }>(
          `SELECT deleted_at, status FROM conversations WHERE conversation_id = ? LIMIT 1`,
          [cid],
        );
        if (localConv && (localConv.deleted_at != null || localConv.status === "DELETED")) {
          return; // locally tombstoned — do not resurrect from the snapshot
        }
      }
      // Only past the guards above: a conversation they skip stays as it was.
      if (rejoin?.kind === "reopen") {
        // The tombstone goes with it: a re-join read from a snapshot does not
        // move the row's seq, so a standing wipe would close it again on the
        // next tap-leave — before the server answers — or re-arm on a replay
        // of the removal it already handled.
        await tx.execute(
          `UPDATE conversation_participants
           SET left_at = NULL, acceptance_status = 'ACCEPTED',
               -- The server's word on the role this re-join holds: the
               -- row that was closed may carry the admin role it had before.
               role = ?,
               -- And the server's acceptance, at the seq of the row that says it
               -- (migration 0171): the participant loop below does not move a seq
               -- that is equal, so it would not confirm this re-join itself.
               accepted_seq = ?
           WHERE conversation_id = ? AND user_id = ?`,
          [rejoin.role, seqNum(own?.server_seq), cid, selfUserId],
        );
        await tx.execute(`DELETE FROM conversation_wipes WHERE conversation_id = ?`, [cid]);
      }
      await infra.conversationRepo.upsertFromSync(
        {
          ...c,
          conversation_id: cid,
          server_seq: seqNum(c.server_seq),
        } as unknown as Partial<ConversationRow> & Pick<ConversationRow, "conversation_id">,
        tx,
      );
      if (rejoin?.kind === "invited" && own) {
        await tx.execute(
          `INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, acceptance_status,
              joined_at, left_at, invited_by)
           VALUES (?, ?, ?, ?, 'PENDING', ?, NULL, ?)
           ON CONFLICT(conversation_id, user_id) DO UPDATE SET
             left_at = NULL, acceptance_status = 'PENDING', invited_by = excluded.invited_by,
             -- A return starts as the server says: the closed row may
             -- carry the admin role it had before it left.
             role = excluded.role,
             -- An invitation is not an acceptance (migration 0171).
             accepted_seq = NULL`,
          [
            str(own.participant_id) ?? `${cid}:${selfUserId}`,
            cid,
            selfUserId,
            rejoin.role,
            str(own.joined_at) ?? requestedAt,
            str(own.invited_by),
          ],
        );
        tx.emit(`participants_changed:${cid}`);
        tx.emit(PARTICIPANT_ROWS_PROJECTED, { conversationId: cid });
        tx.emit("conversations_changed", { conversationId: cid });
        return "closed" as const;
      }

      // Register the conversation's topic in local_sync_state, at 0 — what makes
      // a later boot subscribe to it if this run is interrupted before it ends.
      // Its cursor is NOT seeded here: that is the run's, at
      // the lowest tip any page reported, after the last page. setLastSeq is
      // MAX-guarded, so this never lowers a cursor a live delta advanced.
      await infra.syncStateRepo.setLastSeq(`conversation/${cid}`, 0, tx);

      // What the snapshot proved this device holds of the conversation, claimed before its rows so each lands inside it: the newest
      // messages up to the tip the server read them at. Without it the rows
      // would be held but contiguous with nothing, and the chat would draw a
      // boundary under each one.
      const covered = page.message_ranges?.[cid];
      if (covered) await claimMessageRange(tx, cid, covered.from_seq, covered.to_seq);

      for (const m of messagesByConv.get(cid) ?? []) {
        const messageId = str(m.message_id);
        const senderId = str(m.sender_id);
        if (!messageId || !senderId) continue;
        const row = serverMessageInput(m, messageId, cid, senderId);
        if (!(await writeSyncedMessage(infra, row, tx, anchorRaises))) continue;
      }

      for (const p of participantsByConv.get(cid) ?? []) {
        const participantId = str(p.participant_id);
        const userId = str(p.user_id);
        // A participant row always has both. A snapshot row without them is
        // malformed — an error, not a row to skip: skipped, a member
        // the server holds would silently be missing here.
        if (!participantId || !userId) {
          throw new Error(
            `backfillSnapshot (participants): a participant row of conversation ${cid} carries no ${participantId ? "user_id" : "participant_id"}`,
          );
        }
        // The seq the membership stands at: stamped on every server row,
        // so a row without one is malformed — thrown, as a row
        // without its id is, and never written unordered.
        const participantSeq = seqNum(p.server_seq);
        if (participantSeq === null) {
          throw new Error(
            `backfillSnapshot (participants): the row of ${userId} in conversation ${cid} carries no server_seq`,
          );
        }
        const row: ParticipantSyncInput = {
          participant_id: participantId,
          conversation_id: cid,
          user_id: userId,
          role: snapshotRole(p, cid, "participants") as ParticipantRow["role"],
          acceptance_status: acceptanceStatusOf(p.acceptance_status),
          joined_at: str(p.joined_at) ?? new Date().toISOString(),
          left_at: str(p.left_at),
          invited_by: str(p.invited_by),
          requested_by: str(p.requested_by),
          // No read time is served: read state is a position.
          last_read_at: null,
          last_read_message_id: str(p.last_read_message_id),
          // Where the cursor stands. This device is new or behind, so the
          // message the cursor names is often not among what it holds — under
          // the history floor in a direct chat or private group. Without the
          // position every such conversation counted nothing unread.
          last_read_seq: seqNum(p.last_read_seq),
          // The member's join floor: unread counts only what stands past it.
          join_seq: seqNum(p.join_seq),
          last_seen_reaction_at: str(p.last_seen_reaction_at),
          last_seen_mention_at: str(p.last_seen_mention_at),
          // Settled below, beside the row: a snapshot states the flag as a
          // state, which the live rule for the flag cannot take.
          ghost_trail_exempt: null,
          server_seq: participantSeq,
        };
        // Ordered like every event: the row's seq is
        // the seq of the last change to its membership or role, so a change
        // missed offline lands, and nothing at or below what this device applied
        // changes it.
        await infra.participantRepo.upsertFromSync(row, tx);
        // Whether this member lifted Ghost Trail here. It reaches a
        // device that learns the group from this page in no other way: the
        // event that carried the grant is behind the cursor seeded below, and
        // the live handler needs the viewer to have seen the member first.
        // Said by every row `SELECT p.*` returns, so a row without it is
        // malformed, not "nobody": thrown, as a row without its id is.
        if (typeof p.ghost_trail_exempt !== "number") {
          throw new Error(
            `backfillSnapshot (participants): the row of ${userId} in conversation ${cid} carries no ghost_trail_exempt`,
          );
        }
        await infra.participantRepo.settleGhostTrailExemptFromSnapshot(
          cid,
          userId,
          p.ghost_trail_exempt === 1,
          row.server_seq,
          tx,
        );
      }

      // THE LIST IS COMPLETE: whoever it leaves out had left by the tip it was read at.
      if (participantLists.has(cid)) {
        await closeMembersTheListLeftOut(infra, tx, {
          conversationId: cid,
          selfUserId,
          listed: participantsByConv.get(cid) ?? [],
          tip: page.topic_tips?.[`conversation/${cid}`],
        });
      }

      for (const r of receiptsByConv.get(cid) ?? []) {
        if (!str(r.receipt_id) || !str(r.message_id)) continue;
        await infra.receiptRepo.upsertFromSync(
          { ...r, server_seq: seqNum(r.server_seq) } as unknown as ReceiptRow,
          tx,
        );
      }

      for (const rx of reactionsByConv.get(cid) ?? []) {
        await applySyncedReaction(infra, rx, cid, tx);
      }

      if (bansByConv) {
        if (banLists.has(cid)) {
          // An owner or admin: the list the server states replaces what is held, and the
          // group's admins' topic is followed (its cursor is seeded by the run's tips).
          await infra.groupBanRepo.replaceForConversation(
            cid,
            (bansByConv.get(cid) ?? []).map(b => banRowOf(b, cid)),
            tx,
          );
          // Registered at the tip the page read the list and the requests at: a topic at 0
          // replays a week of approvals over a member list this page already states, and
          // one of a member who left since seats them again. A page that could not read
          // the topic registers it at 0 (`members_stated_seq` holds the line there).
          // MUTATION: at 0 — the replay races the snapshot's own seeding after the last page.
          const adminsTip = page.topic_tips?.[groupAdminsTopic(cid)];
          await startAdminTopic(tx, cid, typeof adminsTip === "number" ? adminsTip : 0);
        } else {
          // Not an admin of this group (any more): nothing of its ban list stays.
          await endAdminTopic(tx, cid, selfUserId);
        }
      }
      // The group's open join requests: admins-only data, as its bans.
      if (requestsByConv) {
        if (requestLists.has(cid)) {
          // An owner or admin: what the server states replaces the others' open
          // requests this device holds. Those it does not list are closed — at or
          // below the conversation's tip this page read them at; a request opened
          // after it is newer than what the page can say, and stays. The device's
          // own request is never touched.
          const listed = (requestsByConv.get(cid) ?? []).map(r => joinRequestRowOf(r, cid));
          for (const row of listed) await infra.participantRepo.upsertFromSync(row, tx);
          const tip = page.topic_tips?.[`conversation/${cid}`];
          if (typeof tip === "number") {
            await dropOthersOpenJoinRequests(tx, {
              conversationId: cid,
              selfUserId,
              keep: listed.map(r => r.user_id),
              atOrBelowSeq: tip,
            });
          } else {
            // No tip read with the conversation: nothing proves which held request
            // closed before the read, so none is dropped (the listed ones landed).
            logger.warn("backfill.join_requests_without_tip", { conversationId: cid });
          }
        } else {
          // No admin of this group: no other person's open request stays here
          // (and a device that stored one from the group's topic in an earlier build
          // is cleaned).
          await dropOthersOpenJoinRequests(tx, { conversationId: cid, selfUserId });
        }
      }
      // Pinned MESSAGES first (so the banner has the row even if the pin
      // predates the recent-N window), then the chat-wide message_pins. Both are
      // idempotent (upsertFromSync) — a pinned message already in the message set
      // is a no-op; the message.pinned apply path stays the live source of truth.
      for (const pm of pinnedMessagesByConv.get(cid) ?? []) {
        const pmId = str(pm.message_id);
        const pmSender = str(pm.sender_id);
        if (!pmId || !pmSender) continue;
        const pmRow: SyncedMessage = {
          message_id: pmId,
          conversation_id: cid,
          sender_id: pmSender,
          encrypted_content: str(pm.encrypted_content) ?? "",
          content_type: str(pm.content_type) ?? "TEXT",
          reply_to_message_id: str(pm.reply_to_message_id),
          is_forwarded: bool(pm.is_forwarded),
          forwarded_from_message_id: str(pm.forwarded_from_message_id),
          metadata: str(pm.metadata),
          encryption_version: num(pm.encryption_version) ?? 3,
          sent_at: str(pm.sent_at) ?? new Date().toISOString(),
          edited_at: str(pm.edited_at),
          deleted_at: str(pm.deleted_at),
          is_edited: bool(pm.is_edited),
          server_seq: seqNum(pm.server_seq) ?? 0,
          created_seq: seqNum(pm.created_seq),
          server_timestamp: messageServerTimestamp(pm),
          version_id: eventVersionOf(pm),
          unpinned_attachments: unpinnedOf(pm),
        };
        // A pinned message is a message: OPENED and written by the one writer
        // every non-live path goes through, so it owes — and gets — what the
        // message loop above gets. It used to be upserted raw: a
        // direct row stayed an unopened fan-out that nothing ever reopened.
        await writeSyncedMessage(infra, pmRow, tx, anchorRaises);
      }
      for (const mp of messagePinsByConv.get(cid) ?? []) {
        if (!str(mp.pin_id)) continue;
        await infra.messagePinRepo.upsertFromSync(mp as unknown as MessagePinRow, tx);
      }
    });
    for (const raise of anchorRaises) await raise();
    if (outcome === "closed") continue;

    // Subscribed once its cursor is seeded, after the last page
    // (`finishSnapshotRun`): a catch-up now would pull the conversation from 0.
    held.conversations.add(cid);
  }

  // Rows held for a conversation that this page (or an earlier one) reopened.
  await releaseHeldRows(infra, held);

  // The per-row upsert emits already refreshed each conversation as it committed;
  // a final coarse signal ensures the chat list re-queries once more.
  infra.emitter.emit("conversations_changed");

  return page.cursor;
}

/**
 * Page 0's list of the conversations where this account's own row still stands closes the own
 * pending rows it leaves out (`ownPendingClosed.ts`): only the rows read before the call, and
 * only when the page carries the list — an absent key closes nothing.
 */
async function closeOwnPendingRowsEnded(
  page: BackfillPage,
  infra: Infra,
  selfUserId: string,
  requestedAt: string,
  held: HeldRows,
): Promise<void> {
  const before = held.ownPendingBefore;
  // Judged against page 0's answer alone, whatever it carries.
  held.ownPendingBefore = null;
  // MUTATION: an absent key read as `[]` — a page of an older server closes every pending row.
  if (before === null || !Array.isArray(page.own_open_conversations)) return;
  const listed = page.own_open_conversations;
  // Each close emits for its own conversation (markLeftLocal): the lists re-read from it.
  const { closed, keptForOwnRequest, requestsMayBeAnswered } = await infra.db.runInTransaction(tx =>
    closeOwnPendingTheListLeftOut(tx, infra, {
      selfUserId,
      before,
      listed,
      requestedAt,
      leftAt: new Date().toISOString(),
    }),
  );
  if (closed > 0 || keptForOwnRequest > 0) {
    logger.info("backfill.own_pending_closed", { closed, keptForOwnRequest });
  }
  // An own request that may have been answered around the list's read: its answer rides the
  // requests topic, so that cursor is seeded nowhere this run, and what was not settled is not
  // stepped over.
  // MUTATION: the topic seeded anyway — a refusal of that request skipped, the row pending for good.
  if (requestsMayBeAnswered) {
    held.tips = addPageTips(held.tips, { topic_tips_unread: [`user/${selfUserId}/requests`] });
  }
}

/**
 * A group whose member list the page states completely (`participant_lists`): the members this
 * device holds active that it does not name are closed at the conversation's tip, and the tip is
 * recorded as the seq a whole list was read at (`members_stated_seq`). Only when the page lists
 * this account itself as an accepted member there — a requester is served its own row alone, and
 * its list is never complete — and only with a tip: no tip proves which held member left before
 * the read, and unknown is not "left".
 */
async function closeMembersTheListLeftOut(
  infra: Infra,
  tx: Tx,
  input: { conversationId: string; selfUserId: string; listed: Row[]; tip: number | undefined },
): Promise<void> {
  const { conversationId, selfUserId, listed, tip } = input;
  const own = listed.find(p => str(p.user_id) === selfUserId);
  // MUTATION: the own row not required — a requester's one-row page closes every member it held.
  if (!own || acceptanceStatusOf(own.acceptance_status) !== "ACCEPTED" || str(own.left_at)) {
    logger.warn("backfill.member_list_not_own", { conversationId });
    return;
  }
  if (typeof tip !== "number") {
    logger.warn("backfill.member_list_without_tip", { conversationId });
    return;
  }
  const keep = listed.map(p => str(p.user_id)).filter((id): id is string => id !== null);
  const closed = await closeUnlistedMembers(tx, infra.participantRepo, {
    conversationId,
    selfUserId,
    keep,
    atOrBelowSeq: tip,
    leftAt: new Date().toISOString(),
  });
  await recordMembersStated(tx, conversationId, tip);
  if (closed.length > 0) {
    logger.info("backfill.members_closed", { conversationId, closed: closed.length, tip });
  }
}

// ── Resumable backfill runner ───────────────────────────────
// Where the initial snapshot stands is kept in the account's own database
// (`SnapshotMarksRepository`): done, the resume point with what its pages
// reported, and the members converged once. They are written in the
// transactions that write what they say, and live as long as the database.

/**
 * The reports of the pages an interrupted run already applied, for the run
 * that resumes it; none for a run from 0. A stored report that cannot be read
 * is not guessed at: the run seeds from what its own pages report, and what
 * the lost pages covered is pulled from 0 — except a topic one of them read
 * at a LOWER tip, which no later page can know. So an unreadable report makes
 * the run seed nothing, rather than seed too far.
 */
function loadRunTips(resume: { cursor: number; tips: string } | null): BackfillTips {
  if (resume === null) return emptyBackfillTips();
  try {
    const parsed = JSON.parse(resume.tips) as BackfillTips | null;
    if (parsed && typeof parsed.lowest === "object" && Array.isArray(parsed.unread)) {
      return parsed;
    }
  } catch {
    /* unreadable: below */
  }
  logger.warn("backfill.resume_without_tips", { startCursor: resume.cursor });
  return { lowest: {}, unread: [ALL_TOPICS_UNREAD] };
}

/** In `unread`, every topic: an interrupted run whose earlier reports are lost. */
const ALL_TOPICS_UNREAD = "*";

/**
 * Seed every cursor the run may, once, after its last page:
 * each topic some page reported and none failed to read, at the lowest tip any
 * page reported — never a conversation erased from this device. Then the
 * conversations it wrote are subscribed, their catch-up starting from that
 * cursor, and the boot's initial sync is released.
 *
 * `settle` runs inside the seed's transaction, after the seeds: what the run
 * states about itself (finished, done, members stated) commits or rolls back
 * with the cursors it describes.
 */
export async function finishSnapshotRun(
  infra: Infra,
  held: HeldRows,
  settle?: (tx: Tx) => Promise<void>,
): Promise<void> {
  const everything = held.tips.unread.includes(ALL_TOPICS_UNREAD);
  const seeds = everything ? [] : seedsOf(held.tips);
  const closed = new Set<string>();
  await infra.db.runInTransaction(async tx => {
    for (const { topic, seq } of seeds) {
      const cid = conversationOfTopic(topic);
      if (cid && (await isConversationClosed(tx, cid))) {
        closed.add(cid);
        continue;
      }
      await infra.syncStateRepo.setLastSeq(topic, seq, tx);
    }
    if (settle) await settle(tx);
  });
  logger.info("backfill.cursors_seeded", {
    seeded: seeds.length - closed.size,
    unread: held.tips.unread.length,
  });
  for (const cid of held.conversations) {
    if (!closed.has(cid)) infra.syncEngine.subscribeTopic(`conversation/${cid}`, { catchUp: true });
  }
  // The cursors are seeded. Nothing in the app waits on this signal today; it
  // goes out with emitImmediate (NOT emit) so that a waiter is never held: the
  // backfill runs inside a coalescing batch, and a plain emit would keep it
  // until the batch ended.
  infra.emitter.emitImmediate("initial_backfill_seeded");
}

// Runaway guard on the page loop. Resumable, so even a pathological account past
// this many pages completes ACROSS sessions instead of being silently truncated
// (a hard page cap once marked a partial run done, and the remainder was lost
// beyond retention). On hitting the bound the resume point stays, so the next
// connect resumes.
const BACKFILL_PAGE_BOUND = 500;

/**
 * Shared page loop: fetch `sync.backfill` from `from.cursor`, apply each page,
 * and for the initial run (`initial`) note the resume point after each committed
 * page. The whole run is wrapped in ONE coalescing batch so a first sign-in lands
 * the chat list in a single paint instead of flashing it in conversation-by-
 * conversation. `initial_backfill_seeded` uses emitImmediate, so that signal
 * is never trapped inside this batch.
 *
 * Returns the final cursor (null = fully drained), pages applied, and whether a
 * `shouldContinue` cancel interrupted it mid-flight.
 */
async function backfillFrom(
  infra: Infra,
  userId: string,
  from: { cursor: number; tips: BackfillTips },
  opts: { shouldContinue?: () => boolean; initial?: boolean } = {},
): Promise<{ cursor: number | null; pages: number; interrupted: boolean }> {
  const { authRpcInvoke } = await import("@/auth/authRpc");
  let cursor: number | null = from.cursor;
  let pages = 0;
  let interrupted = false;
  // Which device is asking: its history floor is part of the answer.
  const deviceId = await historyDeviceId(infra.devicePrekeySecretRepo);
  const held = newHeldRows(from.tips);
  await infra.emitter.runCoalesced(async () => {
    while (cursor !== null && pages < BACKFILL_PAGE_BOUND) {
      if (opts.shouldContinue && !opts.shouldContinue()) {
        interrupted = true;
        return;
      }
      // What this device holds open and pending, read BEFORE page 0 is asked for: the list it
      // carries is judged against rows from before the server's read, never after.
      if (cursor === 0) held.ownPendingBefore = await readOwnPendingRows(infra.db, userId);
      const requestedAt = new Date().toISOString();
      const page = await authRpcInvoke<
        { cursor: number; messages_per_conversation: number; device_id: string },
        BackfillPage
      >("sync.backfill", { cursor, messages_per_conversation: 200, device_id: deviceId });
      if (opts.shouldContinue && !opts.shouldContinue()) {
        interrupted = true;
        return;
      }
      cursor = await applyBackfillPage(page, infra, userId, requestedAt, held);
      pages++;
      if (opts.initial && cursor !== null) {
        // The page's rows committed (one transaction per conversation); now the
        // fact "the pages up to here are in, and this is what they reported",
        // cursor and reports in ONE commit: a run that resumes seeds at the
        // lowest tip of EVERY page. A kill between re-applies one page
        // (idempotent). A failure fails the run by name; the next connect
        // resumes from the last committed point.
        // MUTATION: cursor and reports in two commits — a kill between resumes
        //   past a page whose lower tip is lost, and seeds too far.
        const resumeAt = cursor;
        const tipsJson = JSON.stringify(held.tips);
        await infra.db.runInTransaction(tx => noteSnapshotResume(tx, resumeAt, tipsJson));
      }
    }
  });
  // The last page is in: every cursor the run may seed, once, at the lowest tip
  // any page reported. An interrupted run seeds nothing; it
  // resumes with what its pages reported so far.
  if (!interrupted && cursor === null) {
    // With the seeds, in their transaction: the restore cover's fact, the members
    // converged (a run that stated their lists), and — the initial run only —
    // done. All commit with the cursors they describe, or none does.
    // MUTATION: done written in its own commit after the seed — a failure between
    //   leaves seeded cursors with no done, or done with no seeded cursors.
    await finishSnapshotRun(infra, held, async tx => {
      await noteRestoreSnapshot(tx, userId, { atMs: Date.now(), error: null });
      if (held.membersStated) await noteMembersStated(tx);
      if (opts.initial) await noteSnapshotDone(tx, Date.now());
    });
  }
  return { cursor, pages, interrupted };
}

/**
 * Whether this account's initial snapshot has been applied in full on this
 * device: the done mark the initial run's seed transaction writes, in the
 * account's own database. Rejects when the mark cannot be read: "not read" is
 * not "not done".
 */
export async function isInitialBackfillDone(db: {
  get: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
}): Promise<boolean> {
  return (await readSnapshotMarks(db)).done;
}

/** How the initial backfill this caller ran or joined ended. */
export type InitialBackfillOutcome = "done" | "incomplete";

/**
 * Initial device backfill — RESUMABLE and account-switch-safe. Runs once to
 * completion per database, and survives interruption: after each applied page
 * the resume point is committed in the database, so a run cancelled by a fast
 * account-switch (or a crash) RESUMES from the last applied page rather than
 * restarting at 0, and done is written only with the seed of a run that drained
 * every page. Safe to call repeatedly — the done mark and the module in-flight
 * guard collapse duplicates. Answers "done", or "incomplete" for a run that was
 * interrupted, stopped at the page bound, or failed.
 */
const initialBackfillRuns = new Map<string, Promise<InitialBackfillOutcome>>();
export function runInitialBackfill(
  infra: Infra,
  userId: string,
  shouldContinue: () => boolean = () => true,
): Promise<InitialBackfillOutcome> {
  // A second caller JOINS the run in flight and settles with it. It
  // used to return at once, so a trigger that asked "is the snapshot in?" and
  // got a return while another trigger was still reading it went on to pull
  // every topic from 0 under the snapshot.
  const running = initialBackfillRuns.get(userId);
  if (running) return running;
  const run = performInitialBackfill(infra, userId, shouldContinue).finally(() => {
    initialBackfillRuns.delete(userId);
  });
  initialBackfillRuns.set(userId, run);
  return run;
}

async function performInitialBackfill(
  infra: Infra,
  userId: string,
  shouldContinue: () => boolean,
): Promise<InitialBackfillOutcome> {
  // The read connection first: a finished database answers without waiting on
  // the write lane. "Not done" there is confirmed on the write connection, which
  // sees what this process committed by now: the read connection can lag it.
  // MUTATION: the read connection's "not done" trusted — a run that just finished
  //   is read as not done, and the whole account downloaded again.
  if ((await readSnapshotMarks(infra.db)).done) return "done";
  const marks = await readSnapshotMarksFresh(infra.db);
  if (marks.done) return "done";
  try {
    // Resume from the committed resume point if a prior run was interrupted, else 0.
    const { cursor, pages, interrupted } = await backfillFrom(
      infra,
      userId,
      { cursor: marks.resume?.cursor ?? 0, tips: loadRunTips(marks.resume) },
      { shouldContinue, initial: true },
    );

    if (interrupted) {
      // Account-switch / cancel mid-flight. The committed resume point stays →
      // the next connect resumes from here.
      logger.info("backfill.interrupted", { pages, resumeCursor: cursor });
      return "incomplete";
    }
    if (cursor !== null) {
      // Hit the page bound without draining (pathological account size). The
      // resume point stays, so the next connect resumes; NEVER done on a partial run.
      logger.warn("backfill.page_bound_hit_resumable", { pages, cursor });
      return "incomplete";
    }
    logger.info("backfill.complete", { pages });
    return "done";
  } catch (err) {
    // Non-fatal: the resume point stays, so the next connect resumes. Live
    // sync.deltas still fills the trailing window in the meantime.
    logger.warn("backfill.failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    // The restore cover ends on it by name — only a failure the next connect will
    // not cure; offline or a timeout keeps the cover waiting for the network.
    // MUTATION: every throw recorded — an offline phone reads "not fully restored".
    const named = snapshotFailureOf(err);
    if (named === null) return "incomplete";
    await infra.db
      .runInTransaction(tx => noteRestoreSnapshot(tx, userId, { atMs: Date.now(), error: named }))
      .catch(noteErr =>
        logger.warn("backfill.restore_note_failed", {
          error: noteErr instanceof Error ? noteErr.message : String(noteErr),
        }),
      );
    return "incomplete";
  }
}

/**
 * What a failed snapshot run says to the restore cover: null for a failure
 * the next connect cures (offline, a timeout, the gateway starting: a retryable `RpcError`), so
 * the cover keeps waiting for the network; otherwise the failure's name.
 */
export function snapshotFailureOf(err: unknown): string | null {
  if (err instanceof RpcError) return err.retryable ? null : err.code;
  return err instanceof Error && err.name !== "Error" ? err.name : "SNAPSHOT_FAILED";
}

/**
 * Forced full re-backfill for GAP RECOVERY: when `sync.deltas`
 * reports the cursor is behind the 7d retention window, re-fetch the durable
 * current state from cursor 0 and re-seed every topic cursor at the lowest tip
 * the pages' own reads saw (`topic_tips`), recovering the
 * pruned events' effect without replaying them. Distinct from the initial backfill (marker-gated, resumable):
 * this is a forced, on-demand re-sync that does NOT touch the initial-done
 * marker. A module-level in-flight run collapses a burst of per-topic gap
 * reports (one foreground fullSync can raise several) into ONE backfill, and
 * each report is answered by that run: a caller that asks while it runs learns
 * when its cursors were seeded, not before (and not that the run failed: the
 * caller that started it is told that).
 */
let gapBackfillInFlight: Promise<void> | null = null;
export function runBackfill(infra: Infra, userId: string): Promise<void> {
  // A report met by a run in flight is answered when that run ends, and never
  // with its failure: the run's own caller says that, once per run, not once
  // per topic that joined it.
  // MUTATION: answered at once — before the run seeded the cursor its topic
  // waits on; or with the failure — one failed run said for every topic.
  if (gapBackfillInFlight) return gapBackfillInFlight.catch(() => undefined);
  const run = (async () => {
    try {
      await backfillFrom(infra, userId, { cursor: 0, tips: emptyBackfillTips() });
    } finally {
      gapBackfillInFlight = null;
    }
  })();
  gapBackfillInFlight = run;
  return run;
}

/**
 * ONCE PER DEVICE after the update that converges absences: a device that already holds a
 * group's departed members as active (a sign-out across a departure, a week away, an admins'
 * topic replayed over a later link) heals without anyone opening the group. Each group this
 * account is an accepted member of, as this device holds it, is read whole and converged
 * (`reconcile`: `conversation.participants-snapshot`, which every server already answers) — one
 * read per group, never a whole snapshot. Run only when this account's initial snapshot is
 * complete (otherwise that run states the lists itself). The mark is written once every group was
 * read; a read that failed (offline) leaves it unwritten, and the next start asks again — for
 * the groups alone. Answers whether it ran.
 * MUTATION: a whole snapshot again — every start against a server that states no lists runs one.
 */
export async function runMembersSnapshotOnce(
  infra: Infra,
  userId: string,
  reconcile: (conversationId: string) => Promise<void>,
): Promise<boolean> {
  if ((await readSnapshotMarks(infra.db)).membersStated) return false;
  // Confirmed on the write connection: the read connection can lag the commit of
  // the run that just stated the lists, or finished the snapshot.
  // MUTATION: the read connection's answer trusted — every group read again right
  //   after a run that stated them.
  const marks = await readSnapshotMarksFresh(infra.db);
  if (marks.membersStated || !marks.done) return false;
  const groups = await infra.db.getAll<{ conversation_id: string }>(
    `SELECT c.conversation_id FROM conversations c
       JOIN conversation_participants me
         ON me.conversation_id = c.conversation_id AND me.user_id = ?
      WHERE c.conversation_type = 'GROUP' AND c.seq_domain = 'server' AND c.deleted_at IS NULL
        AND me.left_at IS NULL AND me.acceptance_status = 'ACCEPTED'`,
    [userId],
  );
  logger.info("backfill.members_converge_once", { groups: groups.length });
  let failed = 0;
  for (const g of groups) {
    try {
      await reconcile(g.conversation_id);
    } catch (err) {
      failed += 1;
      logger.warn("backfill.members_converge_failed", {
        conversationId: g.conversation_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // MUTATION: written whatever failed — a group read while offline is never converged.
  // A failed write is not swallowed: the job's own failure handler names it, and
  // the next start asks again.
  if (failed === 0) await infra.db.runInTransaction(tx => noteMembersStated(tx));
  return true;
}

/**
 * One answer of `messages.history`: the messages of a positional interval of
 * the conversation, and the interval itself.
 *
 * `from_seq`/`to_seq` is the server's statement that EVERY message of the
 * conversation in [from_seq, to_seq] that this member may read is in
 * `messages`; `from_seq = 0` is the start. `to_seq = from_seq - 1` is an
 * interval with nothing in it (asked for what lies past the newest message).
 */
export interface MessageHistoryPage {
  messages?: Row[];
  receipts?: Row[];
  reactions?: Row[];
  message_pins?: Row[];
  pinned_messages?: Row[];
  from_seq?: number;
  to_seq?: number;
}

/**
 * Run in a history page's transaction after its rows, with the interval the
 * page covered (null for none) — see `fetchHistoryPage`.
 */
export type HistoryPageSettle = (tx: Tx, covered: SeqRange | null) => Promise<void>;

/** The interval a page covers, or null for an empty one; a page without one is refused. */
function pageInterval(conversationId: string, page: MessageHistoryPage): SeqRange | null {
  const from = page.from_seq;
  const to = page.to_seq;
  if (typeof from !== "number" || typeof to !== "number") {
    // Not "covers nothing": a page that does not say what it covers cannot be
    // written as covering anything, and its rows would be drawn against
    // neighbours nobody said they are next to.
    throw new Error(
      `messages.history for ${conversationId} answered without the interval it covers`,
    );
  }
  if (to === from - 1) return null;
  return { from, to };
}

/**
 * Apply one `messages.history` page (scroll-back) into local
 * SQLite. Reuses the EXACT row shapes + repo primitives as the initial backfill,
 * so an older page is byte-identical to what a live re-query produces (zero
 * drift, local-first: written locally, rendered from local). Returns the count
 * of messages applied.
 *
 * The interval the server stated is claimed in the same transaction, FIRST, so
 * each row lands inside it.
 */
export async function applyMessageHistoryPage(
  infra: Infra,
  conversationId: string,
  page: MessageHistoryPage,
  settle?: HistoryPageSettle,
): Promise<number> {
  const messages = page.messages ?? [];
  const receipts = page.receipts ?? [];
  const reactions = page.reactions ?? [];
  const messagePins = page.message_pins ?? [];
  const pinnedMessages = page.pinned_messages ?? [];
  const interval = pageInterval(conversationId, page);
  if (
    !interval &&
    !settle &&
    messages.length === 0 &&
    messagePins.length === 0 &&
    pinnedMessages.length === 0
  ) {
    return 0;
  }
  // Raised after the commit, never inside it.
  const historyAnchors: Array<() => Promise<void>> = [];
  let closed = false;
  await infra.db.runInTransaction(async tx => {
    // Erased from this device: a history page writes nothing — and
    // opens nothing first, which would spend a one-time prekey for a row the
    // upsert refuses. A page carries no membership, so it cannot reopen one.
    if (await isConversationClosed(tx, conversationId)) {
      closed = true;
      return;
    }
    if (interval) await claimMessageRange(tx, conversationId, interval.from, interval.to);
    // Pinned MESSAGES first (banner needs the row even for an off-window
    // pin), then the page, then chat-wide message_pins. All idempotent upserts.
    for (const pm of pinnedMessages) {
      const pmId = str(pm.message_id);
      const pmSender = str(pm.sender_id);
      if (!pmId || !pmSender) continue;
      const pmRow: SyncedMessage = {
        message_id: pmId,
        conversation_id: conversationId,
        sender_id: pmSender,
        encrypted_content: str(pm.encrypted_content) ?? "",
        content_type: str(pm.content_type) ?? "TEXT",
        reply_to_message_id: str(pm.reply_to_message_id),
        is_forwarded: bool(pm.is_forwarded),
        forwarded_from_message_id: str(pm.forwarded_from_message_id),
        metadata: str(pm.metadata),
        encryption_version: num(pm.encryption_version) ?? 3,
        sent_at: str(pm.sent_at) ?? new Date().toISOString(),
        edited_at: str(pm.edited_at),
        deleted_at: str(pm.deleted_at),
        is_edited: bool(pm.is_edited),
        server_seq: seqNum(pm.server_seq) ?? 0,
        created_seq: seqNum(pm.created_seq),
        server_timestamp: messageServerTimestamp(pm),
        version_id: eventVersionOf(pm),
        unpinned_attachments: unpinnedOf(pm),
      };
      // The third writer of a pinned row, through the same writer as the rest.
      await writeSyncedMessage(infra, pmRow, tx, historyAnchors);
    }
    for (const m of messages) {
      const messageId = str(m.message_id);
      const senderId = str(m.sender_id);
      if (!messageId || !senderId) continue;
      const row = serverMessageInput(m, messageId, conversationId, senderId);
      if (!(await writeSyncedMessage(infra, row, tx, historyAnchors))) continue;
    }
    for (const r of receipts) {
      if (!str(r.receipt_id) || !str(r.message_id)) continue;
      await infra.receiptRepo.upsertFromSync(
        { ...r, server_seq: seqNum(r.server_seq) } as unknown as ReceiptRow,
        tx,
      );
    }
    for (const rx of reactions) {
      await applySyncedReaction(infra, rx, conversationId, tx);
    }
    for (const mp of messagePins) {
      if (!str(mp.pin_id)) continue;
      await infra.messagePinRepo.upsertFromSync(mp as unknown as MessagePinRow, tx);
    }
    // What the page settles, with the rows it wrote.
    if (settle) await settle(tx, interval);
  });
  if (closed) return 0;
  for (const raise of historyAnchors) await raise();
  return messages.length;
}
