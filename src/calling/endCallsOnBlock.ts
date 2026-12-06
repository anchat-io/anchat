import type { CallBlockScope } from "@/calling/types/CallTypes";

/**
 * The block use cases' hand to the call stack: the account just
 * blocked `blockedUserId`, so the 1:1 call with them, ringing or live, is over
 * on this device — through the same end path as a hang-up. `scope` "CALLS": only their calls were blocked, so it is the call this account is
 * rung for that ends. A dynamic import, like every reach into the CallManager
 * from a transaction's neighbourhood (CompositionRoot → applyHandlers →
 * CallManager → CompositionRoot is a cycle).
 */
export async function endCallsOnBlock(
  blockerUserId: string,
  blockedUserId: string,
  scope: CallBlockScope,
): Promise<void> {
  const { peekCallManager } = await import("@/calling/managers/CallManager");
  await peekCallManager()?.endedByBlock(blockerUserId, blockedUserId, scope, {
    fromServer: false,
  });
}
