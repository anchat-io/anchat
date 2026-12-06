/**
 * The file a person's own avatar is held in on this device, for a surface that
 * is not a React view: the picture-in-picture window. The
 * same source `UserAvatar` reads — the session map, the disk cache, then the
 * one download path (`loadUserAvatarFile`, which joins a download the call
 * screen's own avatar is already making) — so the window shows the very
 * picture the call screen does, and nothing downloads twice.
 *
 * What it answers is the SEALED media path (avatars are ciphertext at rest): a caller that hands a file to native opens it through the gate
 * (`openPlainMedia`) and releases it when the window no longer shows it.
 *
 * Only a user's own upload has a file here (raw-key, `isUserAvatar`). Any other
 * avatar — none at all, or a picture this build does not hold as a file — is
 * `null`: the window draws the initials.
 */

import { getCachedAvatarUri } from "@/shared/avatarCache";
import { hasStorageReadSession } from "@/data/attachments/storageAuth";
import { loadUserAvatarFile, sessionAvatarUri, userAvatarCacheKey } from "./avatarFetch";

/** Who an avatar belongs to, as a call participant names it. */
export interface AvatarOwner {
  userId: string;
  avatarUrl?: string | null;
  encryptionKey?: string | null;
  isUserAvatar?: boolean;
}

/**
 * The sealed file of `owner`'s own avatar, or null when there is none to show:
 * no upload, no session to download it with, or a download that did not
 * produce one (the call screen's own avatar view says why, and tries again on
 * its own triggers).
 */
export async function userAvatarFileOf(owner: AvatarOwner): Promise<string | null> {
  const { userId, avatarUrl, encryptionKey, isUserAvatar } = owner;
  if (!isUserAvatar || !encryptionKey || !avatarUrl) return null;
  const key = userAvatarCacheKey(userId, avatarUrl);
  const held = sessionAvatarUri(key);
  if (held !== null) return held;
  const cached = await getCachedAvatarUri(key);
  if (cached) return cached;
  if (!hasStorageReadSession()) return null;
  const outcome = await loadUserAvatarFile(avatarUrl, encryptionKey, userId);
  return outcome.kind === "ready" ? outcome.uri : null;
}
