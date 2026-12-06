/**
 * The outbox's avatar upload step: upload the sealed picture, then
 * complete — see `queuedAvatarUpload` for the whole shape. The attachment's own is
 * `runQueuedUpload`; the answers, the waits and `refusalOfUpload` are shared.
 *
 * BOUND TO THE JOB'S ACCOUNT. The upload goes out under the resident session's
 * token and reads the sealed file from a directory; both are asked of the account
 * that OWNS the job (`row.user_id`), never of whoever is active when the flush runs
 * (a flush racing an account switch would upload A's picture under B's token). The
 * session is checked before the upload (`UploadWaitingForSession` defers, fails
 * nothing).
 *
 * OFFLINE TRIES NOTHING. `connected` is asked before the upload, and a transfer that
 * fails with the transport after the connection went down is the same fact
 * (`UploadWaitingForConnection`): no attempt is spent, and the reconnect releases the job.
 *
 * THE COMPLETION IS ONE TRANSACTION: the content id and the key move from the pending
 * pair into the avatar the row holds, nothing is pending any more, and the job is
 * settled. It is conditional on the avatar still being the pending one: a newer pick, a
 * take-back or a refusal that committed first ends this upload moot, SETTLED here, and
 * never lands an older picture over a newer one.
 */

import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { UserRepository } from "@/data/repositories/UserRepositories";
import { logger } from "@/infrastructure/logger";
import { isContentId } from "@/shared/cid";
import type { SendFailureReason } from "@/shared/sendFailure";
import { pendingAvatarCopyPathFor } from "@/shared/mediaPaths";
import {
  UploadUnreadableError,
  UploadWaitingForConnection,
  UploadWaitingForSession,
  isTransportDown,
} from "@/core/use-cases/attachments/queuedUploadJob";
import { readAvatarUpload } from "./queuedAvatarUpload";

export interface AvatarUploadDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: Pick<OutboxRepository, "findById" | "markSynced" | "discardTree">;
  userRepo: Pick<
    UserRepository,
    "pendingAvatarIdFresh" | "completePendingAvatar" | "clearPendingAvatar"
  >;
  /** The user id of the session signed in NOW, or null. */
  sessionAccount: () => string | null;
  /**
   * Upload the sealed file of avatar `avatarId`, read from `accountId`'s directory; throws
   * `OutgoingFileLostError` if it is gone.
   */
  upload: (input: {
    accountId: string;
    avatarId: string;
    signal: AbortSignal;
  }) => Promise<{ cid: string }>;
  /** Delete the sealed upload of these avatars of `accountId`. Idempotent. */
  discardSealed: (avatarIds: readonly string[], accountId: string) => Promise<void>;
  /** Delete the sealed upload AND the phone's own copy of a pending avatar. Idempotent. */
  discardPendingFiles: (avatarId: string, accountId: string) => Promise<void>;
  /** Index the phone's own copy of the avatar under its content id (the OPEN account's cache). */
  rememberOwnCopy: (input: { userId: string; cid: string; localPath: string }) => Promise<void>;
}

export type AvatarUploadOutcome = "uploaded" | "moot";

/** The upload was stopped (logout, vanish, a suspended app) while it ran. */
class AvatarUploadStopped extends Error {
  constructor() {
    super("the avatar upload was stopped");
    this.name = "AvatarUploadStopped";
  }
}

/** See `runQueuedUpload`'s: React Native's AbortSignal has `aborted` and nothing newer. */
function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw new AvatarUploadStopped();
}

/** Whether this job is still wanted: its row is there and its avatar is the one pending. */
async function stillWanted(
  row: OutboxRow,
  accountId: string,
  avatarId: string,
  deps: AvatarUploadDeps,
): Promise<boolean> {
  if (!(await deps.outbox.findById(row.outbox_id))) return false;
  return (await deps.userRepo.pendingAvatarIdFresh(accountId)) === avatarId;
}

export async function runAvatarUpload(
  input: { row: OutboxRow; signal: AbortSignal; connected: () => boolean },
  deps: AvatarUploadDeps,
): Promise<AvatarUploadOutcome> {
  const job = readAvatarUpload(input.row.payload);
  const accountId = input.row.user_id;
  if (!accountId || accountId !== job.user_id) {
    throw new UploadUnreadableError("an avatar upload job names another account than its row");
  }
  const { avatar_id: avatarId } = job;

  // A pick taken back or replaced leaves its job here to be found moot, and its files with
  // it: the job is removed in one transaction, the files after the commit.
  const settleMoot = async (): Promise<AvatarUploadOutcome> => {
    await deps.db.runInTransaction(tx => deps.outbox.discardTree(input.row.outbox_id, tx));
    try {
      await deps.discardPendingFiles(avatarId, accountId);
    } catch (err) {
      logger.error("avatarUpload.files_not_removed", err, { avatarId });
    }
    logger.info("avatarUpload.moot", { avatarId });
    return "moot";
  };

  if (!(await stillWanted(input.row, accountId, avatarId, deps))) return settleMoot();

  try {
    throwIfStopped(input.signal);
    if (!input.connected()) throw new UploadWaitingForConnection();
    // The token the upload would go out under is the resident session's.
    if (deps.sessionAccount() !== accountId) throw new UploadWaitingForSession();
    let stored: { cid: string };
    try {
      stored = await deps.upload({ accountId, avatarId, signal: input.signal });
    } catch (err) {
      if (isTransportDown(err) && !input.connected()) throw new UploadWaitingForConnection();
      throw err;
    }
    // A stack stopped while the request was in the air writes nothing when the answer comes late.
    throwIfStopped(input.signal);
    if (typeof stored.cid !== "string" || !isContentId(stored.cid)) {
      throw new Error(
        "the storage answered an avatar upload with a content id of an unknown shape",
      );
    }
    const landed = await deps.db.runInTransaction(async tx => {
      if (!(await deps.userRepo.completePendingAvatar(accountId, avatarId, stored.cid, tx))) {
        return false;
      }
      await deps.outbox.markSynced(input.row.outbox_id, tx);
      return true;
    });
    if (!landed) return settleMoot();
    await afterLanded(accountId, avatarId, stored.cid, deps);
    return "uploaded";
  } catch (err) {
    // Stopped (logout, vanish): the database may be closing, and the row is revived at the
    // next boot. Nothing is read or written — asked FIRST.
    if (input.signal.aborted) throw err;
    // A take-back that landed while this ran must not read as a refusal: the files it removed
    // make the NEXT read of one `OutgoingFileLostError`.
    let wanted: boolean;
    try {
      wanted = await stillWanted(input.row, accountId, avatarId, deps);
    } catch (stateErr) {
      // The original error is what the flusher must see; this one is said.
      logger.warn("avatarUpload.state_unreadable", {
        avatarId,
        detail: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      wanted = true;
    }
    if (!wanted) return settleMoot();
    throw err;
  }
}

/**
 * After the commit: the sealed upload is spent, and the cache can find the phone's own copy by
 * the content id. Neither can undo the commit, so a failure is said and not rethrown.
 */
async function afterLanded(
  accountId: string,
  avatarId: string,
  cid: string,
  deps: AvatarUploadDeps,
): Promise<void> {
  try {
    await deps.discardSealed([avatarId], accountId);
  } catch (err) {
    logger.error("avatarUpload.sealed_file_not_removed", err, { avatarId });
  }
  // The cache index is the open account's: an account switched in meanwhile must not get this
  // account's entry, and the index is a shortcut — a download finds the picture by its content id.
  if (deps.sessionAccount() !== accountId) {
    logger.info("avatarUpload.cache_entry_skipped", { avatarId });
    return;
  }
  try {
    await deps.rememberOwnCopy({
      userId: accountId,
      cid,
      localPath: pendingAvatarCopyPathFor(accountId, avatarId),
    });
  } catch (err) {
    logger.warn("avatarUpload.cache_entry_failed", {
      avatarId,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  logger.info("avatarUpload.uploaded", { avatarId });
}

/**
 * A job answered for good (`refusalOfUpload`): the avatar is no longer pending, so the row
 * draws the avatar the profile holds again, and the files are removed (nothing will upload
 * them). The flusher marks the OUTBOX row after this, so a crash between the two leaves a job
 * that is run again and answered the same way, and the profile publish that hung off it is
 * closed `PARENT_FAILED` by the flusher. `reason` is for the log: the person is told by the
 * failure handler from the same reason.
 */
export async function failAvatarUpload(
  input: { row: OutboxRow; reason: SendFailureReason },
  deps: Pick<AvatarUploadDeps, "db" | "userRepo" | "discardPendingFiles">,
): Promise<void> {
  let job;
  try {
    job = readAvatarUpload(input.row.payload);
  } catch {
    job = null;
  }
  if (!job || !input.row.user_id) {
    logger.error("avatarUpload.failed_job_unnamed", undefined, { outbox_id: input.row.outbox_id });
    return;
  }
  const { user_id: accountId, avatar_id: avatarId } = job;
  await deps.db.runInTransaction(tx => deps.userRepo.clearPendingAvatar(accountId, avatarId, tx));
  try {
    await deps.discardPendingFiles(avatarId, accountId);
  } catch (err) {
    logger.error("avatarUpload.files_not_removed", err, { avatarId });
  }
  logger.warn("avatarUpload.refused", { avatarId, reason: input.reason });
}
