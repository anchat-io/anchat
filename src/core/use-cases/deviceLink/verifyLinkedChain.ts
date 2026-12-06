/**
 * The new phone's walk of its account's chain, against the head the existing
 * phone named in the grant: D does not take the account's
 * chain on first sight from the server.
 *
 *   - the served account key must be the phrase's `I_acct`;
 *   - the walk starts at a genesis that hashes to `genesis_hash` (the walk's
 *     pinned root) and follows the chain rule;
 *   - it reaches `head_version` with H(link) = `head_hash`. A head beyond it is
 *     fine; one that has not reached it yet is "behind" (asked again while the
 *     screen is open); a different hash at that version, a refused link at or
 *     below it, or another genesis is "mismatch" (final).
 *   - a chain that could not be read — a request that failed, whatever failed it
 *     (never sent, the connection, the gateway's refusal) — is "unreachable": an
 *     outage, never "behind" and never the hostile-chain alarm.
 *     A served answer that does not parse as a chain (incomplete, a link that
 *     does not match its envelope, past the bound) is the server's word judged,
 *     and is "mismatch".
 */

import {
  fetchRosterChain,
  type ClockObserver,
} from "@/core/use-cases/deviceIdentity/fetchRosterChain";
import type { RpcClient } from "@/infrastructure/sync/types";
import { rosterLinkHash } from "@/data/crypto/v2/roster";
import { walkChain } from "@/data/crypto/v2/rosterChain";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";
import { constantTimeEqual, toBase64 } from "@/data/crypto/utils/encoding";
import type { LinkGrantContent } from "@/data/crypto/v2/deviceLink";
import type { LinkedChainCheck } from "./acceptLink";

export async function verifyLinkedChain(
  grant: Pick<
    LinkGrantContent,
    "userId" | "accountPublicKey" | "genesisHash" | "headVersion" | "headHash"
  >,
  deps: { rpc: Pick<RpcClient, "invoke">; clock: ClockObserver },
): Promise<LinkedChainCheck> {
  // Which failed: a request (an outage), or the answer the server gave.
  let requestFailed = false;
  const rpc: Pick<RpcClient, "invoke"> = {
    invoke: <TIn, TOut>(op: string, payload: TIn, opts?: Parameters<RpcClient["invoke"]>[2]) =>
      deps.rpc.invoke<TIn, TOut>(op, payload, opts).catch((err: unknown) => {
        requestFailed = true;
        throw err;
      }),
  };
  let served: Awaited<ReturnType<typeof fetchRosterChain>>;
  try {
    served = await fetchRosterChain(grant.userId, 0, { rpc, clock: deps.clock });
  } catch {
    return requestFailed ? "unreachable" : "mismatch";
  }
  // No genesis served for an account A holds a chain of: withheld, asked again.
  if (!served) return "behind";
  if (served.accountPublicKeyB64 !== toBase64(grant.accountPublicKey)) return "mismatch";
  const walk = walkChain(
    null,
    served.links,
    grant.userId,
    grant.accountPublicKey,
    grant.genesisHash,
    deps.clock.nowMs() + ISSUED_AT_FUTURE_SKEW_MS,
  );
  const atHead = walk.accepted.find(l => l.rosterVersion === grant.headVersion);
  if (atHead) return constantTimeEqual(rosterLinkHash(atHead), grant.headHash) ? "ok" : "mismatch";
  if (walk.kind === "stopped") {
    const at = walk.at;
    // A link not yet valid by the clock is judged again; anything the rule
    // refused at or below A's head is a chain A did not verify.
    if (at.kind === "not-yet") return "behind";
    const version = "version" in at ? at.version : 0;
    if (version <= grant.headVersion) return "mismatch";
  }
  const reached = walk.head?.roster.rosterVersion ?? 0;
  return reached < grant.headVersion ? "behind" : "mismatch";
}
