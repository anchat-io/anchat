/**
 * One attachment of a profile's Media or Files tab: what this
 * phone holds of its file, and the tap that opens it — exactly what the chat does,
 * through the chat's own step (`fetchAttachmentFile`): the held copy, else the
 * download, with the chat's alerts.
 *
 * What the tile or row knows of its file, each its own fact (the rule: "Two
 * different facts must never share one representation"):
 *  - `looking`: the lookup is on its way;
 *  - `held`: this phone holds the file (`uri`, its media path);
 *  - `absent`: no copy here; a tap downloads it, as the chat does;
 *  - `released`: the network released the file and no copy is here: drawn
 *    as the chat draws it; a tap says so (the fetch refuses it before any download);
 *  - `lookup_failed`: the lookup itself threw (logged); a tap tries again.
 *
 * The state drives the look only: every tap goes through `fetchAttachmentFile`,
 * whose first step is the lookup, so a copy pruned since is never handed on.
 * A tap while a fetch runs does nothing; one that lands after unmount opens nothing. A locked history is
 * logged and does nothing, as the document bubble does. The video's thumbnail is
 * the chat's, when this phone holds it (`heldVideoThumbnail`); none is read from
 * the network here.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ConversationAttachment } from "@/data/repositories/AttachmentRepository";
import { logger } from "@/infrastructure/logger";
import type { AttachmentMetadata } from "@/services/AttachmentService";
import { heldVideoThumbnail } from "@/services/videoThumbnail";
import { showAlert } from "@/shared/alert";
import { attachmentRowToDescriptor } from "@/shared/attachmentDescriptor";
import { useStorageReadyGate } from "@/shared/hooks/useStorageReadyGate";
import { formatUserError, mediaFromOlderVersion } from "@/shared/errorMessages";
import { classifyMediaLoadFailure, type MediaLoadFailureKind } from "@/shared/mediaLoadFailure";
import {
  fetchAttachmentFile,
  heldAttachmentFile,
  STORAGE_NOT_READY_ALERT,
  StorageNotReadyError,
} from "@/ui/AttachmentFile/fetchAttachmentFile";
import { showDocumentOpenFailed } from "@/ui/AttachmentFile/openDocument";
import { useDelayedFlag } from "@/ui/motion";

export type ProfileAttachmentFile =
  | { kind: "looking" }
  | { kind: "held"; uri: string }
  | { kind: "absent" }
  | { kind: "released" }
  | { kind: "lookup_failed" };

/** What a tile whose lookup failed tells assistive technology: a tap tries again. */
export const LOOKUP_FAILED_LABEL = "Couldn't check this file, tap to retry";

/** What a released file with no copy here says, as the chat's placeholder says it. */
export const RELEASED_LINE = "No longer stored on the network";

const RELEASED_TITLE: Record<string, string> = {
  IMAGE: "Photo unavailable",
  VIDEO: "Video unavailable",
  FILE: "File unavailable",
};

export function releasedTitle(type: string): string {
  return RELEASED_TITLE[type] ?? RELEASED_TITLE.FILE;
}

/**
 * A failed open, said as the chat says it: a file by the document bubble's alert; a
 * photo or a video by name, and one sent from an older build by the media bubble's
 * own words.
 */
function sayOpenFailed(type: string, kind: MediaLoadFailureKind): void {
  if (type === "FILE") {
    showDocumentOpenFailed();
    return;
  }
  showAlert(
    "Error",
    kind === "older_version"
      ? formatUserError(mediaFromOlderVersion)
      : type === "VIDEO"
        ? "Could not open video. Please try again."
        : "Could not open photo. Please try again.",
  );
}

export interface ProfileAttachment {
  file: ProfileAttachmentFile;
  /** A fetch runs, held long enough to be worth a spinner (`useDelayedFlag`). */
  busyShown: boolean;
  /** A fetch runs: a press is refused. */
  busy: boolean;
  /** The video's thumbnail this phone holds, or null. */
  thumbnail: string | null;
  /**
   * The tap: the file (held or downloaded now) handed to `use`. Every failure is
   * said here, the chat's way; nothing while a fetch runs.
   */
  open: (use: (uri: string) => void | Promise<void>) => void;
}

export function useProfileAttachment(
  row: ConversationAttachment,
  conversationId: string,
  userId: string,
): ProfileAttachment {
  // The descriptor the chat's bubbles read, from the same row mapper.
  const attachment = useMemo(
    () => attachmentRowToDescriptor(row) as unknown as AttachmentMetadata,
    [row],
  );
  const [file, setFile] = useState<ProfileAttachmentFile>({ kind: "looking" });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const busyShown = useDelayedFlag(busy);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const { ready: storageReady } = useStorageReadyGate();
  // A fetch that lands after the tab or the profile went away opens nothing and says
  // nothing over another screen: only the log hears of it.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    setFile({ kind: "looking" });
    heldAttachmentFile(attachment)
      .then(uri => {
        if (!live) return;
        if (uri) setFile({ kind: "held", uri });
        else
          setFile(typeof row.unpinned_at === "number" ? { kind: "released" } : { kind: "absent" });
      })
      .catch(err => {
        logger.warn("profile.attachment_lookup_failed", {
          message: err instanceof Error ? err.message : String(err),
        });
        if (live) setFile({ kind: "lookup_failed" });
      });
    return () => {
      live = false;
    };
    // The row's identity is its id, its local path and whether the network holds it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.attachment_id, row.client_local_path, row.unpinned_at]);

  const thumbnailUrl = row.attachment_type === "VIDEO" ? row.thumbnail_url : null;
  useEffect(() => {
    let live = true;
    setThumbnail(null);
    if (!thumbnailUrl) return;
    heldVideoThumbnail(thumbnailUrl).then(
      path => {
        if (live) setThumbnail(path);
      },
      err =>
        logger.warn("profile.video_thumbnail_lookup_failed", {
          message: err instanceof Error ? err.message : String(err),
        }),
    );
    return () => {
      live = false;
    };
  }, [thumbnailUrl]);

  const open = useCallback(
    (use: (uri: string) => void | Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      void (async () => {
        try {
          // Every tap goes through the one fetch, whose first step is the lookup (as
          // the document bubble does): a path found at mount may have been pruned since.
          const uri = await fetchAttachmentFile({
            attachment,
            conversationId,
            userId,
            storageReady,
            onProgress: () => {},
          });
          if (!mounted.current) {
            logger.info("profile.attachment_fetched_after_unmount", {});
            return;
          }
          setFile({ kind: "held", uri });
          await use(uri);
        } catch (err) {
          const failure = classifyMediaLoadFailure(err);
          if (!mounted.current) {
            logger.info("profile.attachment_failed_after_unmount", { kind: failure.kind });
            return;
          }
          if (err instanceof StorageNotReadyError) {
            showAlert(STORAGE_NOT_READY_ALERT.title, STORAGE_NOT_READY_ALERT.message);
            return;
          }
          // The row's own word, or the download's final 404: the same release.
          if (failure.kind === "released") {
            setFile({ kind: "released" });
            showAlert(releasedTitle(row.attachment_type), RELEASED_LINE);
            return;
          }
          if (failure.kind === "locked") {
            logger.info("profile.attachment_open_locked", {});
            return;
          }
          logger.warn("profile.attachment_open_failed", {
            kind: failure.kind,
            detail: failure.detail,
          });
          sayOpenFailed(row.attachment_type, failure.kind);
        } finally {
          busyRef.current = false;
          if (mounted.current) setBusy(false);
        }
      })();
    },
    [row.attachment_type, attachment, conversationId, userId, storageReady],
  );

  return { file, busy, busyShown, thumbnail, open };
}
