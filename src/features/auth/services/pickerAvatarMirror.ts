/**
 * Keep a local copy of the signed-in account's avatar for the login picker.
 *
 * The picker draws with nobody signed in, so it can only show a file this device
 * already holds (`shared/pickerAvatar`). This is where that file comes from:
 * while the account IS signed in and serving, its current avatar is opened —
 * from the account's own avatar cache when the app already fetched it, else
 * downloaded and decrypted with the session — and kept beside the device-account
 * record, named for the avatar it is a copy of.
 *
 * A failure THROWS (the caller logs it and waits for the next change of the
 * profile or the next sign-in): a timer here would only guess when the gateway
 * is back, and the picker is truthful in the meantime — initials for an avatar
 * the device does not yet hold.
 */

import { Buffer } from "buffer";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { downloadUserAvatar } from "@/services/AttachmentService";
import { getCachedAvatarUri } from "@/shared/avatarCache";
import {
  erasePickerAvatar,
  onPickerAvatarLane,
  pickerAvatarUri,
  savePickerAvatar,
} from "@/shared/pickerAvatar";
import { proxyFetchImage } from "@/shared/proxyClient";
import { readMediaBytes } from "@/shared/plainMedia";

interface OwnAvatarToMirror {
  rootId: string;
  userId: string;
  avatarUrl: string;
  /** Raw key of a custom avatar; absent for an NFT or external one. */
  avatarEncryptionKey?: string;
}

/**
 * - held: the device already has a copy of THIS avatar.
 * - saved: a copy was made.
 * - unopenable: an avatar this device has no way to open (a bare storage CID
 *   with no key, which would be encrypted bytes) — nothing to keep, and nothing
 *   to retry.
 * - account_gone: the account left the device while the copy was being made;
 *   nothing was written for it.
 */
type MirrorOutcome =
  { kind: "held" } | { kind: "saved" } | { kind: "unopenable" } | { kind: "account_gone" };

/** The same key `UserAvatar` caches an own, encrypted avatar under. */
function accountCacheKey(userId: string, avatarUrl: string): string {
  return `user_avatar_${userId}_${avatarUrl}`;
}

async function base64OfOwnAvatar(input: OwnAvatarToMirror): Promise<string | "unopenable"> {
  const { userId, avatarUrl, avatarEncryptionKey } = input;
  if (avatarEncryptionKey) {
    const cached = await getCachedAvatarUri(accountCacheKey(userId, avatarUrl));
    if (cached) {
      return Buffer.from(await readMediaBytes(cached)).toString("base64");
    }
    const { decryptedData } = await downloadUserAvatar(avatarUrl, avatarEncryptionKey);
    return Buffer.from(decryptedData).toString("base64");
  }
  // No key: an NFT or other external image. A bare CID here is ciphertext, and
  // plain-fetching it would keep encrypted bytes as a picture (the refusal in
  // UserAvatar, same reason).
  if (!/^(https?:\/\/|ipfs:\/\/)/.test(avatarUrl)) return "unopenable";
  const cached = await getCachedAvatarUri(avatarUrl);
  if (cached) return Buffer.from(await readMediaBytes(cached)).toString("base64");
  const dataUri = await proxyFetchImage(avatarUrl);
  const match = dataUri.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) throw new Error("[pickerAvatarMirror] the fetched avatar is not a base64 data URI");
  return match[2];
}

export async function mirrorOwnAvatar(input: OwnAvatarToMirror): Promise<MirrorOutcome> {
  if (await pickerAvatarUri(input.rootId, input.avatarUrl)) return { kind: "held" };

  const base64 = await base64OfOwnAvatar(input);
  if (base64 === "unopenable") return { kind: "unopenable" };

  // The download took time, and a Forget or Vanish can have run in it: writing
  // now would leave an erased account's picture behind. The registry entry is
  // removed before the picker avatar is (`purgeWalletArtifacts`), so an entry
  // still listed here is an account still on the device. A read that fails
  // THROWS — "could not tell" is not "gone".
  //
  // The check and the write are ONE turn on the picker avatar's lane: the erase
  // of a Forget that lands after the check waits for the write and deletes it,
  // and one that landed before it is what the check finds. Taken after the
  // download, never around it.
  return onPickerAvatarLane(async (): Promise<MirrorOutcome> => {
    const listed = await SeedStorage.readDeviceAccountsStrict();
    if (!listed.some(a => a.rootId === input.rootId)) return { kind: "account_gone" };

    await savePickerAvatar(input.rootId, input.avatarUrl, base64);
    return { kind: "saved" };
  });
}

/**
 * The account's own profile has no avatar: the picker must stop showing the one it had.
 *
 * Called only with the account's decrypted profile in hand, where "no picture" is a fact
 * (removed), never "not known yet". The copy is erased first, through the eraser's own turn
 * on the picker avatar's lane, so no write of a copy can interleave with it; that needs no
 * Keychain, so the picker draws initials from then on even if the record waits. Then the
 * record drops the url (`clearDeviceAccountAvatar`), which a locked device refuses by name
 * (`DeviceAccountNamesLockedError`) for the caller to retry after the unlock. Throws on
 * failure; nothing here retries on its own.
 */
export async function forgetOwnPickerAvatar(rootId: string): Promise<void> {
  await erasePickerAvatar(rootId);
  await SeedStorage.clearDeviceAccountAvatar(rootId);
}
