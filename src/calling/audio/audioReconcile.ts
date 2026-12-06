/**
 * Call-audio reconciliation — pure, platform-agnostic.
 *
 * Maps a call's state into the audio feedback that SHOULD be active. This is the
 * single source of truth for "what should the user hear right now"; the
 * `CallAudioController` diffs the result against what's currently applied and the
 * per-platform `CallAudioDriver` realizes it. Keeping this layer pure (no React
 * Native, no native modules) makes the full state→audio matrix unit-testable.
 *
 * Why a declarative reducer instead of imperative start/stop calls scattered in
 * event handlers: every transition re-derives the complete desired audio, so a
 * missed intermediate event self-heals on the next one and no exit path can leak
 * a still-playing tone.
 */

import { CallState, CallDirection, CallType, CallEndReason } from "../types/CallTypes";

export type AudioRoute = "earpiece" | "speaker";

/**
 * `incoming_ringtone` / `ringback` are CONTINUOUS (play until the next
 * transition stops them). `busy` / `ended` are TERMINAL one-shots played during
 * teardown. `none` means no feedback tone.
 */
type FeedbackTone = "none" | "incoming_ringtone" | "ringback" | "busy" | "ended";

export interface DesiredAudio {
  /** Whether the full-duplex call media session should be active. */
  sessionActive: boolean;
  /** Default output route. The controller may override it with the user's speaker toggle. */
  route: AudioRoute;
  feedbackTone: FeedbackTone;
}

interface CallAudioInput {
  state: CallState;
  direction: CallDirection;
  isGroupCall: boolean;
  callType: CallType;
  /** Only relevant for the ENDED state. */
  endReason?: CallEndReason;
  /** Only relevant for the ENDED state — true if the call ever reached CONNECTED. */
  wasConnected?: boolean;
}

const SILENT: DesiredAudio = { sessionActive: false, route: "earpiece", feedbackTone: "none" };

function isVideo(callType: CallType): boolean {
  return callType === CallType.VIDEO || callType === CallType.GROUP_VIDEO;
}

/**
 * Terminal tone for a finished call. Played only for an OUTGOING, non-group call
 * that NEVER connected — i.e. the call failed to get through while ringing. A
 * normal hang-up of a connected conversation, or anything we ourselves
 * initiated (cancel/local hang-up/timeout), is silent: blasting a tone after a
 * normal call is the annoying behavior we're avoiding.
 */
function terminalTone(input: CallAudioInput): FeedbackTone {
  if (input.direction !== CallDirection.OUTGOING) return "none";
  if (input.isGroupCall) return "none";
  if (input.wasConnected) return "none";

  switch (input.endReason) {
    case CallEndReason.BUSY:
      return "busy";
    case CallEndReason.REJECTED:
    case CallEndReason.DECLINED:
    case CallEndReason.REMOTE_HANGUP:
    case CallEndReason.ENDED_BY_REMOTE:
    case CallEndReason.BLOCKED_BY_THEM:
      // Callee dismissed the ringing call → "didn't get through" tone.
      return "ended";
    default:
      // LOCAL_HANGUP, CANCELLED, NO_ANSWER, TIMEOUT, NETWORK_ERROR,
      // CONNECTION_FAILED, MEDIA_ERROR, FAILED, ANSWERED_ELSEWHERE, ERROR,
      // BLOCKED_BY_YOU and CALLS_BLOCKED_BY_YOU (the user's own act, like a
      // hang-up).
      return "none";
  }
}

export function deriveDesiredAudio(input: CallAudioInput): DesiredAudio {
  const route: AudioRoute = isVideo(input.callType) ? "speaker" : "earpiece";

  switch (input.state) {
    case CallState.IDLE:
      return SILENT;

    case CallState.RINGING:
      // Incoming ring uses an independent ringtone player; the full-duplex media
      // session only starts on accept. Outgoing never sits in RINGING.
      return input.direction === CallDirection.INCOMING
        ? { sessionActive: false, route: "earpiece", feedbackTone: "incoming_ringtone" }
        : SILENT;

    case CallState.CALLING:
      // Outgoing, waiting for answer. Group calls go straight to CONNECTING and
      // never reach CALLING, so this is always a 1:1 outgoing ringback.
      return { sessionActive: true, route, feedbackTone: "ringback" };

    case CallState.CONNECTING:
    case CallState.CONNECTED:
    case CallState.ON_HOLD:
    case CallState.RECONNECTING:
      // Session up, no feedback tone. RECONNECTING comes from CONNECTED (already
      // no tone), so it never replays ringback.
      return { sessionActive: true, route, feedbackTone: "none" };

    case CallState.ENDED:
      return { sessionActive: false, route: "earpiece", feedbackTone: terminalTone(input) };

    default:
      return SILENT;
  }
}
