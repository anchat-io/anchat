/**
 * In-chat search: a scan of the conversation's WHOLE local history, on the
 * device, by opening each row's own copy.
 *
 * WHY A SCAN AND NOT AN INDEX. An index is a second copy of every message in
 * the clear — in a table, a file, a cache — sitting beside the sealed rows it
 * was made from, and outliving them unless every erase path also reaches it.
 * The own copy (`anc2:`) is a symmetric sealed blob: opening one is a secretbox,
 * not the per-message KEM unwrap of v1, so reading the history again for each
 * search costs less than keeping a plaintext twin of it correct. Nothing here
 * writes: not the database, not a file, not the decrypt cache (a scan would
 * evict the open chat's entries from it, and keep text in memory that nothing
 * is showing). Found text lives only in the results the screen holds.
 *
 * WHAT IT SAYS. A row that does not open (its key has not arrived, it was
 * refused, it is a v1 row) is not a row without the word: it is counted, and
 * the screen says how many could not be searched. Newest first, a page at a
 * time, each page's hits handed over as soon as the page is read.
 */

import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import type { MessageSearchCandidate, SearchCursor } from "@/data/repositories/MessageRepository";
import { matchSpan, foldForSearch } from "@/shared/searchFold";

/** Rows read and opened per step. A cancel takes effect between two of them. */
export const SEARCH_PAGE_SIZE = 250;
/** Characters of context drawn before and after the match. */
const SNIPPET_BEFORE = 32;
const SNIPPET_AFTER = 64;
const ELLIPSIS = "…";
const LINE_BREAKS = /\s+/g;

export interface SearchSnippet {
  /** Text before the match, `…`-prefixed when it was cut. */
  before: string;
  /** The matched text exactly as written (accents and capitals kept). */
  match: string;
  /** Text after the match, `…`-suffixed when it was cut. */
  after: string;
}

export interface SearchHit {
  messageId: string;
  senderId: string;
  sentAt: string;
  snippet: SearchSnippet;
}

/** What one page of the scan found, with the running totals. */
export interface SearchProgress {
  /** This page's hits, newest first; earlier pages' hits are not repeated. */
  hits: SearchHit[];
  /** Rows looked at so far, opened or not. */
  scanned: number;
  /** Rows so far that did not open, so were not searched. */
  unsearchable: number;
}

export type SearchOutcome =
  | {
      kind: "complete";
      scanned: number;
      unsearchable: number;
      hitCount: number;
      /** The first reason a row did not open, for the log. No message text. */
      firstUnopenedReason: string | null;
    }
  | { kind: "cancelled" };

export interface SearchDeps {
  /** `MessageRepository.listSearchPage`. */
  listPage(
    conversationId: string,
    after: SearchCursor | null,
    limit: number,
  ): Promise<MessageSearchCandidate[]>;
  /** The chat's decrypt cache, read only (`decryptedFromCache`). */
  cached(messageId: string, versionId: string | null): string | undefined;
  /** The chat's own decrypt of a row (`EncryptionService.decryptMessage`). Throws when it does not open. */
  open(row: MessageSearchCandidate): Promise<string>;
}

/** Cut `s` at a UTF-16 index without splitting a surrogate pair. */
function safeCut(s: string, index: number): number {
  const code = s.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

/** The match with a little of what surrounds it, on one line. */
export function snippetOf(text: string, start: number, end: number): SearchSnippet {
  const from = safeCut(text, Math.max(0, start - SNIPPET_BEFORE));
  const to = safeCut(text, Math.min(text.length, end + SNIPPET_AFTER));
  const oneLine = (s: string) => s.replace(LINE_BREAKS, " ");
  return {
    before: (from > 0 ? ELLIPSIS : "") + oneLine(text.slice(from, start)).trimStart(),
    match: oneLine(text.slice(start, end)),
    after: oneLine(text.slice(end, to)).trimEnd() + (to < text.length ? ELLIPSIS : ""),
  };
}

async function textOf(
  row: MessageSearchCandidate,
  deps: SearchDeps,
): Promise<{ text: string } | { unopened: string }> {
  const cached = deps.cached(row.message_id, row.version_id);
  if (cached !== undefined) return { text: cached };
  try {
    return { text: await deps.open(row) };
  } catch (err) {
    // The device is locked: no row opens until the unlock, and that is
    // not "not searchable". The scan stops by this name; its caller waits and runs it
    // again when the history opens.
    if (err instanceof HistoryLockedError) throw err;
    // Counted and named, never read as "no match": the screen says how many
    // rows were not searched, and the log carries the first reason.
    return { unopened: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Scan one conversation for `foldedQuery` (from `foldQuery`). `isCancelled` is
 * asked before each page is read and before its hits are handed over, so a
 * cancelled scan reports nothing more.
 */
export async function scanConversation(args: {
  conversationId: string;
  foldedQuery: string;
  deps: SearchDeps;
  isCancelled: () => boolean;
  onProgress: (progress: SearchProgress) => void;
  pageSize?: number;
}): Promise<SearchOutcome> {
  const { conversationId, foldedQuery, deps, isCancelled, onProgress } = args;
  const pageSize = args.pageSize ?? SEARCH_PAGE_SIZE;
  let after: SearchCursor | null = null;
  // A message of ours placed while the scan runs moves from the unplaced head
  // to its position, and can be read twice: it is counted and matched once.
  const seen = new Set<string>();
  let scanned = 0;
  let unsearchable = 0;
  let hitCount = 0;
  let firstUnopenedReason: string | null = null;
  for (;;) {
    if (isCancelled()) return { kind: "cancelled" };
    const rows = await deps.listPage(conversationId, after, pageSize);
    const hits: SearchHit[] = [];
    let fresh = 0;
    for (const row of rows) {
      if (seen.has(row.message_id)) continue;
      seen.add(row.message_id);
      fresh++;
      const opened = await textOf(row, deps);
      if ("unopened" in opened) {
        unsearchable++;
        firstUnopenedReason ??= opened.unopened.slice(0, 160);
        continue;
      }
      if (!foldForSearch(opened.text).includes(foldedQuery)) continue;
      const span = matchSpan(opened.text, foldedQuery);
      // The two folds are one function applied two ways; a disagreement is a
      // defect in searchFold, said as one rather than drawn as a missing hit.
      if (!span) throw new Error("searchFold: foldForSearch matched and matchSpan did not");
      hits.push({
        messageId: row.message_id,
        senderId: row.sender_id,
        sentAt: row.sent_at,
        snippet: snippetOf(opened.text, span.start, span.end),
      });
    }
    scanned += fresh;
    hitCount += hits.length;
    if (isCancelled()) return { kind: "cancelled" };
    onProgress({ hits, scanned, unsearchable });
    if (rows.length < pageSize) {
      return { kind: "complete", scanned, unsearchable, hitCount, firstUnopenedReason };
    }
    after = olderCursor(after, rows[rows.length - 1]);
  }
}

/**
 * The cursor past `oldest`, in the chat's order — unplaced rows by
 * time and id, then placed ones by position — refused unless it moved strictly
 * on: a page that did not would be read again for ever, the scan spinning with
 * "Searching…" on screen and nothing saying why.
 */
function olderCursor(after: SearchCursor | null, oldest: MessageSearchCandidate): SearchCursor {
  const next: SearchCursor =
    oldest.created_seq == null
      ? { placed: false, sentAt: oldest.sent_at, messageId: oldest.message_id }
      : { placed: true, createdSeq: oldest.created_seq };
  if (!movedOn(after, next)) {
    throw new Error(`search page did not move older (after ${show(after)}, oldest ${show(next)})`);
  }
  return next;
}

function movedOn(after: SearchCursor | null, next: SearchCursor): boolean {
  if (!after) return true;
  if (!after.placed) {
    if (next.placed) return true; // past the unplaced head, into the positions
    return (
      next.sentAt < after.sentAt ||
      (next.sentAt === after.sentAt && next.messageId < after.messageId)
    );
  }
  return next.placed && next.createdSeq < after.createdSeq;
}

function show(c: SearchCursor | null): string {
  if (!c) return "start";
  return c.placed ? `#${c.createdSeq}` : `${c.sentAt}/${c.messageId}`;
}

/**
 * The scan in flight for each conversation. Starting one cancels the one
 * before it and waits for it to stop, so two never run at once for one
 * conversation — whoever starts them (a new query, a second screen on the
 * same chat).
 */
const running = new Map<string, { cancel: () => void; done: Promise<unknown> }>();

export interface SearchHandle {
  cancel(): void;
  done: Promise<SearchOutcome>;
}

/** Start a scan of `conversationId`, replacing whatever scan of it is running. */
export function startConversationSearch(args: {
  conversationId: string;
  foldedQuery: string;
  deps: SearchDeps;
  onProgress: (progress: SearchProgress) => void;
  pageSize?: number;
}): SearchHandle {
  let cancelled = false;
  const previous = running.get(args.conversationId);
  previous?.cancel();
  const done = (async (): Promise<SearchOutcome> => {
    // Its outcome is its own caller's; here only its end matters.
    if (previous) await previous.done.catch(() => undefined);
    return scanConversation({ ...args, isCancelled: () => cancelled });
  })();
  const entry = {
    cancel: () => {
      cancelled = true;
    },
    done,
  };
  running.set(args.conversationId, entry);
  const release = () => {
    if (running.get(args.conversationId) === entry) running.delete(args.conversationId);
  };
  done.then(release, release);
  return { cancel: entry.cancel, done };
}
