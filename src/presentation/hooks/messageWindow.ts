/**
 * Which part of a conversation the chat shows, and what lies at each edge of
 * it.
 *
 * The chat renders ONE held range (`src/shared/seqRanges.ts`) — never two. A
 * window is a stretch of positions inside that range: the live window runs
 * from somewhere in the live range up to the newest message and everything this
 * device has not placed yet; a jump's window is anchored at its target, bounded
 * on both sides, inside whichever range holds the target. A window is bounded
 * by POSITIONS, never by a count of rows, so a gap filling above or below it
 * cannot push what the reader is looking at out of it — which is what "the
 * newest N" did to a jump target the moment the gap above it filled.
 *
 * At each edge of the window lies one of three things, and the list draws them
 * differently: more of the same range on this device (`local`, paged in
 * instantly), the end of the range with messages that are not here (`gap`,
 * a bounded fetch), or the start of the conversation (`start`). At the top of
 * the live window lies the live edge.
 *
 * Pure: no React, no I/O. `useMessages` reads the timeline and the rows; this
 * decides.
 */

import { liveRange, rangeHolding, type SeqRange } from "@/shared/seqRanges";

/** What the reader asked to see. */
export type MessageView =
  /** The newest messages, following new ones as they arrive. */
  | { kind: "live" }
  /** A window around a position (a jump, the first unread), until it reaches the live edge. */
  | { kind: "anchored"; at: number };

/** The window, as the hook holds it between reads. `lo`/`hi` null = not sized yet. */
export interface WindowState {
  view: MessageView;
  lo: number | null;
  /** For an anchored view only: the highest position shown. */
  hi: number | null;
}

export type OlderEdge = "local" | "gap" | "start";
export type NewerEdge = "live" | "local" | "gap";

/** One read's decision: the bounds to read and what lies past each of them. */
export interface WindowPlan {
  /** The range the window lies in; null when this device holds no placed message. */
  range: SeqRange | null;
  /** Whether that range is the live one (reaches the sync cursor, or is the newest held). */
  rangeIsLive: boolean;
  lo: number;
  /** null = the live edge: everything from `lo` up, with the unplaced sends. */
  hi: number | null;
  olderEdge: OlderEdge;
  newerEdge: NewerEdge;
}

/** Messages a page brings into the window from the device. */
export const WINDOW_PAGE = 50;
/** Messages at or below a jump target in the window it opens. */
export const JUMP_CONTEXT_BELOW = 25;
/**
 * Messages above a jump target in the window it opens. Few, on purpose: the
 * list remounts on the new window with the newest of it at the bottom, so the
 * target is this many rows up — within what the list renders on its first
 * pass, which is what lets the one scroll to it land without measuring a
 * frontier first. The rest above it is paged in as the reader scrolls.
 */
export const JUMP_CONTEXT_ABOVE = 5;
/** Messages at or below the read cursor kept under the "New messages" divider. */
export const UNREAD_CONTEXT_BELOW = 5;

/** Above every position: "below the top" when the top is not a position. */
export const ABOVE_ALL = Number.MAX_SAFE_INTEGER;

export const LIVE: MessageView = { kind: "live" };

/** The live range: the one reaching the cursor, else the newest one held. */
export function liveRangeOf(ranges: readonly SeqRange[], cursor: number): SeqRange | null {
  const reaching = liveRange(ranges, cursor);
  if (reaching) return reaching;
  // Nothing reaches the cursor (it was reset by an erase, or the rows were
  // written before ranges were recorded): the newest held range is where the
  // live edge is. Its boundary below says what is not known to follow on.
  let top: SeqRange | null = null;
  for (const r of ranges) if (!top || r.to > top.to) top = r;
  return top;
}

/** The range a view lies in, and whether it is the live range. */
export function rangeOfView(
  ranges: readonly SeqRange[],
  cursor: number,
  view: MessageView,
): { range: SeqRange | null; rangeIsLive: boolean } {
  const live = liveRangeOf(ranges, cursor);
  if (view.kind === "live") return { range: live, rangeIsLive: true };
  const held = rangeHolding(ranges, view.at);
  return { range: held, rangeIsLive: held !== null && live !== null && held.from === live.from };
}

/**
 * The bounds to read, clamped into the range, and the edges past them. `lo`
 * and `hi` must be sized (the hook sizes them from the rows before planning).
 */
export function planWindow(
  range: SeqRange | null,
  rangeIsLive: boolean,
  state: { view: MessageView; lo: number; hi: number | null },
  domain: SeqDomain | null,
): WindowPlan {
  if (!range) {
    // Nothing placed is held at the live edge: only the unplaced sends show.
    // Below them, for a conversation on the server's topic, is a gap the newest
    // page fills. A DM (author's order) has no server history: holding
    // nothing is "the start of what this device holds", never a gap — a gap
    // drew a loading row no fill could ever end (an
    // accepted, empty DM opened to a skeleton for good). `null`: the
    // conversation row is not held yet, which only a server conversation can
    // be (a DM is projected on this device before its chat can open).
    return {
      range: null,
      rangeIsLive: true,
      lo: ABOVE_ALL,
      hi: null,
      olderEdge: domain === "author" ? "start" : "gap",
      newerEdge: "live",
    };
  }
  // A range only shrinks by a delete; the window never reaches past it.
  const lo = Math.max(state.lo, range.from);
  // An anchored window that has reached the top of the live range IS the live
  // window: it takes the live edge, the unplaced sends with it, from here on.
  const live = state.view.kind === "live" || (rangeIsLive && (state.hi ?? range.to) >= range.to);
  const hi = live ? null : Math.min(state.hi ?? range.to, range.to);
  const olderEdge: OlderEdge = lo > range.from ? "local" : range.from === 0 ? "start" : "gap";
  const newerEdge: NewerEdge = hi === null ? "live" : hi < range.to ? "local" : "gap";
  return { range, rangeIsLive, lo, hi, olderEdge, newerEdge };
}

/**
 * Whether a row at `seq` (null = unplaced) belongs in the window planned.
 *
 * A LIVE window planned while nothing placed was held (`range` null, `lo` ABOVE_ALL)
 * is the live edge and everything that will be placed under it: the first row to be
 * placed — an own send drawing its position, the first message in — is in it. Read
 * against `lo` alone it was out, so the open chat dropped the placement and the SENT
 * of every message sent before anything else was held, and showed the clock until it
 * was re-entered ("the first messages, before the other writes").
 */
export function inWindow(
  plan: { lo: number; hi: number | null; range?: SeqRange | null },
  seq: number | null,
): boolean {
  if (seq === null) return plan.hi === null;
  if (plan.hi === null && plan.range === null) return true;
  return seq >= plan.lo && (plan.hi === null || seq <= plan.hi);
}

/**
 * Whose order a conversation's positions are in (local migration
 * 0207 `conversations.seq_domain`): the server's topic (a group), or the
 * author's clock (a DM — there is no server topic of it any more). Two domains
 * of seq in one column, told apart by this and nothing else.
 */
export type SeqDomain = "server" | "author";

/** The refusal of a server question about a conversation in the author's order. */
export const HISTORY_NOT_ON_SERVER = "HISTORY_NOT_ON_SERVER";

/**
 * A history page asked of a conversation whose history is on no server:
 * a DM's only source is the mailbox, which holds everything this device will
 * ever receive of it. At the window's edge there is "the start of what this
 * device holds", never a gap to fetch.
 */
export class HistoryNotOnServerError extends Error {
  readonly code = HISTORY_NOT_ON_SERVER;
  constructor(readonly conversationId: string) {
    super(`${conversationId}: its history is on no server [${HISTORY_NOT_ON_SERVER}]`);
    this.name = "HistoryNotOnServerError";
  }
}

/** A conversation row's seq domain, read exactly: a row without one is not a row of this schema. */
export function seqDomainOf(row: { conversation_id?: string; seq_domain?: unknown }): SeqDomain {
  if (row.seq_domain === "server" || row.seq_domain === "author") return row.seq_domain;
  throw new Error(
    `conversation ${row.conversation_id ?? "?"} carries no seq_domain (${String(row.seq_domain)})`,
  );
}

/** Throws `HistoryNotOnServerError` for a conversation in the author's order. */
export function requireServerHistory(conversationId: string, domain: SeqDomain): void {
  if (domain === "author") throw new HistoryNotOnServerError(conversationId);
}

/**
 * How many rows of a window are opened first when the vault opens again: more than a screen of
 * bubbles holds, so what the reader sees is opened before the rest of the window.
 */
export const SHOWN_FIRST = 20;

/**
 * Which rows of a window (`rows`, in any order) the reader sees, to be opened first: the newest
 * `count` for a live view (a row not placed yet is the newest of all: an own send), the `count`
 * nearest the position of an anchored one. Indices into `rows`.
 */
export function rowsShownFirst(
  rows: readonly { created_seq?: number | null }[],
  view: MessageView,
  count = SHOWN_FIRST,
): Set<number> {
  const at = view.kind === "anchored" ? view.at : Number.POSITIVE_INFINITY;
  const distance = (seq: number | null | undefined) =>
    seq === null || seq === undefined
      ? view.kind === "live"
        ? Number.NEGATIVE_INFINITY
        : Number.POSITIVE_INFINITY
      : view.kind === "live"
        ? -seq
        : Math.abs(seq - at);
  const order = rows.map((row, i) => ({ i, d: distance(row.created_seq) }));
  order.sort((a, b) => a.d - b.d);
  return new Set(order.slice(0, count).map(o => o.i));
}
