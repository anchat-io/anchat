/**
 * One attachment of a profile's Media or Files tab: what this phone holds of its file, the
 * load by itself of a photo on screen, and the tap that opens it — exactly what the chat
 * does, through the chat's own step (`fetchAttachmentFile`): the held copy, else the
 * download, with the chat's alerts on a tap.
 *
 * What the tile or row knows of its file, each its own fact (the rule: "Two
 * different facts must never share one representation"):
 *  - `looking`: the lookup is on its way;
 *  - `held`: this phone holds the file (`uri`, its media path), found or loaded here;
 *  - `absent`: no copy here; a photo on screen loads it, a tap downloads it, as the chat does;
 *  - `released`: the network released the file and no copy is here: drawn
 *    as the chat draws it; a tap says so (the fetch refuses it before any download);
 *  - `lookup_failed`: the lookup itself threw (logged); a tap tries again.
 *
 * A photo whose tile is on screen (`autoLoad`) loads by itself, by the chat's collage rule
 * (`profileMediaLoad.ts`, `TileLoads`), in its turn (`LoadSlots`, a few at a time, withdrawn
 * if the tile leaves the screen first): once per inputs, across remounts, waiting out the connection or the
 * lock without a spinner or a loop, a failure left to the tap; and never before the storage
 * client exists. A load by itself says nothing on screen: what it could not do leaves the
 * tile as it was. A video or a file never loads by itself.
 *
 * The state drives the look only: every tap goes through `fetchAttachmentFile`,
 * whose first step is the lookup, so a copy pruned since is never handed on. One fetch of a
 * file runs at a time: a tap while the load is on its way waits for that load.
 * A tap while a tap's fetch runs does nothing; one that lands after unmount opens nothing. A
 * locked history is logged and does nothing, as the document bubble does. The video's
 * thumbnail is the chat's, when this phone holds it (`heldVideoThumbnail`); none is read
 * from the network here.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { InteractionManager } from "react-native";

import {
  attachmentCapsArrived,
  type ConversationAttachment,
} from "@/data/repositories/AttachmentRepository";
import { useOnHistoryOpened } from "@/presentation/hooks/historyOpenings";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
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
import { TileLoads, tileSignature } from "@/ui/AttachmentGrid/tileLoads";
import { useDelayedFlag } from "@/ui/motion";
import {
  autoLoadWanted,
  loadInSlot,
  pictureLoad,
  ProfileMediaLoadStore,
  withAutoLoad,
  type ProfileAttachmentFile,
} from "./profileMediaLoad";

export type { ProfileAttachmentFile };

/**
 * The profile screen's loads (`ProfileMediaLoadStore`), shared by its tiles and rows so a
 * remounted tile finds its load again. Without one, a tile keeps its own.
 */
export const ProfileMediaLoadsContext = createContext<ProfileMediaLoadStore | null>(null);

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
  /** A fetch runs (a tap's or a load's), held long enough to be worth a spinner (`useDelayedFlag`). */
  busyShown: boolean;
  /** A tap's fetch runs: a press is refused. */
  busy: boolean;
  /** The video's thumbnail this phone holds, or null. */
  thumbnail: string | null;
  /**
   * The tap: the file (held or downloaded now) handed to `use`. Every failure is
   * said here, the chat's way; nothing while a fetch runs.
   */
  open: (use: (uri: string) => void | Promise<void>) => void;
}

export interface ProfileAttachmentOptions {
  /**
   * The tile is on screen and its photo may load by itself. Read for a photo only: a video
   * or a file never loads by itself.
   */
  autoLoad?: boolean;
}

export function useProfileAttachment(
  row: ConversationAttachment,
  conversationId: string,
  userId: string,
  { autoLoad = false }: ProfileAttachmentOptions = {},
): ProfileAttachment {
  // The descriptor the chat's bubbles read, from the same row mapper.
  const attachment = useMemo(
    () => attachmentRowToDescriptor(row) as unknown as AttachmentMetadata,
    [row],
  );
  // Every input the fetch reads: new inputs are a new fetch, never one joined from the old.
  const signature = tileSignature(attachment);
  const [lookedUp, setFile] = useState<ProfileAttachmentFile>({ kind: "looking" });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const { ready: storageReady, readyEpoch } = useStorageReadyGate();
  const infra = useInfra();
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

  const id = row.attachment_id;
  // The screen's loads; a tile outside a profile screen keeps its own.
  const provided = useContext(ProfileMediaLoadsContext);
  const ownRef = useRef<ProfileMediaLoadStore | null>(null);
  if (!provided && !ownRef.current) ownRef.current = new ProfileMediaLoadStore();
  const ownStore = provided ? null : ownRef.current;
  const store = provided ?? (ownRef.current as ProfileMediaLoadStore);
  useEffect(() => () => ownRef.current?.dispose(), []);
  // The one fetch of this file, shared by the tap and the load by itself, and by the tile
  // mounted again (`oneFetchAtATime`).
  const oneFetch = useMemo(() => store.fetchOf(id, signature), [store, id, signature]);
  const fetchFile = useCallback(
    () =>
      oneFetch(() =>
        fetchAttachmentFile({
          attachment,
          conversationId,
          userId,
          storageReady,
          onProgress: () => {},
        }),
      ),
    [oneFetch, attachment, conversationId, userId, storageReady],
  );

  // The photo's load by itself, by the chat's collage rule. The entry is the screen's, so it
  // (and what it settled on) outlives renders and remounts; the load reads the latest
  // mounted tile's fetch through its ref.
  const tile = useMemo(
    () =>
      store.tile(id, () => {
        const fetchRef: { current: () => Promise<string> } = { current: fetchFile };
        const loads = new TileLoads(
          pictureLoad(() => fetchRef.current()),
          {
            // The download already said it, once, at info.
            waitingOffline: () => {},
            failed: (_id, failure) =>
              logger.warn("profile.attachment_load_failed", { kind: failure.kind }),
          },
        );
        return { fetchRef, loads };
      }),
    // The entry is made once per id; the fetch it reads is set below on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, id],
  );
  tile.fetchRef.current = fetchFile;
  const loads = tile.loads;
  const load = useSyncExternalStore(
    loads.subscribe,
    () => loads.stateOf(id),
    () => loads.stateOf(id),
  );
  const loadKind = load?.kind;
  const wanted = autoLoadWanted({
    onScreen: autoLoad,
    type: row.attachment_type,
    file: lookedUp.kind,
    storageReady,
  });
  // What tries a load again, heard by the screen (`ProfileMediaLoadStore`): a tile that is
  // away when it happens tries in its next turn. A change re-runs the turn of the tiles on
  // screen, through the slots like any load.
  const storeRevision = useSyncExternalStore(store.subscribe, store.getRevision, store.getRevision);
  useEffect(() => {
    if (!wanted) return;
    // After the screen's own work, as the chat's collage does, and in its turn: a tile that
    // leaves the screen before its turn is withdrawn. A turn for inputs already tried starts
    // nothing (`ProfileMediaLoadStore.takeTurn`).
    let withdraw = () => {};
    const handle = InteractionManager.runAfterInteractions(() => {
      withdraw = loadInSlot(store.slots, loads, id, () => store.takeTurn(loads, id, signature));
    });
    return () => {
      handle.cancel();
      withdraw();
    };
    // The load settling is a turn too: a wake that came while it ran is tried then.
  }, [wanted, storeRevision, loadKind, store, loads, id, signature]);
  // The screen hears the connection and the history for its tiles; a tile with its own
  // store hears them itself.
  useEffect(() => {
    if (readyEpoch > 0) ownStore?.connectionRestored();
  }, [readyEpoch, ownStore]);
  useOnHistoryOpened(() => ownStore?.historyUnlocked());
  const isPhoto = row.attachment_type === "IMAGE";
  useEffect(() => {
    if (!infra || !isPhoto) return;
    store.keepCapsListener(id, () =>
      infra.emitter.on(attachmentCapsArrived(id), () => store.capsArrived(id)),
    );
  }, [infra, isPhoto, store, id]);

  const file = withAutoLoad(lookedUp, load);
  const busyShown = useDelayedFlag(busy || load?.kind === "loading");

  const open = useCallback(
    (use: (uri: string) => void | Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      void (async () => {
        try {
          // Every tap goes through the one fetch, whose first step is the lookup (as
          // the document bubble does): a path found at mount may have been pruned since.
          const uri = await fetchFile();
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
    [row.attachment_type, fetchFile],
  );

  return { file, busy, busyShown, thumbnail, open };
}
