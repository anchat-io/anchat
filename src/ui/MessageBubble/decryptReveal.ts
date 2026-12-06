/**
 * The decrypt reveal: only when
 * a message really waited for a key, its characters scramble and settle into
 * the real text. Pure: the bubble and its hook read it, the spec holds it.
 *
 * - The trigger is `decrypt_pending` going from true to false on the same
 *   mounted bubble (a key arrived). Never `decrypt_locked`: the history
 *   unlocking is the phone being unlocked, not a key arriving, and a whole
 *   window of rows opens at once there.
 * - A row that opens on its own first render (a chat opened, a row scrolled in)
 *   never reveals.
 * - At most `MAX_CONCURRENT_REVEALS` play at once: a key that opens a backlog
 *   reveals the first few and the rest simply appear.
 * - A long text appears at once (`REVEAL_MAX_CHARS`): scrambling it would relay
 *   out a large block on every frame.
 */
import { motion } from "@/ui/theme/motion";

/** One reveal, from the first scrambled frame to the real text (the sample's ~700 ms). */
export const REVEAL_MS = motion.duration.slow * 2;

/** Reveals playing at once, at most. */
export const MAX_CONCURRENT_REVEALS = 3;

/** A text longer than this appears without a reveal. */
export const REVEAL_MAX_CHARS = 400;

/** The characters a scrambled position shows (the round-3 sample's set). */
export const SCRAMBLE_GLYPHS = "ABCDEFabcdef0123456789#$%&*+=/";

/** Whether the change from the render before to this one reveals the text. */
export function revealsOnChange(wasPending: boolean, pending: boolean): boolean {
  return wasPending && !pending;
}

/** Whether a text is short enough to reveal. */
export function revealFits(text: string): boolean {
  return text.length > 0 && text.length <= REVEAL_MAX_CHARS;
}

/** The cap on reveals playing at once. */
export class RevealSlots {
  private playing = 0;
  constructor(private readonly max: number) {}

  /** Takes a slot; false when every slot is taken (that row does not reveal). */
  take(): boolean {
    if (this.playing >= this.max) return false;
    this.playing += 1;
    return true;
  }

  /** Gives a taken slot back. */
  give(): void {
    if (this.playing === 0) throw new Error("RevealSlots.give: no slot is taken");
    this.playing -= 1;
  }

  get active(): number {
    return this.playing;
  }
}

/** The app's one cap, shared by every bubble. */
export const revealSlots = new RevealSlots(MAX_CONCURRENT_REVEALS);

/**
 * The text at `progress` (0..1): the first `progress` share of its characters
 * settled, the rest scrambled; whitespace and line breaks always kept, so the
 * words keep their places. At 1 it is the text itself.
 */
export function scrambleFrame(
  text: string,
  progress: number,
  random: () => number = Math.random,
): string {
  if (progress >= 1) return text;
  const chars = Array.from(text);
  const settled = Math.floor(Math.max(0, progress) * chars.length);
  return chars
    .map((c, i) =>
      i < settled || /\s/.test(c)
        ? c
        : SCRAMBLE_GLYPHS[Math.floor(random() * SCRAMBLE_GLYPHS.length) % SCRAMBLE_GLYPHS.length],
    )
    .join("");
}
