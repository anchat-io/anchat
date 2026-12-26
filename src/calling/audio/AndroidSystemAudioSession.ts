/**
 * Android call audio run by the system's call stack: the session of a call the system took
 * ("owned", SystemCall). The system sets the audio mode and focus; the native side
 * (CallTelecom.kt) holds the route, the CPU and screen, the ringback and the ending tone. This
 * only forwards the app's wishes to it, by the call's key. InCallManager is never started for
 * such a call.
 */
import { CallEndReason } from "../types/CallTypes";
import { getSystemCall } from "../native/SystemCall";
import type { SystemTelling } from "../native/SystemCall.types";
import type { AudioRoute } from "./audioReconcile";
import type { TerminalTone } from "./CallAudioDriver";

/** The ends the other side made: told to the system as theirs. */
const REMOTE_ENDS: ReadonlySet<CallEndReason> = new Set([
  CallEndReason.BUSY,
  CallEndReason.REJECTED,
  CallEndReason.DECLINED,
  CallEndReason.REMOTE_HANGUP,
  CallEndReason.ENDED_BY_REMOTE,
  CallEndReason.BLOCKED_BY_THEM,
]);

export function systemEndCause(reason: CallEndReason | undefined): "local" | "remote" {
  return reason !== undefined && REMOTE_ENDS.has(reason) ? "remote" : "local";
}

export class AndroidSystemAudioSession {
  constructor(private readonly telling: SystemTelling) {}

  route(route: AudioRoute): void {
    getSystemCall().speaker(this.telling.key, route === "speaker");
  }

  ringback(on: boolean): void {
    getSystemCall().ringback(this.telling.key, on);
  }

  /** The placed call was answered by the other side. */
  active(): Promise<boolean> {
    return getSystemCall().active(this.telling.key);
  }

  /** The ending tone, when there is one, plays natively before the system call is disconnected. */
  end(terminalTone: TerminalTone, reason?: CallEndReason): void {
    getSystemCall().end(this.telling.key, { cause: systemEndCause(reason), tone: terminalTone });
  }
}
