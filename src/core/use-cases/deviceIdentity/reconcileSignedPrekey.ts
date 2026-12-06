/**
 * Bring this device's signed prekey in line with the server, and say whether a
 * new one is due.
 *
 * Run on every launch (background wakes included — rotation is key hygiene, not
 * a proof that a person is here) and, with `forced`, when a handshake named a
 * signed prekey this device does not hold. A build whose accepted session suites
 * differ from those its served pair advertises draws at once (`suites-changed`). It reads the bundle the server
 * serves for this device, plans (`planSignedPrekey`), and does the parts that
 * need no new key: PROMOTES a pending pair the server turns out to hold,
 * DISCARDS a pending pair whose publish is dead. A due or missing pair is not
 * drawn here — the caller draws it (`publishPrekeys`), so the one place that
 * draws and queues stays one.
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import type { SignedPrekeyPolicy } from "@/data/crypto/v2/signedPrekeyPolicy";
import {
  planSignedPrekey,
  type DrawWhy,
  type ServedOwnBundle,
  type SignedPrekeyPlan,
} from "@/data/crypto/v2/signedPrekeyPlan";
import { ACCEPTED_SESSION_SUITE_BITS } from "@/data/crypto/v2/cipherSuite";
import { logger } from "@/infrastructure/logger";
import { readOwnServedBundle } from "./ownServedSignedPrekey";
import { signedPrekeyPublishKey } from "./publishPrekeys";

interface ReconcileSignedPrekeyInput {
  userId: string;
  deviceId: string;
  /** Asked because a handshake named a signed prekey this device does not hold. */
  forced: boolean;
}

/**
 * When this PROCESS last drew a pair that was not due on the clock, per device.
 * In memory on purpose: it bounds a loop inside a run (a refused publish
 * answered by another draw, a peer naming prekeys we do not hold), and a new
 * launch is a person or the OS starting the app — at most as often as that.
 */
const offClockDraws = new Map<string, number>();

export function resetOffClockDraws(): void {
  offClockDraws.clear();
}

interface ReconcileSignedPrekeyDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  marks: SignedPrekeyMarkRepository;
  outbox: Pick<OutboxRepository, "findByOpAndKey">;
  rpc: Pick<RpcClient, "invoke">;
  clock: { nowMs(): number };
  policy: SignedPrekeyPolicy;
}

interface ReconcileSignedPrekeyResult {
  plan: SignedPrekeyPlan;
  /** What the server served (or why we do not know), for the log. */
  served: ServedOwnBundle["kind"];
  /** The pair to draw and publish now, or null. Anything to discard is already gone. */
  draw: { seq: number; why: DrawWhy } | null;
}

export async function reconcileSignedPrekey(
  input: ReconcileSignedPrekeyInput,
  deps: ReconcileSignedPrekeyDeps,
): Promise<ReconcileSignedPrekeyResult> {
  const { userId, deviceId } = input;
  const marks = await deps.marks.listFresh(userId, deviceId);
  const pending = marks.find(m => m.accepted_at === null);
  const served = await readOwnServedBundle(deps.rpc, userId, deviceId);
  if (served.kind === "unknown") {
    logger.warn("spk.served_unreadable", { deviceId, detail: served.detail });
  }
  const plan = planSignedPrekey({
    marks: marks.map(m => ({ spkId: m.spk_id, spkSeq: m.spk_seq, acceptedAt: m.accepted_at })),
    pendingPublishLive: pending ? await publishIsLive(pending.spk_id, input, deps) : false,
    served,
    nowMs: deps.clock.nowMs(),
    policy: deps.policy,
    forced: input.forced,
    lastOffClockDrawMs: offClockDraws.get(`${userId}|${deviceId}`) ?? null,
    acceptedSessionSuites: ACCEPTED_SESSION_SUITE_BITS,
  });
  const result = { plan, served: served.kind, draw: null as ReconcileSignedPrekeyResult["draw"] };

  if (plan.kind === "promote") {
    const outcome = await deps.db.runInTransaction(tx =>
      deps.marks.accept(userId, deviceId, plan.spkId, plan.acceptedAt, tx),
    );
    logger.info("spk.promoted", { deviceId, spkId: plan.spkId, outcome: outcome.kind });
  } else if (plan.kind === "draw") {
    if (plan.discard) {
      await deps.db.runInTransaction(tx =>
        deps.marks.discard(userId, deviceId, plan.discard as string, tx),
      );
      logger.warn("spk.pending_discarded", { deviceId, spkId: plan.discard, why: plan.why });
    }
    result.draw = { seq: plan.seq, why: plan.why };
    if (plan.why !== "first" && plan.why !== "due") {
      offClockDraws.set(`${userId}|${deviceId}`, deps.clock.nowMs());
    }
  } else if (plan.kind === "wait") {
    logger.info("spk.rotation_waits", { deviceId, why: plan.why });
  }
  return result;
}

/** A publish is live unless it was refused for good or its row is gone. */
async function publishIsLive(
  spkId: string,
  input: ReconcileSignedPrekeyInput,
  deps: ReconcileSignedPrekeyDeps,
): Promise<boolean> {
  const row = await deps.outbox.findByOpAndKey(
    "prekeys.publish",
    signedPrekeyPublishKey(input.userId, input.deviceId, spkId),
  );
  if (!row) return false;
  return row.status !== "FAILED" || row.terminal !== 1;
}
