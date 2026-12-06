/**
 * Start a 1:1 call from a screen: the Calls list's call back and a profile's
 * Call / Video. One place, so every entry point does the same four things:
 *
 *  1. the conversation the call is in: the one the screen holds, else the DM
 *     with that person read from this device's database. A ring over doors names
 *     no conversation, so a history row of an incoming call had
 *     none and its call back returned without a word (the
 *     XR); a person this account can call is a contact, an accepted DM. None:
 *     said, never silent (`NO_DIRECT_CONVERSATION`);
 *  2. the call itself (`CallManager.initiateCall`, single flight there);
 *  3. the call screen, keyed on the CALL (the route's key), with the
 *     conversation as its own param;
 *  4. a start refused before it exists is said (`alertCallNotStarted`).
 */
import type { ImperativeRouter } from "expo-router";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { alertCallNotStarted } from "@/calling/callNotStartedAlert";

export type CallKind = "AUDIO" | "VIDEO";

export type CallNavigation = Pick<ImperativeRouter, "navigate">;

/** Refused before anything was asked: no DM with the person on this device. */
export class NoDirectConversationError extends Error {
  readonly code = "NO_DIRECT_CONVERSATION";
  constructor() {
    super("NO_DIRECT_CONVERSATION: no accepted direct conversation with the person on this device");
    this.name = "NoDirectConversationError";
  }
}

/** The DM a call with `peerId` is in: the one given, else the one this device holds. */
export async function conversationForCall(
  peerId: string,
  given: string | null | undefined,
): Promise<string> {
  if (given) return given;
  const infra = getLocalFirstInfra();
  const self = infra.selfUserId();
  if (!self) throw new Error("no account is signed in on this device");
  // MUTATION: return "" when none is found — a call with no conversation is placed, unsaid.
  const found = await infra.conversationRepo.findDirectBetween(self, peerId);
  if (!found) {
    logger.warn("call.start_no_conversation", { reason: "no_direct_conversation" });
    throw new NoDirectConversationError();
  }
  return found;
}

/**
 * Place the call and open its screen; a refusal is said. Resolves once that is
 * done, whichever way it went.
 */
export async function startOneToOneCall(
  input: { peerId: string; conversationId?: string | null; kind: CallKind },
  router: CallNavigation,
): Promise<void> {
  try {
    if (!input.peerId) throw new Error("a call needs the person it is for");
    const conversationId = await conversationForCall(input.peerId, input.conversationId);
    // The calling stack loads native modules: loaded at the tap, not with the screen.
    const { getCallManager, CallType } = await import("@/calling");
    const call = await getCallManager().initiateCall(
      conversationId,
      input.peerId,
      input.kind === "VIDEO" ? CallType.VIDEO : CallType.AUDIO,
    );
    router.navigate({
      pathname: "/call/[id]",
      params: {
        id: call.callId,
        callId: call.callId,
        conversationId,
        calleeId: input.peerId,
        callType: input.kind,
      },
    });
  } catch (error) {
    alertCallNotStarted(error);
  }
}
