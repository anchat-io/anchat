/**
 * Shared types for the calls use-case slice.
 *
 * Extracted when the dead `initiateCall` / `endCall` use-cases were deleted: they were never in the live 1:1 path (UI calls
 * `CallManager.initiateCall` directly; the ring trigger is the direct
 * `call.start` RPC in `P2PCallHandler.runOutgoingSetup`) and wiring them
 * would have produced two server rows + two VoIP pushes under different
 * callIds. What survives here is what the LIVE code consumes: the spaces
 * use-cases. (The `CallTierGate` contract and `createCallTierGateAdapter` had
 * no caller and are gone; the cap is the server's, `call-start`.)
 */

/** Pure helper: whole-second duration between two ISO timestamps (≥0). */
export function computeDurationSeconds(startedAtIso: string, endedAtIso: string): number {
  const startMs = new Date(startedAtIso).getTime();
  const endMs = new Date(endedAtIso).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return 0;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}
