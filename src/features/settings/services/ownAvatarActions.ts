/**
 * The three ways the person changes their own avatar, wired to the account's infra: a picture, an external image (their NFT), and none. Every screen
 * that edits the avatar — the signup step and Settings — calls these and nothing
 * else, so there is no second path that uploads at the tap.
 *
 * A picture is SEALED on this phone (`sealAvatarForUpload`: no network) and queued
 * (`replaceOwnAvatar`: one transaction); the outbox uploads it when it can. The call
 * returns when the rows are written, offline included.
 */

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { getAttachmentManager } from "@/data/attachments/AttachmentManager";
import { discardPendingAvatarFiles } from "@/data/attachments/outgoingFiles";
import { replaceOwnAvatar, type OwnAvatarChoice } from "@/core/use-cases/profile/ownAvatar";
import { tellIfProfileChangeHeld } from "./heldProfileNotice";

async function replace(userId: string, choice: OwnAvatarChoice): Promise<void> {
  const infra = getLocalFirstInfra();
  await replaceOwnAvatar(
    { userId, choice },
    {
      db: infra.db,
      userRepo: infra.userRepo,
      outbox: infra.outboxRepo,
      discardPendingFiles: discardPendingAvatarFiles,
    },
  );
  await tellIfProfileChangeHeld(userId);
}

/** Seal the picture at `uri` and queue its upload; resolves once the rows are written. */
export async function chooseOwnAvatarPicture(userId: string, uri: string): Promise<void> {
  const sealed = await getAttachmentManager().sealAvatarForUpload({ accountId: userId, uri });
  await replace(userId, { kind: "upload", avatarId: sealed.avatarId, keyHex: sealed.keyHex });
}

/** An NFT's or other external image: the url alone. */
export function chooseOwnAvatarUrl(userId: string, url: string): Promise<void> {
  return replace(userId, { kind: "url", url });
}

/** No avatar. */
export function removeOwnAvatar(userId: string): Promise<void> {
  return replace(userId, { kind: "none" });
}
