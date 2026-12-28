/**
 * The one path a user's avatar file is downloaded by.
 *
 * The profile image (`UserAvatar`) and the full-screen viewer (`AvatarViewer`)
 * each downloaded the same CID their own way: the viewer called
 * `downloadUserAvatar` directly, under its own cache key, with no in-flight
 * sharing and no admission cap. On a new device the profile image's download
 * failed and stayed failed, and the viewer's own, separate download succeeded:
 * "empty until I tap it". Both now come through `loadUserAvatarFile`, so a
 * download one of them is making is the one the other joins, the file lands
 * under the key both read, and the cap holds for both.
 *
 * Also home to the two process-wide structures every avatar kind shares: the
 * session map of resolved files and the single-flight map of downloads.
 */

import { useSyncExternalStore } from "react";
import { cacheAvatarFromDataUri } from "@/shared/avatarCache";
import persistentCache from "@/shared/persistentCache";
import { AccountScopedMap } from "@/shared/accountScopedMap";
import { openAccountFileOrMiss } from "@/shared/foreignAccountPath";
import { activeMediaAccount } from "@/shared/mediaPaths";
import { downloadUserAvatar } from "@/services/AttachmentService";
import { Buffer } from "buffer";
import { tryGetLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { isStorageReleased } from "@/shared/storageAvailability";
import { outcomeOfFailure, type AvatarFetchOutcome } from "./avatarFetchOutcome";

/**
 * Module-scope in-memory cache: cacheKey → resolved local file URI.
 *
 * The persistent (disk) cache in `avatarCache` already prevents re-downloads
 * across sessions, but its `getCachedAvatarUri` is async (FileSystem.getInfoAsync
 * needs an I/O round-trip). When a chat screen unmounts and re-mounts (user
 * leaves the chat and comes back), every UserAvatar instance:
 *   1. Initializes with localImage=null
 *   2. Renders the initials placeholder for one frame
 *   3. async getCachedAvatarUri resolves → setLocalImage → image renders
 *
 * That one-frame placeholder is the "avatars reload every time" UX bug. Stage a sync map keyed by the SAME cacheKey scheme used
 * inside the effect; the initial-state lazy initializer reads it
 * synchronously so re-mounts skip step 2 entirely. The map is populated on
 * every successful cache hit / fresh download in the effect below.
 *
 * Lifetime: the open account's. The key is built from ids two
 * accounts on one phone can both hold, and the value is a file sealed under ONE
 * account's key, so the map is keyed by the open media account: an entry of
 * another account cannot match, and the released account's entries are dropped.
 * On restart the persistent disk cache still kicks in, so the placeholder
 * flashes once per avatar on first session view, then never again.
 */
export const sessionAvatarUriCache = new AccountScopedMap<string>();

// The map holds PATHS, the index decides whether a file exists. A file the index deletes (a
// conversation's or a contact's avatar erased, an eviction, a forgotten entry) must leave the map
// in the same breath: the render path trusts a held path without a disk read, so a stale one was
// opened as a sealed file that is not there (`media.plain_open_failed`, SealedFileIoError "No such
// file") and only the three-attempt retry brought the picture back.
persistentCache.onRemoved(({ uri }) => {
  sessionAvatarUriCache.deleteValue(uri);
});

/**
 * The open account's resolved file for `cacheKey`, or null. Goes through the
 * open-account guard as well: the map cannot hold another account's entry, but
 * a writer that stored a path outside the account's files is found by the log.
 */
export function sessionAvatarUri(cacheKey: string): string | null {
  const uri = sessionAvatarUriCache.get(cacheKey);
  return uri === undefined ? null : openAccountFileOrMiss("sessionAvatarUriCache", uri);
}

/**
 * The file the session map holds for `cacheKey` (null: no key, or none held), as a value a
 * view RE-READS when the map changes.
 *
 * A Pixel added by QR drew the contacts' rows while their profile keys were still arriving.
 * Each row's avatar runs its own load, and a load ends in this view's own state (a spinner, an
 * error, a wait for the session) — while the file for the same avatar is landed by ANOTHER load:
 * the same contact's avatar drawn elsewhere, a load of this view cancelled by the next props
 * after its download had stored the file, the full-screen viewer. The view read the map
 * through a `useMemo` keyed to its props, so a file that landed after its last props change was
 * never drawn: the avatar kept its placeholder until something remounted it (a scroll that
 * recycled the row, leaving the screen and coming back). Subscribed, every view of that avatar
 * is told when its entry moves, and only those views re-render (the snapshot is the entry).
 */
export function useHeldAvatarFile(cacheKey: string | null): string | null {
  return useSyncExternalStore(sessionAvatarUriCache.subscribe, () =>
    cacheKey === null ? null : sessionAvatarUri(cacheKey),
  );
}

/**
 * The key an avatar's file is held under, from what the view is given. Shared by the view's
 * render (what it draws) and its load (what it stores), so the two cannot name different files.
 */
export function resolveAvatarCacheKey(
  avatarUrl: string,
  userId: string | undefined,
  conversationId: string | undefined,
  encryptionKey: string | undefined,
  isUserAvatar: boolean,
): string {
  if (isUserAvatar && encryptionKey) return userAvatarCacheKey(userId, avatarUrl);
  if (encryptionKey && conversationId && userId) return `avatar_${conversationId}_${avatarUrl}`;
  return avatarUrl;
}

/**
 * In-flight request dedup map: cacheKey → in-flight resolver promise.
 *
 * Without this, when a chat opens N MessageBubble instances mount in the same
 * frame and each fires its own download + decrypt for the SAME sender avatar.
 * Device logs once showed 7 simultaneous downloads of one CID, 7 decrypts,
 * 7 disk writes — a thundering-herd waste of bandwidth, CPU and battery, AND
 * a write race on the persistent cache file.
 *
 * Pattern: the first UserAvatar to start a fetch for a given cacheKey writes
 * its in-flight promise here. Any sibling that arrives while the fetch is
 * pending awaits the SAME promise instead of starting its own. The entry is
 * removed after the promise settles (success OR failure) — fresh downloads
 * are still possible on retry.
 *
 * Settles with how the fetch ended (see avatarFetchOutcome.ts); siblings get
 * the same outcome and fall through to their own error path.
 */
export const inFlightAvatarFetches = new AccountScopedMap<Promise<AvatarFetchOutcome>>();

/**
 * Registers `promise` as `account`'s download for `cacheKey` and returns the
 * release that removes it. Both are for the account that STARTED the download,
 * not whichever is open when it settles: a settle after an account switch must
 * not drop the next account's entry of the same key, and a download started for
 * an account that is no longer open registers nothing.
 */
export function registerInFlightAvatarFetch(
  account: string | null,
  cacheKey: string,
  promise: Promise<AvatarFetchOutcome>,
): () => void {
  inFlightAvatarFetches.setIn(account, cacheKey, promise);
  return () => {
    inFlightAvatarFetches.deleteIn(account, cacheKey);
  };
}

/**
 * Avatar files the storage answered are gone (its final 404), by their url, for the open
 * account; dropped with the account's other stores when it is released. The answer does not
 * change: a view mounted again, or the connection coming back, draws the initials without asking.
 */
const goneAvatarFiles = new AccountScopedMap<true>();

/**
 * Cap on avatar downloads running at once.
 *
 * `inFlightAvatarFetches` above collapses duplicate requests for the SAME
 * avatar, but nothing bounded DISTINCT ones. Device logs once showed
 * eleven different avatars downloading simultaneously on one screen, three of
 * them coming back `HTTP_504` from the storage gateway. Blobs that large,
 * requested that many at once, are how a gateway timeout gets manufactured.
 *
 * Four keeps the pipe busy without stampeding it; the rest queue and start as
 * slots free. This is admission control on OUR side, not a retry — a request
 * that fails still fails, it just no longer competes with ten siblings.
 */
const AVATAR_FETCH_CONCURRENCY = 4;

let activeAvatarFetches = 0;
const avatarSlotWaiters: Array<() => void> = [];

export async function withAvatarFetchSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeAvatarFetches >= AVATAR_FETCH_CONCURRENCY) {
    // The releaser hands the slot over without decrementing, so the count is
    // already ours when this resolves. Decrementing on release and letting the
    // waiter re-increment would let a newly-arriving caller slip into the gap
    // and overshoot the cap.
    await new Promise<void>(resolve => avatarSlotWaiters.push(resolve));
  } else {
    activeAvatarFetches++;
  }
  try {
    return await run();
  } finally {
    const next = avatarSlotWaiters.shift();
    if (next) next();
    else activeAvatarFetches--;
  }
}

/**
 * The rpc connection's state right now, for classifying a failure as it
 * happens. `null` when there is no account infra to ask: absent, not
 * "connected" and not "disconnected".
 */
export function connectionStateNow(): string | null {
  return tryGetLocalFirstInfra()?.rpc.getConnectionState() ?? null;
}

/** The cache key of a user's own (raw-key) avatar: what both readers look the file up under. */
export function userAvatarCacheKey(userId: string | undefined, avatarUrl: string): string {
  return `user_avatar_${userId}_${avatarUrl}`;
}

/**
 * Downloads, decrypts and stores a user's avatar, or joins the download of the
 * OPEN account's already running (never another account's: the single-flight is
 * keyed by account). A download ends as an outcome, never a throw
 * (`failed` and `needs_session` are two facts, see avatarFetchOutcome.ts); with
 * no account open it is `no_account`.
 * Callers check the disk cache first; this is the miss.
 */
export function loadUserAvatarFile(
  avatarUrl: string,
  encryptionKey: string,
  userId: string | undefined,
): Promise<AvatarFetchOutcome> {
  // The account this download is for, before anything is queued or started:
  // with none open there is no session to download with and no directory to
  // store into: its own outcome, never a throw.
  const account = activeMediaAccount();
  if (account === null) return Promise.resolve({ kind: "no_account" });
  // MUTATION: not kept — every mount of a reclaimed avatar asks the storage again.
  if (goneAvatarFiles.has(avatarUrl)) return Promise.resolve({ kind: "failed", cause: "other" });
  const cacheKey = userAvatarCacheKey(userId, avatarUrl);
  const existing = inFlightAvatarFetches.get(cacheKey);
  if (existing) return existing;

  const fetchPromise: Promise<AvatarFetchOutcome> = withAvatarFetchSlot(
    async (): Promise<AvatarFetchOutcome> => {
      try {
        const { decryptedData } = await downloadUserAvatar(avatarUrl, encryptionKey);
        const base64String = Buffer.from(decryptedData).toString("base64");
        const dataUri = `data:image/jpeg;base64,${base64String}`;
        const uri = await cacheAvatarFromDataUri(cacheKey, dataUri);
        // A settle after an account switch stores nothing in the next account's map.
        sessionAvatarUriCache.setIn(account, cacheKey, uri);
        return { kind: "ready", uri };
      } catch (error) {
        if (isStorageReleased(error)) goneAvatarFiles.setIn(account, avatarUrl, true);
        return outcomeOfFailure(error, connectionStateNow());
      }
    },
  );
  // Dropped the moment it settles, success or failure: the next caller issues
  // a fresh download. This is a single-flight, not a cache.
  const release = registerInFlightAvatarFetch(account, cacheKey, fetchPromise);
  return fetchPromise.finally(release);
}
