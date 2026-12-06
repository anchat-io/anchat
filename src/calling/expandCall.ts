import type { ImperativeRouter } from "expo-router";
import type { Call } from "./types/CallTypes";
import { getCallKeepService } from "./native/CallKeepService";

export interface ExpandCallDeps {
  /** The call store's `setMinimized`. */
  setMinimized(minimized: boolean): void;
  router: Pick<ImperativeRouter, "navigate">;
}

/**
 * Bring a minimised call back to its full-screen surface: the ONE expand of the app (the mini
 * player's body and its chevron, GlobalCallOverlay).
 *
 * It holds the over-keyguard grant again (Android; a no-op on iOS). The grant is the seated,
 * non-minimised call's (KeyguardCallGrant.kt): CallManager's incoming entry holds it, the
 * minimise releases it (GlobalCallOverlay), and before this nothing held it again, so a call
 * minimised and then expanded had no grant and the phone locked mid-call showed the keyguard
 * instead of the call. Through the same JS wrapper the minimise and the incoming entry use; the
 * end paths of CallManager release it.
 */
export function expandCall(call: Call, deps: ExpandCallDeps): void {
  getCallKeepService().setShowWhenLocked(true);
  deps.setMinimized(false);
  // Pass calleeId so CallRoute can fetch the name: for an incoming call the remote party is
  // the caller, for an outgoing one the callee.
  const remoteUserId = call.direction === "INCOMING" ? call.callerId : call.calleeId;
  // navigate (NOT push): single call route, reused by route name (see the accept path).
  // Expanding the mini-player must focus the existing call screen, never stack a second one.
  deps.router.navigate({
    pathname: "/call/[id]" as never,
    params: {
      id: call.callId,
      conversationId: call.conversationId,
      callId: call.callId,
      callType: call.callType,
      calleeId: remoteUserId || "",
    },
  });
}
