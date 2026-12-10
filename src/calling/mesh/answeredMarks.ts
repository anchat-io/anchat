/**
 * The handshakes a group call answered on this phone, kept across this phone's stays in
 * that call. In memory only.
 *
 * A party that leaves a group call and is added again to the same call comes back with new
 * signaling: its session store and counter windows start empty. A handshake of its FIRST
 * stay, delivered again during the second, would then open as new (when it drew no one-time
 * prekey, nothing else refuses it). So the marks of what the call answered outlive the stay:
 * `MeshSignaling.clear()` deposits them here, and a new `MeshSignaling` of the same call is
 * seeded from them (`CallSessionStore.rememberAnswered`).
 *
 * An entry goes when the server says the call ended (`endAnsweredMarks`), or once it is older
 * than the longest a group call lives on the server (its sweep, 12 h). After an app restart
 * between two stays the marks are gone, and only the prekey's deletion protects.
 */

import type { AnsweredMarks } from "@/core/use-cases/calls/callSessions";

/** The longest a group call lives on the server (`GroupCallSweepSeconds`). */
export const ANSWERED_MARKS_TTL_MS = 12 * 3600 * 1000;

const marks = new Map<string, { marks: AnsweredMarks; at: number }>();
/** Calls the server said ended: their marks are not kept again. */
const ended = new Map<string, number>();

function prune(now: number): void {
  for (const [callId, e] of marks) if (now - e.at > ANSWERED_MARKS_TTL_MS) marks.delete(callId);
  for (const [callId, at] of ended) if (now - at > ANSWERED_MARKS_TTL_MS) ended.delete(callId);
}

/** Keep what `callId` answered on this phone, with what was kept before. */
export function depositAnsweredMarks(callId: string, held: AnsweredMarks, now: number): void {
  prune(now);
  if (ended.has(callId)) return;
  const before = marks.get(callId)?.marks;
  marks.set(callId, {
    marks: {
      answered: [...new Set([...(before?.answered ?? []), ...held.answered])],
      ids: [...new Set([...(before?.ids ?? []), ...held.ids])],
    },
    at: now,
  });
}

/** What `callId` answered on this phone in an earlier stay, or null. */
export function answeredMarksOf(callId: string, now: number): AnsweredMarks | null {
  prune(now);
  return marks.get(callId)?.marks ?? null;
}

/** The server said `callId` ended: nothing of it is kept. */
export function endAnsweredMarks(callId: string, now: number): void {
  prune(now);
  marks.delete(callId);
  ended.set(callId, now);
}

/** Every entry goes (a test's reset, an account's teardown). */
export function clearAnsweredMarks(): void {
  marks.clear();
  ended.clear();
}
