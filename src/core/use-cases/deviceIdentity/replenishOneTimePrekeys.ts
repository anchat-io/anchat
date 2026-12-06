/**
 * Keep the SERVER's pool of this device's one-time prekeys full.
 *
 * WHAT DECIDES, AND WHAT DOES NOT
 *
 * The server spends a one-time prekey at the FETCH (`prekeys.fetch`), not at the
 * handshake. A fetch that no first message follows — an app closed midway, or a
 * client collecting bundles on purpose, which is the shape of draining a pool — spends a key on the server that this device never hears of: its
 * private half stays here, counted, for a handshake that will never come. The
 * count of secrets this device HOLDS therefore says nothing about how many the
 * server can still serve, and deciding on it left a drained pool unnoticed for as
 * long as the phone believed it was full.
 *
 * So the decision is made on `prekeys.count`, the server's count of this
 * device's unused keys per pool. The local count is still measured — and logged
 * beside it, never mistaken for it: the gap between the two is exactly the
 * keys that were spent without a handshake.
 *
 * WHAT THE SERVER CANNOT KNOW YET
 *
 * A batch this device drew and queued but the server has not acknowledged is on
 * the way, not missing (`unsettledOneTimePrekeys`). Counted with the server's
 * figure: otherwise a device that queued a batch offline would draw another at
 * every connect until the first one landed, and a new device would draw two
 * full batches in its first minute (boot, then the connect that follows it). The
 * outbox is read BEFORE the count: a row that is acknowledged in between is then
 * counted twice for a moment (a pool judged a little fuller than it is, corrected
 * by the next look), never once-too-few (a batch drawn that was not needed).
 *
 * AN ABSENT COUNT IS NOT A FULL POOL
 *
 * When the server cannot be asked, or answers with anything but two whole
 * numbers, the figure is `null` — never 0 (that would draw a batch against a
 * pool that may be full) and never the local count (that is the bug). Nothing is
 * drawn, the result says so, and the next look (connect, a consumed key, the
 * foreground) asks again.
 *
 * ONE PASS AT A TIME PER DEVICE. The boot pass and the keeper (connect,
 * foreground, a consumed key) both end here; two at once would both read the same
 * count and both draw. A call that arrives while another runs is answered by a
 * pass that starts after it, so it reads what the first one queued.
 */

import { RpcError } from "@/infrastructure/sync/types";
import type { RpcClient } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { POOL_TARGETS, needsReplenish, type PrekeyPool } from "@/data/crypto/v2/prekeyGeneration";
import { publishPrekeys, newPrekeyId, type PublishPrekeysDeps } from "./publishPrekeys";

interface ReplenishOneTimePrekeysInput {
  userId: string;
  deviceId: string;
  /** The signed day of the new keys, served to anyone signed in. */
  createdAt: string;
}

interface ReplenishOneTimePrekeysDeps extends PublishPrekeysDeps {
  rpc: Pick<RpcClient, "invoke">;
}

/** What `prekeys.count` said — or why this device does not know. */
type ServerPoolCounts =
  | { kind: "counted"; msg: number; call: number }
  // `cause` is the failed call's own error, kept whole: the log says a request
  // never sent (offline) as a state and a refusal as a failure, by its class.
  | { kind: "unknown"; detail: string; cause?: unknown };

interface PoolReplenishment {
  pool: PrekeyPool;
  /** Unused keys the SERVER holds for this device; null when it could not be asked. */
  server: number | null;
  /** Keys queued here and not yet acknowledged by the server. */
  inFlight: number;
  /** Private halves this device holds. A different fact from `server`; logged beside it. */
  local: number;
  /** The size of each batch drawn this pass, in order. */
  batches: number[];
}

export interface ReplenishOneTimePrekeysResult {
  server: ServerPoolCounts["kind"];
  /** Why the server was not asked, or not understood. */
  detail?: string;
  pools: PoolReplenishment[];
}

/**
 * Ask the server how many unused one-time prekeys it holds for this device.
 * Both pools or nothing: a half-understood answer is not an answer.
 */
export async function readServerPoolCounts(
  rpc: Pick<RpcClient, "invoke">,
  deviceId: string,
): Promise<ServerPoolCounts> {
  let answer: Record<string, unknown> | null;
  try {
    answer = (await rpc.invoke("prekeys.count", { device_id: deviceId })) as Record<
      string,
      unknown
    > | null;
  } catch (err) {
    const code = err instanceof RpcError ? `${err.code}: ` : "";
    return {
      kind: "unknown",
      detail: `prekeys.count failed: ${code}${err instanceof Error ? err.message : String(err)}`,
      cause: err,
    };
  }
  if (!answer || typeof answer !== "object") {
    return { kind: "unknown", detail: "prekeys.count answered with no body" };
  }
  if (answer.device_id !== deviceId) {
    return { kind: "unknown", detail: "prekeys.count answered for another device" };
  }
  const { msg, call } = answer;
  const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!whole(msg) || !whole(call)) {
    return { kind: "unknown", detail: "prekeys.count did not report both pools as whole numbers" };
  }
  return { kind: "counted", msg, call };
}

/** The tail of each device's chain of passes. */
const chains = new Map<string, Promise<unknown>>();

export function replenishOneTimePrekeys(
  input: ReplenishOneTimePrekeysInput,
  deps: ReplenishOneTimePrekeysDeps,
): Promise<ReplenishOneTimePrekeysResult> {
  const key = `${input.userId}|${input.deviceId}`;
  const previous = chains.get(key) ?? Promise.resolve();
  // A pass that failed does not stop the next one: it reported its own failure.
  const run = previous.catch(() => undefined).then(() => replenishPass(input, deps));
  chains.set(key, run);
  const forget = () => {
    if (chains.get(key) === run) chains.delete(key);
  };
  run.then(forget, forget);
  return run;
}

async function replenishPass(
  input: ReplenishOneTimePrekeysInput,
  deps: ReplenishOneTimePrekeysDeps,
): Promise<ReplenishOneTimePrekeysResult> {
  const { userId, deviceId } = input;
  const queued = await deps.outbox.unsettledOneTimePrekeys(userId);
  const server = await readServerPoolCounts(deps.rpc, deviceId);
  const pools: PoolReplenishment[] = [];

  for (const pool of Object.keys(POOL_TARGETS) as PrekeyPool[]) {
    const local = await deps.prekeySecrets.countOneTimePrekeys(deviceId, pool);
    const report: PoolReplenishment = {
      pool,
      server: server.kind === "counted" ? server[pool] : null,
      inFlight: queued[pool],
      local,
      batches: [],
    };
    pools.push(report);
    if (server.kind === "unknown") continue;

    // The low-water mark decides WHETHER to top up; the target decides how far
    // (a single batch ends below the target, and gating each batch on the
    // low-water mark would stop there). One publish carries at most
    // MAX_OPKS_PER_PUBLISH keys, so reaching the target can take more than one:
    // the loop ends when a batch draws nothing, on the count `publishPrekeys`
    // returns rather than on an assumption about how much it should have written.
    let expected = server[pool] + queued[pool];
    if (!needsReplenish(pool, expected)) continue;
    for (;;) {
      const r = await publishPrekeys(
        {
          userId,
          deviceId,
          createdAt: input.createdAt,
          pool,
          remaining: expected,
          rotate: null,
          nextKeyId: newPrekeyId,
        },
        deps,
      );
      if (r.oneTimePrekeysDrawn === 0) break;
      report.batches.push(r.oneTimePrekeysDrawn);
      expected += r.oneTimePrekeysDrawn;
    }
  }

  // ONE line per pass, the two counts apart: `server` is what decides,
  // `local` is what this phone holds, `inFlight` is what is queued. A device
  // test reads the three side by side; `server` null means it could not be asked.
  for (const p of pools) {
    logger.info("opk.replenish_checked", {
      deviceId,
      pool: p.pool,
      server: p.server,
      inFlight: p.inFlight,
      local: p.local,
      drew: p.batches.reduce((n, b) => n + b, 0),
      batches: p.batches.length,
    });
  }
  if (server.kind === "unknown") {
    if (server.cause !== undefined) {
      logStepFailure("opk.server_count_unknown", server.cause, { deviceId, detail: server.detail });
    } else {
      logger.warn("opk.server_count_unknown", { deviceId, detail: server.detail });
    }
    return { server: "unknown", detail: server.detail, pools };
  }
  return { server: "counted", pools };
}

/** For tests: forget every device's chain. */
export function resetReplenishChains(): void {
  chains.clear();
}
