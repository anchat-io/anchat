/**
 * Which CallKit mute actions are the app's own coming back, not the person's tap.
 *
 * The app tells CallKit every mute it makes (`setMutedCall`), and CallKit performs it back
 * through the provider. iOS performs each such request twice, within milliseconds: the
 * action the app asked for, which the callkeep patch marks `fromApp`, then a twin with the
 * same value and no mark. Neither is the person's: passed on, the twin of an older value
 * could undo a newer change for a moment (a refused unmute put back to muted, then opened
 * again by the twin of the unmute). The twin always carries the value of the marked action
 * just before it, so it is told apart without a timer: right after a marked action, the
 * next unmarked one for the same call with the same value is the twin. A person's tap can
 * only carry the other value (the call already has this one), and any other event clears
 * what is remembered.
 */
export type CallKitMuteSource = "app" | "twin" | "person";

export class CallKitMuteEcho {
  private lastOwn = new Map<string, boolean>();

  /** Whose a performed mute action is; `callUUID` as CallKit gives it (case ignored). */
  sourceOf(callUUID: string, muted: boolean, fromApp: boolean): CallKitMuteSource {
    const uuid = callUUID.toLowerCase();
    if (fromApp) {
      this.lastOwn.set(uuid, muted);
      return "app";
    }
    const own = this.lastOwn.get(uuid);
    this.lastOwn.delete(uuid);
    return own === muted ? "twin" : "person";
  }

  /** The call ended: nothing of it is remembered. */
  forget(callUUID: string): void {
    this.lastOwn.delete(callUUID.toLowerCase());
  }
}
