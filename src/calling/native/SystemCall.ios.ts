/**
 * iOS: nothing is told here. CallKit already owns the call, its audio and the hold of a phone
 * call (CallKeepService.ios, IosCallAudioDriver): `supported` is false, so no call path runs a
 * statement of the Android one, and every method is a no-op.
 */
import type { SystemCall, SystemTelling } from "./SystemCall.types";

const none: SystemCall = {
  supported: false,
  begin: (): SystemTelling => {
    throw new Error("the system's call stack is told nothing on iOS");
  },
  telling: () => null,
  active: async () => false,
  speaker: () => undefined,
  ringback: () => undefined,
  unmute: () => undefined,
  end: () => undefined,
  endAny: () => undefined,
  appAudio: () => undefined,
  rekey: () => undefined,
  onEvent: () => () => undefined,
};

export function getSystemCall(): SystemCall {
  return none;
}
