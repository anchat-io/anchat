/**
 * SyncEngine apply* handlers for devices joining and recovering this account. Topic: user/<uid>/account — our own devices only.
 *
 * Every join request and every recovery raises an alert on every device of the
 * account; these handlers are what the alerts render from. They write the
 * facts the server announced and emit — nothing here is trusted for anything
 * but an alert: approving still re-reads and checks the request itself
 * (`prepareJoinConfirmation`), and a recovery's roster is judged by the chain
 * rule like any other link.
 *
 * A payload without the fields a handler needs is skipped, never read as a
 * fact — whatever delivered it, an event that cannot say which device or
 * which request it is about changes nothing.
 *
 * Wake-payload contract:
 *   device.join_requested  { device_id, display_name, platform, expires_at_ms, created_at }
 *   device.join_challenged { device_id }
 *   device.join_revealed   { device_id }
 *   device.join_answered   { device_id, status: "approved" | "denied" | "withdrawn" }
 *   recovery.started       { device_id, execute_after_ms }
 *   recovery.cancelled     { device_id }
 *   recovery.completed     { device_id }
 *   recovery.unlock_failed { failures }
 *   recovery.unlock_acknowledged { through_seq }
 *
 * A wrong-words warning is keyed on the event's seq on this topic: `unlock_failed` records its seq and the server's time of it, and
 * `unlock_acknowledged` — the owner's dismissal, on any device — records the
 * highest seq seen. A device that reads the topic from seq 0 applies the
 * failure and then the acknowledgement, and warns of nothing.
 */

import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import type { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import type { AccountRecoveryStateRepository } from "@/data/repositories/AccountRecoveryStateRepository";
import { joinRequestsTopic } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { logger } from "@/infrastructure/logger";

export interface DeviceAdmissionApplyDeps {
  selfUserId: () => string | null;
  joinRequests: Pick<
    AccountJoinRequestRepository,
    "upsertRequested" | "markRevealed" | "setStatus"
  >;
  recoveryState: Pick<
    AccountRecoveryStateRepository,
    "recordRecovery" | "recordFailedUnlocks" | "recordAcknowledgedThrough"
  >;
}

/** Where the recovery warning listens. */
export function accountRecoveryTopic(userId: string): string {
  return `account_recovery_changed:${userId}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

const applyJoinRequested =
  (deps: DeviceAdmissionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = deps.selfUserId();
    const deviceId = data.device_id as string | undefined;
    const expiresAtMs = Number(data.expires_at_ms);
    const createdAt = data.created_at as string | undefined;
    // The request instance is keyed by `created_at`; an event without one
    // cannot say which request it announces.
    if (!userId || !deviceId || !createdAt || !Number.isFinite(expiresAtMs)) return;
    await deps.joinRequests.upsertRequested(
      {
        user_id: userId,
        device_id: deviceId,
        display_name: (data.display_name as string | undefined) ?? "",
        platform: (data.platform as string | undefined) ?? "",
        expires_at_ms: expiresAtMs,
        created_at: createdAt,
      },
      false,
      tx,
    );
    tx.emit(joinRequestsTopic(userId));
  };

const applyJoinRevealed =
  (deps: DeviceAdmissionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = deps.selfUserId();
    const deviceId = data.device_id as string | undefined;
    if (!userId || !deviceId) return;
    await deps.joinRequests.markRevealed(userId, deviceId, nowIso(), tx);
    tx.emit(joinRequestsTopic(userId));
  };

/** Another device answered with its nonce: the request is being handled. Nothing to store. */
const applyJoinChallenged =
  (deps: DeviceAdmissionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = deps.selfUserId();
    if (userId && data.device_id) tx.emit(joinRequestsTopic(userId));
  };

/**
 * "withdrawn": the phone asked to join and then started a recovery,
 * and the server closed the request in the commit that holds the recovery. The
 * review card goes away; the recovery has its own alert (`recovery.started`).
 */
const applyJoinAnswered =
  (deps: DeviceAdmissionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = deps.selfUserId();
    const deviceId = data.device_id as string | undefined;
    const status = data.status as string | undefined;
    if (
      !userId ||
      !deviceId ||
      (status !== "approved" && status !== "denied" && status !== "withdrawn")
    )
      return;
    await deps.joinRequests.setStatus(userId, deviceId, status, nowIso(), tx);
    tx.emit(joinRequestsTopic(userId));
  };

const applyRecovery =
  (deps: DeviceAdmissionApplyDeps, status: "pending" | "cancelled" | "completed"): ApplyHandler =>
  async (data, tx) => {
    const userId = deps.selfUserId();
    const deviceId = data.device_id as string | undefined;
    if (!userId || !deviceId) return;
    const executeAfterMs = Number(data.execute_after_ms);
    await deps.recoveryState.recordRecovery(
      userId,
      {
        deviceId,
        executeAfterMs: Number.isFinite(executeAfterMs) ? executeAfterMs : undefined,
        status,
      },
      nowIso(),
      tx,
    );
    tx.emit(accountRecoveryTopic(userId));
  };

const applyUnlockFailed =
  (deps: DeviceAdmissionApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const userId = deps.selfUserId();
    // The wake-only copy carries no `failures` at all; a count the server sent
    // as null is an alert with an unknown count — kept null, never read as 0.
    if (!userId || !("failures" in data)) return;
    const raw = data.failures;
    const failures = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    // The warning is keyed on THIS event's seq, and says when the attempt
    // happened by the server's time of it — never by when this device heard.
    // An event with no log position (seq 0, a live frame) cannot be told from
    // an acknowledged one, so it is said and not stored.
    if (!Number.isInteger(event.seq) || event.seq <= 0) {
      logger.warn("accountRecovery.unlock_failed_without_seq", { seq: event.seq });
      return;
    }
    await deps.recoveryState.recordFailedUnlocks(
      userId,
      { failures, seq: event.seq, atIso: new Date(event.server_timestamp).toISOString() },
      nowIso(),
      tx,
    );
    tx.emit(accountRecoveryTopic(userId));
  };

const applyUnlockAcknowledged =
  (deps: DeviceAdmissionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = deps.selfUserId();
    const through = data.through_seq;
    // The wake-only copy names no seq; a seq that is not a positive integer
    // acknowledges nothing (the server refuses to write one).
    if (!userId || typeof through !== "number" || !Number.isInteger(through) || through <= 0)
      return;
    await deps.recoveryState.recordAcknowledgedThrough(userId, through, nowIso(), tx);
    tx.emit(accountRecoveryTopic(userId));
  };

export function registerDeviceAdmissionApplyHandlers(
  engine: SyncEngine,
  deps: DeviceAdmissionApplyDeps,
): void {
  engine.registerHandler("device.join_requested", applyJoinRequested(deps));
  engine.registerHandler("device.join_challenged", applyJoinChallenged(deps));
  engine.registerHandler("device.join_revealed", applyJoinRevealed(deps));
  engine.registerHandler("device.join_answered", applyJoinAnswered(deps));
  engine.registerHandler("recovery.started", applyRecovery(deps, "pending"));
  engine.registerHandler("recovery.cancelled", applyRecovery(deps, "cancelled"));
  engine.registerHandler("recovery.completed", applyRecovery(deps, "completed"));
  engine.registerHandler("recovery.unlock_failed", applyUnlockFailed(deps));
  engine.registerHandler("recovery.unlock_acknowledged", applyUnlockAcknowledged(deps));
}
