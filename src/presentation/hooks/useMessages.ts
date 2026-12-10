/**
 * useMessages — REWRITTEN to use the local-first infra.
 *
 *            src/infrastructure/CompositionRoot.ts
 *            src/presentation/hooks/useMessagesQuery.ts
 *
 * Public API preserved (UseMessagesReturn) so screens don't need to change.
 * Internals now go through:
 *   - MessageRepository for reads (via useMessagesQuery / repository.listByConversation)
 *   - sendTextMessage / editMessage / deleteMessage / markAsRead use cases for writes
 *   - ChangeEmitter for reactive updates (no pubsub subscription here — SyncEngine owns it)
 *   - EncryptionService for decryption (lazy, per-message, in-memory cache)
 */

import { trackUserSend } from "@/infrastructure/lifecycle/userSends";
import {
  isDeviceOnlyConversation,
  freshReader,
} from "@/infrastructure/sync/deviceOnlyConversation";
import { mintVersionId } from "@/data/crypto/v2/boundPlaintext";
import { messageVersionKey } from "@/shared/messageVersionKey";
import {
  editFailureNote,
  editParkedNote,
  messageFailureNote,
  messageParkedNote,
  messageSuspendedNote,
} from "@/shared/errorMessages";
import { sendActionOf } from "@/shared/sendFailure";
import type { Message } from "@/db/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { WIRE_LINK_PREVIEW_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { RpcError } from "@/infrastructure/sync/types";
import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import { retryDisplayFor, shutFlagsFor } from "./shutFlags";
import { awaitedKeyOf } from "@/infrastructure/crypto/keyReconcileAsk";
import {
  ARCHIVE_KEY_AWAITING,
  SENDER_KEY_AWAITING,
} from "@/infrastructure/crypto/EncryptionService";
import { UNSUPPORTED_SUITE } from "@/data/crypto/v2/cipherSuite";
import { UNSUPPORTED_SEALED_EXTENSION } from "@/data/crypto/v2/sealedLayer";
import { generateUUID } from "@/shared/uuid";
import { takeReadyLinkPreview, type LinkPreview } from "@/features/chats/services/linkPreview";
import { readLinkPreview } from "@/shared/linkPreviewShape";
import { clearPinnedViewCache, forgetPinnedView } from "@/presentation/hooks/pinnedViewCache";
import { clearGroupRoomsCache } from "@/features/chats/hooks/useGroupRooms";
import { attachmentRowToDescriptor } from "@/shared/attachmentDescriptor";
import { shownAttachmentRows } from "@/shared/localAttachmentCopy";
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { discardUnsentAttachments } from "@/data/attachments/outgoingFiles";
import { persistOptimisticSend } from "./optimisticPersist";
import { editMessage as editMessageUseCase } from "@/core/use-cases/messages/editMessage";
import {
  deleteMessage as deleteMessageUseCase,
  deleteMessages as deleteMessagesUseCase,
  type ParticipantRole,
} from "@/core/use-cases/messages/deleteMessage";
import { markAsRead as markAsReadUseCase } from "@/core/use-cases/messages/markAsRead";
import type { EnrichedMessageRow, MessageRow } from "@/data/repositories/MessageRepository";
import type {
  DecryptedMessage,
  JumpOutcome,
  MessageDeliveryStatus,
  SendMessageOptions,
  UseMessagesOptions,
  UseMessagesReturn,
} from "./useMessages.types";
import {
  senderKeyReconcileGate,
  senderKeyReconcileWaitFields,
} from "@/infrastructure/sync/senderKeyReconcileGate";
import {
  mergeOptimistic,
  spliceById,
  withDb,
  withPlaceholders,
  withoutMessage,
  withoutMessages,
  withoutPlaceholders,
  type ListState,
  type Updater,
} from "./messageListState";
import { createReadCoalescer } from "./readCoalescer";
import { HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "./historyLocked";
import {
  decryptedTextGeneration,
  messagesWithoutText,
  onDecryptedTextDropped,
  textDroppedSince,
} from "./decryptedText";
import {
  ABOVE_ALL,
  JUMP_CONTEXT_ABOVE,
  JUMP_CONTEXT_BELOW,
  LIVE,
  UNREAD_CONTEXT_BELOW,
  WINDOW_PAGE,
  inWindow,
  planWindow,
  rangeOfView,
  requireServerHistory,
  rowsShownFirst,
  SHOWN_FIRST,
  seqDomainOf,
  HistoryNotOnServerError,
  type MessageView,
  type NewerEdge,
  type OlderEdge,
  type WindowPlan,
  type WindowState,
} from "./messageWindow";
import { rangeHolding, type SeqRange } from "@/shared/seqRanges";
import { fetchHistoryPage, type HistoryAsk } from "@/infrastructure/sync/messageHistory";

/**
 * Decrypt cache — module-level, keyed by message_id@edited_at. Avoids
 * re-decrypting the same ciphertext on every render. Holds DECRYPTED plaintext
 * and is a JS-runtime singleton that survives infra shutdown, so it MUST be
 * cleared explicitly on logout via clearMessageCaches() — otherwise one
 * account's plaintext lingers in memory across a re-login as another account.
 */
const decryptCache = new Map<string, string>();
const DECRYPT_CACHE_MAX = 2000;

// Decrypted link-preview cache — module-level, keyed by message_id.
// Previews are immutable post-send (an edit does not touch metadata.linkPreview),
// so message_id alone is a stable key. `null` = "resolved, no preview" so we
// don't re-attempt the decrypt on every render. Cleared on logout via
// clearMessageCaches for the same cross-account-leak reason as decryptCache.
const previewCache = new Map<string, LinkPreview | null>();

// Cache key MUST include edited_at: an edit changes the ciphertext but NOT the
// message_id. Keying on message_id alone served the pre-edit plaintext forever
// after an edit — the receiver showed the OLD text with an "edited" label (the
// row's is_edited/edited_at updated, but decrypted_content was a stale cache
// hit). Each edit has a unique edited_at → unique key → forced re-decrypt of the
// new ciphertext. Unedited rows (edited_at null) keep the plain message_id key.
// One version of a message, keyed the same way as the chat-list preview.
const decryptCacheKey = messageVersionKey;

// Exported so usePinnedMessages shares the SAME decrypt cache — a pinned message
// already decrypted in the chat window is a cache-hit in the banner (and vice
// versa), instead of re-decrypting on every pins_changed/messages_changed.
export function rememberDecrypted(
  messageId: string,
  versionId: string | null | undefined,
  plaintext: string,
  /**
   * The `decryptedTextGeneration` the read that opened it began at: a drop since then is final
   * and nothing is kept. Absent for text the user wrote just now (a send, an edit).
   */
  began?: number,
): void {
  if (began !== undefined && textDroppedSince(began)) return;
  if (decryptCache.size >= DECRYPT_CACHE_MAX) {
    // Drop oldest by iterating; Map preserves insertion order
    const firstKey = decryptCache.keys().next().value;
    if (firstKey !== undefined) decryptCache.delete(firstKey);
  }
  decryptCache.set(decryptCacheKey(messageId, versionId), plaintext);
}

export function decryptedFromCache(
  messageId: string,
  versionId?: string | null,
): string | undefined {
  return decryptCache.get(decryptCacheKey(messageId, versionId));
}

/**
 * Warm window cache — module-level, per (account, conversation). Holds the last
 * enriched+decrypted window that was rendered for a conversation so RE-OPENING
 * the chat paints its messages on the FIRST render, with zero async gap — the
 * "instant open" model.
 *
 * This is NOT a second source of truth (the local database stays the only one). The
 * invariants that keep it honest:
 *   - WRITE-ONLY from the canonical DB reads (fetchAndDecrypt / patchOne). It is a
 *     snapshot of DB-derived state, never edited independently.
 *   - READ ONLY as the INITIAL value on mount / conversation switch. The
 *     background full re-query that always follows overwrites it with fresh DB
 *     truth (the documented drift safety net), so any staleness self-corrects
 *     within one query — exactly the "patch is an optimization over the full
 *     read" doctrine, extended to the first paint.
 *   - Account-scoped key (userId prefix) so cached plaintext from one account can
 *     never paint under another.
 * Same sensitivity + lifetime as the existing module-level decryptCache.
 */
const windowCache = new Map<string, DecryptedMessage[]>();
const WINDOW_CACHE_MAX = 30;

function windowCacheKey(userId: string | undefined, conversationId: string): string {
  return `${userId ?? "_"}:${conversationId}`;
}

function readWindowCache(
  userId: string | undefined,
  conversationId: string,
): DecryptedMessage[] | undefined {
  // Never serve a window under an anonymous/pre-auth key — such an entry could
  // have been written by any account that mounted before auth resolved.
  if (!userId) return undefined;
  return windowCache.get(windowCacheKey(userId, conversationId));
}

/**
 * Messages whose plaintext was dropped because their rows are gone (a purge,
 * an erase). A chat still open holds them in its state until its re-read lands,
 * and its cache write runs on every state change: without this it put them back
 * into the warm window, to be painted on the next open.
 * Ids only — no content.
 */
const forgottenMessageIds = new Set<string>();

function writeWindowCache(
  userId: string | undefined,
  conversationId: string,
  window: DecryptedMessage[],
): void {
  if (!userId) return; // never cache under an anonymous/pre-auth key
  const rows = window.filter(m => !(m.message_id && forgottenMessageIds.has(m.message_id)));
  if (rows.length === 0) return;
  const key = windowCacheKey(userId, conversationId);
  if (!windowCache.has(key) && windowCache.size >= WINDOW_CACHE_MAX) {
    const oldest = windowCache.keys().next().value; // Map preserves insertion order
    if (oldest !== undefined) windowCache.delete(oldest);
  }
  windowCache.set(key, rows);
}

/**
 * Clear all module-level message caches. MUST be called on logout / account
 * teardown: both caches hold DECRYPTED plaintext and survive infra shutdown
 * (they are JS-runtime singletons), so without this one account's message
 * bodies stay resident in memory across a login as another account.
 */
// Decrypted text: dropped with the rest when the history vault closes (`decryptedText.ts`).
onDecryptedTextDropped(() => clearMessageCaches());

export function clearMessageCaches(): void {
  decryptCache.clear();
  windowCache.clear();
  previewCache.clear();
  forgottenMessageIds.clear();
  // Free the warm pinned-banner cache too.
  clearPinnedViewCache();
  // free the warm group-rooms cache (group info room strip).
  clearGroupRoomsCache();
}

/**
 * Drop one conversation's plaintext from memory — after the conversation is
 * erased from this device. The same caches `clearMessageCaches`
 * drops whole, narrowed to the conversation and its messages.
 */
export function forgetConversationFromMemory(conversationId: string, messageIds: string[]): void {
  const ids = new Set(messageIds);
  for (const id of ids) forgottenMessageIds.add(id);
  for (const key of [...decryptCache.keys()]) {
    if (ids.has(key.split("@")[0])) decryptCache.delete(key);
  }
  for (const id of ids) previewCache.delete(id);
  for (const key of [...windowCache.keys()]) {
    if (key.endsWith(`:${conversationId}`)) windowCache.delete(key);
  }
  forgetPinnedView(conversationId);
}

/**
 * Drop every message's plaintext from memory — when messages are known to be
 * gone but not which: a purge's notice that reached us coalesced, without its
 * list. Costs a cold first paint, nothing else.
 */
export function forgetAllMessagesFromMemory(): void {
  decryptCache.clear();
  windowCache.clear();
  previewCache.clear();
  clearPinnedViewCache();
}

type HistoryReadKind = "scroll_back" | "around";
type AcceptanceWaitsAnnounced = Partial<Record<HistoryReadKind, string>>;

/**
 * Whether the server has confirmed this account as a member of the conversation,
 * asked before any history is requested of it.
 *
 * Accepting an invitation opens the conversation at once, while the accept is
 * still in the outbox, and a join requester has a chat-shaped screen before the
 * approval: the history fetch that runs on open used to be answered "not a
 * participant" and was retried against a budget. The refusal was certain before
 * the question went out, so it is not asked: the same gate as the sender-key
 * reconcile (`senderKeyReconcileGate`) says whether the server counts this
 * account a member, and a conversation it does not count waits for the event
 * that stamps the participant row — `participants_changed` re-arms the probe.
 *
 * Returns true when the conversation must wait. Logged once per reason, by
 * name, with the state the gate saw; `announced` holds the reason last logged
 * for each kind of read and is cleared when the gate opens, so a later wait is
 * said again.
 */
/**
 * Throws `HistoryNotOnServerError` for a conversation in the author's order (a
 * DM): the one question a history fill must not ask.
 */
async function requireHistoryOnServer(
  infra: ReturnType<typeof getLocalFirstInfra>,
  conversationId: string,
): Promise<void> {
  const conv = await infra.conversationRepo.findById(conversationId);
  if (!conv) throw new Error(`messages.history: conversation ${conversationId} is not held`);
  requireServerHistory(conversationId, seqDomainOf(conv));
}

async function awaitsServerAcceptance(
  infra: ReturnType<typeof getLocalFirstInfra>,
  conversationId: string,
  userId: string | undefined,
  kind: HistoryReadKind,
  announced: { current: AcceptanceWaitsAnnounced },
): Promise<boolean> {
  const gate = await senderKeyReconcileGate(
    { get: (sql, args) => infra.db.getFresh(sql, args) },
    conversationId,
    userId ?? "",
  );
  if (gate.start) {
    announced.current = {};
    return false;
  }
  if (announced.current[kind] !== gate.why) {
    announced.current[kind] = gate.why;
    logger.info("messages.history.waits_for_server_acceptance", {
      ...senderKeyReconcileWaitFields(conversationId, gate),
      kind,
    });
  }
  return true;
}

/** A row a reader already judged, drawn from its verdict (see `shutFlagsFor`). */
function judgedShut(row: EnrichedMessageRow): DecryptedMessage | null {
  const flags = shutFlagsFor(isSealedMessageContent(row.encrypted_content), row.open_state);
  return flags ? Object.assign(rowToDecryptedMessage(row, ""), flags) : null;
}

export function useMessages({
  conversationId,
  enableRealtime = true,
  userId,
}: UseMessagesOptions): UseMessagesReturn {
  // Seed from the warm window cache so a re-opened chat paints its messages on
  // the very first render (instant open). A cold conversation (no cache entry)
  // starts empty and the background read below fills it in.
  //
  // The rows read from the database and the transient optimistic placeholders
  // keyed by message_id live in ONE state (`ListState`): instant send paints
  // the bubble BEFORE encrypt/DB, then the persisted row of the SAME id
  // supersedes it (reconciliation-by-id; never read as truth once the row
  // exists — the optimistic-send pattern), and a row
  // that leaves must take its placeholder with it in the same update.
  const [list, setList] = useState<ListState>(() => ({
    db: conversationId ? (readWindowCache(userId, conversationId) ?? []) : [],
    placeholders: new Map(),
  }));
  const dbMessages = list.db;
  const optimistic = list.placeholders;
  const setDbMessages = useCallback(
    (update: Updater<DecryptedMessage[]>) => setList(prev => withDb(prev, update)),
    [],
  );
  const setOptimistic = useCallback(
    (update: Updater<Map<string, DecryptedMessage>>) =>
      setList(prev => withPlaceholders(prev, update)),
    [],
  );
  // The window this chat shows: which range, between which positions
  // — see `messageWindow.ts`. Held in a ref because every read of the effect
  // below and every action (a jump, a page, back to the newest) reads and moves
  // it; what a read decided is published in `plan` for the render.
  const windowRef = useRef<WindowState>({ view: LIVE, lo: null, hi: null });
  const [plan, setPlan] = useState<WindowPlan | null>(null);
  // Every range held, as the read that planned the window saw them: the
  // in-chat search's older-history fact.
  const [heldRanges, setHeldRanges] = useState<SeqRange[] | null>(null);
  const planRef = useRef<WindowPlan | null>(null);
  // Bumped when the window is REPLACED (a jump, back to the newest), never when
  // it grows: the list is remounted on a new window rather than asked to keep a
  // position in rows it no longer holds.
  const [viewEpoch, setViewEpoch] = useState(0);
  // The read the effect below runs, for the actions: resolves once the list
  // holds what the window now says (`readCoalescer.whenIdle`).
  const readWindowRef = useRef<((reason: string) => Promise<void>) | null>(null);
  const isLive = plan === null || plan.hi === null;
  // Rendered list = DB rows ∪ optimistic placeholders not yet persisted, deduped
  // by message_id (DB row always wins), newest-first to match the window query.
  // Placeholders belong to the live window only: a send is placed at the live
  // edge, and an anchored window ends below it.
  //
  // A refused text being sent again is held out of the list from
  // the tap until its replacement is written: the replacement's placeholder is
  // already on screen, and the refused row leaves the database in the same
  // transaction that writes the new one, so for those moments the chat would
  // draw the same words twice. Transient, keyed by message_id, never read as
  // truth: the row itself is untouched until the transaction removes it.
  const [resending, setResending] = useState<ReadonlySet<string>>(() => new Set());
  const messages = useMemo(() => {
    const merged = isLive ? mergeOptimistic(dbMessages, optimistic, conversationId) : dbMessages;
    return resending.size === 0
      ? merged
      : merged.filter(m => !m.message_id || !resending.has(m.message_id));
  }, [dbMessages, optimistic, conversationId, isLive, resending]);
  // Warm (cache hit — even an empty cached window) → not loading, so we never
  // show a placeholder for a chat we can already paint. Cold (no cache entry) →
  // loading until the first read resolves.
  const [loading, setLoading] = useState<boolean>(() =>
    conversationId ? readWindowCache(userId, conversationId) === undefined : false,
  );
  const [error, setError] = useState<Error | null>(null);
  const [deliveryStatus] = useState<Record<string, MessageDeliveryStatus>>({});
  const [typingUsers] = useState<{ userId: string; username?: string }[]>([]);

  // A gap fill in flight, per edge, so a scroll that fires twice asks once.
  const fillingRef = useRef<{ older: boolean; newer: boolean }>({ older: false, newer: false });
  /**
   * The server refused THIS DEVICE (`DEVICE_REVOKED`): it was removed from the
   * account. Not "no more history" and not a blip to retry — it was both, and
   * the footer span "Loading older messages" for good on a removed phone. Nothing is asked again; the removed-device screen says
   * what happened.
   */
  const deviceRefusedRef = useRef<boolean>(false);
  /**
   * A conversation whose creation this account has not settled exists only
   * here: the server holds nothing of it, so there is no history below what
   * this device wrote — its older edge is the start.
   */
  const [createdHere, setCreatedHere] = useState(false);
  // The last older fill failed (offline, a server error): the footer says so
  // and offers it again, rather than spinning as if it were on its way.
  const [olderFillFailed, setOlderFillFailed] = useState(false);
  // The older edge the under-full fill last ran at, so a fill that changed
  // nothing (a failure) is not asked again in a loop. Reset on conversation switch.
  const autoFilledAtRef = useRef<string | null>(null);
  // The reason the history read last waited for the server's acceptance, so the
  // wait is logged once and not at every re-arm (`awaitsServerAcceptance`).
  const acceptanceWaitAnnouncedRef = useRef<AcceptanceWaitsAnnounced>({});
  // Bumped when this conversation's participants change: the event that stamps
  // the row is what ends a wait, and the fill below runs again on it.
  const [membershipTick, setMembershipTick] = useState(0);

  // Conversation (or account) switch within a still-mounted hook — e.g.
  // ChatScreen's group↔room switching reuses this instance with a new
  // conversationId. Re-seed synchronously DURING render (React's "adjust state
  // when a prop changes" pattern) so the previous conversation's messages can
  // never paint in the new one, and a warm cache hit for the new conversation
  // paints instantly. The read effect below then reconciles against the DB.
  const seedKeyRef = useRef<string>(windowCacheKey(userId, conversationId));
  const currentSeedKey = windowCacheKey(userId, conversationId);
  if (seedKeyRef.current !== currentSeedKey) {
    seedKeyRef.current = currentSeedKey;
    const cached = conversationId ? readWindowCache(userId, conversationId) : undefined;
    setDbMessages(cached ?? []);
    setLoading(conversationId ? cached === undefined : false);
    setError(null); // a stale error from the previous conversation must not carry over
    windowRef.current = { view: LIVE, lo: null, hi: null }; // a new conversation opens live
    planRef.current = null;
    setPlan(null);
    setHeldRanges(null);
    fillingRef.current = { older: false, newer: false };
    setCreatedHere(false);
    setOlderFillFailed(false);
    autoFilledAtRef.current = null;
    acceptanceWaitAnnouncedRef.current = {};
  }

  // -- read path: query local DB + reactively re-fetch on change_emitter ----
  useEffect(() => {
    if (!conversationId) {
      setDbMessages([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch (err) {
      // Infra not yet bootstrapped — gracefully report empty + not loading
      setLoading(false);
      return;
    }

    // conversation_type is immutable per conversation and needed to decrypt.
    // Cached by the first full fetch; resolved on-demand if a patch lands first.
    // Scoped to THIS effect run (declared inside the effect) — a conversationId
    // change re-runs the effect with a fresh null, so it can never go stale
    // across conversations.
    let cachedConvType: "DIRECT" | "GROUP" | "CHANNEL" | null = null;
    const resolveConvType = async (): Promise<"DIRECT" | "GROUP" | "CHANNEL"> => {
      if (cachedConvType) return cachedConvType;
      const conv = await infra.conversationRepo.findById(conversationId);
      cachedConvType =
        (conv?.conversation_type as "DIRECT" | "GROUP" | "CHANNEL" | undefined) ?? "GROUP";
      return cachedConvType;
    };

    // Row → DecryptedMessage, cache-first. Shared by the full read and the
    // single-row patch so a patched item is byte-for-byte what a re-query
    // would produce — zero drift between the fast path and the safety net.
    // Decrypt the embedded link preview (metadata.linkPreview is its
    // own ciphertext) once per message, cache-first. Same conversation key +
    // context as the message text. What arrived is the sender's claim, read
    // through `readLinkPreview` against the message's own text:
    // a part it leaves out is logged by name, and the card is drawn without it.
    // A preview that cannot be opened is a named failure, cached as none so it
    // is not re-attempted; the message renders without a card.
    const resolvePreview = async (
      row: EnrichedMessageRow,
      conversationType: "DIRECT" | "GROUP" | "CHANNEL",
      messageText: string,
    ): Promise<LinkPreview | undefined> => {
      const cached = previewCache.get(row.message_id);
      if (cached !== undefined) return cached ?? undefined;
      let raw: unknown = undefined;
      let text = messageText;
      try {
        // A v2 direct message carries its preview INSIDE the one encrypted
        // body (see `messageBody`), not as a second ciphertext in metadata —
        // a second ciphertext would mean a second per-device fan-out. So the
        // row itself is the source, and the decrypt is already a cache hit
        // from rendering the text.
        if (isSealedMessageContent(row.encrypted_content)) {
          const body = await infra.directCrypto.openOwn(row.encrypted_content);
          raw = body.linkPreview;
          text = body.text;
        } else if (row.metadata) {
          const meta = JSON.parse(row.metadata) as { linkPreview?: string };
          if (meta.linkPreview) {
            const json = await infra.encryption.decryptMessage(meta.linkPreview, {
              conversationId: row.conversation_id,
              conversationType,
              senderUserId: row.sender_id,
              viewerUserId: userId ?? row.sender_id,
            });
            raw = JSON.parse(json);
          }
        }
      } catch (err) {
        // Locked is not unreadable: no card now, nothing cached, and the
        // unlock's full read asks again.
        if (isHistoryLocked(err)) return undefined;
        logger.warn("linkPreview.receive: unreadable", {
          error: err instanceof Error ? err.name : typeof err,
        });
        previewCache.set(row.message_id, null);
        return undefined;
      }
      // Read, not cast: the sender filled it. An old `image` URL is dropped
      // (a recipient fetches nothing for a preview).
      const read = readLinkPreview(raw, {
        messageText: text,
        maxBytes: WIRE_LINK_PREVIEW_MAX_BYTES,
      });
      if (read.dropped.length > 0) {
        logger.info("linkPreview.receive: parts not drawn", { dropped: read.dropped });
      }
      previewCache.set(row.message_id, read.preview);
      return read.preview ?? undefined;
    };

    // Push-tap measurement. The 550-850ms "query + decrypt" segment in the
    // earlier estimate was derived by SUBTRACTION and never measured, and it is the only
    // part of the push-tap latency that is not deliberate. It also has to be
    // split by conversation type: a DM decrypts a fresh hybrid KEM wrap PER
    // MESSAGE (X25519 + ML-KEM-768 + HKDF + 2 secretbox), while a group unwraps
    // ONE key and then runs plain secretbox — so the same number means different
    // things and one figure for both hides whichever is actually slow.
    let decryptCacheHits = 0;
    const resetDecryptCacheHits = () => {
      decryptCacheHits = 0;
    };

    const decodeRow = async (
      stored: EnrichedMessageRow,
      conversationType: "DIRECT" | "GROUP" | "CHANNEL",
    ): Promise<DecryptedMessage> => {
      // An attachment the storage network released is drawn only while this
      // device still holds its file; without one the bubble gets no attachment
      // and shows the "no longer stored" placeholder. The row stays
      // in the table either way — only what is rendered is decided here.
      const row = { ...stored, attachments: await shownAttachmentRows(stored.attachments ?? []) };
      // A server-created SYSTEM notice (e.g. "X pinned a message") has
      // NO ciphertext — encryption_version 0 is the sentinel. Never run it through
      // decrypt (it would throw → "unable to decrypt"); its plaintext metadata
      // drives the inline render. Distinct from client-authored SYSTEM messages
      // (space started/ended), which are encrypted normally (version > 0).
      if (row.content_type === "SYSTEM" && row.encryption_version === 0) {
        return rowToDecryptedMessage(row, "");
      }
      const cached = decryptedFromCache(row.message_id, row.version_id);
      if (cached !== undefined) {
        decryptCacheHits++;
        return rowToDecryptedMessage(
          row,
          cached,
          await resolvePreview(row, conversationType, cached),
        );
      }
      const judged = judgedShut(row);
      if (judged) return judged;
      let plaintext: string;
      const began = decryptedTextGeneration();
      try {
        plaintext = await infra.encryption.decryptMessage(row.encrypted_content, {
          conversationId: row.conversation_id,
          conversationType,
          senderUserId: row.sender_id,
          viewerUserId: userId ?? row.sender_id,
        });
        // The text was dropped while this opened: it is drawn as waiting, never kept.
        if (textDroppedSince(began))
          return messagesWithoutText([rowToDecryptedMessage(row, "")])[0];
        rememberDecrypted(row.message_id, row.version_id, plaintext, began);
      } catch (err) {
        const failed = rowToDecryptedMessage(row, "");
        // LOCKED, A FACT OF ITS OWN. The history opens only while
        // the device is unlocked; a render between the unlock and the vault's open
        // gets `HistoryLockedError`. Nothing is wrong with the row and no key is on
        // its way: drawn as waiting, never "Unable to decrypt", never cached, and
        // read again by the full read the vault's unlock triggers (below).
        if (isHistoryLocked(err)) {
          failed.decrypt_locked = true;
          logger.debug("messages.decrypt_locked", {
            conversationId: row.conversation_id,
            messageId: row.message_id,
          });
          return failed;
        }
        // Distinguish a TRANSIENT "group key not synced yet" (a freshly
        // joined/invited member whose share is still in flight — worse on
        // GrapheneOS doze) from a genuine PERMANENT decrypt failure (bad
        // ciphertext / changed recovery phrase). For GROUP/CHANNEL a missing
        // key/share throws a recognizable message from GroupKeyManager; the UI
        // then shows a self-healing "Waiting for the group key…" loader instead
        // of the alarming "Unable to decrypt". The pending row is never cached, so
        // when applyGroupKeyCreated stores the share (→ messages_changed →
        // re-decode) it resolves on its own.
        const msg = err instanceof Error ? err.message : "";
        // A share the server has CONFIRMED it does not hold (server-share pull
        // completed, still no share — e.g. a message under a rotated-away key the
        // user was never granted) is PERMANENT, not in-flight. GroupKeyManager
        // tags that throw so we show "Unable to decrypt" instead of a spinner that
        // would otherwise wait forever. Everything else missing-key stays pending.
        const permanentlyMissingShare = /KEY_SHARE_PERMANENTLY_MISSING/.test(msg);
        // A v2 group row waiting on its sender key. Named exactly, because it
        // resolves on its own: the settled-batch reconcile pulls the key and
        // re-opens the row, which emits and re-renders this list.
        const awaitingSenderKey = msg.includes(SENDER_KEY_AWAITING);
        // An archive row whose key this device has not been handed. It also
        // resolves itself, by a different route: the reconcile publishes a want
        // and whichever member holds the key answers it.
        const awaitingArchiveKey = msg.includes(ARCHIVE_KEY_AWAITING);
        const keyNotSyncedYet =
          !permanentlyMissingShare &&
          (conversationType === "GROUP" || conversationType === "CHANNEL") &&
          /not found|no key share|no active key|no share/i.test(msg);
        // A THIRD FACT, AND IT IS NEITHER OF THE OTHER TWO.
        //
        // This message is intact and correctly addressed; it was written with
        // primitives this build does not have. It will never open here however
        // long we wait, so it is not pending — and nothing is wrong with it, so
        // it is not an error. Folded into either one, the user is told to do
        // something that cannot help; named, the instruction is "update the app"
        // and it works.
        // ASK, rather than wait for something to arrive.
        //
        // A row waiting on a key that is already stored produces no sync batch,
        // so the settled-batch drain never runs for it — and the member reading
        // a public group's history is exactly that case, every time. The read is
        // where the gap is discovered, so the read is where it is reported.
        // Once per (conversation, key), asked again only after a fact that may change the answer
        // (`keyReconcileAsk.ts`): a render loop over an awaiting row used to ask every 5 s for as
        // long as the chat was open. Safe to call per row and per render.
        if (awaitingArchiveKey || awaitingSenderKey) {
          const key = awaitedKeyOf(row.encrypted_content);
          // MUTATION: `infra.requestKeyReconcile` again — the time floor, and the loop, are back.
          if (key) infra.requestKeyReconcileFor(row.conversation_id, key);
          else {
            // A row that names no key (a payload this reader cannot parse) still asks, on the
            // floored door: at most once a floor, never at render speed.
            logger.debug("messages.awaited_key_unnamed", {
              conversationId: row.conversation_id,
              messageId: row.message_id,
            });
            infra.requestKeyReconcile(row.conversation_id);
          }
        }
        // A sealed-layer extension this build does not know is the same
        // instruction — update — under its own marker, and the log line below
        // carries the reason that names which.
        const unsupportedSuite =
          msg.includes(UNSUPPORTED_SUITE) || msg.includes(UNSUPPORTED_SEALED_EXTENSION);
        if (unsupportedSuite) failed.decrypt_unsupported = true;
        else if (keyNotSyncedYet || awaitingSenderKey || awaitingArchiveKey) {
          failed.decrypt_pending = true;
        } else failed.decrypt_error = true;
        // NAMED, not just flagged.
        //
        // Until now a row that would not open set a boolean and rendered a
        // skeleton, and the reason went nowhere. So "waiting for its key" and
        // "this will never open" looked identical on screen AND in the log,
        // which is how a message that the reconcile had already opened and
        // resealed could sit behind a spinner with nothing anywhere saying
        // why — the one failure in this app that is invisible from both ends.
        // Severity follows the FACT: a row waiting for a key that is on its way
        // is the ordinary path and reports at info; one that will never open is
        // a genuine failure and warns. Logging both at warn made the normal
        // case look like a problem and the real one look like the normal case.
        //
        // CALLED, not selected. `logger.info` lifted out of the object loses
        // its receiver, and the call then throws on `this` — inside a try whose
        // catch reads as "the patch failed", so every message waiting for its
        // key fell back to a full re-query and the reason said nothing about a
        // logger. A line written to explain a failure became one.
        const fields = {
          conversationId: row.conversation_id,
          messageId: row.message_id,
          pending: failed.decrypt_pending === true,
          // The prefix alone separates the cases that matter: a sealed row that
          // will not open is a KEY problem, an unsealed one is a row the
          // reconcile never reached.
          sealed: isSealedMessageContent(row.encrypted_content),
          version: row.encryption_version,
          unsupported_suite: failed.decrypt_unsupported === true,
          reason: msg.slice(0, 160),
        };
        // An unreadable suite is not a failure of this app — it is this app
        // being older than the message. Reported at warn it would read as a
        // defect to chase; at info it reads as what it is, and the line names
        // the suite so an operator can see which build is behind.
        if (failed.decrypt_pending === true || failed.decrypt_unsupported === true) {
          logger.info("messages.decrypt_failed", fields);
        } else logger.warn("messages.decrypt_failed", fields);
        return failed;
      }
      // A preview is never the message's fate: it is read after the
      // open, outside the open's try, and `resolvePreview` answers for any input.
      return rowToDecryptedMessage(
        row,
        plaintext,
        await resolvePreview(row, conversationType, plaintext),
      );
    };

    // Where the window lies, decided from the conversation's ranges and the
    // sync cursor (one snapshot), and sized the first time it is read: a page
    // down from the newest message of the live range.
    let readRanges: SeqRange[] = [];
    const planRead = async (): Promise<WindowPlan> => {
      // The ranges and the conversation row are independent: read side by side (they
      // were one after the other, each waiting its turn).
      const [{ ranges, cursor }, conv] = await Promise.all([
        infra.messageRangeRepo.timeline(conversationId),
        infra.conversationRepo.findById(conversationId),
      ]);
      readRanges = ranges;
      let w = windowRef.current;
      let placed = rangeOfView(ranges, cursor, w.view);
      if (!placed.range && w.view.kind === "anchored") {
        // The range the window was anchored in is gone (its rows were erased):
        // back to the newest, rather than an empty window over nothing.
        w = windowRef.current = { view: LIVE, lo: null, hi: null };
        placed = rangeOfView(ranges, cursor, LIVE);
      }
      // Whose order the positions are in: it decides what lies below a window
      // that holds nothing (a DM's start, a group's gap). `null`: the row is not
      // held yet.
      const domain = conv ? seqDomainOf(conv) : null;
      if (!placed.range) {
        return planWindow(null, true, { view: w.view, lo: ABOVE_ALL, hi: null }, domain);
      }
      if (w.lo === null) {
        const lo =
          (await infra.messageRangeRepo.positionBelow(
            conversationId,
            ABOVE_ALL,
            placed.range.from,
            WINDOW_PAGE,
          )) ?? placed.range.from;
        w = windowRef.current = { ...w, lo };
      }
      const next = planWindow(
        placed.range,
        placed.rangeIsLive,
        { view: w.view, lo: w.lo ?? placed.range.from, hi: w.hi },
        domain,
      );
      // An anchored window that reached the top of the live range is live now.
      if (next.hi === null && w.view.kind === "anchored") {
        windowRef.current = { view: LIVE, lo: next.lo, hi: null };
      }
      return next;
    };

    const fetchAndDecrypt = async () => {
      // A drop of the decrypted text during this read keeps none of what it opened.
      const began = decryptedTextGeneration();
      try {
        // Enriched read: atomic fetch of messages + their reactions + sender
        // rows. Eliminates the "messages render, then reactions pop in"
        // cascade — MessageBubble receives every input it needs in the same
        // render commit.
        //
        // THE CURRENT WINDOW, by positions: this read is the drift
        // safety net, and what it re-reads is the range the chat shows — never
        // "the newest N", which a jump target or the stretch around it is not in.
        resetDecryptCacheHits();
        const tStart = performance.now();
        // How long the JS thread is busy elsewhere right now: a zero timer's delay.
        let loopLagMs: number | null = null;
        setTimeout(() => {
          loopLagMs = performance.now() - tStart;
        }, 0);
        const readsAtStart = infra.db.readActivity();
        const tallyAtStart = infra.db.readTally();
        let planMs = 0;
        let typeMs = 0;
        const [planned, conversationType] = await Promise.all([
          planRead().then(p => {
            planMs = performance.now() - tStart;
            return p;
          }),
          resolveConvType().then(t => {
            typeMs = performance.now() - tStart;
            return t;
          }),
        ]);
        if (cancelled) return;
        const tPlanned = performance.now();
        const rows = await infra.messageRepo.listByConversationEnriched(conversationId, {
          lo: planned.lo,
          hi: planned.hi,
        });
        if (cancelled) return;
        const tRows = performance.now();
        const shown = rows.filter(row => !isRetiredNoticeRow(row));
        let decoded: DecryptedMessage[];
        if (coalescer.reason === "history-unlocked" && shown.length > SHOWN_FIRST) {
          // The vault opened again after a drop: the rows the reader sees are opened and drawn
          // first, the rest of the window after them, still waiting meanwhile.
          // MUTATION: the window opened as one — the screen waits for every row of it.
          const first = rowsShownFirst(shown, windowRef.current.view);
          const opened = new Map<number, DecryptedMessage>();
          await Promise.all(
            [...first].map(async i => {
              opened.set(i, await decodeRow(shown[i], conversationType));
            }),
          );
          if (cancelled) return;
          if (!textDroppedSince(began)) {
            setDbMessages(
              shown.map(
                (row, i) =>
                  opened.get(i) ?? messagesWithoutText([rowToDecryptedMessage(row, "")])[0],
              ),
            );
          }
          decoded = await Promise.all(
            shown.map((row, i) => opened.get(i) ?? decodeRow(row, conversationType)),
          );
        } else {
          decoded = await Promise.all(shown.map(row => decodeRow(row, conversationType)));
        }
        if (cancelled) return;
        const tDecoded = performance.now();
        logger.info("messages.window_read", {
          reason: coalescer.reason,
          type: conversationType,
          rows: rows.length,
          // Which window: the range and the bounds read, and what lies past each.
          live: planned.hi === null,
          lo: planned.lo,
          hi: planned.hi,
          range_from: planned.range?.from ?? null,
          range_to: planned.range?.to ?? null,
          older_edge: planned.olderEdge,
          newer_edge: planned.newerEdge,
          // Rows already in the in-memory decrypt cache. That cache is
          // module-level, so a cold start — which is exactly the push-tap
          // scenario — has ZERO hits and pays the full cost. A warm re-open has
          // all of them and pays nothing, which is why a measurement without
          // this field cannot be trusted.
          cache_hits: decryptCacheHits,
          query_ms: Math.round(tRows - tStart),
          // Where the query time went: the window's plan (the write connection), the
          // conversation's type, and the rows themselves (the read connection).
          plan_ms: Math.round(planMs),
          type_ms: Math.round(typeMs),
          rows_ms: Math.round(tRows - tPlanned),
          // Who the read connection served meanwhile: in flight when this began, and
          // the queries that arrived during it, most frequent first.
          loop_lag_ms: loopLagMs === null ? null : Math.round(loopLagMs),
          reads_in_flight_at_start: readsAtStart.inFlight,
          reads_started_during: infra.db.readActivity().started - readsAtStart.started,
          reads_during_top: Object.entries(infra.db.readTally())
            .map(([q, n]) => [q, n - (tallyAtStart[q] ?? 0)] as const)
            .filter(([, n]) => n > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5),
          decrypt_ms: Math.round(tDecoded - tRows),
        });
        planRef.current = planned;
        setPlan(planned);
        setHeldRanges(readRanges);
        setDbMessages(textDroppedSince(began) ? messagesWithoutText(decoded) : decoded);
        // Reconcile: any optimistic placeholder now persisted (its id is in the
        // DB rows) is dropped — the merge already hides it; this keeps the map
        // from growing. Belt-and-suspenders to the id-keyed merge filter.
        setOptimistic(prev =>
          prev.size === 0
            ? prev
            : withoutPlaceholders(
                prev,
                decoded.flatMap(row => (row.message_id ? [row.message_id] : [])),
              ),
        );
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err as Error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    // Coalesce bursts: the enriched read is the single most expensive query in
    // the chat path, and a sync catch-up can fire `messages_changed` dozens of
    // times in a burst. Running one enriched query per emit serializes them on
    // the single SQLite connection (measured 0.5-1.7s under load). Instead keep
    // at most ONE query in flight and collapse every emit that lands during it
    // into a single trailing re-run — so a 30-event burst costs 2 queries, not 30.
    // A single-row patch that lands during a read also owes it a re-run (below).
    //
    // `coalescer.reason` is why a full re-query happened, carried to the read log.
    // The full read is the drift safety net and is meant to be RARE — a patch
    // handles the ordinary case. An idle device re-reading its whole window is
    // therefore a signal, and until now the log said the read happened without
    // saying what asked for it, which is the difference between a number and a
    // diagnosis.
    const coalescer = createReadCoalescer(
      () => fetchAndDecrypt(),
      () => cancelled,
    );
    const scheduleFetch = (reason?: string) => coalescer.schedule(reason);
    readWindowRef.current = async reason => {
      await coalescer.schedule(reason);
      await coalescer.whenIdle();
    };

    // Incremental single-row patch. A `messages_changed:<conv>` or
    // `reactions_changed_conv:<conv>` carrying `{ messageId }` patches just that
    // one row (~2-5ms, 3 single-key reads on the read connection) instead of
    // re-querying + re-decrypting the whole 50-row window. A missed/failed patch
    // self-heals on the next full re-query (mount / loadMore / refresh /
    // users_changed) — the full read remains the source of truth.
    //
    // Coalesced per messageId: one logical change arrives as SEVERAL emits
    // (duplicate wire deliveries + fan-out across conversation + per-user feed
    // topics). Without this, the same id triggered 5+ concurrent single-row
    // reads that piled up on the JS thread under load (measured patch_ms 365–
    // 1409ms). At most one patch runs per id; extra requests collapse into a
    // single trailing re-run that reads the latest committed row.
    const patchInFlight = new Set<string>();
    const patchAgain = new Set<string>();
    const patchOne = async (messageId: string) => {
      if (patchInFlight.has(messageId)) {
        patchAgain.add(messageId);
        return;
      }
      patchInFlight.add(messageId);
      const began = decryptedTextGeneration();
      try {
        const row = await infra.messageRepo.findByIdEnriched(messageId);
        if (cancelled) return;
        // Gone or soft-deleted → drop it, mirroring listByConversation's
        // `deleted_at IS NULL` filter so the patched list matches a re-query.
        // A pin SYSTEM notice is filtered from the list (see
        // isRetiredNoticeRow), so a patch for one must drop it too, not splice it in.
        //
        // The row's PLACEHOLDER goes with it. A message taken back
        // before it left the device is deleted outright, and a patch that reads
        // the row after that finds nothing — so no read ever carries its id, the
        // placeholder is never pruned, and with the id gone from the DB set the
        // merge stops hiding it: the bubble the delete animation had faded out
        // stayed in the list as an empty gap until the chat was re-entered.
        if (!row || row.deleted_at || isRetiredNoticeRow(row)) {
          setList(prev => withoutMessage(prev, messageId));
          coalescer.patchLanded();
          return;
        }
        // Scope guard: a stray emit for another conversation must never splice
        // into this list (one useMessages instance can switch conversationId).
        if (row.conversation_id !== conversationId) return;
        // Outside the window this list shows, the row is not this list's: a message of another range must never be spliced against
        // this one. The full read decides what the window is; until it has run
        // there is nothing to patch into.
        const shown = planRef.current;
        // No window planned yet (the first read is in flight): the row is not dropped — the
        // read that plans the window is asked to run once more, so it includes it.
        if (!shown) {
          logger.info("messages.patch_deferred", { reason: "no-plan" });
          void scheduleFetch("patch-before-plan");
          return;
        }
        if (!inWindow(shown, row.created_seq ?? null)) {
          // Said by name, so a device test can tell a row left out by the window from a
          // patch that never ran (held group messages not shown).
          logger.info("messages.patch_outside_window", {
            seq: row.created_seq ?? null,
            lo: shown.lo,
            hi: shown.hi,
          });
          return;
        }
        const conversationType = await resolveConvType();
        const decoded = await decodeRow(row, conversationType);
        if (cancelled) return;
        const kept = textDroppedSince(began) ? messagesWithoutText([decoded])[0] : decoded;
        setDbMessages(prev => spliceById(prev, kept));
        coalescer.patchLanded();
        // Prune any optimistic placeholder now backed by a real row (the merge
        // already hides it; this bounds the Map as fetchAndDecrypt does).
        setOptimistic(prev => withoutPlaceholders(prev, [messageId]));
      } catch (err) {
        // Patch is an optimization over the full read; on failure fall back to
        // the canonical re-query (the documented safety net) so the row still
        // surfaces. The re-query surfaces its OWN failure via setError — this is
        // recovery, not error-swallowing.
        console.warn("[useMessages] patchOne failed, falling back to full re-query:", err);
        if (!cancelled) void scheduleFetch("patch-recovery");
      } finally {
        patchInFlight.delete(messageId);
        // A duplicate/newer emit landed while this patch ran → run exactly once
        // more to capture the latest committed state (one cheap single-row
        // re-patch, NOT a full re-query), then stop — no unbounded loop.
        if (patchAgain.delete(messageId) && !cancelled) void patchOne(messageId);
      }
    };

    void scheduleFetch("mount");

    if (!enableRealtime) {
      return () => {
        cancelled = true;
        readWindowRef.current = null;
      };
    }

    const off = infra.emitter.on(
      `messages_changed:${conversationId}`,
      (p?: { messageId?: string }) => {
        // Real mutations carry the affected id → patch one row. Synthetic emits
        // from loadMore()/refresh() carry NO id → full re-query (new limit /
        // forced reload).
        if (p?.messageId) void patchOne(p.messageId);
        else void scheduleFetch("messages-emit");
      },
    );
    // Reactions changing only affects the bundled `rawReactions`/`reactionUsers`
    // of ONE message — patch it. (Emit always carries messageId now; the
    // full-requery branch is a safety net for any legacy payload-less emit.)
    const offReactions = infra.emitter.on(
      `reactions_changed_conv:${conversationId}`,
      (p?: { messageId?: string }) => {
        if (p?.messageId) void patchOne(p.messageId);
        else void scheduleFetch("reactions-emit");
      },
    );
    // Sender display name / avatar updates can touch MANY rows at once and are
    // low-frequency → full re-query (the drift safety net). Otherwise an
    // avatar/username change on another device wouldn't show until re-entry.
    const offUsers = infra.emitter.on("users_changed", () => {
      void scheduleFetch("users-changed");
    });
    // The history vault opened: every row drawn locked opens now. A full
    // read of the window (the drift safety net), not a patch: which rows were
    // locked is not kept, and a read costs one window.
    const offUnlocked = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => {
      void scheduleFetch("history-unlocked");
    });
    // The vault closed and the decrypted text goes (`decryptedText.ts`): the rows shown draw as
    // waiting now, and the vault's opening reads the window again (above).
    const offDropped = onDecryptedTextDropped(() => {
      setList(prev => ({
        db: messagesWithoutText(prev.db),
        placeholders: new Map(
          [...prev.placeholders].map(([id, m]) => [id, messagesWithoutText([m])[0]]),
        ),
      }));
    });
    // The account's suspension was laid or lifted: which own sends
    // it holds is read with the window (`send_hold`), so read the window again.
    const offSuspension = infra.emitter.on("account_suspension_changed", () => {
      void scheduleFetch("suspension-changed");
    });
    // The server's acceptance reaches this device as a participant row, and the
    // history probe is waiting for it (`awaitsServerAcceptance`).
    const offParticipants = infra.emitter.on(`participants_changed:${conversationId}`, () => {
      setMembershipTick(t => t + 1);
    });
    // NOTE: deliberately NO `receipts_changed_global` listener here. Double-tick
    // / "seen" state is derived in useChatFlow from `participantCursors` (a
    // SELECT of each read cursor's position, `last_read_seq`, reloaded on
    // `participants_changed`) — NOT from these enriched rows, which carry no
    // receipt columns. Re-querying here on every cursor advance rebuilt 50
    // identical rows for zero data change, fresh object identities defeated
    // MessageBubble's React.memo, and the whole list re-rendered — a major
    // burst-time JS-thread storm. Ticks update live via useChatFlow regardless.
    return () => {
      cancelled = true;
      readWindowRef.current = null;
      off();
      offReactions();
      offUsers();
      offUnlocked();
      offDropped();
      offSuspension();
      offParticipants();
    };
  }, [conversationId, enableRealtime, userId]);

  // Persist the rendered window to the warm cache so the NEXT open of this
  // conversation is instant. Cache ONLY a committed, non-empty, fully-decrypted
  // window for a known account:
  //   - !loading             → committed DB-derived state, not a cold seed.
  //   - dbMessages.length > 0 → never cache []: a not-yet-synced conversation
  //                             legitimately reads empty, and caching that would
  //                             paint a false "no messages" on the next open.
  //   - no decrypt_error rows → never freeze a transient wrong-viewer / missing-
  //                             key failure as the instant paint.
  //   - no decrypt_unsupported rows → that bubble says "update the app", and the
  //                             build it was written under is exactly the build
  //                             that stops being true. Cached, it would paint
  //                             once more AFTER the update that fixed it.
  //   - userId truthy         → never write under an anonymous/pre-auth key.
  //   - the LIVE window only  → the next open starts at the newest messages; a
  //                             window a jump opened, painted first, would
  //                             flash the past before the live read replaced it.
  useEffect(() => {
    if (
      conversationId &&
      userId &&
      !loading &&
      plan !== null &&
      plan.hi === null &&
      dbMessages.length > 0 &&
      !dbMessages.some(m => m.decrypt_error || m.decrypt_unsupported)
    ) {
      writeWindowCache(userId, conversationId, dbMessages);
    }
  }, [dbMessages, loading, plan, conversationId, userId]);

  // -- actions ------------------------------------------------------------

  const sendMessage = useCallback(
    // A send the user started, from the tap: a device lock waits for it, in the background time
    // the OS grants (`userSends.ts`).
    (content: string, options?: SendMessageOptions): Promise<Message | undefined> =>
      trackUserSend(
        (async (): Promise<Message | undefined> => {
          if (!conversationId || !userId) throw new Error("conversationId + userId required");
          const infra = getLocalFirstInfra();

          // Identity + timestamp generated NOW so the optimistic placeholder and the
          // eventual DB row share one message_id (reconciliation-by-id).
          const messageId = generateUUID();
          const sentAt = new Date().toISOString();
          // The version the persisted row will hold, so the placeholder
          // and the cached plaintext are keyed on it from the first paint.
          const versionId = mintVersionId();
          const hasAttachments = !!(options?.attachments && options.attachments.length > 0);
          // Mirror sendTextMessage's default exactly (FILE when attachment-only) so
          // the placeholder's content_type matches the persisted row — no flicker.
          const contentType = (options?.contentType ??
            (hasAttachments ? "FILE" : "TEXT")) as DecryptedMessage["content_type"];
          const mentionedUserIds = options?.metadata?.mentioned_user_ids as string[] | undefined;

          // Build metadata EXACTLY as sendTextMessage will, so the placeholder's
          // parsed attachments/reply match the persisted row — no content "pop-in".
          const metaObj: Record<string, unknown> = {};
          if (options?.replyTo) metaObj.replyTo = options.replyTo;
          if (mentionedUserIds && mentionedUserIds.length > 0) {
            metaObj.mentioned_user_ids = mentionedUserIds;
          }
          if (options?.attachments && options.attachments.length > 0) {
            metaObj.attachments = options.attachments;
          }
          const metadata = Object.keys(metaObj).length > 0 ? JSON.stringify(metaObj) : undefined;

          // The preview of the text's first link, made by this phone
          // while the text was composed (no server of ours sees the
          // URL). Taken if READY, never waited for: the local
          // write below is immediate, and a preview still on its way is not sent
          // (`preview-not-ready`, logged by the take). The sender's own bubble
          // carries the card from its first paint. No preview for attachment messages.
          const readyPreview = hasAttachments
            ? null
            : takeReadyLinkPreview(userId, content, options?.withoutLinkPreview === true);

          // 1) Paint INSTANTLY — before encrypt/DB/network. We already hold the
          //    plaintext, so zero decrypt. Clock (PENDING) until the outbox acks.
          const placeholder = {
            message_id: messageId,
            conversation_id: conversationId,
            sender_id: userId,
            encrypted_content: "",
            content_type: contentType,
            decrypted_content: content,
            client_status: "PENDING",
            encryption_version: 3,
            sent_at: sentAt,
            version_id: versionId,
            is_edited: false,
            is_forwarded: false,
            metadata,
            reply_to_message_id: options?.replyTo,
            attachments: parseAttachmentsFromMetadata(metadata),
            rawReactions: [],
            ...(readyPreview ? { linkPreview: readyPreview } : {}),
          } as DecryptedMessage;
          setOptimistic(prev => new Map(prev).set(messageId, placeholder));
          rememberDecrypted(messageId, versionId, content);

          // 2) Persist (encrypt + insert + outbox enqueue) — AWAITED. The optimistic
          //    paint above ALREADY happened synchronously, so awaiting this does NOT
          //    delay the visible message. Awaiting restores the ordering invariant
          //    callers depend on: after `await sendMessage`, message.create IS
          //    enqueued. A caller that has the message id (useSendWithAttachments)
          //    needs to know the message and its upload job exist before it goes on.
          //    The work here is LOCAL (encrypt + SQLite tx, ~tens of ms); the network
          //    round-trip — an attachment's upload as well as the send — is the
          //    OutboxFlusher's job, not awaited here. On failure → placeholder FAILED.
          const persisted = await persistOptimisticSend({
            write: async () => {
              const conv = await infra.conversationRepo.findById(conversationId);
              const conversationType =
                (conv?.conversation_type as "DIRECT" | "GROUP" | "CHANNEL" | undefined) ?? "GROUP";
              const recipientUserId =
                conversationType === "DIRECT"
                  ? await getOtherParticipantId(conversationId, userId)
                  : undefined;

              const linkPreview = readyPreview as unknown as Record<string, unknown> | null;

              await sendTextMessage(
                {
                  conversationId,
                  conversationType,
                  userId,
                  text: content,
                  recipientUserId,
                  replyToMessageId: options?.replyTo,
                  mentionedUserIds,
                  attachments: options?.attachments,
                  linkPreview,
                  contentType: options?.contentType as
                    "TEXT" | "IMAGE" | "VIDEO" | "AUDIO" | "FILE" | undefined,
                  messageId,
                  sentAt,
                  versionId,
                  replacesMessageId: options?.replaces,
                },
                {
                  db: infra.db,
                  encryption: infra.encryption,
                  directCrypto: infra.directCrypto,
                  groupCrypto: infra.groupCrypto,
                  messageRepo: infra.messageRepo,
                  receiptRepo: infra.receiptRepo,
                  outbox: infra.outboxRepo,
                  // Insert the attachment row atomically with the message so the bubble
                  // never flashes the emoji placeholder between message-row and
                  // attachment-row commits.
                  attachmentRepo: infra.attachmentRepo,
                },
              );
            },
            markFailed: () =>
              setOptimistic(prev => {
                const cur = prev.get(messageId);
                if (!cur) return prev;
                return new Map(prev).set(messageId, { ...cur, client_status: "FAILED" });
              }),
            attachments: options?.attachments ?? [],
            accountId: userId,
            discardUnsent: discardUnsentAttachments,
          });
          // A write that failed is told to the caller (the placeholder is red and what
          // was sealed is gone): handing it a message would have it spend the picked
          // copies of one that never persisted.
          if (!persisted) return undefined;

          // 3) Return AFTER local persistence (not after the network — the outbox
          //    flushes that). The bubble already painted in step 1; this return just
          //    hands callers a message whose message.create is now durably enqueued.
          return {
            message_id: messageId,
            conversation_id: conversationId,
            sender_id: userId,
            encrypted_content: "",
            content_type: options?.contentType ?? "TEXT",
            sent_at: sentAt,
            encryption_version: 3,
            is_edited: false,
            is_forwarded: false,
            metadata,
            reply_to_message_id: options?.replyTo,
          } as Message;
        })(),
      ),
    [conversationId, userId],
  );

  // "Send again": the refused text's words, reply and mentions as
  // a NEW message through the optimistic send above, which also takes the refused
  // row off the phone in its transaction (`replaces`). A send that fails to
  // persist leaves the refused row where it was and a red placeholder beside it.
  const sendAgain = useCallback(
    async (message: DecryptedMessage): Promise<void> => {
      const refusedId = message.message_id;
      if (message.send_action !== "send-again" || !refusedId) {
        throw new Error("sendAgain: this message does not offer Send again");
      }
      const mentioned = parseMentionedUserIds(message.metadata);
      setResending(prev => new Set(prev).add(refusedId));
      try {
        await sendMessage(message.decrypted_content ?? "", {
          replyTo: message.reply_to_message_id,
          metadata: mentioned.length > 0 ? { mentioned_user_ids: mentioned } : undefined,
          replaces: refusedId,
        });
      } finally {
        setResending(prev => {
          const next = new Set(prev);
          next.delete(refusedId);
          return next;
        });
      }
    },
    [sendMessage],
  );

  const editMessage = useCallback(
    async (messageId: string, newContent: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      if (!userId) throw new Error("userId required");
      const conv = await infra.conversationRepo.findById(conversationId);
      const conversationType =
        (conv?.conversation_type as "DIRECT" | "GROUP" | "CHANNEL" | undefined) ?? "GROUP";
      const recipientUserId =
        conversationType === "DIRECT"
          ? await getOtherParticipantId(conversationId, userId)
          : undefined;
      const { versionId } = await editMessageUseCase(
        { messageId, newText: newContent, userId, conversationType, recipientUserId },
        {
          db: infra.db,
          directCrypto: infra.directCrypto,
          groupCrypto: infra.groupCrypto,
          messageRepo: infra.messageRepo,
          outbox: infra.outboxRepo,
        },
      );
      // Cache the new plaintext under the new version's id so the upcoming
      // re-render is a cache hit (not a stale pre-edit hit). MUST be the version
      // the use case persisted, or the row's read would miss and the old key
      // would still hold the pre-edit text.
      rememberDecrypted(messageId, versionId, newContent);
    },
    [conversationId, userId],
  );

  const deleteMessage = useCallback(
    async (messageId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      if (!userId) throw new Error("userId required");
      const role = await resolveRole(conversationId, userId);
      await deleteMessageUseCase(
        { messageId, userId, userRole: role },
        {
          db: infra.db,
          messageRepo: infra.messageRepo,
          outbox: infra.outboxRepo,
          discardSealed: infra.discardSealedAttachments,
        },
      );
      // The committed delete leaves the list in the same step, not
      // when a change emit says so. The emit can be held back (a coalescing
      // batch drops its payload) or not arrive, and a message taken back
      // before it left the device may exist only as a placeholder, which no
      // read prunes. A soft-deleted row is filtered from the list anyway
      // (`deleted_at IS NULL`), so this is what a re-query yields, not a
      // second store. A delete that threw never gets here.
      setList(prev => withoutMessage(prev, messageId));
    },
    [conversationId, userId],
  );

  const deleteMessages = useCallback(
    async (messageIds: string[]): Promise<{ success: string[]; failed: string[] }> => {
      const infra = getLocalFirstInfra();
      if (!userId) throw new Error("userId required");
      const role = await resolveRole(conversationId, userId);
      const result = await deleteMessagesUseCase(
        { conversationId, messageIds, userId, userRole: role },
        {
          db: infra.db,
          messageRepo: infra.messageRepo,
          outbox: infra.outboxRepo,
          discardSealed: infra.discardSealedAttachments,
        },
      );
      // Exactly the messages the use case deleted leave the list
      // (see deleteMessage); the skipped ones stay.
      setList(prev => withoutMessages(prev, result.deleted));
      return { success: result.deleted, failed: result.skipped };
    },
    [conversationId, userId],
  );

  const markAsRead = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    if (!conversationId || !userId) return;
    await markAsReadUseCase(
      { conversationId, userId },
      {
        db: infra.db,
        messageRepo: infra.messageRepo,
        participantRepo: infra.participantRepo,
        outbox: infra.outboxRepo,
      },
    );
  }, [conversationId, userId]);

  /**
   * Ask the server for what lies past one edge of the window's range, and write
   * it. Bounded: one page, whose interval the writer records as held,
   * so the range grows to meet it and the list extends without moving what is
   * on screen. Refused, in order: a conversation that exists only here, a
   * device the account removed, one the server does not count a member yet.
   * Returns whether a page was written.
   */
  const fillGap = useCallback(
    async (edge: "older" | "newer", ask: HistoryAsk): Promise<boolean> => {
      if (!conversationId || deviceRefusedRef.current || fillingRef.current[edge]) return false;
      const infra = getLocalFirstInfra();
      fillingRef.current[edge] = true;
      try {
        // A conversation whose creation this account has not settled exists only
        // here: the server holds nothing of it, so there is no history to ask for. Offline the question failed, the probe latched on its own
        // failure, and the footer spun "Loading older messages" for as long as the
        // phone stayed offline. Once the create lands nothing changes: a
        // conversation made here has no older history either.
        if (await infra.outboxRepo.creationUnsettled(conversationId)) {
          setCreatedHere(true);
          return false;
        }
        // A DM's history is on no server: its window never reaches
        // a gap (every row it holds claims [0, its position]), and a fill asked
        // anyway is refused by name, never sent.
        await requireHistoryOnServer(infra, conversationId);
        // Not asked of a server that does not count this account a member yet. The
        // fill's latch is released so the event that confirms the row (it bumps
        // `membershipTick`) runs it again; nothing is spent, nothing is latched on
        // a failure that did not happen.
        if (
          await awaitsServerAcceptance(
            infra,
            conversationId,
            userId,
            edge === "older" ? "scroll_back" : "around",
            acceptanceWaitAnnouncedRef,
          )
        ) {
          autoFilledAtRef.current = null;
          return false;
        }
        await fetchHistoryPage(infra, conversationId, ask);
        if (edge === "older") setOlderFillFailed(false);
        return true;
      } catch (err) {
        if (err instanceof HistoryNotOnServerError) {
          logger.warn("messages.history_not_on_server", { conversationId, edge });
          return false;
        }
        if (err instanceof RpcError && err.code === "DEVICE_REVOKED") {
          deviceRefusedRef.current = true;
          logger.warn("messages.history_device_removed", { conversationId });
          return false;
        }
        // Said, and offered again: the footer reads "couldn't load" rather than
        // spinning as if a page were on its way. Scroll-back is not a critical
        // write path, so nothing else is told. A "not a participant" here is no
        // longer an expected answer: the gate above asks only once the server
        // has confirmed the membership, so it is logged as the failure it is.
        if (edge === "older") setOlderFillFailed(true);
        logger.warn("messages.history_failed", {
          conversationId,
          edge,
          ask: ask.kind,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      } finally {
        fillingRef.current[edge] = false;
      }
    },
    [conversationId, userId],
  );

  /**
   * Older messages, scrolling back: a page of the range from the device if the
   * window has not reached the range's lower edge, else a bounded fetch of the
   * gap below it, then that page. The window only ever grows downwards here,
   * so nothing on screen moves (the list is inverted: older rows are appended).
   */
  const loadMore = useCallback(async (): Promise<void> => {
    if (!conversationId) return;
    const shown = planRef.current;
    if (!shown || shown.olderEdge === "start") return;
    const infra = getLocalFirstInfra();
    if (shown.olderEdge === "gap" || !shown.range) {
      const ask: HistoryAsk = shown.range
        ? { kind: "before", seq: shown.range.from }
        : { kind: "newest" };
      if (!(await fillGap("older", ask))) return;
    }
    const { ranges, cursor } = await infra.messageRangeRepo.timeline(conversationId);
    const w = windowRef.current;
    const { range } = rangeOfView(ranges, cursor, w.view);
    if (!range || w.lo === null) {
      await readWindowRef.current?.("load-older");
      return;
    }
    const lo =
      (await infra.messageRangeRepo.positionBelow(conversationId, w.lo, range.from, WINDOW_PAGE)) ??
      range.from;
    windowRef.current = { ...windowRef.current, lo: Math.min(lo, w.lo) };
    await readWindowRef.current?.("load-older");
  }, [conversationId, fillGap]);

  /**
   * Newer messages, on the way back from a jump: a page of the range from the
   * device, else a bounded fetch of the gap above it, then that page. Once the
   * window reaches the top of the live range it is the live window again.
   */
  const loadNewer = useCallback(async (): Promise<void> => {
    if (!conversationId) return;
    const shown = planRef.current;
    if (!shown || !shown.range || shown.newerEdge === "live") return;
    const infra = getLocalFirstInfra();
    if (shown.newerEdge === "gap") {
      if (!(await fillGap("newer", { kind: "after", seq: shown.range.to }))) return;
    }
    const { ranges, cursor } = await infra.messageRangeRepo.timeline(conversationId);
    const w = windowRef.current;
    if (w.view.kind !== "anchored" || w.hi === null) return;
    const { range } = rangeOfView(ranges, cursor, w.view);
    if (!range) {
      await readWindowRef.current?.("load-newer");
      return;
    }
    const hi =
      (await infra.messageRangeRepo.positionAbove(conversationId, w.hi, range.to, WINDOW_PAGE)) ??
      range.to;
    windowRef.current = { ...windowRef.current, hi: Math.max(hi, w.hi) };
    await readWindowRef.current?.("load-newer");
  }, [conversationId, fillGap]);

  // An under-full window does not fill the inverted list, so it never scrolls
  // and FlatList's onEndReached — the trigger for scrolling back — never
  // fires; the footer would say "Loading older messages..." for good. So a
  // window shorter than a page asks for its older side itself: from the device
  // when the range goes on, the gap's fetch when it does not, which settles to
  // "Start of conversation" for a conversation with nothing older. Keyed on the
  // edge it ran at, so a fill that changed nothing (a failure) is not repeated
  // in a loop; `membershipTick` re-arms it when the server confirms a membership.
  useEffect(() => {
    if (loading || !plan || plan.olderEdge === "start" || createdHere) return;
    if (deviceRefusedRef.current || dbMessages.length >= WINDOW_PAGE) return;
    const at = `${plan.olderEdge}:${plan.range?.from ?? "none"}:${plan.lo}`;
    if (autoFilledAtRef.current === at) return;
    autoFilledAtRef.current = at;
    void loadMore();
  }, [loading, plan, createdHere, dbMessages.length, loadMore, membershipTick]);

  const refresh = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    if (!conversationId) return;
    // A device-only conversation has no server topic to pull: its rows come from the mailbox.
    if (await isDeviceOnlyConversation(freshReader(infra.db), conversationId)) {
      infra.emitter.emit(`messages_changed:${conversationId}`);
      return;
    }
    await infra.syncEngine
      .syncTopic(`conversation/${conversationId}`)
      .catch(err =>
        console.warn(`[useMessages] syncTopic failed for conversation/${conversationId}:`, err),
      );
    infra.emitter.emit(`messages_changed:${conversationId}`);
  }, [conversationId]);

  // Optimistic-message stubs — preserved for API compat. The new architecture
  // doesn't need pre-emptive optimistic objects: the use case writes locally
  // first so the row already exists before sendMessage returns.
  const addLocalOptimisticMessage = useCallback(
    (_content: string, _options?: SendMessageOptions): Message => ({}) as Message,
    [],
  );
  const updateOptimisticMessage = useCallback(
    (_messageId: string, _updates: { metadata?: Record<string, any> }): void => undefined,
    [],
  );
  /** Back to the newest messages: the live window, a page deep. */
  const returnToLive = useCallback(
    async (reason: string): Promise<boolean> => {
      if (!conversationId || !readWindowRef.current) return false;
      const wasLive = windowRef.current.view.kind === "live" && planRef.current?.hi === null;
      windowRef.current = { view: LIVE, lo: null, hi: null };
      if (!wasLive) setViewEpoch(e => e + 1);
      await readWindowRef.current(reason);
      return true;
    },
    [conversationId],
  );
  const returnToLatest = useCallback(async (): Promise<void> => {
    await returnToLive("latest");
  }, [returnToLive]);

  /**
   * REPLACE the window with one around a position: the range that
   * holds it, from `below` messages at or under it to `above` over it. Bumps
   * the view epoch, so the list remounts on the new window, and resolves once
   * the list holds it.
   */
  const openAt = useCallback(
    async (seq: number, below: number, above: number, reason: string): Promise<boolean> => {
      const infra = getLocalFirstInfra();
      const { ranges, cursor } = await infra.messageRangeRepo.timeline(conversationId);
      const view: MessageView = { kind: "anchored", at: seq };
      const { range, rangeIsLive } = rangeOfView(ranges, cursor, view);
      if (!range) return false;
      const lo =
        (await infra.messageRangeRepo.positionBelow(conversationId, seq + 1, range.from, below)) ??
        range.from;
      const hi =
        (await infra.messageRangeRepo.positionAbove(conversationId, seq, range.to, above)) ??
        range.to;
      windowRef.current =
        rangeIsLive && hi >= range.to
          ? // Near the newest messages: the live window, reaching down to it.
            { view: LIVE, lo, hi: null }
          : { view, lo, hi };
      setViewEpoch(e => e + 1);
      await readWindowRef.current?.(reason);
      return true;
    },
    [conversationId],
  );

  /**
   * Show one message, whatever window the chat is in: a jump to a search
   * result, a quoted message, a reaction or a push. The window is
   * REPLACED with the range that holds the message, around it. When this
   * device does not hold it, the context around it is fetched first and written
   * through the history writer, which records the range it covers.
   *
   * `"shown"`: the list now holds the message. `"missing"`: the server does not
   * have it either — deleted, or not in this conversation. `"failed"`: it could
   * not be asked (offline, a server error) — not the same fact, and not said as
   * one.
   */
  const showAroundMessage = useCallback(
    async (messageId: string): Promise<JumpOutcome> => {
      if (!conversationId) return "missing";
      const infra = getLocalFirstInfra();
      let placement = await infra.messageRepo.placementOf(conversationId, messageId);
      if (placement?.deleted) return "missing";
      if (!placement) {
        // A DM message this device does not hold is on no server either: it is
        // not here, which is all there is to know.
        if (
          seqDomainOf(
            (await infra.conversationRepo.findById(conversationId)) ?? {
              conversation_id: conversationId,
            },
          ) === "author"
        ) {
          return "missing";
        }
        try {
          if (
            await awaitsServerAcceptance(
              infra,
              conversationId,
              userId,
              "around",
              acceptanceWaitAnnouncedRef,
            )
          ) {
            return "failed";
          }
          await fetchHistoryPage(infra, conversationId, { kind: "around", messageId });
        } catch (err) {
          const notFound = err instanceof RpcError && err.code === "NOT_FOUND";
          logger.warn("messages.history.around_failed", {
            conversationId,
            messageId,
            error: err instanceof Error ? err.message : String(err),
          });
          return notFound ? "missing" : "failed";
        }
        placement = await infra.messageRepo.placementOf(conversationId, messageId);
        // Fetched, and still not here: a delete that raced the fetch, or a row
        // this device refuses to keep. Not a jump that can land.
        if (!placement || placement.deleted) return "missing";
      }
      if (placement.created_seq === null) {
        // Not placed yet — one of this device's own sends: it is at the live edge.
        return (await returnToLive("jump")) ? "shown" : "failed";
      }
      return (await openAt(placement.created_seq, JUMP_CONTEXT_BELOW, JUMP_CONTEXT_ABOVE, "jump"))
        ? "shown"
        : "missing";
    },
    [conversationId, userId, openAt, returnToLive],
  );

  /**
   * Open on the first message from someone else after a read cursor at `seq` —
   * the chat opened with unread messages. Nothing to do when there is
   * none, or when the window already shows it; otherwise the window is
   * replaced with the range that holds it, starting a few messages under it,
   * after fetching what follows the cursor when this device does not hold it.
   */
  const showFromSeq = useCallback(
    async (seq: number): Promise<JumpOutcome> => {
      if (!conversationId || !userId) return "missing";
      const infra = getLocalFirstInfra();
      const { ranges } = await infra.messageRangeRepo.timeline(conversationId);
      if (!rangeHolding(ranges, seq + 1) && !(await fillGap("newer", { kind: "after", seq }))) {
        return "failed";
      }
      const first = await infra.messageRepo.firstIncomingAfter(conversationId, seq, userId);
      // Nothing unread from anyone else (only this account's own messages
      // follow the cursor): the chat stays where it opened.
      if (first === null) return "missing";
      const shown = planRef.current;
      if (shown && inWindow(shown, first)) return "shown";
      // Few above, as for a jump: the list remounts with the newest of the
      // window at the bottom, and the first unread message must be among the
      // rows it lays out first for the one scroll to it to land.
      return (await openAt(first, UNREAD_CONTEXT_BELOW, JUMP_CONTEXT_ABOVE, "unread"))
        ? "shown"
        : "missing";
    },
    [conversationId, userId, fillGap, openAt],
  );

  const removeOptimisticMessage = useCallback((_messageId: string): void => undefined, []);

  const olderEdge: OlderEdge | null = plan
    ? createdHere && plan.olderEdge === "gap"
      ? "start"
      : plan.olderEdge
    : null;
  // More below the window: on the device, or on a server that will still answer.
  // Before the first read nothing is known, and "unknown" is not "the start".
  const hasMore =
    olderEdge === null ||
    olderEdge === "local" ||
    (olderEdge === "gap" && !deviceRefusedRef.current);
  const newerEdge: NewerEdge = plan?.newerEdge ?? "live";
  const windowFloorSeq = plan ? (olderEdge === "start" ? 0 : plan.lo) : null;

  return useMemo<UseMessagesReturn>(
    () => ({
      messages,
      loading,
      error,
      hasMore,
      olderFillFailed,
      newerEdge,
      isLive,
      viewEpoch,
      windowFloorSeq,
      heldRanges,
      loadMore,
      loadNewer,
      showAroundMessage,
      showFromSeq,
      returnToLatest,
      refresh,
      sendMessage,
      addLocalOptimisticMessage,
      updateOptimisticMessage,
      removeOptimisticMessage,
      editMessage,
      sendAgain,
      deleteMessage,
      deleteMessages,
      markAsRead,
      typingUsers,
      deliveryStatus,
    }),
    [
      messages,
      loading,
      error,
      hasMore,
      olderFillFailed,
      newerEdge,
      isLive,
      viewEpoch,
      windowFloorSeq,
      heldRanges,
      loadMore,
      loadNewer,
      showAroundMessage,
      showFromSeq,
      returnToLatest,
      refresh,
      sendMessage,
      addLocalOptimisticMessage,
      updateOptimisticMessage,
      removeOptimisticMessage,
      editMessage,
      sendAgain,
      deleteMessage,
      deleteMessages,
      markAsRead,
      typingUsers,
      deliveryStatus,
    ],
  );
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/** A stored row as the chat draws it (and as the menu's `canEditMessage` reads it). */
export function rowToDecryptedMessage(
  row: MessageRow | EnrichedMessageRow,
  plaintext: string,
  linkPreview?: LinkPreview,
): DecryptedMessage {
  const enriched = row as EnrichedMessageRow;
  return {
    linkPreview,
    message_id: row.message_id,
    conversation_id: row.conversation_id,
    sender_id: row.sender_id,
    encrypted_content: row.encrypted_content,
    content_type: row.content_type as DecryptedMessage["content_type"],
    content_hash: row.content_hash ?? undefined,
    reply_to_message_id: row.reply_to_message_id ?? undefined,
    is_forwarded: !!row.is_forwarded,
    forwarded_from_message_id: row.forwarded_from_message_id ?? undefined,
    metadata: row.metadata ?? undefined,
    encryption_version: row.encryption_version,
    sent_at: row.sent_at,
    // Read state compares this, never `sent_at` (migration 0067).
    created_seq: row.created_seq,
    // A private group's message: where it was first sealed. The Edit menu reads it
    // (`canEditMessage`); dropped here, no sent message of a private group is editable.
    log_rev: row.log_rev,
    edited_at: row.edited_at ?? undefined,
    deleted_at: row.deleted_at ?? undefined,
    is_edited: !!row.is_edited,
    // Outbox sync state flows through so MessageBubble can render a
    // clock icon while client_status='PENDING' and flip to the regular
    // tick once the outbox flusher marks it 'SENT'. Without forwarding
    // this column the value gets dropped at the row→DecryptedMessage
    // boundary and the indicator falls back to SENT for offline-queued
    // rows.
    client_status: row.client_status,
    // A send the account's suspension holds: its own state, read
    // from the outbox and the suspension rows, beside `client_status` (still
    // PENDING: nothing was tried or refused).
    send_hold: row.client_status === "PENDING" ? (enriched.send_hold ?? undefined) : undefined,
    // Why the outbox did not send this message, when that is something to tell
    // the user. A FAILED row has the reason it was refused; a PARKED
    // one was never refused and says so; a held one waits
    // for the suspension to end. A stale reason on a row the server has since
    // accepted is never read.
    failure_note:
      row.client_status === "FAILED"
        ? messageFailureNote(row.client_failed_reason)
        : row.client_status === "PARKED"
          ? messageParkedNote()
          : row.client_status === "PENDING" && enriched.send_hold === "SUSPENDED"
            ? messageSuspendedNote()
            : undefined,
    send_action:
      sendActionOf({
        client_status: row.client_status,
        client_failed_reason: row.client_failed_reason,
        content_type: row.content_type,
        attachment_count: (enriched.attachments ?? []).length,
        is_forwarded: !!row.is_forwarded,
      }) ??
      // A parked edit is sent again now on the same word as a parked message:
      // "Send now" is the boot revive, which takes every parked row.
      (row.edit_state === "PARKED" ? "send-now" : undefined),
    // This device's own edit, apart from the message's state: on
    // its way, parked, or refused — the row then back on the server's text, and
    // the reason said by name.
    edit_state: row.edit_state ?? undefined,
    edit_note:
      row.edit_state === "FAILED"
        ? editFailureNote(row.edit_failed_reason)
        : row.edit_state === "PARKED"
          ? editParkedNote()
          : undefined,
    decrypted_content: plaintext,
    // SINGLE SOURCE OF TRUTH: attachments come from the bundled message_attachments
    // rows (enriched read), mapped to the descriptor the bubbles read — NOT from
    // the legacy embedded message.metadata. The embed survives only as the wire
    // transport that populates the table (applyMessageNew / registerAttachment).
    attachments: (enriched.attachments ?? []).map(attachmentRowToDescriptor),
    rawReactions: enriched.reactions, // present iff loaded via enriched read
    sender: enriched.sender, // present iff loaded via enriched read
    reactionUsers: enriched.reactionUsers, // present iff loaded via enriched read
    retry_display: retryDisplayFor(enriched.retry ?? null) ?? undefined,
  } as DecryptedMessage;
}

/** The accounts a message's metadata mentions; none for metadata that is absent or names none. */
function parseMentionedUserIds(metadata: string | null | undefined): string[] {
  if (!metadata) return [];
  const parsed = JSON.parse(metadata) as { mentioned_user_ids?: unknown };
  return Array.isArray(parsed.mentioned_user_ids)
    ? parsed.mentioned_user_ids.filter((id): id is string => typeof id === "string")
    : [];
}

function parseAttachmentsFromMetadata(metadata: string | null | undefined): unknown[] {
  if (!metadata) return [];
  try {
    const parsed = JSON.parse(metadata) as { attachments?: unknown[] };
    return parsed.attachments ?? [];
  } catch {
    return [];
  }
}

/**
 * SYSTEM notices that are no longer drawn, legacy rows included:
 *
 * - "X pinned a message" (metadata.kind === "message_pinned") — the
 *   pinned banner already shows what's pinned; new pins create no such row.
 * - Spaces S2: "X started a Space" / "Space ended" (metadata.event_type
 *   space_started / space_ended). A Space's start, end and host are the
 *   server's (`space.*` events → the LIVE badge); these rows were the host's
 *   own claim, which any member could write with any host name (security
 *   review of S2), and none are sent any more.
 */
function isRetiredNoticeRow(row: { content_type: string; metadata: string | null }): boolean {
  if (row.content_type !== "SYSTEM" || row.metadata == null) return false;
  try {
    const meta = JSON.parse(row.metadata) as { kind?: string; event_type?: string };
    return (
      meta?.kind === "message_pinned" ||
      meta?.event_type === "space_started" ||
      meta?.event_type === "space_ended"
    );
  } catch {
    return false;
  }
}

async function getOtherParticipantId(
  conversationId: string,
  myUserId: string,
): Promise<string | undefined> {
  const infra = getLocalFirstInfra();
  // For DIRECT encryption we need the recipient even when they haven't
  // accepted yet (PENDING) — the very first intro message must be
  // encryptable for them. `listActive` excludes PENDING and would return
  // empty for newly-created conversations. See `findOtherForEncryption`.
  const other = await infra.participantRepo.findOtherForEncryption(conversationId, myUserId);
  return other?.user_id;
}

async function resolveRole(conversationId: string, userId: string): Promise<ParticipantRole> {
  const infra = getLocalFirstInfra();
  // The right to moderate is read from the GOVERNING conversation's accepted row: the group's for a room, the conversation's own otherwise. A
  // room's own row carries no right, and never a pending row's.
  const role = await infra.participantRepo.getEffectiveRole(conversationId, userId);
  return (role ?? "MEMBER") as ParticipantRole;
}
