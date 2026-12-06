/**
 * The removal a Forget owes the account's roster, sent until the server answers.
 *
 * A Forget signs this device's removal while it still holds the keys
 * (`signSelfRemoval`) and arms it in the ledger that outlives the wipe
 * (`purgeLedger`, `PENDING_SELF_REVOKE_KEY`) BEFORE it is first sent. From then
 * on the phone holds no session of that account, so the request goes to the
 * public `device.revoke-self` with no credential at all (`withoutSession`): any
 * session the phone does hold is another account's, and the server must not
 * learn that the two share a phone.
 *
 * Sent at once by the Forget, and again at every launch, return to the
 * foreground and reconnection (`usePendingPurgeRetry`), signed in or not,
 * before any account opens. The entry goes only when the server ANSWERS:
 *
 *   - landed (`landed`, `already_landed` — a lost answer, `already_removed` —
 *     the device is off the chain already): the debt is paid;
 *   - a final refusal, by name (`details.reason`, not retryable): nothing can
 *     sign this link again, so it is dropped and the name is logged.
 *     `link_stale` is the one to act on: the roster moved before the link
 *     arrived, and the owner removes the device from My devices on another
 *     phone;
 *   - anything else (no network, a timeout, a storage failure, the budget, or a
 *     refusal that does not come from the function and so carries no reason —
 *     a gateway that does not take the call): kept, and sent again.
 *
 * Silent in a shipped build, like every erase (`teardownLog`): under duress a
 * line that says a removal was owed is a line that says a Forget happened.
 */

import { AuthRpcError, authRpcInvoke } from "@/auth/authRpc";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import {
  dropUnreadableSelfRevokes,
  listPendingSelfRevokes,
  settlePendingSelfRevoke,
  type OwedSelfRevoke,
  type SelfRevokeRequest,
} from "@/shared/purgeLedger";

/** How long one send may take: a direct HTTP call, no token phase. */
const SELF_REVOKE_SEND_MS = 10_000;

/** What the function answers when the device is off the roster. */
type SelfRevokeLanded = "landed" | "already_landed" | "already_removed";

type SelfRevokeAnswer = { outcome?: unknown };

/** The send, injectable for the specs: answers the outcome, or throws what authRpc throws. */
export type SelfRevokeSend = (request: SelfRevokeRequest) => Promise<SelfRevokeAnswer>;

export const sendSelfRevokeWithoutSession: SelfRevokeSend = request =>
  authRpcInvoke<SelfRevokeRequest, SelfRevokeAnswer>("device.revoke-self", request, {
    withoutSession: true,
    timeoutMs: SELF_REVOKE_SEND_MS,
  });

/** How one send ended, for the entry and the log. */
export type SelfRevokeVerdict =
  | { kind: "landed"; outcome: SelfRevokeLanded }
  | { kind: "refused"; code: string; reason: string }
  | { kind: "kept"; code: string; message: string };

const LANDED = new Set<string>(["landed", "already_landed", "already_removed"]);

/**
 * Judge one send. Final only for the function's own refusal: not retryable AND
 * named (`details.reason`, which every refusal of `device-revoke-self` carries).
 * A refusal without a name did not come from the function, and dropping the link
 * on it would lose a removal that can never be signed again.
 */
export async function judgeSelfRevokeSend(
  request: SelfRevokeRequest,
  send: SelfRevokeSend,
): Promise<SelfRevokeVerdict> {
  try {
    const answer = await send(request);
    const outcome = typeof answer?.outcome === "string" ? answer.outcome : "";
    if (!LANDED.has(outcome)) {
      // An ok with no outcome this build knows: not a refusal, and not proof
      // the device is gone either.
      return { kind: "kept", code: "UNKNOWN_OUTCOME", message: `outcome ${outcome || "missing"}` };
    }
    return { kind: "landed", outcome: outcome as SelfRevokeLanded };
  } catch (err) {
    if (err instanceof AuthRpcError) {
      const reason = err.details?.reason;
      if (!err.retryable && typeof reason === "string" && reason !== "") {
        return { kind: "refused", code: err.code, reason };
      }
      return { kind: "kept", code: err.code, message: err.message };
    }
    return {
      kind: "kept",
      code: "CLIENT_ERROR",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Send one owed removal, and settle its entry when the server answered. */
export async function sendOwedSelfRevoke(
  owed: Pick<OwedSelfRevoke, "deviceId" | "request">,
  send: SelfRevokeSend,
): Promise<SelfRevokeVerdict> {
  const verdict = await judgeSelfRevokeSend(owed.request, send);
  const fields = {
    deviceId: owed.deviceId,
    rosterVersion: owed.request.roster_version,
  };
  switch (verdict.kind) {
    case "landed":
      await settlePendingSelfRevoke(owed.deviceId, owed.request);
      teardownLog.info("forget.self_revoke_landed", { ...fields, outcome: verdict.outcome });
      break;
    case "refused":
      await settlePendingSelfRevoke(owed.deviceId, owed.request);
      if (verdict.reason === "link_stale") {
        // The one refusal the owner acts on: the device is still listed.
        teardownLog.warn("forget.self_revoke_stale", {
          ...fields,
          action:
            "the roster moved before the removal arrived: remove this device from My devices on another phone",
        });
      } else {
        teardownLog.warn("forget.self_revoke_refused", {
          ...fields,
          code: verdict.code,
          reason: verdict.reason,
        });
      }
      break;
    case "kept":
      teardownLog.info("forget.self_revoke_kept", {
        ...fields,
        code: verdict.code,
        message: verdict.message,
      });
      break;
  }
  return verdict;
}

/**
 * Every owed removal, oldest first, one after another. An entry the ledger
 * cannot read is named and dropped: nothing can send it. Never rejects: it runs
 * from the launch and foreground retry, where a storage failure is named and
 * the entries stay for the next pass.
 */
export async function retryPendingSelfRevokes(
  send: SelfRevokeSend = sendSelfRevokeWithoutSession,
): Promise<void> {
  let owed: OwedSelfRevoke[];
  try {
    const listed = await listPendingSelfRevokes();
    owed = listed.owed;
    if (listed.unreadable.length > 0) {
      teardownLog.error("forget.self_revoke_entry_unreadable", undefined, {
        entries: listed.unreadable,
      });
      await dropUnreadableSelfRevokes();
    }
  } catch (err) {
    teardownLog.error("forget.self_revoke_ledger_unread", err);
    return;
  }
  for (const entry of owed) {
    try {
      await sendOwedSelfRevoke(entry, send);
    } catch (err) {
      // The send is judged without throwing; what throws here is the ledger's
      // write. The entry stays, and the next pass sends it again.
      teardownLog.error("forget.self_revoke_settle_failed", err, { deviceId: entry.deviceId });
    }
  }
}
