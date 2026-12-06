/**
 * resolveUserAvatarInfo — the decryption context a custom avatar needs.
 *
 * `UserAvatar` refuses to plain-fetch a bare IPFS CID without one, which is
 * correct: a custom avatar is encrypted, and fetching it unencrypted would
 * either fail or leak the request. Callers must therefore supply the key and
 * say whether the avatar is a custom (encrypted) one at all.
 *
 * THE KEY LIVES IN ONE PLACE: `users.avatar_encryption_key`, written by
 * `ProfileSync` from the owner's signed profile and by the
 * owner's own edit. There used to be a second reading — `avatar_source` and
 * `avatar_encryption_key` inside the `preferences` JSON — that nothing has
 * written since the column existed. Every
 * reader that kept it was a reader of a field nothing fills, and a source of
 * "the picture is fine on one screen and blank on another":
 * `tests/specs/avatar-no-preferences-static.test.ts` fails if one comes back.
 *
 * Every screen that draws somebody's picture asks this one function.
 */

interface UserAvatarInfo {
  encryptionKey: string | undefined;
  /** True when the avatar is a custom (encrypted) upload rather than an NFT or external URL. */
  isCustom: boolean;
}

const NONE: UserAvatarInfo = { encryptionKey: undefined, isCustom: false };

/** The same reading for a row that names the pair under other column names (a request, a blocked user). */
export function avatarInfoOf(
  url: string | null | undefined,
  key: string | null | undefined,
): UserAvatarInfo {
  if (!key) return NONE;
  return { encryptionKey: key, isCustom: !!url };
}

export function resolveUserAvatarInfo(
  user:
    | {
        profile_picture_url?: string | null;
        avatar_encryption_key?: string | null;
      }
    | null
    | undefined,
): UserAvatarInfo {
  if (!user) return NONE;
  return avatarInfoOf(user.profile_picture_url, user.avatar_encryption_key);
}
