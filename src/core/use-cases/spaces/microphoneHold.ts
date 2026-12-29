/**
 * What holds this device's microphone closed in a Space, whatever asks to open it: the
 * Space screen's button, or the system's call screen (CallKit, the lock screen, a car).
 *
 * Off the stage, nothing of a listener is forwarded and the microphone is not theirs to
 * open; the host is always on the stage. A moderator's mute holds until a moderator lifts
 * it. Closing the microphone is always the person's.
 */
export type SpaceMicrophoneHold = "off_stage" | "moderator_muted" | null;

export function spaceMicrophoneHold(facts: {
  isHost: boolean;
  onStage: boolean;
  moderatorMuted: boolean;
}): SpaceMicrophoneHold {
  if (!facts.isHost && !facts.onStage) return "off_stage";
  if (facts.moderatorMuted) return "moderator_muted";
  return null;
}
