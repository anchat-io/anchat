/**
 * In-chat search for the open conversation: the query, folded
 * and debounced, scanned over the conversation's whole local history by
 * `startConversationSearch`, its hits streamed into state newest first.
 *
 * A new query, closing the search or leaving the screen cancels the scan in
 * flight (between two pages). Reads the infra through `useInfra()` and does
 * nothing without one.
 */

import { onDecryptedTextDropped } from "@/presentation/hooks/decryptedText";
import { HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "@/presentation/hooks/historyLocked";
import { useEffect, useState } from "react";
import { logger } from "@/infrastructure/logger";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { decryptedFromCache } from "@/presentation/hooks/useMessages";
import { foldQuery } from "@/shared/searchFold";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import {
  startConversationSearch,
  type SearchDeps,
  type SearchHandle,
  type SearchHit,
} from "../search/conversationSearch";
import { olderHistoryOnDevice, type OlderHistory } from "../search/olderHistory";
import type { SeqRange } from "@/shared/seqRanges";

/** How long typing must pause before a scan starts. */
export const SEARCH_DEBOUNCE_MS = 250;

interface Found {
  hits: SearchHit[];
  /** Rows looked at, opened or not. */
  scanned: number;
  /** Rows that did not open on this device, so were not searched. */
  unsearchable: number;
  /**
   * What each sender of `hits` is drawn as, by user id: `peerDisplayName` — a name,
   * a verified handle, or the named state of a profile this device does not hold
   * (a user with no row at all is "User"), never "Unknown".
   */
  senders: Record<string, string>;
}

/**
 * Three facts kept apart: nothing is being searched; a scan is still going
 * (its hits so far are shown); the scan read every row this device holds. The
 * last carries the fourth: whether older messages exist that it could not read
 * because this device does not hold them. A scan that failed says so.
 */
export type ConversationSearchState =
  | { phase: "idle" }
  | ({ phase: "searching" } & Found)
  | ({ phase: "complete"; olderHistory: OlderHistory } & Found)
  | { phase: "failed"; reason: string };

type Running = ({ phase: "searching" } & Found) | ({ phase: "complete" } & Found);

const EMPTY: Found = { hits: [], scanned: 0, unsearchable: 0, senders: {} };

function depsFor(
  infra: LocalFirstInfra,
  conversationId: string,
  conversationType: "DIRECT" | "GROUP" | "CHANNEL",
  viewerUserId: string | null,
): SearchDeps {
  return {
    listPage: (conversationId, before, limit) =>
      infra.messageRepo.listSearchPage(conversationId, before, limit),
    cached: decryptedFromCache,
    // The chat's own decrypt, so a row opens (or is refused) here exactly as
    // it does in its bubble.
    open: row =>
      infra.encryption.decryptMessage(row.encrypted_content, {
        conversationId,
        conversationType,
        senderUserId: row.sender_id,
        viewerUserId: viewerUserId ?? row.sender_id,
      }),
  };
}

async function namesOf(infra: LocalFirstInfra, ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    // A peer's claimed username is not a name until it is verified.
    out[id] = peerDisplayName(await infra.userRepo.findById(id));
  }
  return out;
}

export function useConversationSearch(args: {
  conversationId: string;
  /** The text in the search field, as typed. */
  query: string;
  /** False while the search bar is closed. */
  active: boolean;
  viewerUserId: string | null;
  /**
   * The ranges the open chat holds of the conversation (`useMessages`'
   * `heldRanges`), read by `olderHistoryOnDevice`; null before its
   * first read.
   */
  chatHeldRanges: readonly SeqRange[] | null;
}): ConversationSearchState {
  const { conversationId, active, viewerUserId } = args;
  const infra = useInfra();
  const folded = active ? foldQuery(args.query) : null;
  const [running, setRunning] = useState<Running | { phase: "failed"; reason: string } | null>(
    null,
  );
  // Moves when the account's history opens after a scan the lock stopped:
  // the scan runs again then. Until then the search is drawn as still searching, never as
  // rows that could not be searched.
  const [unlockRuns, setUnlockRuns] = useState(0);

  useEffect(() => {
    if (!infra || !conversationId || folded === null) {
      setRunning(null);
      return;
    }
    // Searching from the first keystroke: the previous query's hits are not
    // this query's, and must not stand while the debounce runs.
    setRunning({ phase: "searching", ...EMPTY });
    let live = true;
    let stopWaiting: (() => void) | null = null;
    let handle: SearchHandle | null = null;
    const known = new Set<string>();
    const timer = setTimeout(() => {
      void (async () => {
        const startedAt = Date.now();
        try {
          // Mirrors useMessages' own lookup: the type only words a v1 refusal.
          const conv = await infra.conversationRepo.findById(conversationId);
          if (!live) return;
          const type = (conv?.conversation_type ?? "GROUP") as "DIRECT" | "GROUP" | "CHANNEL";
          handle = startConversationSearch({
            conversationId,
            foldedQuery: folded,
            deps: depsFor(infra, conversationId, type, viewerUserId),
            onProgress: progress => {
              const fresh = [...new Set(progress.hits.map(h => h.senderId))].filter(
                id => !known.has(id),
              );
              fresh.forEach(id => known.add(id));
              setRunning(prev =>
                prev && prev.phase !== "failed"
                  ? {
                      ...prev,
                      hits: prev.hits.concat(progress.hits),
                      scanned: progress.scanned,
                      unsearchable: progress.unsearchable,
                    }
                  : prev,
              );
              if (fresh.length === 0) return;
              namesOf(infra, fresh).then(
                names => {
                  if (!live) return;
                  setRunning(prev =>
                    prev && prev.phase !== "failed"
                      ? { ...prev, senders: { ...prev.senders, ...names } }
                      : prev,
                  );
                },
                (err: unknown) => {
                  // The hits stand; only their sender line is missing, and the
                  // log says why.
                  logger.warn("chat_search.sender_lookup_failed", {
                    conversationId,
                    reason: err instanceof Error ? err.message : String(err),
                  });
                },
              );
            },
          });
          const outcome = await handle.done;
          if (!live || outcome.kind === "cancelled") return;
          logger.info("chat_search.scan_done", {
            conversationId,
            scanned: outcome.scanned,
            hit_count: outcome.hitCount,
            unsearchable: outcome.unsearchable,
            first_unopened_reason: outcome.firstUnopenedReason,
            ms: Date.now() - startedAt,
          });
          setRunning(prev =>
            prev && prev.phase !== "failed" ? { ...prev, phase: "complete" } : prev,
          );
        } catch (err) {
          if (isHistoryLocked(err)) {
            logger.debug("chat_search.scan_locked", { conversationId });
            if (!live) return;
            setRunning({ phase: "searching", ...EMPTY });
            const off = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => {
              off();
              if (live) setUnlockRuns(n => n + 1);
            });
            stopWaiting = off;
            return;
          }
          const reason = err instanceof Error ? err.message : String(err);
          logger.warn("chat_search.scan_failed", { conversationId, reason });
          if (live) setRunning({ phase: "failed", reason });
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    // The history vault closed and the decrypted text goes (`decryptedText.ts`): the hits (their
    // snippets are text) are dropped, the scan stops, and it runs again when the vault opens.
    const offDropped = onDecryptedTextDropped(() => {
      handle?.cancel();
      handle = null;
      if (!live) return;
      setRunning({ phase: "searching", ...EMPTY });
      stopWaiting?.();
      const off = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => {
        off();
        if (live) setUnlockRuns(n => n + 1);
      });
      stopWaiting = off;
    });
    return () => {
      live = false;
      clearTimeout(timer);
      stopWaiting?.();
      handle?.cancel();
      offDropped();
    };
  }, [infra, conversationId, folded, viewerUserId, unlockRuns]);

  if (!running || folded === null) return { phase: "idle" };
  if (running.phase === "complete") {
    // Read at render, not frozen at the scan's end: the chat can learn that
    // its history is all here while the results are on screen.
    return { ...running, olderHistory: olderHistoryOnDevice(args.chatHeldRanges) };
  }
  return running;
}
