/**
 * The line between an AnChat call and the phone's own calls (Android): the one place a call is
 * told to the system's call stack, from the four places a call is answered, placed or joined
 * (P2PCallHandler's accept and start, MeshCalls' accept, GroupCallHandler's start and join).
 *
 * Telling never waits unless another call holds the audio. With none, the begin is kicked off
 * and the call goes on in the same turn as before; the audio driver joins the system's word when
 * the session starts. With another call live (a phone call), the call must not connect while
 * that call keeps the microphone: the caller waits for the word, and anything but "owned"
 * refuses the call by name (`OtherCallInTheWayError`). Nothing is sent and nothing is ended for
 * that refusal: an answered ring keeps ringing, a placed call is never made.
 *
 * iOS and Android devices without the system's call stack: `beginSystemLine` returns null and no
 * caller awaits anything.
 */
import { logger } from "@/infrastructure/logger";
import { getSystemCall } from "./native/SystemCall";
import type { SystemCallKind, SystemTelling } from "./native/SystemCall.types";

/**
 * Another call holds the microphone and the system did not put it on hold for this one. Read by
 * `code`: the screens say "End your other call to answer." / "... to call.".
 */
export class OtherCallInTheWayError extends Error {
  readonly code = "OTHER_CALL_IN_THE_WAY";
  constructor(
    readonly kind: SystemCallKind,
    readonly why: string,
  ) {
    super("Another call is in progress");
    this.name = "OtherCallInTheWayError";
  }
}

export function isOtherCallInTheWay(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "OTHER_CALL_IN_THE_WAY";
}

/** The refusal's log line, by the way the call was going to start. */
const REFUSAL_LOG: Record<SystemCallKind, string> = {
  answering: "call.answer_other_call_in_the_way",
  dialing: "call.place_other_call_in_the_way",
  joining: "call.join_other_call_in_the_way",
};

/** Tells the system about the call `key` names; null where nothing is told. Never waits. */
export function beginSystemLine(
  key: string,
  kind: SystemCallKind,
  opts: { video: boolean; speaker: boolean },
): SystemTelling | null {
  const system = getSystemCall();
  if (!system.supported) return null;
  return system.begin(key, kind, opts);
}

/**
 * Waits for the system's word on a call told while another call was live. Not "owned": the
 * telling is ended and the call refused by name.
 */
export async function awaitSystemLine(key: string, telling: SystemTelling): Promise<void> {
  const word = await telling.word;
  if (word.outcome === "owned") return;
  getSystemCall().end(key);
  logger.info(REFUSAL_LOG[telling.kind], { why: word.why });
  throw new OtherCallInTheWayError(telling.kind, word.why);
}
