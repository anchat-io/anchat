/**
 * The AnChat call told to the system's call stack (Android): the contract of the platform
 * files. A call is told when the user answers or places it, never while it rings; on "owned" a
 * phone call in progress is held, and the system owns the call's audio (AndroidCallAudioDriver).
 *
 * A call is named here by its key, `nativeCallIdOf(call)`, held in JavaScript memory only. What
 * the system is told: that AnChat has a call, its direction, audio or video, its start and end.
 * Never a name, a user, a conversation or a call id.
 */

/** Answered (a 1:1 or group ring accepted), placed (a 1:1 call), or a Space started or joined. */
export type SystemCallKind = "answering" | "dialing" | "joining";

/**
 * The system's word on a call. "owned": the system has it (answered, dialing or joined).
 * "blocked": another call was live and the system did not take ours — the call must not
 * connect. "failed": no other call was live and the system did not take ours — the call runs on
 * the app's own audio. `why` and `ms` are for the log only.
 */
export interface SystemWord {
  outcome: "owned" | "blocked" | "failed";
  why: string;
  ms: number;
}

/** One call told to the system. */
export interface SystemTelling {
  /** The call's key (it follows a Space that took the id of its live one: `rekey`). */
  readonly key: string;
  readonly kind: SystemCallKind;
  /** Another call held the audio when it was told: the only case where anything waits for the word. */
  readonly otherCallLive: boolean;
  /** Resolves once; never rejects. */
  readonly word: Promise<SystemWord>;
  /** The word, once it came. */
  settled(): SystemWord | null;
  /** The last route the system settled the call on, heard before anyone listened too. */
  route(): SystemRoute | null;
}

/** The route the system settled a call on. */
export type SystemRoute = "speaker" | "earpiece" | "external";

export type SystemCallEvent =
  { type: "route"; key: string; route: SystemRoute } | { type: "ended"; key: string };

export interface SystemCall {
  /** The device has the system's call stack and the binary its functions; read once. */
  readonly supported: boolean;
  /**
   * Tells the system about the call `key` names. A key whose telling is pending or owned gets
   * that telling back; a settled, not-owned one is told anew. Only `systemLine.ts` calls this.
   */
  begin(
    key: string,
    kind: SystemCallKind,
    opts: { video: boolean; speaker: boolean },
  ): SystemTelling;
  /** The live telling of `key`, if any. */
  telling(key: string): SystemTelling | null;
  /** A placed call was answered: it becomes active. Resolves whether it did. */
  active(key: string): Promise<boolean>;
  /** The loudspeaker, or the best private endpoint. */
  speaker(key: string, on: boolean): void;
  /** The placed call's ringback, wanted or not. */
  ringback(key: string, on: boolean): void;
  /** The app's microphone was unmuted: a mute the system set (a car, a watch) is cleared. */
  unmute(key: string): void;
  /**
   * Ends the call `key` names. The first end of a key decides the cause and the tone; later
   * ones do nothing. An older call's end never touches a newer call.
   */
  end(key: string, how?: { cause: "local" | "remote"; tone: "none" | "busy" | "ended" }): void;
  /**
   * The app's own audio starts (true) or ends (false) a call of ours (InCallManager). Set before
   * that audio starts: the mode it sets is then never read as another call's (the ring, the
   * next answer).
   */
  appAudio(on: boolean): void;
  /** Ends whatever is told to the system (an idle reset, a manager cleanup). */
  endAny(why: string): void;
  /** A Space took another id after it was told (it joined its own live Space): its key follows. */
  rekey(from: string, to: string): void;
  onEvent(listener: (e: SystemCallEvent) => void): () => void;
}
