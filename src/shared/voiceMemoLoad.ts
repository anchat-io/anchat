/**
 * Whether a just-recorded voice memo is known playable.
 *
 * The composer's preview plays the memo before it is sent. A file that never
 * loads (damaged, truncated, an encoder error) used to show a play button that
 * did nothing, and the memo could be sent anyway: the recipient got a message
 * nobody could play. A memo is now sent only once its preview has LOADED it.
 *
 * Four states, kept apart (the rule: "Two different facts must never
 * share one representation"):
 *  - `loading`: the decrypted copy is still opening, or the player has it and has
 *    not said it is ready yet;
 *  - `loaded`: the player said `isLoaded` — the file is playable;
 *  - `locked`: the phone is locked and the account's media key is not held, so the
 *    sealed memo cannot be opened YET. Not a failure: the copy is opened again at
 *    the unlock (usePlainMediaState) and the memo waits;
 *  - `failed`: the file will not play — the plain-media gate refused it, the
 *    player reported an error, or the player never became ready within
 *    `VOICE_MEMO_LOAD_BOUND_MS`.
 *
 * Pure: the preview feeds it what it observed, ChatInput asks `voiceMemoSendRefusal`.
 */

/**
 * How long a player that holds the memo's decrypted copy may take to say it is
 * ready before the memo is called unplayable.
 *
 * expo-audio reports no "this will never load" for every kind of bad file (a
 * truncated container can leave AVPlayer / ExoPlayer waiting with no error), so a
 * player that never loads and a slow one look alike, and this bound is the
 * decision between them. What it bounds is small: a voice memo is a LOCAL file of
 * at most a few MB (AAC in M4A), already decrypted to disk, and readying it is a
 * header parse — AVPlayer's `readyToPlay` and ExoPlayer's STATE_READY arrive in
 * well under a second on the slowest phones we test (Pixel, XR). 5 s is more than
 * ten times that, for a phone busy right after a recording stopped, and still short
 * enough that the person sees the failure where they are about to tap send.
 *
 * Two clocks of this length, one per phase, never one from mount: the OPENING of
 * the decrypted copy (a local decrypt of the same small file, the same order of
 * time) starts its clock when the gate starts opening, and the PLAYER's starts
 * when it is given the copy. A locked phone stops the opening's clock (`locked` is
 * never timed out) and the open after the unlock gets a full bound of its own; one
 * clock from mount would charge the locked time to the file.
 */
export const VOICE_MEMO_LOAD_BOUND_MS = 5_000;

/** Why a memo is unplayable, as logged (`voicememo.preview.load_failed`). */
export type VoiceMemoLoadFailure =
  /** The plain-media gate refused the sealed file (`code` is its own). */
  | { reason: "plain_refused"; code: string }
  /** The player reported an error while loading. */
  | { reason: "player_error"; error: string }
  /** The player held the copy for `VOICE_MEMO_LOAD_BOUND_MS` and never loaded it. */
  | { reason: "load_timeout"; boundMs: number }
  /** The decrypted copy was still opening after `VOICE_MEMO_LOAD_BOUND_MS`. */
  | { reason: "open_timeout"; boundMs: number };

export type VoiceMemoLoadState =
  | { kind: "loading" }
  | { kind: "loaded" }
  | { kind: "locked" }
  | ({ kind: "failed" } & VoiceMemoLoadFailure);

/** What the preview observed. */
export interface VoiceMemoLoadInput {
  /** usePlainMediaState's kind for the memo's path (`code` set when `failed`). */
  plain: { kind: "none" | "loading" | "ready" | "locked" } | { kind: "failed"; code: string };
  /** The player's `isLoaded`, from a status of the CURRENT player only. */
  isLoaded: boolean;
  /** The bound ran out while the gate was still opening the decrypted copy. */
  openTimedOut: boolean;
  /** The first error the player reported for this copy, latched (expo clears it later). */
  playerError: string | null;
  /** The bound ran out while the player held the copy and had not loaded it. */
  loadTimedOut: boolean;
}

export function decideVoiceMemoLoad(input: VoiceMemoLoadInput): VoiceMemoLoadState {
  const { plain } = input;
  if (plain.kind === "failed") return { kind: "failed", reason: "plain_refused", code: plain.code };
  if (plain.kind === "locked") return { kind: "locked" };
  if (plain.kind === "loading" && input.openTimedOut) {
    return { kind: "failed", reason: "open_timeout", boundMs: VOICE_MEMO_LOAD_BOUND_MS };
  }
  // `none` is a preview with no path: nothing to play, so nothing is known playable.
  if (plain.kind !== "ready") return { kind: "loading" };
  // An error is the player's own word that this copy will not play; it outranks a
  // stale `isLoaded` of the same copy.
  if (input.playerError !== null) {
    return { kind: "failed", reason: "player_error", error: input.playerError };
  }
  // A player that loads after the bound proved the bound's premise ("it never
  // loads") wrong: the file is playable, and that is what is said.
  if (input.isLoaded) return { kind: "loaded" };
  if (input.loadTimedOut) {
    return { kind: "failed", reason: "load_timeout", boundMs: VOICE_MEMO_LOAD_BOUND_MS };
  }
  return { kind: "loading" };
}

/** Why the composer will not send the memo now, or null when it may. */
export type VoiceMemoSendRefusal = "not_reported" | "loading" | "locked" | "failed";

/**
 * The composer's own check at send, beside the greyed button: a memo is sent only
 * when the preview reported it LOADED, for this very file. A report for another
 * file (a previous take) is no report.
 */
export function voiceMemoSendRefusal(
  memoUri: string,
  report: { uri: string; state: VoiceMemoLoadState } | null,
): VoiceMemoSendRefusal | null {
  if (report === null || report.uri !== memoUri) return "not_reported";
  switch (report.state.kind) {
    case "loaded":
      return null;
    case "loading":
      return "loading";
    case "locked":
      return "locked";
    case "failed":
      return "failed";
  }
}
