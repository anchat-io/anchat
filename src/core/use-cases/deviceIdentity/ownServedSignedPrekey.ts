/**
 * Which signed prekey the server serves for THIS device.
 *
 * The device's own copy of `prekeys.fetch`'s answer, with `claim_one_time:
 * false` (nothing is spent) and the one field only the account itself is told:
 * the server's acceptance moment, which starts the grace of the pair it
 * replaced. With it, the session suites the served pair advertises: a
 * build that accepts another set rotates at once. Nothing here is verified — it only decides what THIS device does
 * about its own keys; every peer verifies the bundle it fetches for itself.
 */

import { RpcError } from "@/infrastructure/sync/types";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { ServedOwnBundle } from "@/data/crypto/v2/signedPrekeyPlan";
import { NOT_PUBLISHED_REASONS } from "@/core/use-cases/session/establishSession";

interface OwnBundleResponse {
  spk_id?: unknown;
  spk_seq?: unknown;
  spk_accepted_at?: unknown;
  session_suites?: unknown;
}

export async function readOwnServedBundle(
  rpc: Pick<RpcClient, "invoke">,
  userId: string,
  deviceId: string,
): Promise<ServedOwnBundle> {
  let response: OwnBundleResponse;
  try {
    response = (await rpc.invoke("prekeys.fetch", {
      user_id: userId,
      device_id: deviceId,
      pool: "msg",
      claim_one_time: false,
    })) as OwnBundleResponse;
  } catch (err) {
    // The server HOLDS NOTHING for this device: a fact, apart from not having
    // been able to ask.
    const named = err instanceof RpcError ? err.details?.reason : undefined;
    if (
      err instanceof RpcError &&
      err.code === "NOT_FOUND" &&
      typeof named === "string" &&
      NOT_PUBLISHED_REASONS.has(named)
    ) {
      return { kind: "none" };
    }
    return { kind: "unknown", detail: err instanceof Error ? err.message : String(err) };
  }
  const {
    spk_id: spkId,
    spk_seq: spkSeq,
    spk_accepted_at: acceptedAt,
    session_suites: sessionSuites,
  } = response;
  if (
    typeof spkId !== "string" ||
    spkId === "" ||
    !Number.isSafeInteger(spkSeq) ||
    (spkSeq as number) < 1 ||
    typeof acceptedAt !== "string" ||
    acceptedAt === ""
  ) {
    return { kind: "unknown", detail: "prekeys.fetch answered without the signed prekey's number" };
  }
  // Absent is not 0: a server that serves no `session_suites` says nothing about
  // the pair's set, and a rotation is never drawn on a guess. 0 is a fact (a pair
  // stored before the column), and so is any other number: compared, not judged.
  if (!Number.isInteger(sessionSuites) || (sessionSuites as number) < 0) {
    return { kind: "unknown", detail: "prekeys.fetch answered without the pair's session_suites" };
  }
  return {
    kind: "served",
    spkId,
    spkSeq: spkSeq as number,
    acceptedAt,
    sessionSuites: sessionSuites as number,
  };
}
