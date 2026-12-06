/**
 * An account's own avatar, as its users row names it: the url and, for a custom
 * avatar, the key that opens it.
 *
 * ONE reading of the row for everything that records the avatar: the
 * device-account record the login picker lists (`useAuthFlow`'s sign-in persist
 * and `useSettingsFlow`'s sync) and the picker's local copy
 * (`mirrorOwnAvatar`). Three copies of this had room to disagree about which
 * key opens which url — and a copy made from the wrong pair is a picture the
 * picker would show for an avatar it is not.
 */

interface OwnAvatar {
  avatarUrl?: string;
  /** Raw key of a custom avatar (hex); absent for an NFT or external one. */
  avatarEncryptionKey?: string;
}

export function ownAvatarOf(user: {
  profile_picture_url?: string | null;
  avatar_encryption_key?: string | null;
}): OwnAvatar {
  return {
    avatarUrl: user.profile_picture_url || undefined,
    avatarEncryptionKey: user.avatar_encryption_key || undefined,
  };
}
