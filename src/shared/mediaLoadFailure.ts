/**
 * Why a picture or a video in a message did not load, and what may try it again
 * Pure, so the rule is pinned by a spec rather than by a device.
 *
 * Every failure used to be one string and one bare icon, and every string was
 * cleared on each JWT refresh and each reconnect — so a file the core refuses for
 * good (sent by a build before the one file format, `LegacyEnvelope`) was
 * downloaded again every fifteen minutes, forever, and looked exactly like a key
 * still on its way or a connection that dropped. Each fact its kind:
 *
 *   older_version  the core refused the file as the retired envelope, or as format
 *                  version 1 (`FileVersionRetired`), or the row names no
 *                  stored file (`NotAStoredFileError`: a content id, uploaded before
 *                  stored files): it was sent from an older version of AnChat. Named on screen; NOTHING
 *                  tries it again (old formats are refused by name).
 *   damaged        the core refused it for any other reason (truncated, edited,
 *                  the wrong key's): no wait changes it; not re-armed.
 *   no_session     nothing could be presented to the gateway (signed out, no live
 *                  JWT yet): re-armed by a JWT mint and by a reconnect.
 *   no_connection  the download failed on its way (offline, a gateway error, a
 *                  timeout): re-armed by a reconnect.
 *   not_yet_available  the storage answered with a wait: the
 *                  file was pinned moments ago and is not yet visible on the
 *                  node asked, or the cluster could not be reached to locate it
 *                  (`isStorageNotYetAvailable`). The download already waited and
 *                  asked again; the file is NOT released. Re-armed by a reconnect
 *                  and by a tap (`retriesOnTap`), and by the next open.
 *   missing_key    this device does not hold the key the file was sealed under
 *                  yet: re-armed by a reconnect, whose sync is what brings it.
 *                  Not by a JWT mint, which brings no key.
 *   caps_wanted    FETCH_CAPS_WANTED: this device holds no cap to
 *                  download the file, or the gateway refused the ones it holds;
 *                  caps were asked for. Re-armed when they arrive on the
 *                  row (`attachmentCapsArrived`) and by a reconnect; a JWT mint
 *                  brings no cap (a download carries no credential at all).
 *   released       the storage network no longer holds the file: the row says so,
 *                  or the download answered the final 404 of a file released
 *                  (`isStorageReleased`). Its release, not a failure: nothing
 *                  tries it again, and nothing is logged as an error.
 *   locked         the device is locked: the account's media key, or the history
 *                  value that holds the file's key, opens only while it is unlocked. Nothing is wrong with the file: drawn as waiting,
 *                  never "failed", and re-armed by the unlock (`history_unlocked`) alone.
 *   failed         a failure none of the above (a render error after retries):
 *                  not re-armed.
 */

import { isSessionMissing } from "@/auth/sessionMissing";
import { SealedFileError } from "@/data/crypto/core/files";
import { FetchCapsWantedError } from "@/data/crypto/v2/fetchCaps";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { PlainMediaError } from "@/shared/plainMedia";
import { NotAStoredFileError } from "@/shared/storedFile";
import { isStorageNotYetAvailable, isStorageReleased } from "@/shared/storageAvailability";

export type MediaLoadFailureKind =
  | "older_version"
  | "damaged"
  | "no_session"
  | "no_connection"
  | "not_yet_available"
  | "missing_key"
  | "caps_wanted"
  | "released"
  | "locked"
  | "failed";

export interface MediaLoadFailure {
  kind: MediaLoadFailureKind;
  /** For the log only (never a key, a path or content): what was thrown. */
  detail: string;
}

/** The key that opens a file is not on this device (yet). */
export class MediaKeyMissingError extends Error {
  constructor(keyVersion: unknown) {
    super(`missing key v${keyVersion ?? "?"} for the attachment`);
    this.name = "MediaKeyMissingError";
  }
}

/** A load that did not finish in the time a picture is waited for. */
export class MediaLoadTimeoutError extends Error {
  constructor(ms: number) {
    super(`loading did not finish in ${ms} ms`);
    this.name = "MediaLoadTimeoutError";
  }
}

/** The core's names for bytes an older build wrote: the AES-GCM envelope, format version 1. */
const OLDER_FORMATS: ReadonlySet<string> = new Set(["LegacyEnvelope", "FileVersionRetired"]);

/** Whether the bytes, or the file the row names, are of a retired kind an older build wrote. */
export function isFromOlderVersion(err: unknown): boolean {
  return (
    err instanceof NotAStoredFileError ||
    (err instanceof PlainMediaError && OLDER_FORMATS.has(err.reason ?? "")) ||
    (err instanceof SealedFileError && OLDER_FORMATS.has(err.kind))
  );
}

/** The device is locked: the media key or the file's key opens after the unlock. */
export function isMediaLocked(err: unknown): boolean {
  return (
    err instanceof HistoryLockedError ||
    (err instanceof PlainMediaError && err.code === "media.locked")
  );
}

/** The kind of a failure from what the load threw. */
export function classifyMediaLoadFailure(err: unknown): MediaLoadFailure {
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (isMediaLocked(err)) return { kind: "locked", detail };
  if (isFromOlderVersion(err)) return { kind: "older_version", detail };
  if (
    (err instanceof PlainMediaError && err.code === "media.unseal_failed") ||
    err instanceof SealedFileError
  ) {
    return { kind: "damaged", detail };
  }
  if (isSessionMissing(err)) return { kind: "no_session", detail };
  if (err instanceof MediaKeyMissingError) return { kind: "missing_key", detail };
  if (err instanceof FetchCapsWantedError) return { kind: "caps_wanted", detail };
  if (isStorageNotYetAvailable(err)) return { kind: "not_yet_available", detail };
  // After the wait: a 404 that is not a file still on its way is its release.
  if (isStorageReleased(err)) return { kind: "released", detail };
  // A timeout, a network error, a gateway status: the download failed on its way.
  return { kind: "no_connection", detail };
}

/** What a gate refusal of an already-cached file (`SealedImage`'s onError) means. */
export function classifySealedRenderFailure(event: {
  error: string;
  reason?: string | null;
}): MediaLoadFailure | null {
  if (event.error === "media.unseal_failed" && OLDER_FORMATS.has(event.reason ?? "")) {
    return { kind: "older_version", detail: `cached file: ${event.reason}` };
  }
  // Anything else (a damaged cached copy, a decode error, the key not held while
  // a stack switches) is answered by dropping the copy and downloading it again.
  return null;
}

/** The event that may clear a latched failure so the load runs again. */
export type MediaRearmTrigger =
  | "jwt_refreshed"
  | "reconnected"
  | "caps_arrived"
  /** The account's history vault opened (`history_unlocked`). */
  | "history_unlocked";

/** Whether `trigger` re-arms a failure of `kind`. */
export function rearms(kind: MediaLoadFailureKind, trigger: MediaRearmTrigger): boolean {
  switch (kind) {
    case "no_session":
      return trigger === "jwt_refreshed" || trigger === "reconnected";
    case "no_connection":
    case "not_yet_available":
    case "missing_key":
      return trigger === "reconnected";
    case "caps_wanted":
      return trigger === "reconnected" || trigger === "caps_arrived";
    case "locked":
      return trigger === "history_unlocked";
    case "older_version":
    case "damaged":
    case "released":
    case "failed":
      return false;
  }
}

/**
 * Whether a tap may try a failure of `kind` again: whatever an event could change
 * (a reconnect, a JWT mint), a person can ask for too. A file the core refused,
 * or an older build's, would fail the same way, so its tap does nothing. One rule
 * for the collage's tiles, the picture's bubble and the voice memo.
 */
export function retriesOnTap(kind: MediaLoadFailureKind): boolean {
  return rearms(kind, "reconnected") || rearms(kind, "jwt_refreshed");
}
