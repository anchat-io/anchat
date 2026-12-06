/**
 * Call PubSub topic helpers.
 *
 * Moved from the deleted `src/db/realtime/topics.ts` legacy module. The other
 * topic helpers (messages/, receipts/, etc.) were dead code — the local-first
 * sync engine routes events through `conversation/<id>` and `user/<uid>/feed`
 * topics emitted by the serverless functions, no per-feature topic helper
 * needed.
 *
 * There is no per-call topic. `call/<id>` was shared by
 * every party's socket and checked once, at the subscribe: a party whose
 * partyhood ended kept hearing the call for as long as their socket stayed up.
 * A call's frames are now sent to the call (`ISignaling.sendToCall`) and
 * signaling-relay delivers each to each CURRENT party's own inbox, decided when
 * it is sent.
 */

/*
 * No per-user calls topic: `user/<uid>/calls` carried the server's call.* events,
 * and nothing writes it since the calls left the server (no call rows, the history on
 * each device). It is neither named nor subscribed.
 */

/**
 * Per-user call-signal inbox: every frame of every call this user is a party
 * to — call.accept / reject / busy / cancel / timeout / end, SDP and ICE, a
 * Space's frames — each carrying the call id signaling-relay delivered it for.
 * Peer frames only: no seq, no server event (serverless/oramahost/callparties.go).
 */
export function getCallSignalTopic(userId: string): string {
  return `user/${userId}/call-signal`;
}
