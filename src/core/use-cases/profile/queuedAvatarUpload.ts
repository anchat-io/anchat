/**
 * The own avatar is sealed at the tap and UPLOADED BY THE OUTBOX. The JOB — its
 * payload and the op that carries it. The tap is `ownAvatar.ts`, the executor
 * `runAvatarUpload.ts`, the answers it speaks in are `queuedUploadJob.ts`'s.
 *
 * WHY. The tap used to compress, encrypt and upload over HTTP, and only then
 * write the profile update (the gateway was "starting", the
 * upload failed with "Error saving avatar", and the person picked the image
 * again while the profile update itself, queued, had survived). The outbox is
 * where a write survives the network, so the network work moves to it.
 *
 * THE SHAPE.
 *   1. The tap seals the picture on this phone (`sealAvatarForUpload`):
 *      ciphertext in the account's `outgoing/` (documents, not cache) and the
 *      phone's own copy that draws it. No network.
 *   2. In ONE local transaction it sets the pending avatar on the users row,
 *      queues `avatar.upload`, and queues the `profile.publish` naming the avatar
 *      as ITS CHILD. The row keeps the avatar the profile holds until the upload
 *      lands, and the publish cannot be sent before it has.
 *   3. The flusher runs the upload when it can. Offline, it does not try and
 *      spends no attempt; the reconnect releases it. When the file is stored, ONE
 *      transaction writes the content id and the key into the users row, clears
 *      the pending avatar and settles the job. The child publish reads the avatar
 *      from the row when it is SENT (`ProfilePublisher`: a publish carries the
 *      NAMES of the fields it changed, never a value), so there is no payload to
 *      patch: the row is the one place the content id is written.
 *
 * WHAT IS IN THE JOB. The account and the pending avatar's id: never a key,
 * never a path. The key is on the users row beside the id; the sealed file is
 * found by `outgoingFilePathFor(account, id)`, the same function the writer and
 * the erase use, for the account that OWNS the job (`row.user_id`).
 */

import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { UploadUnreadableError } from "@/core/use-cases/attachments/queuedUploadJob";

/** The outbox op that uploads the own avatar's sealed file. */
export const AVATAR_UPLOAD_OP = "avatar.upload";

/** The payload of an `avatar.upload` job. Keyed by the pending avatar's id. */
export interface AvatarUploadPayload {
  user_id: string;
  avatar_id: string;
}

export function avatarUploadOp(payload: AvatarUploadPayload): OutboxOpInput {
  return {
    op: AVATAR_UPLOAD_OP,
    // One job per pending avatar: the take-back finds it by the avatar's id.
    idempotency_key: payload.avatar_id,
    payload: { ...payload },
  };
}

/** The payload of an `avatar.upload` row, checked. */
export function readAvatarUpload(raw: string): AvatarUploadPayload {
  let parsed: Partial<AvatarUploadPayload> | null;
  try {
    parsed = JSON.parse(raw) as Partial<AvatarUploadPayload> | null;
  } catch {
    throw new UploadUnreadableError("an avatar upload row is not JSON");
  }
  if (
    !parsed ||
    typeof parsed.user_id !== "string" ||
    parsed.user_id === "" ||
    typeof parsed.avatar_id !== "string" ||
    parsed.avatar_id === ""
  ) {
    throw new UploadUnreadableError("an avatar upload row carries an unreadable payload");
  }
  return parsed as AvatarUploadPayload;
}
