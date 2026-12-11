/**
 * usePlainMedia — the decrypted file for a mounted component to show
 * (plainMedia.ts).
 *
 * Media is ciphertext at rest. A component that holds a media path (the one the
 * cache index, a message row or a writer returned) asks here for the file a
 * player or an image can read: it is decrypted when the component mounts and
 * DELETED when it unmounts or the path changes, so a plaintext file exists for
 * exactly as long as it is on screen.
 *
 * Four states, because "still opening" and "cannot be opened" must not look
 * alike (the rule: "Two different facts must never share one
 * representation"): `none` (no path), `loading`, `ready`, and `failed`, which is
 * logged by code (`media.plain_open_failed`) and never carries a path or an id.
 * A URI that is not a media path (a picked photo, a remote URL, a data URI)
 * passes through as `ready` at once.
 *
 * READING THE COPY WHILE THE PHONE IS LOCKED. A copy in
 * `plain/` has iOS's strictest protection class: while the iPhone is locked it
 * cannot be READ either, and a call ringing on a locked phone mounts avatars over
 * copies that already exist. expo-image then fails with EPERM ("Operation not
 * permitted"). That is the phone being locked, not a bad file, and the two are
 * different facts: `usePlainReadRetry` asks which one a reader's failure is, holds
 * a locked one until the unlock and has the reader read again then, and hands the
 * caller's error path only a failure that is not the lock — so nothing counts it,
 * retries it or clears a cache for it. Android has no such state (always readable).
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isProtectedDataAvailableNow, whenProtectedDataAvailable } from "anchat-quick-look";

import { logger } from "@/infrastructure/logger";
import {
  isSealedMediaPath,
  mediaAreaOf,
  plainCopyStillLive,
  mediaKeyHeldEpoch,
  onMediaKeyHeld,
  onPlainMediaReturn,
  openPlainMedia,
  plainMediaReturnEpoch,
  PlainMediaError,
  type UnsealReason,
} from "@/shared/plainMedia";

export type PlainMediaState =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "ready"; uri: string }
  // The device is locked: the account's media key is not held. Not a
  // failure (no `onError`, nothing "failed" drawn): opened again when the key is held.
  | { kind: "locked" }
  // `reason`: the core's name for a refused file, null otherwise.
  | { kind: "failed"; code: string; reason: UnsealReason | null };

interface Settled {
  /** The path this state answers for: a state for another path is not an answer. */
  for: string;
  /** The return it was opened after: a copy the background sweep took is no answer. */
  epoch: number;
  /** The holder's own reopening it was opened for (`reopen`): an earlier copy is no answer. */
  reopen: number;
  state: PlainMediaState;
}

/**
 * `reopen`: a holder that found its copy gone (`plainCopyStillLive` false: the vault's close took
 * it) moves it to have the copy opened again from the sealed file, now.
 */
export function usePlainMediaState(uri: string | null | undefined, reopen = 0): PlainMediaState {
  const [settled, setSettled] = useState<Settled | null>(null);
  const sealed = !!uri && isSealedMediaPath(uri);
  // Moves when the app comes back after the background sweep took the files shown: the copy is opened again, under a new name.
  const returnEpoch = useSyncExternalStore(onPlainMediaReturn, plainMediaReturnEpoch);
  // Moves at each unlock (the media key held again): a copy the lock refused is opened
  // again then, and only that one (a shown copy is not reopened for it).
  const keyEpoch = useSyncExternalStore(onMediaKeyHeld, mediaKeyHeldEpoch);
  const lockedAt =
    settled !== null && settled.for === uri && settled.state.kind === "locked" ? keyEpoch : -1;

  useEffect(() => {
    if (!uri || !sealed) return;
    let cancelled = false;
    let release: (() => Promise<void>) | null = null;
    openPlainMedia(uri).then(
      media => {
        if (cancelled) {
          void media
            .release()
            .catch(err => logger.warn("media.plain_delete_failed", { error: String(err) }));
          return;
        }
        release = media.release;
        setSettled({
          for: uri,
          epoch: returnEpoch,
          reopen,
          state: { kind: "ready", uri: media.uri },
        });
      },
      err => {
        if (cancelled) return;
        if (err instanceof PlainMediaError && err.code === "media.locked") {
          logger.debug("media.plain_open_locked", { area: mediaAreaOf(uri) });
          setSettled({ for: uri, epoch: returnEpoch, reopen, state: { kind: "locked" } });
          return;
        }
        const code = err instanceof PlainMediaError ? err.code : "media.plain_open_failed";
        const reason = err instanceof PlainMediaError ? err.reason : null;
        // A file that is not there is an expected outcome with its own name, said once by the
        // open every holder shares (`media.plain_file_missing`, plainMedia.ts): the state still
        // says `failed`, so the holder's error path fetches it again.
        if (code !== "media.file_missing") {
          // The kind of file (never its path or id): an avatar from an attachment.
          logger.error("media.plain_open_failed", err, {
            code,
            reason,
            area: mediaAreaOf(uri),
            errorName: err instanceof Error ? err.name : null,
          });
        }
        setSettled({
          for: uri,
          epoch: returnEpoch,
          reopen,
          state: { kind: "failed", code, reason },
        });
      },
    );
    return () => {
      cancelled = true;
      if (release) {
        void release().catch(err =>
          logger.warn("media.plain_delete_failed", { error: String(err) }),
        );
      }
    };
  }, [uri, sealed, returnEpoch, lockedAt, reopen]);

  if (!uri) return { kind: "none" };
  if (!sealed) return { kind: "ready", uri };
  if (
    settled !== null &&
    settled.for === uri &&
    settled.epoch === returnEpoch &&
    settled.reopen === reopen
  ) {
    return settled.state;
  }
  // Back from the background, a copy the sweep KEPT (a memo playing, a call's
  // picture-in-picture) is still the file: shown as it was while it is opened again,
  // not as "loading" — a player handed no file for that moment was made anew and the
  // memo stopped.
  if (
    settled !== null &&
    settled.for === uri &&
    settled.state.kind === "ready" &&
    plainCopyStillLive(uri, settled.state.uri)
  ) {
    return settled.state;
  }
  return { kind: "loading" };
}

/** The file to show, or null while there is none (no path, still opening, or failed). */
export function usePlainMedia(uri: string | null | undefined): string | null {
  const state = usePlainMediaState(uri);
  return state.kind === "ready" ? state.uri : null;
}

/**
 * Why a read of a decrypted copy failed: `locked` — the phone is locked and the
 * copy's protection class refuses every read until it is unlocked (iOS) — or
 * `unreadable`, anything else (the file itself, its decode).
 */
export type PlainReadFailure = "locked" | "unreadable";

/** Which failure a read that failed just now is, from the phone's state now. */
export async function plainReadFailureNow(): Promise<PlainReadFailure> {
  return (await isProtectedDataAvailableNow()) ? "unreadable" : "locked";
}

export interface PlainReadRetry {
  /** Moves at each unlock that ends a wait: key the reader on it, so it reads again. */
  readEpoch: number;
  /** A read failed because the phone is locked, and the unlock has not come yet. */
  awaitingUnlock: boolean;
  /**
   * Hand a failed read of a decrypted copy here. `unreadable` runs only for a
   * failure that is not the lock; a locked one waits for the unlock and moves
   * `readEpoch`. Failures while a judgement or a wait is under way are the same
   * failure and are not judged again.
   */
  readFailed: (unreadable: () => void) => void;
}

export function usePlainReadRetry(): PlainReadRetry {
  const [readEpoch, setReadEpoch] = useState(0);
  const [awaitingUnlock, setAwaitingUnlock] = useState(false);
  const mounted = useRef(true);
  const judging = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const readFailed = useCallback((unreadable: () => void) => {
    if (judging.current) return;
    judging.current = true;
    const done = () => {
      judging.current = false;
    };
    plainReadFailureNow().then(
      failure => {
        if (!mounted.current) return done();
        if (failure === "unreadable") {
          done();
          unreadable();
          return;
        }
        logger.info("media.plain_read_locked", {});
        setAwaitingUnlock(true);
        whenProtectedDataAvailable().then(
          () => {
            done();
            if (!mounted.current) return;
            logger.info("media.plain_read_unlocked", {});
            setAwaitingUnlock(false);
            setReadEpoch(n => n + 1);
          },
          err => {
            done();
            logger.error("media.plain_unlock_wait_failed", err, {});
            if (!mounted.current) return;
            setAwaitingUnlock(false);
            unreadable();
          },
        );
      },
      err => {
        // The build cannot say whether the phone is locked (no anchat-quick-look on
        // iOS): named, and the failure goes where any other does.
        done();
        logger.error("media.plain_lock_state_unknown", err, {});
        if (mounted.current) unreadable();
      },
    );
  }, []);

  return { readEpoch, awaitingUnlock, readFailed };
}

/** A mounted image's decrypted copy (`useShownPlainCopy`). */
export interface ShownPlainCopy {
  state: PlainMediaState;
  readRetry: PlainReadRetry;
  /**
   * The reader failed to read the copy it was handed. `unreadable` runs only for a failure that
   * is neither the lock (`usePlainReadRetry`) nor the copy being gone.
   */
  readFailed: (unreadable: () => void) => void;
}

/**
 * The decrypted copy an image shows (`SealedImage`), and what its read failing means.
 *
 * A COPY THE VAULT'S CLOSE TOOK IS NOT A BAD FILE. The close of the history vault deletes the
 * decrypted copies (Android, `plainMediaVaultsClosed`) while the views still hold their paths; an
 * image that reads its path then fails ENOENT. That is "my decrypted copy is gone", not "the
 * sealed file is bad": the copy is opened again from the sealed file, at once, and the caller's
 * error path (an avatar's retry, which clears its sealed cache and downloads it again) never
 * hears it. Told apart by the gate (`plainCopyStillLive`), never by the error's text. A copy that
 * is still the live one and does not read goes on to the lock's judgement, as before.
 */
export function useShownPlainCopy(uri: string | null | undefined): ShownPlainCopy {
  const [reopen, setReopen] = useState(0);
  const state = usePlainMediaState(uri, reopen);
  const readRetry = usePlainReadRetry();
  const judge = readRetry.readFailed;
  const shown = state.kind === "ready" ? state.uri : null;
  const readFailed = useCallback(
    (unreadable: () => void) => {
      // MUTATION: judged as any failure — an avatar whose copy the close took clears its sealed
      // cache and downloads itself again.
      if (uri && shown !== null && isSealedMediaPath(uri) && !plainCopyStillLive(uri, shown)) {
        logger.info("media.plain_copy_reopened", { area: mediaAreaOf(uri) });
        setReopen(n => n + 1);
        return;
      }
      judge(unreadable);
    },
    [uri, shown, judge],
  );
  return { state, readRetry, readFailed };
}
