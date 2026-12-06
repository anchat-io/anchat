/**
 * The one owner of "which voice memo is playing".
 *
 * Every memo bubble builds its own player, and nothing used to know about the
 * others — so tapping a second memo started it ON TOP of the first, a third on
 * top of both, and the only way out was to find each bubble and pause it by
 * hand.
 *
 * That is not a styling choice. Two speech streams are not comprehensible, and
 * the device has ONE audio output: `AVAudioSession` is a per-app singleton with
 * one route, one category, one set of interruption callbacks. The OS enforces
 * exclusivity BETWEEN apps; leaving it unenforced inside one is a gap. It also
 * had a sharper edge — `play()` writes the process-wide audio session on every
 * call, so two simultaneous plays raced two mutations of it, which is the exact
 * surface behind the memo-after-a-call routing failure.
 *
 * A coordinator rather than a `pause()` at each call site, for the reason the
 * codebase already applies to the key store and to guarded navigation: when the
 * constraint is genuinely global, one owner holds it, or the next call site
 * added is the one nobody guards.
 *
 * It owns three things that are the same state seen three ways:
 *
 *   who is playing        exclusivity
 *   what comes after it   auto-advance
 *   how fast              playback rate
 *
 * Rate lives here because it is a preference about listening, not about one
 * bubble: choosing 1.5x on a memo and having the next one revert to 1x is not
 * what anyone means by the control. It applies to whatever plays next, so it
 * belongs with whatever decides what plays next.
 *
 * Module-level and not a React context on purpose — the constraint is the
 * device's, so it must hold across every list, screen and remount, and a
 * provider boundary is a place it could fail to.
 */

const PLAYBACK_RATES = [1, 1.5, 2] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

interface Registration {
  /** Ordering key. Chat order, so "next" means the next one down the chat. */
  sentAt: number;
  play: () => void;
  pause: () => void;
  setRate: (rate: PlaybackRate) => void;
}

const registry = new Map<string, Registration>();
const rateListeners = new Set<(rate: PlaybackRate) => void>();

let currentId: string | null = null;
let rate: PlaybackRate = 1;

/**
 * Announce a mounted memo. Returns the unregister, which every caller must run
 * on unmount: a stale entry would let auto-advance hand the slot to a bubble
 * whose player is gone.
 */
export function registerMemo(messageId: string, reg: Registration): () => void {
  registry.set(messageId, reg);
  return () => {
    registry.delete(messageId);
    if (currentId === messageId) currentId = null;
  };
}

/**
 * Take the playback slot. Pauses whoever held it first.
 *
 * Only pauses — never seeks. A memo you interrupt keeps its position, so going
 * back to it resumes where it was rather than restarting.
 */
export function takeSlot(messageId: string): void {
  if (currentId !== null && currentId !== messageId) {
    try {
      registry.get(currentId)?.pause();
    } catch {
      // An unmounted or released player cannot be paused, and does not need to.
    }
  }
  currentId = messageId;
  registry.get(messageId)?.setRate(rate);
}

/** Give up the slot, if this memo still holds it. */
export function releaseSlot(messageId: string): void {
  if (currentId === messageId) currentId = null;
}

/**
 * A memo finished — start the next one down the chat.
 *
 * "Next" is the nearest registered memo with a later `sentAt`. Registered, so
 * only what is actually mounted: in a virtualised list a memo far off-screen has
 * no player to start, and the honest answer there is to stop rather than to
 * scroll the user somewhere they did not ask to go.
 *
 * There is no played/heard flag, and that is deliberate — no such state exists
 * in the schema, and inventing one would mean persisting per-message listening
 * history for a convenience. Consecutive order is what a listener means by "the
 * next one" anyway.
 *
 * Returns whether anything was started, so the caller can tell a finished chain
 * from a handover.
 */
export function advanceFrom(messageId: string): boolean {
  const from = registry.get(messageId);
  if (!from) return false;

  let nextId: string | null = null;
  let nextAt = Number.POSITIVE_INFINITY;
  for (const [id, reg] of registry) {
    if (id === messageId) continue;
    if (reg.sentAt > from.sentAt && reg.sentAt < nextAt) {
      nextAt = reg.sentAt;
      nextId = id;
    }
  }
  if (nextId === null) {
    releaseSlot(messageId);
    return false;
  }

  // Release BEFORE taking. The memo that just finished is the one thing that
  // must not be paused again — it already stopped on its own — and takeSlot
  // pauses whoever holds the slot. Without this the hand-over sends a pause to
  // a player that is already stopped on every single advance.
  releaseSlot(messageId);
  takeSlot(nextId);
  try {
    registry.get(nextId)?.play();
  } catch {
    releaseSlot(nextId);
    return false;
  }
  return true;
}

export function getRate(): PlaybackRate {
  return rate;
}

/** Cycle 1x -> 1.5x -> 2x -> 1x, applying immediately to whatever is playing. */
export function cycleRate(): PlaybackRate {
  const i = PLAYBACK_RATES.indexOf(rate);
  rate = PLAYBACK_RATES[(i + 1) % PLAYBACK_RATES.length];
  if (currentId !== null) {
    try {
      registry.get(currentId)?.setRate(rate);
    } catch {
      /* the next play applies it */
    }
  }
  for (const l of rateListeners) l(rate);
  return rate;
}

/** Subscribe to rate changes — every bubble shows the same control. */
export function subscribeRate(listener: (rate: PlaybackRate) => void): () => void {
  rateListeners.add(listener);
  return () => {
    rateListeners.delete(listener);
  };
}

/** Test seam. Not for app code. */
export function __resetCoordinatorForTests(): void {
  registry.clear();
  rateListeners.clear();
  currentId = null;
  rate = 1;
}
