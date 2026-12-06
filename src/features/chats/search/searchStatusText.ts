/**
 * What the search results say about the search itself: one
 * line per fact, never two facts folded into one sentence. "Still searching",
 * "searched every message this device holds", "older messages are not on this
 * device" and "some messages could not be searched" each have their own line,
 * and a line appears only when its fact holds.
 */

import type { ConversationSearchState } from "../hooks/useConversationSearch";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function searchStatusLines(state: ConversationSearchState): string[] {
  switch (state.phase) {
    case "idle":
      return [];
    case "failed":
      return ["The search stopped because of an error. Close it and search again."];
    case "searching":
      return [
        `Searching… ${plural(state.scanned, "message", "messages")} so far, ${plural(state.hits.length, "result", "results")}`,
        ...unsearchableLine(state.unsearchable),
      ];
    case "complete":
      return [
        `Searched all ${plural(state.scanned, "message", "messages")} on this device: ${plural(state.hits.length, "result", "results")}`,
        olderHistoryLine(state.olderHistory),
        ...unsearchableLine(state.unsearchable),
      ];
  }
}

function olderHistoryLine(older: "all-held" | "older-not-held" | "not-known"): string {
  switch (older) {
    case "all-held":
      return "This device holds the whole conversation.";
    case "older-not-held":
      return "Older messages of this conversation are not on this device, so they were not searched. Scroll up in the chat to bring them here.";
    case "not-known":
      return "Older messages may exist that are not on this device yet. Scroll up in the chat to bring them here.";
  }
}

function unsearchableLine(n: number): string[] {
  return n > 0
    ? [`${plural(n, "message", "messages")} could not be searched: not opened on this device.`]
    : [];
}
