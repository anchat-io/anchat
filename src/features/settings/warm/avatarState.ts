/**
 * What the own avatar is at the moment the Settings screen first has its row and
 * its tier (the `avatar` field of `profile.first_paint`). Four facts,
 * four values: the screen's first frame draws the file only in `session`.
 *
 *   none      the account has no avatar
 *   external  a plain URL with no key (an NFT image): fetched by the screen, never warmed
 *   session   the decrypted file is already in the session map: drawn on the first frame
 *   pending   a custom avatar whose file is not in the session map yet
 */
export type OwnAvatarState = "none" | "external" | "session" | "pending";

export function avatarStateOf(
  own: { avatarUrl?: string; avatarEncryptionKey?: string },
  cacheKeyOf: (avatarUrl: string) => string,
  sessionHas: (cacheKey: string) => boolean,
): OwnAvatarState {
  if (!own.avatarUrl) return "none";
  if (!own.avatarEncryptionKey) return "external";
  return sessionHas(cacheKeyOf(own.avatarUrl)) ? "session" : "pending";
}
