/**
 * Erase the files an account leaves on the device, and finish at launch what a
 * wipe could not.
 *
 * Every decrypted or derived file of an account lives under one directory
 * (shared/mediaPaths), so erasing them is deleting it — no index has to survive
 * to say what to delete. Third-party pickers and the image cache write outside
 * it and are cleared whole.
 *
 * SILENT BY DESIGN, and it must stay so. These run on the App Lock
 * destruct path. Nothing here logs, throws or shows anything that would tell a
 * completed wipe from a partial one: under duress that difference is proof that
 * a destruct happened. What a refusal leaves behind is finished by the launch
 * sweep, which runs on every launch whether or not anything failed, so neither
 * its running nor what it removes says anything.
 */

import { eraseOwedOwnCopies } from "@/data/attachments/owedOwnCopies";
import { erasePresealedUploads } from "@/shared/presealedMemos";
import { eraseNotificationDirectoriesExcept, eraseNotificationDirectory } from "anchat-notify";
import {
  eraseCallDeclinesOf,
  eraseCallDeclinesOfUnknownAccounts,
} from "@/calling/native/callDeclineLedger";
import {
  erasePhoneRecordsOf,
  erasePhoneRecordsOfUnknownAccounts,
} from "@/infrastructure/notify/phoneRecords";
import { pushChannel } from "@/channels/push";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import * as FileSystem from "expo-file-system/legacy";
import { SeedStorage, type DeviceAccount } from "@/data/crypto/mnemonic/SeedStorage";
import {
  libraryMediaDirs,
  sentThumbnailsDirFor,
  mediaAccountsDir,
  mediaRootFor,
  outgoingAccountsDir,
  outgoingRootFor,
  pickerAvatarsDir,
  releaseAccountMemory,
  safeName,
} from "@/shared/mediaPaths";
import { sweepPlainMedia } from "@/shared/plainMedia";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { sweepShareInbox } from "@/features/share/shareFileOps";

/**
 * One step that may not stop the next — see the file header. A refusal is said
 * where a development build can read it (teardownLog says nothing in a shipped
 * one) and finished by the launch sweep; it is never swallowed unseen.
 */
async function quietly(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    teardownLog.warn("teardown.erase_step_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Names this app used to write at the root of the shared cache, before every
 * file moved under its account. Belongs to no account any more; cleared by the
 * launch sweep and by every account erase.
 */
const LEGACY_ROOT_PREFIXES = [
  // Decrypted avatars (avatarCache), until they moved under the account,
  // and the upload buffers of one's own avatar and of
  // a group's public picture, which an app killed mid-upload left.
  "avatar-",
  "public-image-",
  "attachment-",
  "audio-",
  "thumbnail-",
  "linkpreview-",
  "voice_memo_",
  ".docthumbs",
  ".preview",
  ".share",
  "attachments",
  "thumbnails",
];

/**
 * What the video compressor wrote at the cache root on Android (`<uuid>.mp4`,
 * react-native-compressor's `generateCacheFilePath`), and the send kept: a
 * compressed copy of a sent video, in a folder no erase reached — not even
 * destruct. A send now deletes its own.
 */
const COMPRESSOR_OUTPUT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp4$/i;

async function eraseLegacyRootFiles(): Promise<void> {
  const root = FileSystem.cacheDirectory;
  if (!root) return;
  const names = await FileSystem.readDirectoryAsync(root);
  for (const name of names) {
    if (
      LEGACY_ROOT_PREFIXES.some(prefix => name.startsWith(prefix)) ||
      COMPRESSOR_OUTPUT.test(name)
    ) {
      await quietly(() => FileSystem.deleteAsync(`${root}${name}`, { idempotent: true }));
    }
  }
}

/**
 * The iOS video compressor writes to the app's `tmp/` (NSTemporaryDirectory,
 * `<globallyUniqueString>.mp4` — a UUID, then process and time parts). A send
 * deletes its own; one killed mid-upload left it, and no erase looked there —
 * a re-encode of a sent video outliving destruct.
 */
const IOS_COMPRESSOR_OUTPUT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-[0-9a-f]+)*\.mp4$/i;

/**
 * The app's `tmp/` beside `Library/Caches/` — which is where an iOS cache
 * directory lives, and only there; null for any other shape (Android), so no
 * guess is ever made about where a temp folder might be.
 */
export function iosTempDirectory(cacheDirectory: string | null | undefined): string | null {
  const match = cacheDirectory?.match(/^(.*\/)Library\/Caches\/$/);
  return match ? `${match[1]}tmp/` : null;
}

async function eraseIosCompressorOutputs(): Promise<void> {
  const tmp = iosTempDirectory(FileSystem.cacheDirectory);
  if (!tmp) return;
  // The legacy API is scoped to Caches and Documents; `tmp/` is reached
  // through the current one. Loaded here: needed only on this path.
  const { Directory, File } = await import("expo-file-system");
  const dir = new Directory(tmp);
  if (!dir.exists) return;
  for (const entry of dir.list()) {
    if (entry instanceof File && IOS_COMPRESSOR_OUTPUT.test(entry.name)) {
      await quietly(async () => entry.delete());
    }
  }
}

/** When this process started: a scratch file older than it belongs to a send no process runs. */
const PROCESS_STARTED_AT = Date.now();

/** A file's last write, in ms; 0 when it cannot be told (then it is old). */
async function modifiedMs(uri: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && "modificationTime" in info && typeof info.modificationTime === "number"
    ? info.modificationTime * 1000
    : 0;
}

/**
 * The plaintext scratch of sends an earlier process did not finish: a picker's copy, the
 * compressors' output, a thumbnail made to be sealed. A send deletes its own when it settles;
 * one killed mid-send (the phone locked and the app frozen, then stopped) left them, in the
 * clear, until the account's erase. Swept once at the start of a process, only what was written
 * before it started (a pick made now is this process's). The share inbox is not touched (a
 * share may be arriving with the launch), nor anything a queued send still needs: its sealed
 * upload and its owed copy are under `outgoing/`, so a written message still goes out.
 */
/**
 * The names in `dir`, or none when it does not exist: a folder never made (no pick, no thumbnail
 * yet) holds nothing to sweep, and is not a failure. A read of one that exists still throws.
 */
async function namesInIfThere(dir: string): Promise<string[]> {
  // MUTATION: read whatever is there — every start warns for folders never made.
  if (!(await FileSystem.getInfoAsync(dir)).exists) return [];
  return FileSystem.readDirectoryAsync(dir);
}

export async function sweepSendScratch(accountId: string): Promise<number> {
  let swept = 0;
  const sweepOld = async (uri: string) => {
    if ((await modifiedMs(uri)) >= PROCESS_STARTED_AT) return;
    await quietly(() => FileSystem.deleteAsync(uri, { idempotent: true }));
    swept += 1;
  };
  const shareInbox = libraryMediaDirs().find(d => d.endsWith("ShareIntent/"));
  for (const dir of libraryMediaDirs().filter(d => d !== shareInbox)) {
    await quietly(async () => {
      for (const name of await namesInIfThere(dir)) await sweepOld(`${dir}${name}`);
    });
  }
  // The Android video compressor's output at the cache root.
  await quietly(async () => {
    const root = FileSystem.cacheDirectory;
    if (!root) return;
    for (const name of await namesInIfThere(root)) {
      if (COMPRESSOR_OUTPUT.test(name)) await sweepOld(`${root}${name}`);
    }
  });
  // The iOS one, in `tmp/`.
  await quietly(async () => {
    const tmp = iosTempDirectory(FileSystem.cacheDirectory);
    if (!tmp) return;
    const { Directory, File } = await import("expo-file-system");
    const dir = new Directory(tmp);
    if (!dir.exists) return;
    for (const entry of dir.list()) {
      const modified = (entry as { modificationTime?: number | null }).modificationTime ?? 0;
      if (
        entry instanceof File &&
        IOS_COMPRESSOR_OUTPUT.test(entry.name) &&
        modified < PROCESS_STARTED_AT
      ) {
        await quietly(async () => entry.delete());
        swept += 1;
      }
    }
  });
  // A thumbnail made to be sealed (`adoptThumbnail`): plaintext beside the sealed own ones.
  await quietly(async () => {
    const dir = sentThumbnailsDirFor(accountId);
    for (const name of await namesInIfThere(dir)) {
      if (!name.startsWith("own-")) await sweepOld(`${dir}${name}`);
    }
  });
  return swept;
}

/**
 * The platform's caches of what was fetched over HTTP: Android's network cache
 * (OkHttp, `http-cache/`) and image cache (Fresco, `image_cache/`), and iOS's
 * URL cache (`Cache.db` and `fsCachedData` in `Library/Caches/<bundle id>/`),
 * which `expo-image`'s clear does
 * not reach. Not per account — cleared whole. A Forget left ~100 attachment
 * downloads there: ciphertext whose keys were gone, but a record of what this
 * device fetched and when. Requests no longer store
 * (`noStoreFetch`); this clears what the platform kept before, and what a
 * component's own image load still keeps.
 */
/** What NSURLCache keeps in `Library/Caches/<bundle id>/`: its database and bodies. */
const IOS_URL_CACHE_FILES = ["Cache.db", "Cache.db-shm", "Cache.db-wal", "fsCachedData"];

async function erasePlatformHttpCaches(): Promise<void> {
  const root = FileSystem.cacheDirectory;
  if (!root) return;
  if (iosTempDirectory(root)) {
    // Only what the URL cache itself keeps in its folder — never the folder:
    // other libraries may keep something of their own beside it.
    const { applicationId } = await import("expo-application");
    if (!applicationId) return;
    for (const name of IOS_URL_CACHE_FILES) {
      await quietly(() =>
        FileSystem.deleteAsync(`${root}${applicationId}/${name}`, { idempotent: true }),
      );
    }
    return;
  }
  for (const dir of ["http-cache/", "image_cache/"]) {
    await quietly(() => FileSystem.deleteAsync(`${root}${dir}`, { idempotent: true }));
  }
}

/**
 * Erase every file of an account: its directory, the pickers' and compressor's
 * copies (the iOS compressor's in `tmp/` too), extracted video frames, the image
 * caches and the platform's HTTP cache, and anything left at the cache root by
 * older builds. Never throws; every step runs.
 */
export async function eraseAccountFiles(accountId: string): Promise<void> {
  // The in-memory stores of paths into the directory about to go.
  await quietly(async () => releaseAccountMemory(accountId));
  await quietly(() => FileSystem.deleteAsync(mediaRootFor(accountId), { idempotent: true }));
  // The plaintext sources of own copies a send could not write (under `outgoing/`, named
  // first so the in-memory record goes too: `owedOwnCopies.ts`).
  await quietly(() => eraseOwedOwnCopies(accountId));
  // And the sealed uploads of recorded memos, with their keys (`presealedMemos.ts`).
  await quietly(() => erasePresealedUploads(accountId));
  // The sealed files of its queued uploads, in the documents
  // directory: they hold what the account was about to send.
  await quietly(() => FileSystem.deleteAsync(outgoingRootFor(accountId), { idempotent: true }));
  // What another app shared into this one and nobody took: the share
  // extension's copies in the App Group container (iOS), which belong to no
  // account directory. The Android copies are in `libraryMediaDirs` below.
  await quietly(() => sweepShareInbox([]));
  // The names its pushes were composed from: sealed, but a record
  // of who the account talks to, and its key goes with it.
  await quietly(() => eraseNotificationDirectory(accountId));
  // The declines its notification kept to send (Android, sealed): its call and deposit ids go
  // with it, and the record's key once none is left.
  await quietly(() => eraseCallDeclinesOf(accountId));
  // What its rings, taps and pushes left in the phone's sealed records (Android): its call,
  // conversation and account ids, and the push topic when it was the account signed in.
  await quietly(() => erasePhoneRecordsOf(accountId));
  // Inside the guard too: even naming the directories can fail (no cache
  // directory), and this must never stop the teardown that calls it.
  await quietly(async () => {
    for (const dir of libraryMediaDirs()) {
      await quietly(() => FileSystem.deleteAsync(dir, { idempotent: true }));
    }
  });
  // Loaded here, not at the top: a native module this file needs only at erase.
  await quietly(async () => {
    const { Image } = await import("expo-image");
    await Image.clearDiskCache();
    await Image.clearMemoryCache();
  });
  // The decrypted copies of media being shown: none of them is
  // worth keeping past the account that owned them. Files a mounted component
  // still holds are spared and released when it unmounts; the hand-off copies
  // go even while a previewer or a share still holds them.
  await quietly(() => sweepPlainMedia({ takeOwnedHandOffs: true }));
  await quietly(eraseLegacyRootFiles);
  await quietly(eraseIosCompressorOutputs);
  await quietly(erasePlatformHttpCaches);
}

/** What the device knows of its accounts, read for the launch sweeps. */
export interface AccountsOnDevice {
  /** The registered accounts, as the registry read answered them. */
  accounts: readonly DeviceAccount[];
  /** User ids whose database and files stay; null when that cannot be told. */
  userIds: Set<string> | null;
  /** Root ids whose keys stay. */
  rootIds: string[];
  /**
   * The Solana addresses whose device keys stay (deviceSessionKey); null when
   * an account on the device has none recorded, so that cannot be told.
   */
  solAddresses: Set<string> | null;
}

/**
 * Read which accounts are on this device: the registry, plus the last account
 * signed in (`@anchat:last_account`) and the account of the stored session
 * (`@anchat:auth_state`, when signed in) — which a registry write that failed
 * would otherwise leave unprotected, losing the account's database on the next
 * launch. THROWS when any cannot be read: "could not tell" is never "none".
 * A registry record without its user id makes the user ids untellable (null);
 * its root id still counts.
 */
export async function readAccountsOnDevice(): Promise<AccountsOnDevice> {
  return readAccountsWith(() => SeedStorage.readDeviceAccountsStrict());
}

/**
 * `readAccountsOnDevice` by the ids alone: no account's names are opened, so no
 * secure-element read (slow on some phones, and the login screen waits on the same
 * element). `solAddresses` is untold (null): the addresses are sealed names.
 */
export async function readAccountIdsOnDevice(): Promise<AccountsOnDevice> {
  const ids = await readAccountsWith(() => SeedStorage.readDeviceAccountIdsStrict());
  return { ...ids, solAddresses: null };
}

async function readAccountsWith(
  read: () => Promise<Awaited<ReturnType<typeof SeedStorage.readDeviceAccountsStrict>>>,
): Promise<AccountsOnDevice> {
  const accounts = await read();
  const rootIds = accounts.map(a => a.rootId).filter((r): r is string => !!r);
  let userIds: Set<string> | null = accounts.some(a => !a.userId)
    ? null
    : new Set(accounts.map(a => a.userId as string));
  let solAddresses: Set<string> | null = accounts.some(a => !a.solAddress)
    ? null
    : new Set(accounts.map(a => a.solAddress as string));
  const [raw, session] = await Promise.all([
    phoneStorage.getItem(LAST_ACCOUNT_KEY),
    phoneStorage.getItem(AUTH_STATE_KEY),
  ]);
  // The stored session: an account signed in here is on this phone, whatever the registry
  // holds of it (its entry not written yet, or lost). Read strictly: a session that does not
  // parse is "could not tell", and the sweeps stop.
  // MUTATION: the session not read — the account the launch restores is swept as unknown.
  if (session !== null) {
    const stored = JSON.parse(session) as { status?: unknown; userId?: unknown; rootId?: unknown };
    if (stored.status === "authenticated") {
      if (typeof stored.rootId === "string") rootIds.push(stored.rootId);
      if (typeof stored.userId === "string") userIds?.add(stored.userId);
      else userIds = null;
      if (typeof stored.rootId !== "string" || !accounts.some(a => a.rootId === stored.rootId)) {
        solAddresses = null;
      }
    }
  }
  if (raw !== null) {
    const last = JSON.parse(raw) as { userId?: unknown; rootId?: unknown };
    // Written with the account's names by an earlier build: kept to its ids.
    if ("username" in last || "displayName" in last) {
      await phoneStorage.setItem(
        LAST_ACCOUNT_KEY,
        JSON.stringify({ userId: last.userId, rootId: last.rootId }),
      );
    }
    if (typeof last.rootId === "string") rootIds.push(last.rootId);
    if (typeof last.userId === "string") userIds?.add(last.userId);
    else userIds = null;
    // The last account is in the registry whenever its write succeeded; one
    // that is not has no recorded address, so the addresses cannot be told.
    if (typeof last.rootId !== "string" || !accounts.some(a => a.rootId === last.rootId)) {
      solAddresses = null;
    }
  }
  return { accounts, userIds, rootIds, solAddresses };
}

const LAST_ACCOUNT_KEY = "@anchat:last_account";
/** The stored session (authStore's): its account is one on this phone. */
const AUTH_STATE_KEY = "@anchat:auth_state";

/**
 * At launch: delete the database and the files of every account no longer on
 * this device — what a Forget, Vanish or destruct could not finish (a refused
 * delete, an app killed half-way) — and the legacy root files.
 *
 * The directories are listed BEFORE the accounts are read, so a directory made
 * after the read began (an account being created right now) is never a
 * candidate. Deletes NOTHING by account when it cannot tell which accounts are
 * here: `readKnown` throwing, or answering null. The device's accounts are named
 * by user id — the directory name of both their database and their files.
 */
export async function sweepFilesOfUnknownAccounts(
  readKnown: () => Promise<Set<string> | null>,
): Promise<void> {
  // The decrypted copies of media being shown: none of them is
  // worth keeping past the account that owned them. Files a mounted component
  // still holds are spared and released when it unmounts.
  await quietly(sweepPlainMedia);
  await quietly(eraseLegacyRootFiles);
  await quietly(eraseIosCompressorOutputs);

  const docs = FileSystem.documentDirectory;
  const dirs: string[] = [];
  await quietly(async () => {
    dirs.push(mediaAccountsDir());
  });
  if (docs) dirs.push(`${docs}profiles/`);
  // The sealed files of an account's queued uploads: one directory
  // per account, so an account no longer on the device leaves none behind.
  let sealedDir: string | null = null;
  await quietly(async () => {
    if (docs) dirs.push((sealedDir = outgoingAccountsDir()));
  });
  const listed: { dir: string; names: string[]; sanitized: boolean }[] = [];
  for (const dir of dirs) {
    try {
      const info = await FileSystem.getInfoAsync(dir);
      if (!info.exists) continue;
      listed.push({
        dir,
        names: await FileSystem.readDirectoryAsync(dir),
        // The sealed files' directories are named `safeName(accountId)`; the
        // others by the raw id.
        sanitized: dir === sealedDir,
      });
    } catch {
      continue;
    }
  }

  let known: Set<string> | null;
  try {
    known = await readKnown();
  } catch {
    return;
  }
  if (!known) return;

  // The declines the notification kept for accounts no longer on this phone (Android): an erase
  // cut short. By the device's registry, never by who is signed in — which the launch may not
  // know yet. MUTATION: by the signed-in account — before the session is restored it is nobody,
  // and every pending decline goes.
  const onDevice = known;
  await quietly(() => eraseCallDeclinesOfUnknownAccounts(onDevice));
  // The same for the phone's sealed records of rings, taps and pushes (Android), by the same registry.
  await quietly(() => erasePhoneRecordsOfUnknownAccounts(onDevice));
  // And what the app keeps of the push registrations of accounts no longer here (the APK's topics).
  await quietly(() => pushChannel.forgetRegistrations(onDevice));

  const knownSanitized = new Set([...known].map(safeName));
  for (const { dir, names, sanitized } of listed) {
    const keep = sanitized ? knownSanitized : known;
    for (const name of names) {
      if (!keep.has(name)) {
        await quietly(() => FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true }));
      }
    }
  }
}

/**
 * At launch: erase every notification directory but the signed-in account's. A sign-out erases its
 * own, and an erase the platform refused is finished here; the signed-in account's is rewritten
 * from its database when it goes live, so keeping only that one is always safe.
 *
 * It waits until the session's restore has answered (`restored`): before it, nobody is signed in
 * yet, and the signed-in account's directory would be erased and written again a moment later
 * (its log tag key made anew). Then who is signed in is read in the same turn the erase is asked
 * for: the module puts directory writes and erases on one chain, so a directory written after
 * that read is written after the erase, never before it. Said in development builds when the
 * erase fails (the next launch tries again).
 */
export async function sweepNotificationDirectories(
  restored: () => Promise<void>,
  signedInUserId: () => string | null,
): Promise<void> {
  // MUTATION: no wait — before the restore nobody is signed in, and the account's directory goes.
  await restored();
  await quietly(() => eraseNotificationDirectoriesExcept(signedInUserId()));
}

/** The part of the auth store the launch sweep reads: who is signed in, and its changes. */
interface SessionStatus {
  getState(): { status: string };
  subscribe(listener: (state: { status: string }) => void): () => unknown;
}

/** Who is signed in is known: not `loading`, nor `store_unopenable` (nobody can be told then). */
const known = (status: string) => status !== "loading" && status !== "store_unopenable";

/** Resolves once the session's restore has answered who is signed in. */
export function sessionRestored(store: SessionStatus): Promise<void> {
  if (known(store.getState().status)) return Promise.resolve();
  return new Promise(resolve => {
    const unsubscribe = store.subscribe(state => {
      // MUTATION: an unopenable store taken as an answer — nobody is signed in, the sweep erases.
      if (!known(state.status)) return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * At launch: delete the picker's avatar copies of every account whose
 * root id is no longer on this device — what a Forget, Vanish or destruct could
 * not finish, or a copy written for an account that left while it was being
 * made. They are named by root id (`pickerAvatarDirFor`), which is not what
 * `sweepFilesOfUnknownAccounts` reads, so this reads root ids.
 *
 * Lists BEFORE reading the accounts, for the reason given there; deletes
 * NOTHING when the accounts cannot be read.
 */
export async function sweepPickerAvatarsOfUnknownAccounts(
  readKnown: () => Promise<readonly string[]>,
): Promise<void> {
  let dir: string;
  let names: string[];
  try {
    dir = pickerAvatarsDir();
    if (!(await FileSystem.getInfoAsync(dir)).exists) return;
    names = await FileSystem.readDirectoryAsync(dir);
  } catch {
    return;
  }
  let known: Set<string>;
  try {
    known = new Set((await readKnown()).map(safeName));
  } catch {
    return;
  }
  for (const name of names) {
    if (!known.has(name)) {
      await quietly(() => FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true }));
    }
  }
}
