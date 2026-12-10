/**
 * useSummaries — local-first wrapper.
 * Reads summaries from local SQLite. Subscribes to local change topics
 * (conversations_changed, messages_changed:*) for reactive updates.
 * Decryption is best-effort with a small in-memory cache.
 */

import type { Conversation, Message, User } from "@/db/types";
import { messageVersionKey } from "@/shared/messageVersionKey";
import { CHAT_LIST_TIE_BREAK_SQL, spliceSummaryRow } from "@/shared/chatListOrder";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { isPresenceOnline, useNowTick } from "./presenceFreshness";
import { useInfraTick } from "./useInfraReactivity";
import { markAsRead as markAsReadUseCase } from "@/core/use-cases/messages";
import { logger } from "@/infrastructure/logger";
import { unreadReactionCountSql } from "@/data/sql/unreadReactions";
import { pastReadPositionSql } from "@/data/sql/unreadMessages";
import { CatchUpCoalescer } from "@/shared/catchUpCoalescer";
import {
  MAILBOX_CATCH_UP_COMMITTED,
  MAILBOX_CATCHING_UP,
  MAILBOX_ORIGIN,
  mailboxCatchingUpNow,
} from "@/infrastructure/delivery/mailboxCatchUp";
import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import { HISTORY_LOCKED_TOPIC, HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "./historyLocked";
import {
  decryptedTextGeneration,
  onDecryptedTextDropped,
  summariesWithoutText,
  textDroppedSince,
} from "./decryptedText";

export interface ConversationSummary {
  conversation: Conversation;
  lastMessage: Message | null;
  lastMessageDecrypted?: string | null;
  decryptionFailed?: boolean;
  /**
   * The last message's preview waits for the account's history to unlock:
   * not a failure. The list reads again when the history vault opens.
   */
  previewLocked?: boolean;
  /**
   * The history vault is opening again (the app is back, its read not answered yet): the preview
   * line stays empty, as before any preview is opened, never "locked". The opening reads again.
   */
  previewOpening?: boolean;
  unreadCount: number;
  unreadReactionCount: number;
  lastReactionEmoji?: string | null;
  unreadMentionCount: number;
  participants: User[];
  otherUser?: User;
  typingUsers: User[];
  isOnline?: boolean;
  isMuted?: boolean;
  mutedUntil?: string;
  isPinned?: boolean;
  pinnedAt?: string;
  /**
   * The conversation's creation ran out of attempts and waits for the next start. Read from the outbox row (`conversationsWithParkedCreation`), the
   * one place that says it: a message carries its own parked mark and a group
   * with none has nowhere else to show it. Not "pending" (a creation on its way)
   * and not a refusal (that rolls the conversation back).
   */
  creationParked: boolean;
}

interface UseSummariesOptions {
  userId: string;
  limit?: number;
  sortBy?: "lastMessage" | "unreadCount" | "name";
  includeArchived?: boolean;
}

export interface UseSummariesReturn {
  summaries: ConversationSummary[];
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
  silentRefresh: () => Promise<void>;
  markAsRead: (conversationId: string) => Promise<void>;
  totalUnread: number;
  onlineCount: number;
}

/**
 * The previews opened so far, by message version: decrypted text, dropped with the rest when the
 * history vault closes (`decryptedText.ts`). Exported for the spec that measures the drop.
 */
export const summaryPreviewCache = new Map<string, string | null>();
const decryptCache = summaryPreviewCache;
/** A preview that waits for the history to unlock: never cached, never "failed". */
export const PREVIEW_LOCKED = Symbol("preview-locked");
/**
 * Closed only because the app was out of the foreground, and opening again: the preview line
 * stays empty (`previewOpening`), and the vault's opening reads the list again.
 */
export const PREVIEW_REOPENING = Symbol("preview-reopening");

// The previews are decrypted text: dropped with the rest when the vault closes (`decryptedText.ts`).
onDecryptedTextDropped(() => decryptCache.clear());

/**
 * Keep an opened preview, unless the decrypted text was dropped since the read that opened it
 * began (`began`, its `decryptedTextGeneration`): a drop is final.
 */
export function rememberSummaryPreview(key: string, preview: string, began: number): void {
  if (textDroppedSince(began)) return;
  if (decryptCache.size >= DECRYPT_CACHE_MAX) {
    const firstKey = decryptCache.keys().next().value;
    if (firstKey !== undefined) decryptCache.delete(firstKey);
  }
  decryptCache.set(key, preview);
}

const DECRYPT_CACHE_MAX = 500;

/**
 * The chat-list preview of a conversation's last message.
 *
 * Only a row this device has SEALED can be previewed: its own copy of a v2
 * message, opened through the same facade the chat window uses, so the
 * two can never disagree about how a row is read. Everything else is null —
 * a v2 group row still waiting for its sender key (the reconcile opens and
 * reseals it, and the list re-renders), and a v1 row, which no reader in this
 * build opens. Null renders as a locked preview, which is the
 * truth for all three.
 */
export async function decryptLastMessage(
  encryptedContent: string,
  conversationId: string,
  senderId: string,
  currentUserId: string,
): Promise<string | null | typeof PREVIEW_LOCKED | typeof PREVIEW_REOPENING> {
  if (!isSealedMessageContent(encryptedContent)) return null;
  try {
    return await getLocalFirstInfra().encryption.decryptMessage(encryptedContent, {
      conversationId,
      conversationType: "DIRECT",
      senderUserId: senderId,
      viewerUserId: currentUserId,
    });
  } catch (err) {
    // The history is locked: a fact of its own, not a fault in
    // this device's storage; the list reads again when the vault opens.
    if (isHistoryLocked(err)) {
      logger.debug("summaries.preview_locked", { conversationId, reopening: err.reopening });
      return err.reopening ? PREVIEW_REOPENING : PREVIEW_LOCKED;
    }
    // A sealed row that does not open is a fault in this device's own storage,
    // not a missing key — logged, and shown locked rather than blank.
    logger.warn("summaries.preview_unopened", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

interface SummaryRow {
  conversation_id: string;
  conversation_type: string;
  name: string | null;
  description: string | null;
  avatar_url: string | null;
  created_by: string;
  max_participants: number | null;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  encryption_version: number;
  settings: string | null;
  is_public: number | null;
  slug: string | null;
  last_message_id: string | null;
  last_message_conversation_id: string | null;
  last_message_content: string | null;
  last_message_sent_at: string | null;
  last_message_sender_id: string | null;
  last_message_content_type: string | null;
  last_message_metadata: string | null;
  last_message_edited_at: string | null;
  last_message_version_id: string | null;
  unread_count: number;
  unread_reaction_count: number;
  last_reaction_emoji: string | null;
  unread_mention_count: number;
  is_muted: number;
  muted_until: string | null;
  is_pinned: number;
  pinned_at: string | null;
}

interface ParticipantRow {
  conversation_id: string;
  user_id: string;
  username: string;
  display_name: string;
  bio: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  created_at: string;
  updated_at: string;
  last_seen: string | null;
  is_active: number;
  status: string;
  ghost_trail_enabled: number | null;
  screenshot_block_enabled: number | null;
  /** NULL when the row holds a profile; the named reason otherwise. */
  profile_state: string | null;
  profile_version: number | null;
  handle_verified_for: string | null;
}

/**
 * The chat-list order and the one-row splice live in `@/shared/chatListOrder`,
 * beside the query's final key (`CHAT_LIST_TIE_BREAK_SQL`): the order is total,
 * so a patched row lands exactly where a full re-query puts it.
 */

/**
 * The two aggregate counters, derived from the rendered list rather than
 * accumulated during the build — so a patch that touches one row still reports
 * totals over every row. Same rules as the full loop: a CHANNEL never
 * contributes its own unread (it reaches the total through its parent GROUP
 * rollup, and counting both double-counts every room), and only a DIRECT
 * contributes to the online count.
 */
function totalsOf(list: ConversationSummary[]): { unread: number; online: number } {
  let unread = 0;
  let online = 0;
  for (const s of list) {
    if (s.conversation.conversation_type !== "CHANNEL") unread += s.unreadCount;
    if (s.conversation.conversation_type === "DIRECT" && s.isOnline) online++;
  }
  return { unread, online };
}

export function useSummaries({ userId, limit = 100 }: UseSummariesOptions): UseSummariesReturn {
  const [summaries, setSummaries] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [totalUnread, setTotalUnread] = useState(0);
  const [onlineCount, setOnlineCount] = useState(0);
  const infraTick = useInfraTick();

  const loadingRef = useRef(false);
  const reloadDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The rendered list, mirrored so a patch can splice into it and recompute the
  // totals without waiting for a state round-trip.
  const summariesRef = useRef<ConversationSummary[]>([]);
  // Work that arrived while a read was in flight, drained when it finishes.
  const pendingPatchesRef = useRef<Set<string>>(new Set());
  const pendingFullRef = useRef(false);
  // In-chat lag: the chats list lives at app-root (SummariesProvider), so this heavy
  // aggregation was re-running on EVERY presence/reaction/receipt event even while
  // the user is inside a chat and the list is off-screen — the in-chat jank
  // (query spikes to 800ms–3.4s on a group-with-rooms, under sync-write
  // contention). When the list isn't focused we throttle reloads hard (still
  // update, just lazily — never freeze); on refocus the ChatsScreen fires an
  // immediate catch-up. `activeRef` is flipped by chatslist_focus/blur emits.
  const activeRef = useRef(true);
  const ACTIVE_DEBOUNCE_MS = 300;
  const INACTIVE_DEBOUNCE_MS = 2500;

  const load = useCallback(
    /**
     * `onlyConversationId` scopes the read to a single row and splices the
     * result into the rendered list. It is the SAME query, the same enrichment
     * and the same loop — only the WHERE is narrowed — so a patched row is
     * byte-for-byte what a full re-query would have produced for it. That is the
     * whole point: no second code path to drift out of step.
     *
     * The full read stays the drift safety net and still runs on mount, on
     * focus, on refresh, and for every event that is not scoped to one
     * conversation. A missed or failed patch self-heals on the next one.
     */
    async (silent = false, onlyConversationId?: string) => {
      if (!userId) return;
      if (loadingRef.current) {
        // A read is already in flight. Dropping this one silently is how the
        // list goes stale, so remember it and let the in-flight read drain it on
        // the way out. A pending FULL read subsumes any pending patches.
        if (onlyConversationId) pendingPatchesRef.current.add(onlyConversationId);
        else pendingFullRef.current = true;
        return;
      }
      // The drop the read began after: one that happens during it keeps none of its text.
      const began = decryptedTextGeneration();
      let infra;
      try {
        infra = getLocalFirstInfra();
      } catch {
        return;
      }

      try {
        loadingRef.current = true;
        if (!silent) setLoading(true);
        setError(null);

        const conversationData = await infra.db.getAll<SummaryRow>(
          `SELECT
            c.conversation_id,
            c.conversation_type,
            c.name,
            c.description,
            c.avatar_url,
            c.created_by,
            c.max_participants,
            c.created_at,
            c.updated_at,
            c.last_message_at,
            c.encryption_version,
            c.settings,
            c.is_public,
            c.slug,
            m.message_id as last_message_id,
            m.conversation_id as last_message_conversation_id,
            m.encrypted_content as last_message_content,
            m.sent_at as last_message_sent_at,
            m.sender_id as last_message_sender_id,
            m.content_type as last_message_content_type,
            m.metadata as last_message_metadata,
            m.edited_at as last_message_edited_at,
            m.version_id as last_message_version_id,
            COALESCE((
              SELECT COUNT(*)
              FROM messages m2
              LEFT JOIN conversation_participants cp2 ON cp2.conversation_id = m2.conversation_id AND cp2.user_id = ?
              WHERE m2.conversation_id = c.conversation_id
                AND m2.sender_id != ?
                AND m2.deleted_at IS NULL
                AND m2.created_seq > cp2.join_seq
                AND ${pastReadPositionSql("m2", "cp2")}
            ), 0) as unread_count,
            ${unreadReactionCountSql("c.conversation_id")} as unread_reaction_count,
            (
              SELECT r_e.emoji
              FROM message_reactions r_e
              INNER JOIN messages m_e ON m_e.message_id = r_e.message_id
              WHERE m_e.conversation_id = c.conversation_id
                AND m_e.sender_id = ?
                AND r_e.user_id != ?
                -- A removed reaction is a tombstone row, not one.
                AND r_e.removed = 0
                -- Same reason: without this the list can preview an emoji from
                -- a message that no longer exists.
                AND m_e.deleted_at IS NULL
              ORDER BY r_e.created_at DESC LIMIT 1
            ) as last_reaction_emoji,
            -- Mentions: messages by OTHER users whose metadata contains the
            -- current user_id inside mentioned_user_ids, sent after the
            -- per-participant last_seen_mention_at watermark. Mirrors the
            -- shape of unread_count above. Uses json_each + json_extract
            -- to verify the userId is actually inside the JSON array (not
            -- a substring false positive in some other metadata field) —
            -- the LIKE prefilter short-circuits the JSON parse on rows
            -- that obviously don't contain any mention.
            COALESCE((
              SELECT COUNT(*)
              FROM messages m_m
              LEFT JOIN conversation_participants cp_m
                ON cp_m.conversation_id = m_m.conversation_id AND cp_m.user_id = ?
              WHERE m_m.conversation_id = c.conversation_id
                AND m_m.sender_id != ?
                AND m_m.deleted_at IS NULL
                AND m_m.metadata IS NOT NULL
                AND m_m.metadata LIKE '%mentioned_user_ids%'
                AND EXISTS (
                  SELECT 1
                  FROM json_each(json_extract(m_m.metadata, '$.mentioned_user_ids'))
                  WHERE value = ?
                )
                AND (cp_m.last_seen_mention_at IS NULL
                     OR REPLACE(m_m.sent_at, ' ', 'T') > cp_m.last_seen_mention_at)
            ), 0) as unread_mention_count,
            -- muted_until is an ISO-8601 string with T + Z
            -- (new Date().toISOString(), e.g. 2026-07-09T23:00:00.000Z), so it MUST
            -- be compared against the same format. datetime('now') returns a
            -- space-separated, Z-less string (2026-07-09 22:00:00) whose char at
            -- index 10 is a space (0x20) vs the muted_until 'T' (0x54) — so
            -- muted_until always sorted greater regardless of the real time and a
            -- timed mute NEVER expired in the chats list (bell.slash badge stuck
            -- on forever after the duration passed). Match the strftime format the
            -- push-handler + getTotalUnreadCount already use so expiry works.
            CASE WHEN cm.mute_id IS NOT NULL AND (cm.muted_until IS NULL OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now')) THEN 1 ELSE 0 END as is_muted,
            cm.muted_until as muted_until,
            CASE WHEN cpin.pin_id IS NOT NULL THEN 1 ELSE 0 END as is_pinned,
            cpin.pinned_at as pinned_at
          FROM conversations c
          INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
          -- Per-conversation last message (indexed on (conversation_id, sent_at)).
          -- The GROUP rollup (preview across child rooms) is applied in JS via
          -- getChildRoomLastMessageByParentGroup — NOT with an OR/IN subquery here,
          -- which broke the index and turned this per-row lookup into a full
          -- messages scan on every reload (chat-list jank while in a conversation).
          LEFT JOIN messages m ON m.message_id = (
            SELECT message_id FROM messages
            WHERE conversation_id = c.conversation_id AND deleted_at IS NULL
            ORDER BY sent_at DESC, message_id DESC LIMIT 1
          )
          LEFT JOIN conversation_mutes cm ON cm.conversation_id = c.conversation_id AND cm.user_id = ?
          LEFT JOIN conversation_pins cpin ON cpin.conversation_id = c.conversation_id AND cpin.user_id = ?
          WHERE cp.user_id = ? AND cp.left_at IS NULL
            AND (c.status IS NULL OR c.status = 'ACTIVE')
            AND (cp.acceptance_status IS NULL OR cp.acceptance_status = 'ACCEPTED')
            ${onlyConversationId ? "AND c.conversation_id = ?" : ""}
          ORDER BY
            CASE WHEN cpin.pin_id IS NOT NULL THEN 0 ELSE 1 END,
            cpin.pinned_at DESC,
            c.last_message_at DESC,
            ${CHAT_LIST_TIE_BREAK_SQL}
          LIMIT ?`,
          [
            userId, // cp2.user_id (unread_count join)
            userId, // m2.sender_id != ? (unread_count filter)
            userId, // cp_r.user_id (unread_reaction_count join)
            userId, // m_r.sender_id = ? (reactions on my messages)
            userId, // r_u.user_id != ? (by other users)
            userId, // m_e.sender_id = ? (last reaction emoji on my messages)
            userId, // r_e.user_id != ? (by other users)
            userId, // cp_m.user_id (unread_mention_count join)
            userId, // m_m.sender_id != ? (unread_mention_count filter)
            userId, // json_each value = ? (mentioned_user_ids contains me)
            userId, // cm.user_id (mute)
            userId, // cpin.user_id (pin)
            userId, // cp.user_id (WHERE)
            // Positional: this binds the optional `c.conversation_id = ?` added
            // to the WHERE above, so it must sit between the last userId and the
            // LIMIT — exactly where the placeholder appears.
            ...(onlyConversationId ? [onlyConversationId] : []),
            limit,
          ],
        );

        const conversationIds = conversationData.map(c => c.conversation_id);
        let participantsData: ParticipantRow[] = [];
        if (conversationIds.length > 0) {
          const placeholders = conversationIds.map(() => "?").join(",");
          participantsData = await infra.db.getAll<ParticipantRow>(
            `SELECT
              cp.conversation_id,
              u.user_id,
              u.username,
              u.display_name,
              u.bio,
              u.profile_picture_url,
              u.avatar_encryption_key,
              u.created_at,
              u.updated_at,
              u.last_seen,
              u.is_active,
              u.status,
              u.ghost_trail_enabled,
              u.screenshot_block_enabled,
              u.profile_state,
              u.profile_version,
              u.handle_verified_for
            FROM users u
            INNER JOIN conversation_participants cp ON u.user_id = cp.user_id
            WHERE cp.conversation_id IN (${placeholders}) AND cp.left_at IS NULL AND u.is_active = 1
            ORDER BY cp.conversation_id, cp.joined_at ASC`,
            conversationIds,
          );
        }

        const participantsByConv = new Map<string, User[]>();
        for (const p of participantsData) {
          const list = participantsByConv.get(p.conversation_id) ?? [];
          list.push({
            user_id: p.user_id,
            username: p.username,
            display_name: p.display_name,
            bio: p.bio || undefined,
            profile_picture_url: p.profile_picture_url || undefined,
            avatar_encryption_key: p.avatar_encryption_key ?? null,
            created_at: p.created_at,
            updated_at: p.updated_at,
            last_seen: p.last_seen || undefined,
            is_active: p.is_active === 1,
            status: (p.status || "OFFLINE") as "ONLINE" | "OFFLINE",
            // Ghost Trail (incognito) + Screenshot Block are public profile
            // flags that the chat-list row renders (ChatListItem getStatusDisplay
            // isIncognito). Without selecting them here they were always
            // undefined → the list never reflected a peer's Ghost Trail.
            ghost_trail_enabled: p.ghost_trail_enabled === 1,
            screenshot_block_enabled: p.screenshot_block_enabled ?? undefined,
            profile_state: p.profile_state,
            profile_version: p.profile_version,
            handle_verified_for: p.handle_verified_for,
          });
          participantsByConv.set(p.conversation_id, list);
        }

        // Unread rolled up from each GROUP's child rooms (CHANNELs), so
        // a room with unread lights up its parent group's chats entry (the chats
        // list renders GROUP|DIRECT, never the child CHANNEL). Kept in lockstep
        // with the icon-badge rollup in MessageRepository.getTotalUnreadCount.
        const roomUnreadByParent = await infra.messageRepo.getChildRoomUnreadByParentGroup(userId);
        // Reaction + mention counts rolled up from each GROUP's child rooms
        // so a like/@-mention that lands in a room lights up the parent group's
        // chats-list reaction/mention badge (ChatListItem renders both). Mirrors
        // the unread rollup above — without it, room reactions/mentions were
        // invisible on the list.
        const roomReactMentionByParent =
          await infra.messageRepo.getChildRoomReactionMentionByParentGroup(userId);
        // Newest child-room message per parent group — drives the group's
        // preview text + list position when a room is more recently active than
        // the parent/general conversation. One indexed seek per room (efficient).
        const roomLastMsgByParent =
          await infra.messageRepo.getChildRoomLastMessageByParentGroup(userId);

        const parkedCreations = new Set(await infra.outboxRepo.conversationsWithParkedCreation());

        const summariesData: ConversationSummary[] = [];

        for (const r of conversationData) {
          const conversation: Conversation = {
            conversation_id: r.conversation_id,
            conversation_type: r.conversation_type as "DIRECT" | "GROUP" | "CHANNEL",
            name: r.name || undefined,
            description: r.description || undefined,
            avatar_url: r.avatar_url || undefined,
            created_by: r.created_by,
            max_participants: r.max_participants || undefined,
            created_at: r.created_at,
            updated_at: r.updated_at,
            last_message_at: r.last_message_at || undefined,
            encryption_version: r.encryption_version,
            settings: r.settings || undefined,
            is_public: r.is_public ?? undefined,
            slug: r.slug ?? undefined,
          };

          const participants = participantsByConv.get(r.conversation_id) || [];
          const ownLastMessage: Message | null = r.last_message_id
            ? {
                message_id: r.last_message_id,
                conversation_id: r.last_message_conversation_id || r.conversation_id,
                sender_id: r.last_message_sender_id || "",
                encrypted_content: r.last_message_content || "",
                content_type: "TEXT",
                sent_at: r.last_message_sent_at || "",
                edited_at: r.last_message_edited_at ?? undefined,
                version_id: r.last_message_version_id,
                encryption_version: conversation.encryption_version || 1,
              }
            : null;

          // For a GROUP, if a child room has a newer message than the
          // group's own last message, that room message becomes the chats-list
          // preview (text + sort key). The room message decrypts via the parent
          // group key (GroupKeyManager resolves room→parent), so the preview
          // decrypt path below handles it unchanged. DIRECT/CHANNEL rows keep
          // their own last message (the map only has parent-group keys).
          let lastMessage: Message | null = ownLastMessage;
          // Track the FINAL last message's real content_type + metadata (from the
          // group's own row OR the child-room override) so the pin-notice preview
          // below fires in BOTH cases. lastMessage.content_type stays "TEXT" to
          // avoid changing chat-list-item rendering.
          let lastContentType: string | null = r.last_message_content_type;
          let lastMetadata: string | null = r.last_message_metadata;
          if (conversation.conversation_type === "GROUP") {
            const roomMsg = roomLastMsgByParent[r.conversation_id];
            if (roomMsg && (!ownLastMessage || roomMsg.sent_at > (ownLastMessage.sent_at || ""))) {
              lastMessage = {
                message_id: roomMsg.message_id,
                conversation_id: roomMsg.conversation_id,
                sender_id: roomMsg.sender_id,
                encrypted_content: roomMsg.encrypted_content,
                content_type: "TEXT",
                sent_at: roomMsg.sent_at,
                edited_at: roomMsg.edited_at ?? undefined,
                version_id: roomMsg.version_id,
                encryption_version: roomMsg.encryption_version || 1,
              };
              lastContentType = roomMsg.content_type;
              lastMetadata = roomMsg.metadata;
            }
          }

          // A GROUP row's unread = its own unread + the rolled-up
          // unread of its child rooms. DIRECT/CHANNEL rows are unaffected (the
          // map only has parent-group keys).
          const rolledUnreadCount =
            (r.unread_count || 0) +
            (conversation.conversation_type === "GROUP"
              ? roomUnreadByParent[r.conversation_id] || 0
              : 0);

          // A GROUP row's reaction/mention counts = its own + the rolled-up
          // counts of its child rooms. DIRECT/CHANNEL rows are unaffected (the map
          // only has parent-group keys).
          const roomRM =
            conversation.conversation_type === "GROUP"
              ? roomReactMentionByParent[r.conversation_id]
              : undefined;
          const rolledReactionCount = (r.unread_reaction_count || 0) + (roomRM?.reactions || 0);
          const rolledMentionCount = (r.unread_mention_count || 0) + (roomRM?.mentions || 0);

          // The chats-tab total and the online count are no longer accumulated
          // here — they are derived from the finished list by totalsOf, which
          // applies the same rules (a CHANNEL never contributes its own unread;
          // it reaches the total through its parent GROUP rollup, and counting
          // both double-counts every room). A patch touches one row and must
          // still report totals over every row, and one number computed two ways
          // is the drift this whole change exists to remove.
          let otherUser: User | undefined;
          let isOnline: boolean | undefined;
          if (conversation.conversation_type === "DIRECT") {
            otherUser = participants.find(p => p.user_id !== userId);
            isOnline = otherUser?.status === "ONLINE";
          }

          // A SYSTEM pin notice ("X pinned a message") carries no
          // ciphertext (encryption_version 0), so the decrypt path returns null (or
          // "🔒 Encrypted message") → wrong preview. Derive it from metadata instead.
          // Uses the FINAL last message's source (group's own row OR the child-room
          // override), so a pin made INSIDE a room also previews correctly on the
          // parent GROUP chat-list row.
          const isPinNoticeLast =
            !!lastMessage &&
            lastContentType === "SYSTEM" &&
            !!lastMetadata &&
            lastMetadata.includes("message_pinned");

          summariesData.push({
            conversation,
            lastMessage,
            lastMessageDecrypted: isPinNoticeLast
              ? "📌 Pinned a message"
              : lastMessage?.message_id
                ? (decryptCache.get(
                    messageVersionKey(lastMessage.message_id, lastMessage.version_id),
                  ) ?? null)
                : null,
            unreadCount: rolledUnreadCount,
            unreadReactionCount: rolledReactionCount,
            lastReactionEmoji: r.last_reaction_emoji || null,
            unreadMentionCount: rolledMentionCount,
            participants,
            otherUser,
            typingUsers: [],
            isOnline,
            isMuted: r.is_muted === 1,
            mutedUntil: r.muted_until || undefined,
            isPinned: r.is_pinned === 1,
            pinnedAt: r.pinned_at || undefined,
            creationParked: parkedCreations.has(r.conversation_id),
          });
        }

        // Best-effort decrypt of last messages (lazy + cached)
        const needsDecryption = summariesData.filter(
          s => s.lastMessage && s.lastMessageDecrypted == null,
        );
        if (needsDecryption.length > 0) {
          await Promise.all(
            needsDecryption.map(async s => {
              if (!s.lastMessage) return;
              const decrypted = await decryptLastMessage(
                s.lastMessage.encrypted_content,
                s.lastMessage.conversation_id,
                s.lastMessage.sender_id,
                userId,
              );
              if (decrypted === PREVIEW_REOPENING) {
                s.lastMessageDecrypted = null;
                s.decryptionFailed = false;
                s.previewOpening = true;
                return;
              }
              if (decrypted === PREVIEW_LOCKED) {
                s.lastMessageDecrypted = null;
                s.decryptionFailed = false;
                s.previewLocked = true;
                return;
              }
              s.lastMessageDecrypted = decrypted;
              s.decryptionFailed = decrypted === null;
              // Only cache SUCCESSFUL decryptions. Caching null poisons the
              // cache for groups where the key arrives moments after the
              // message (group invite → message → key share lands on the
              // recipient device a few hundred ms later): the next refresh
              // returns the cached null and the preview stays as
              // "🔒 Encrypted message" forever even though the key is now
              // available locally. Re-attempting on every refresh is cheap
              // for missed cache entries.
              if (decrypted !== null && s.lastMessage.message_id) {
                rememberSummaryPreview(
                  messageVersionKey(s.lastMessage.message_id, s.lastMessage.version_id),
                  decrypted,
                  began,
                );
              }
            }),
          );
        }

        // A scoped read splices its single row into the rendered list; an
        // unscoped read replaces it. Either way the totals come from the list
        // that is about to render, by one function, so the two paths cannot
        // disagree.
        const readList = onlyConversationId
          ? spliceSummaryRow(summariesRef.current, onlyConversationId, summariesData[0])
          : summariesData;
        // The text was dropped while this read ran: what it opened is not shown.
        const nextList = textDroppedSince(began)
          ? summariesWithoutText(readList, "background")
          : readList;
        const totals = totalsOf(nextList);
        summariesRef.current = nextList;
        setSummaries(nextList);
        setTotalUnread(totals.unread);
        setOnlineCount(totals.online);
      } catch (err) {
        setError(err as Error);
        // A failed patch must not leave the row stale forever. Fall back to the
        // safety net: ask for a full read on the way out.
        if (onlyConversationId) pendingFullRef.current = true;
      } finally {
        loadingRef.current = false;
        if (!silent) setLoading(false);
        // Drain whatever arrived while this read was in flight. A pending full
        // read subsumes the patches, so it wins and they are discarded.
        if (pendingFullRef.current) {
          pendingFullRef.current = false;
          pendingPatchesRef.current.clear();
          void loadRef.current?.(true);
        } else if (pendingPatchesRef.current.size > 0) {
          const ids = Array.from(pendingPatchesRef.current);
          pendingPatchesRef.current.clear();
          for (const id of ids) void loadRef.current?.(true, id);
        }
      }
    },
    [userId, limit],
  );

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!userId) {
      setLoading(false);
      return;
    }
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }

    void load();

    // While the mailbox catches up: one re-read per commit of a page or a
    // retry pass, never one per row; released at the catch-up's end so the last state is read.
    // MUTATION: nothing held — a long absence's backlog re-reads the list after every deposit.
    const catchUp = new CatchUpCoalescer(what => {
      if (what.kind === "all" || what.conversationIds.length > 8) {
        void loadRef.current?.(true);
        return;
      }
      for (const id of what.conversationIds) void loadRef.current?.(true, id);
    }, MAILBOX_ORIGIN);
    catchUp.setCatchingUp(mailboxCatchingUpNow(infra.emitter));
    const offCatchingUp = infra.emitter.on<{ active?: boolean }>(MAILBOX_CATCHING_UP, p =>
      catchUp.setCatchingUp(p?.active === true),
    );
    const offCatchUpCommitted = infra.emitter.on(MAILBOX_CATCH_UP_COMMITTED, () =>
      catchUp.committed(),
    );

    // Only the mailbox's own changes are held (`MAILBOX_ORIGIN`, `CatchUpCoalescer.hold`): a
    // person's act (a read, a mute, a send's preview) re-reads at once, catch-up or not.
    const debouncedReload = (_payload?: unknown, origin?: string | null) => {
      if (catchUp.hold(null, origin)) return;
      if (reloadDebounceRef.current) clearTimeout(reloadDebounceRef.current);
      // Off-screen (user inside a chat): throttle hard so the heavy aggregation
      // doesn't hog the JS thread on every presence/reaction event and jank the
      // chat. Still updates — just lazily; the ChatsScreen fires an immediate
      // catch-up on refocus.
      const delay = activeRef.current ? ACTIVE_DEBOUNCE_MS : INACTIVE_DEBOUNCE_MS;
      reloadDebounceRef.current = setTimeout(() => void loadRef.current?.(true), delay);
    };

    // Incremental path: an event that names its conversation
    // re-reads THAT ROW instead of re-deriving every summary. The full read
    // above stays as the safety net for everything that is genuinely list-wide.
    //
    // This is where the permanent reload loop came from: every message, every
    // receipt, every presence heartbeat re-ran an aggregation with four
    // correlated subqueries per conversation, a participants join across all of
    // them, and a decrypt pass — for a window of up to 100 rows, to reflect a
    // change in one.
    let patchTimer: ReturnType<typeof setTimeout> | null = null;
    const coalescedIds = new Set<string>();
    const debouncedPatch = (payload?: unknown, origin?: string | null) => {
      const conversationId = (payload as { conversationId?: string } | undefined)?.conversationId;
      if (!conversationId) {
        // No id on the event, so it cannot be scoped. Fall back to the full read
        // rather than guess — an unrefreshed list is the worse failure.
        debouncedReload(undefined, origin);
        return;
      }
      if (catchUp.hold(conversationId, origin)) return;
      coalescedIds.add(conversationId);
      if (patchTimer) clearTimeout(patchTimer);
      const delay = activeRef.current ? ACTIVE_DEBOUNCE_MS : INACTIVE_DEBOUNCE_MS;
      patchTimer = setTimeout(() => {
        const ids = Array.from(coalescedIds);
        coalescedIds.clear();
        // A burst that touches many conversations at once — a catch-up sync, a
        // first login — is cheaper as ONE full read than as N scoped ones. The
        // crossover sits well below the 100-row window.
        if (ids.length > 8) {
          void loadRef.current?.(true);
          return;
        }
        for (const id of ids) void loadRef.current?.(true, id);
      }, delay);
    };

    // Chats-list visibility (emitted by ChatsScreen useFocusEffect). On focus,
    // flip active + fire an immediate silent catch-up so the list is fresh the
    // instant it's shown (covering everything the throttle deferred while inside
    // a chat). On blur, flip inactive → subsequent reloads use the long throttle.
    const offFocus = infra.emitter.on("chatslist_focus", () => {
      activeRef.current = true;
      if (reloadDebounceRef.current) clearTimeout(reloadDebounceRef.current);
      void loadRef.current?.(true);
    });
    const offBlur = infra.emitter.on("chatslist_blur", () => {
      activeRef.current = false;
    });

    const off1 = infra.emitter.on("conversations_changed", debouncedPatch);
    // Note: previously also subscribed to `conversations_changed:${userId}`
    // (per-user) but no repository emits that scoped topic — global emit
    // covers the use case. Dropped to remove dead subscription. Re-add if a
    // future per-user-scoped event needs distinct routing.
    // Canonical cross-conversation message change topic. MessageRepository emits
    // `messages_changed_global` (alongside the per-conv `messages_changed:${id}`)
    // on every write — insertLocal, markSent, markFailed, editLocal, deleteLocal,
    // upsertFromSync, deleteFromSync. Without subscribing here the chat list
    // never reactively refreshes for an incoming message that arrives while the
    // user is not in the chat — they have to navigate away and back to see it.
    const off3 = infra.emitter.on("messages_changed_global", debouncedPatch);
    // Mute/pin repos emit `conversations_changed` (covered by off1 above),
    // not dedicated `conversation_mutes_changed` / `conversation_pins_changed`
    // topics — those names were never emitted. Dropped redundant lines.
    // Reaction events fire global + per-conv (see MessageReactionRepository).
    // Subscribing to the global topic keeps `unread_reaction_count` +
    // `last_reaction_emoji` in the chat-list summary fresh when reactions
    // arrive while the user is not inside the chat.
    const off6 = infra.emitter.on("reactions_changed_global", debouncedReload);
    // Cross-device read-state: applyReceiptCursorAdvanced (a peer OR
    // our own other device advancing last_read_message_id) emits
    // `receipts_changed_global`. Without subscribing here the chat-list
    // `unread_count` badge doesn't clear when another device of the same account
    // reads a conversation — it stayed until a manual navigation re-query (the
    // "clears inside the chat but the chats screen still shows unread" report).
    const off6b = infra.emitter.on("receipts_changed_global", debouncedReload);
    // Presence: the ephemeral apply handler writes the peer's
    // users.status and emits `presence_changed:global`. The chat list shows a
    // per-row online dot (isPresenceOnline at render), so it MUST reload on
    // presence flips — otherwise an instant offline (kill/background) only
    // shows after a navigation re-mount re-queries. Deliberately the presence
    // topic, NOT `users_changed` (which would re-query the 50-message window
    // every heartbeat — the avatar-flicker scar).
    const off7 = infra.emitter.on("presence_changed:global", debouncedReload);
    // Peer PROFILE changes: Ghost Trail
    // (ghost_trail_enabled + the status=OFFLINE it sets atomically),
    // Screenshot Block, avatar, display_name all travel `users_changed` via
    // applySparseUpdate. The list renders these (ChatListItem) so it must
    // reload — otherwise a peer enabling Ghost Trail only reflects after a
    // navigation re-mount. Safe to subscribe now: presence was split OFF
    // users_changed onto presence_changed:global (above), so users_changed is
    // low-frequency (real profile edits only) — no heartbeat re-query storm.
    const off8 = infra.emitter.on("users_changed", debouncedReload);
    // The history vault opened: the previews drawn locked open now.
    const offUnlocked = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, debouncedReload);
    // The vault locked, or one opening again after the app's return turned out locked: the
    // previews kept while it reopened are read again, and say "locked" where they cannot open.
    const offLocked = infra.emitter.on(HISTORY_LOCKED_TOPIC, debouncedReload);
    // The vault closed and the decrypted text goes (`decryptedText.ts`): the rows shown lose
    // their previews now, not at the next read.
    const offDropped = onDecryptedTextDropped(reason => {
      const blanked = summariesWithoutText(summariesRef.current, reason);
      summariesRef.current = blanked;
      setSummaries(blanked);
    });

    return () => {
      offCatchingUp();
      offCatchUpCommitted();
      off1();
      off3();
      off6();
      off6b();
      off7();
      off8();
      offUnlocked();
      offLocked();
      offDropped();
      offFocus();
      offBlur();
      if (reloadDebounceRef.current) clearTimeout(reloadDebounceRef.current);
      if (patchTimer) clearTimeout(patchTimer);
    };
  }, [userId, load, infraTick]);

  const markAsRead = useCallback(
    async (conversationId: string) => {
      const infra = getLocalFirstInfra();
      await markAsReadUseCase(
        { conversationId, userId },
        {
          db: infra.db,
          messageRepo: infra.messageRepo,
          participantRepo: infra.participantRepo,
          outbox: infra.outboxRepo,
        },
      );
      // Optimistic clear. It must go through the SAME mirror the incremental
      // path splices into — writing only the React state would leave
      // summariesRef holding the pre-read counts, and the next patch would
      // splice into that stale list and resurrect the badge.
      const cleared = summariesRef.current.map(s =>
        s.conversation.conversation_id === conversationId
          ? { ...s, unreadCount: 0, unreadMentionCount: 0, unreadReactionCount: 0 }
          : s,
      );
      const totals = totalsOf(cleared);
      summariesRef.current = cleared;
      setSummaries(cleared);
      setTotalUnread(totals.unread);
    },
    [userId, summaries],
  );

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      // Pull-to-refresh is the user asking for FRESH data, so pull from the
      // network — not just re-read the local DB. The WS already streams updates
      // in a local-first app, but the gesture should still do what the user
      // expects: catch up any topic that fell behind (a missed wake, a
      // doze-delayed delta) and flush pending writes. Best-effort — offline or
      // pre-bootstrap falls straight through to the local re-query below, which
      // is the floor and always runs.
      try {
        const infra = getLocalFirstInfra();
        infra.outboxFlusher.kick();
        logger.info("summaries.pull_to_refresh", { phase: "network_catchup_start" });
        await infra.catchUp();
        logger.info("summaries.pull_to_refresh", { phase: "network_catchup_done" });
      } catch (err) {
        // not bootstrapped / offline — the local re-query still refreshes the UI
        logger.info("summaries.pull_to_refresh", {
          phase: "network_catchup_skipped",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      // The rows on screen stay while they are read again: `refreshing` is this
      // read's indicator, and `loading` (the first read's) would empty the list.
      await load(true);
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  const silentRefresh = useCallback(async () => {
    await load(true);
  }, [load]);

  // Re-derive each DIRECT summary's `isOnline` reactively against a wall-clock
  // tick (Presence Layer 2). `otherUser` already carries status + last_seen, so
  // this recomputes in memory — no re-run of the heavy load() query per tick.
  // Unchanged summaries keep their object identity so MessageList/ChatListItem
  // memos don't re-render the whole list every tick; only a flipped dot does.
  const nowMs = useNowTick();
  const derivedSummaries = useMemo(() => {
    let changed = false;
    const out = summaries.map(s => {
      if (!s.otherUser) return s;
      const isOnline = isPresenceOnline(s.otherUser.status, s.otherUser.last_seen, nowMs);
      if (isOnline === s.isOnline) return s;
      changed = true;
      return { ...s, isOnline };
    });
    return changed ? out : summaries;
  }, [summaries, nowMs]);
  const derivedOnlineCount = useMemo(
    () => derivedSummaries.reduce((n, s) => n + (s.isOnline ? 1 : 0), 0),
    [derivedSummaries],
  );

  return useMemo(
    () => ({
      summaries: derivedSummaries,
      loading,
      refreshing,
      error,
      refresh,
      silentRefresh,
      markAsRead,
      totalUnread,
      onlineCount: derivedOnlineCount,
    }),
    [
      derivedSummaries,
      loading,
      refreshing,
      error,
      refresh,
      silentRefresh,
      markAsRead,
      totalUnread,
      derivedOnlineCount,
    ],
  );
}
