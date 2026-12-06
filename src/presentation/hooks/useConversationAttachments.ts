/**
 * The media or file rows of one conversation, for a profile's Media / Files tabs.
 * Reads the local database alone
 * (`AttachmentRepository.listByConversation`): nothing here touches the network.
 *
 * Four states, each its own fact (the rule: "Two different facts must
 * never share one representation"):
 *
 * - `none`: there is no infra (before it is built, after it is torn down) or no
 *   conversation. The screen draws its empty state and does nothing.
 * - `loading`: a first read is on its way. Never drawn as "nothing shared".
 * - `locked`: the history is locked (`infra.historyOpen()`). The rows' file keys are
 *   under H, so nothing could be opened; the list is never offered as empty. Read
 *   again at the vault's unlock (`HISTORY_UNLOCKED_TOPIC`); the lock
 *   (`HISTORY_LOCKED_TOPIC`) reads again too, and says it.
 * - `loaded`: the rows, newest first; `hasMore` while an older page is held.
 *
 * A read that fails otherwise is `failed`, logged by name, never an empty list;
 * `loadMore` then reads again what was shown.
 *
 * Patch one message, with a full read as the safety net (the rule:
 * "Incremental list updates"): `messages_changed:<id>` naming a `messageId`
 * re-reads that message's rows and splices them in (dropped when deleted or no
 * longer shown; never spliced below the window while older pages are held). The
 * full read of every loaded page runs on mount, a payload-less emit (an erase),
 * `storage_changed` (a released file's local copy may have gone), the unlock and
 * the lock, and when a patch fails. A patch that lands during a full read asks it
 * to run again.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AttachmentType,
  ConversationAttachment,
  ConversationAttachmentCursor,
  ConversationAttachmentPage,
} from "@/data/repositories/AttachmentRepository";
import { compareConversationAttachments } from "@/data/repositories/conversationAttachments";
import { logger } from "@/infrastructure/logger";
import { PlainMediaError } from "@/shared/plainMedia";
import { HISTORY_LOCKED_TOPIC, HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "./historyLocked";
import { useInfra } from "./useInfraReactivity";

export type ConversationAttachmentsState =
  | { status: "none" }
  | { status: "loading" }
  | { status: "locked" }
  | { status: "loaded"; items: ConversationAttachment[]; hasMore: boolean }
  | { status: "failed"; error: Error };

export interface ConversationAttachmentsResult {
  state: ConversationAttachmentsState;
  /**
   * The next older page, appended; after `failed`, the shown pages read again.
   * Nothing while a read runs or nothing more is held.
   */
  loadMore: () => void;
}

/** One page by default: three columns of a grid, twenty rows down. */
export const CONVERSATION_ATTACHMENTS_PAGE = 60;

export interface AttachmentReadDeps {
  listByConversation: (
    conversationId: string,
    kinds: readonly AttachmentType[],
    opts: { before?: ConversationAttachmentCursor | null; limit: number },
  ) => Promise<ConversationAttachmentPage>;
  /** Whether the account's history vault is open (`infra.historyOpen`). */
  historyOpen: () => boolean;
}

export type AttachmentRead =
  | { status: "locked" }
  | { status: "loaded"; page: ConversationAttachmentPage };

/** Whether a failure is only the lock: the vault's own error, or the media key held "locked". */
export function isLockedFailure(err: unknown): boolean {
  return isHistoryLocked(err) || (err instanceof PlainMediaError && err.code === "media.locked");
}

/**
 * One read: `locked` before anything is read while the vault is closed (and when the
 * read itself meets the lock), else the page. Any other failure is thrown as it came.
 */
export async function readConversationAttachments(
  deps: AttachmentReadDeps,
  conversationId: string,
  kinds: readonly AttachmentType[],
  opts: { before?: ConversationAttachmentCursor | null; limit: number },
): Promise<AttachmentRead> {
  if (!deps.historyOpen()) return { status: "locked" };
  try {
    return { status: "loaded", page: await deps.listByConversation(conversationId, kinds, opts) };
  } catch (err) {
    if (isLockedFailure(err)) return { status: "locked" };
    throw err;
  }
}

/**
 * The window with one message's rows replaced by `fresh` (its rows as they are now:
 * none when deleted or no longer shown). A row that sorts below the window's last
 * item while older pages are held is not the window's, and is left out.
 */
export function spliceMessageRows(
  items: readonly ConversationAttachment[],
  hasMore: boolean,
  messageId: string,
  fresh: readonly ConversationAttachment[],
): ConversationAttachment[] {
  const kept = items.filter(r => r.message_id !== messageId);
  const last = kept[kept.length - 1];
  const inWindow = fresh.filter(
    r => !hasMore || last === undefined || compareConversationAttachments(r, last) < 0,
  );
  return [...kept, ...inWindow].sort(compareConversationAttachments);
}

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

export function useConversationAttachments(
  conversationId: string | null,
  kinds: readonly AttachmentType[],
  pageSize: number = CONVERSATION_ATTACHMENTS_PAGE,
): ConversationAttachmentsResult {
  const infra = useInfra();
  const kindsKey = [...kinds].sort().join(",");
  const [state, setStateRaw] = useState<ConversationAttachmentsState>(() =>
    infra && conversationId ? { status: "loading" } : { status: "none" },
  );
  // The state the patches splice into, current between renders.
  const current = useRef(state);
  const setState = useCallback((next: ConversationAttachmentsState) => {
    current.current = next;
    setStateRaw(next);
  }, []);
  const loadMoreRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!infra || !conversationId) {
      setState({ status: "none" });
      loadMoreRef.current = () => {};
      return;
    }
    const kindList = kindsKey.split(",") as AttachmentType[];
    const repo = infra.attachmentRepo;
    const deps: AttachmentReadDeps = {
      listByConversation: (id, k, o) => repo.listByConversation(id, k, o),
      historyOpen: () => infra.historyOpen(),
    };
    // The paging of the window on screen: how many pages it covers, and where it ended.
    let pages = 1;
    let next: ConversationAttachmentCursor | null = null;
    let disposed = false;
    let running = false;
    let rerun = false;
    setState({ status: "loading" });

    const settleLoaded = (items: ConversationAttachment[], page: ConversationAttachmentPage) => {
      next = page.next;
      setState({ status: "loaded", items, hasMore: page.next !== null });
      // A page cut short by its bound on reads (a long run of released rows) reads on.
      if (items.length < pageSize * pages && page.next !== null) {
        queueMicrotask(() => loadMoreRef.current());
      }
    };

    // The whole window again: every page loaded so far, in one read.
    const readAll = async (reason: string): Promise<void> => {
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        do {
          rerun = false;
          try {
            const read = await readConversationAttachments(deps, conversationId, kindList, {
              limit: pageSize * pages,
            });
            if (disposed) return;
            if (read.status === "loaded") settleLoaded(read.page.rows, read.page);
            else {
              next = null;
              setState(read);
            }
          } catch (err) {
            if (disposed) return;
            const error = asError(err);
            logger.error("conversation_attachments.read_failed", {
              reason,
              message: error.message,
            });
            setState({ status: "failed", error });
          }
        } while (rerun && !disposed);
      } finally {
        running = false;
      }
    };

    // One message's rows, spliced into the window; any doubt reads the window again.
    const patchOne = async (messageId: string): Promise<void> => {
      const shown = current.current;
      if (running || shown.status !== "loaded") {
        void readAll("patch_without_window");
        return;
      }
      if (!infra.historyOpen()) {
        void readAll("patch_locked");
        return;
      }
      try {
        const fresh = await repo.listByMessageInConversation(conversationId, messageId, kindList);
        if (disposed) return;
        const now = current.current;
        if (running || now.status !== "loaded") {
          // A full read started meanwhile: it reconciles.
          rerun = true;
          if (!running) void readAll("patch_raced");
          return;
        }
        setState({
          status: "loaded",
          items: spliceMessageRows(now.items, now.hasMore, messageId, fresh),
          hasMore: now.hasMore,
        });
      } catch (err) {
        if (disposed) return;
        logger.warn("conversation_attachments.patch_failed", {
          message: asError(err).message,
          locked: isLockedFailure(err),
        });
        void readAll("patch_failed");
      }
    };

    // The next older page, appended to what is on screen; after a failure, a retry.
    loadMoreRef.current = () => {
      if (current.current.status === "failed") {
        void readAll("retry");
        return;
      }
      const before = next;
      if (running || before === null) return;
      running = true;
      void (async () => {
        try {
          const read = await readConversationAttachments(deps, conversationId, kindList, {
            before,
            limit: pageSize,
          });
          if (disposed) return;
          if (read.status !== "loaded") {
            next = null;
            setState(read);
            return;
          }
          const prev = current.current;
          pages += 1;
          settleLoaded(
            prev.status === "loaded" ? [...prev.items, ...read.page.rows] : read.page.rows,
            read.page,
          );
        } catch (err) {
          if (disposed) return;
          const error = asError(err);
          logger.error("conversation_attachments.page_failed", { message: error.message });
          setState({ status: "failed", error });
        } finally {
          running = false;
          // A change that came while the page was read reads the window again.
          if (rerun && !disposed) void readAll("rerun_after_page");
        }
      })();
    };

    const offRows = infra.emitter.on(`messages_changed:${conversationId}`, payload => {
      const messageId = (payload as { messageId?: unknown } | undefined)?.messageId;
      if (typeof messageId === "string") void patchOne(messageId);
      else void readAll("messages_changed");
    });
    const offStorage = infra.emitter.on("storage_changed", () => {
      void readAll("storage_changed");
    });
    // A list read while the history was locked is read again when the vault opens.
    const offUnlocked = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => {
      void readAll("history_unlocked");
    });
    // And at the lock: what was listed can no longer be opened.
    const offLocked = infra.emitter.on(HISTORY_LOCKED_TOPIC, () => {
      void readAll("history_locked");
    });
    void readAll("mount");

    return () => {
      disposed = true;
      loadMoreRef.current = () => {};
      offRows();
      offStorage();
      offUnlocked();
      offLocked();
    };
  }, [infra, conversationId, kindsKey, pageSize, setState]);

  const loadMore = useCallback(() => loadMoreRef.current(), []);
  return { state, loadMore };
}
