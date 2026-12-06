/**
 * The avatar a device account shows on the login picker, held as a LOCAL FILE.
 *
 * The picker renders with nobody signed in. Its avatars used to come from
 * `UserAvatar`, which downloaded and decrypted them from the storage network —
 * and the gateway serves storage to a user JWT only, so nothing could ever
 * arrive there; whatever showed was a leftover of the signed-in session's cache,
 * which every Forget or Vanish sweep of another account could take with it. A
 * render reaching for the network is the wrong shape: the
 * picker now reads a file this device already holds, found from the
 * device-account record alone.
 *
 * ONE FILE PER ACCOUNT, NAMED FOR THE AVATAR IT IS A COPY OF. The record carries
 * the avatar's identity (`avatarUrl`, a CID or an external URL); the file's name
 * is a digest of it. So "is there a copy of THIS avatar" is a path and an
 * existence check, and a record that moved on to a new avatar finds no file for
 * it — initials, never the previous picture under the new name. Two facts, two
 * representations: no file for the current avatar is "not held", and an
 * outdated file is not a file for it at all.
 *
 * Written while signed in, by `mirrorOwnAvatar`; read with nobody signed in, by
 * `pickerAvatarUri` and shown through the gate (`SealedImage`); erased with the account, by `erasePickerAvatar`
 * (`purgeWalletArtifacts`, by root id) and by the launch sweep, and when the account
 * removes its avatar (`forgetOwnPickerAvatar`). Where the files
 * live and why: `pickerAvatarDirFor` in mediaPaths. A write and an erase never
 * overlap (`onPickerAvatarLane`).
 */

import * as FileSystem from "expo-file-system/legacy";
import { toHex } from "@/data/crypto/utils/encoding";
import { ensureDir, pickerAvatarDirFor } from "./mediaPaths";
import { writeSealedMediaAtomic } from "./plainMedia";
import { sha256 } from "@/data/crypto/core";

const EXTENSION = ".img";

/**
 * The one lane every WRITE of a picker avatar and every ERASE of one takes a
 * turn on. The writer checks that the account is still on the device
 * and then writes; the erase of a Forget runs after the account has left the
 * registry. Without a shared turn the erase can land between the writer's check
 * and its write, and the copy of an erased account is left for the next launch's
 * sweep. Held across the check AND the write, the erase either runs before the
 * check (which then finds the account gone) or after the write (which it then
 * deletes). No wait for the download: that happens before the turn is taken.
 *
 * In memory, which is enough: both sides run in this one JS runtime.
 */
let turn: Promise<unknown> = Promise.resolve();

export function onPickerAvatarLane<T>(work: () => Promise<T>): Promise<T> {
  const run = turn.then(work, work);
  // One failed turn must not hold every later one.
  turn = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Where the copy of `avatarUrl` for `rootId` lives. A digest of the WHOLE url,
 * as `avatarCache` names its files (a short hash let two keys share one).
 */
export function pickerAvatarPathFor(rootId: string, avatarUrl: string): string {
  const digest = toHex(sha256(new TextEncoder().encode(avatarUrl.trim())));
  return `${pickerAvatarDirFor(rootId)}${digest}${EXTENSION}`;
}

/**
 * The file URI of this account's copy of `avatarUrl`, or null when the device
 * holds none. Local only — nothing here knows a network exists. THROWS when the
 * file system cannot answer: "could not look" is not "not held".
 */
export async function pickerAvatarUri(rootId: string, avatarUrl: string): Promise<string | null> {
  const path = pickerAvatarPathFor(rootId, avatarUrl);
  const info = await FileSystem.getInfoAsync(path);
  if (!info.exists || info.isDirectory) return null;
  // An empty file is a write that did not finish, not an avatar.
  return "size" in info && info.size > 0 ? path : null;
}

/**
 * Keep `base64` as this account's copy of `avatarUrl`, and drop every other file
 * of the account (the previous avatar's, a half-written one). The copy is an
 * ENVELOPE under the root's media key: the root's wrap key is in
 * the Keychain whether or not anybody is signed in, and the picker opens the file
 * with it through the gate. Written beside its name and moved into it
 * (`writeSealedMediaAtomic`), so a reader never meets a half-written image. A
 * root with no wrap key has no key to seal under and THROWS — none is minted.
 */
export async function savePickerAvatar(
  rootId: string,
  avatarUrl: string,
  base64: string,
): Promise<string> {
  const dir = pickerAvatarDirFor(rootId);
  const target = pickerAvatarPathFor(rootId, avatarUrl);
  await ensureDir(dir);
  await writeSealedMediaAtomic(target, base64);

  const keep = target.slice(dir.length);
  for (const name of await FileSystem.readDirectoryAsync(dir)) {
    if (name !== keep) await FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true });
  }
  return target;
}

/**
 * Remove everything this device holds of `rootId`'s picker avatar. Throws when
 * the delete is refused: the caller (`purgeWalletArtifacts`) names the artifact
 * that survived and retries it, which is the point of throwing. Also how a removed
 * avatar leaves the picker (`forgetOwnPickerAvatar`).
 */
export async function erasePickerAvatar(rootId: string): Promise<void> {
  await onPickerAvatarLane(() =>
    FileSystem.deleteAsync(pickerAvatarDirFor(rootId), { idempotent: true }),
  );
}
