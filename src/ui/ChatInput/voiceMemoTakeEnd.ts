/**
 * How a voice memo's take ends, and what the composer does after it. Pure, so the rule is
 * pinned by a spec rather than by a device.
 *
 * A take ends one of two ways: the person stops it, or the system does. On iOS an incoming
 * call, Siri, an alarm, a headset or Bluetooth route change or a media-services reset stops
 * the recorder's engine; the native recorder ends the take there, keeps its file, and says
 * so (`ended`, and `endedBySystem` on the stop's result).
 *
 *  - One stop per take (`TakeStop`): the person's tap and the system's end can arrive
 *    together, and only the first reaches the recorder.
 *  - A route change or a media-services reset before the first sound does not end the take:
 *    the arming sequence sees no sound and takes the microphone again, as it always has
 *    (`endsTakeOnSystemEnd`). An interruption (a call ringing) does end it.
 *  - A take the system ended leaves the audio session as it is: a call may own it now, and
 *    nothing here may set its category (the players state their own mode when they play, the
 *    recorder its session on every take).
 *  - A take the system ended before any sound was captured is discarded without a word to
 *    the person (a ring is not "No sound was recorded"); said at info, not as a failure.
 */

/** The claim on a take's stop: the first caller ends the take, the others return at once. */
export class TakeStop {
  private claimed = false;

  /** True for the first caller until `release`; false for every caller while it is held. */
  claim(): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    return true;
  }

  /** The stop is over: the next take's stop may claim. */
  release(): void {
    this.claimed = false;
  }
}

/** What the composer knows when the recorder says the system ended its take. */
export interface SystemEnd {
  /** Why: "interruption", "route_change", "media_reset". */
  reason: string;
  /** The take's recorder is the composer's live one (not torn down, not a re-acquire's leftover). */
  recorderLive: boolean;
  /** Audio the take has captured so far, in milliseconds. */
  capturedMs: number;
}

/**
 * Whether the system's end of a take ends it in the composer. A take with nothing captured
 * yet is still arming: a route change or a reset there is the stall the re-acquire recovers
 * (a new recorder on the new route), never a memo to end. An interruption ends it whenever it
 * comes: the microphone is the call's now.
 */
export function endsTakeOnSystemEnd(end: SystemEnd): boolean {
  if (!end.recorderLive) return false;
  return end.capturedMs > 0 || end.reason === "interruption";
}

export interface TakeEnd {
  /** The system ended the take (the event, or the stop's own result), not the person. */
  endedBySystem: boolean;
  /** The take holds nothing to keep: no file, an empty file, or silence from the microphone. */
  capturedNothing: boolean;
  /** The arming sequence already told the person this take never started. */
  stallReported: boolean;
}

export interface AfterTake {
  /** Tell the person "No sound was recorded". */
  sayNoSound: boolean;
  /** An empty take is the recorder's failure (an ERROR), not a take the system ended early. */
  emptyIsFailure: boolean;
  /** Put expo-audio's players back in playback mode (`setAudioModeAsync`: a setCategory). */
  resetAudioMode: boolean;
}

export function afterTake(end: TakeEnd): AfterTake {
  return {
    sayNoSound: end.capturedNothing && !end.endedBySystem && !end.stallReported,
    emptyIsFailure: end.capturedNothing && !end.endedBySystem,
    resetAudioMode: !end.endedBySystem,
  };
}
