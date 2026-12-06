/**
 * Every write of the OWN avatar goes through here: a picture
 * chosen, an NFT or other external image, and none. `updateProfile` refuses the
 * avatar columns, so there is no second path that uploads at the tap or leaves a
 * pending upload behind.
 *
 * A PICTURE (`upload`) is sealed on the phone before this runs (`sealAvatarForUpload`);
 * here ONE transaction writes the rows and returns — see `queuedAvatarUpload.ts` for the
 * whole shape. Any other choice is a plain profile update: nothing to upload.
 *
 * A NEWER CHOICE TAKES THE OLDER ONE BACK, in the same transaction that makes it. The
 * pending avatar's job, its child publish and its pending state go together (the
 * tree of the job), and the files — the sealed upload and the phone's own copy — are
 * removed once the transaction has committed. The upload that may be running for the older
 * pick ends moot when it finds its avatar is no longer the pending one
 * (`runAvatarUpload`). Without this, an avatar chosen offline and replaced before the
 * network came back would upload both and land the older one last.
 */

import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { UserRepository } from "@/data/repositories/UserRepositories";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { queueProfilePublish } from "./publishProfile";
import { AVATAR_UPLOAD_OP, avatarUploadOp } from "./queuedAvatarUpload";

export type OwnAvatarChoice =
  /** A picture sealed on this phone, waiting for the outbox to upload it. */
  | { kind: "upload"; avatarId: string; keyHex: string }
  /** An NFT's or other external image: the url alone, no key, nothing to upload. */
  | { kind: "url"; url: string }
  /** No avatar. */
  | { kind: "none" };

export interface OwnAvatarDeps {
  db: Pick<LocalDb, "runInTransaction">;
  userRepo: Pick<
    UserRepository,
    "pendingAvatarOf" | "setPendingAvatar" | "clearPendingAvatar" | "updateLocal"
  >;
  outbox: Pick<OutboxRepository, "enqueue" | "discardIf">;
  /** Delete the sealed upload and the phone's own copy of a pending avatar of `accountId`. Idempotent. */
  discardPendingFiles: (avatarId: string, accountId: string) => Promise<void>;
}

/** A job nothing has finished: waiting, running or parked — never SYNCED. */
function isUnfinished(job: OutboxRow): boolean {
  return job.status !== "SYNCED";
}

/**
 * Take back the avatar that is pending, if one is, in the caller's transaction: its job and
 * the publish hanging off it are removed and the row no longer has it pending. Returns its id,
 * whose files the caller removes once the transaction has committed, or null.
 */
async function takeBackPending(
  userId: string,
  deps: Pick<OwnAvatarDeps, "userRepo" | "outbox">,
  tx: Tx,
): Promise<string | null> {
  const pending = await deps.userRepo.pendingAvatarOf(userId, tx);
  if (!pending) return null;
  // A job that is not there (or already settled) leaves the pending state with nothing to
  // upload it: cleared all the same, never left to draw a picture nobody will send.
  await deps.outbox.discardIf(AVATAR_UPLOAD_OP, pending.avatarId, tx, isUnfinished);
  await deps.userRepo.clearPendingAvatar(userId, pending.avatarId, tx);
  return pending.avatarId;
}

async function discardQuietly(
  avatarId: string,
  accountId: string,
  deps: Pick<OwnAvatarDeps, "discardPendingFiles">,
): Promise<void> {
  try {
    await deps.discardPendingFiles(avatarId, accountId);
  } catch (err) {
    // The commit stands; the files are left behind for the account's erase.
    logger.error("ownAvatar.pending_files_not_removed", err, { avatarId });
  }
}

export async function replaceOwnAvatar(
  input: { userId: string; choice: OwnAvatarChoice },
  deps: OwnAvatarDeps,
): Promise<void> {
  const { userId, choice } = input;
  let taken: string | null;
  try {
    taken = await deps.db.runInTransaction(async tx => {
      const previous = await takeBackPending(userId, deps, tx);
      if (choice.kind === "upload") {
        await deps.userRepo.setPendingAvatar(userId, choice.avatarId, choice.keyHex, tx);
        const job = await deps.outbox.enqueue(
          tx,
          avatarUploadOp({ user_id: userId, avatar_id: choice.avatarId }),
        );
        // The publish waits for the upload: it reads the avatar from the row when it is SENT.
        await queueProfilePublish(
          { userId, fields: ["avatar"], parentOutboxId: job.outbox_id },
          deps,
          tx,
        );
      } else {
        await deps.userRepo.updateLocal(
          userId,
          {
            profile_picture_url: choice.kind === "url" ? choice.url : null,
            avatar_encryption_key: null,
          },
          tx,
        );
        await queueProfilePublish({ userId, fields: ["avatar"] }, deps, tx);
      }
      return previous;
    });
  } catch (err) {
    // Nothing was written: the files this tap sealed belong to no row.
    if (choice.kind === "upload") await discardQuietly(choice.avatarId, userId, deps);
    throw err;
  }
  if (taken) await discardQuietly(taken, userId, deps);
}
