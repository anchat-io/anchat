/**
 * useConversationFolders — the chat-list folders and what is filed in them.
 *
 * Both tables are read together because neither is useful alone: a folder with
 * no way to read its members is a name, and an assignment with no folder to
 * point at is orphaned state.
 *
 * `folderOf` is a Map rather than a lookup through the list because the chat
 * list filters every row against it on every render — the list is the hot path
 * this exists to serve.
 *
 * TWO REASONS TO RELOAD, ONE RESULT ON SCREEN. A change event reloads
 * — that is how sync applies land — and so does each action here once its write
 * commits, because while a sync catch-up is open the emitter holds every event
 * until it ends, this device's own included. Both reloads are safe together:
 * each reads inside a transaction, so one started later also reads later and
 * sees at least as much, and a result applies only if its read started after
 * the one already shown. Before, an
 * earlier read on the read connection could resolve last and put the pre-write
 * state back on screen until the server echoed the change.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "./useInfraReactivity";
import {
  saveConversationFolder,
  deleteConversationFolder,
  assignConversationFolder,
  assignConversationsFolder,
} from "@/core/use-cases/conversations";
import { reorderConversationFolders } from "@/core/use-cases/conversations/reorderConversationFolders";
import { readConversationFolders } from "@/core/use-cases/conversations/readConversationFolders";
import type {
  ConversationFolderRow,
  ConversationFolderItemRow,
} from "@/data/repositories/ConversationFolderRepository";
import { generateUUID } from "@/shared/uuid";
import { createLatestGate, runLatest, type LatestGate } from "@/shared/latestOnly";
import { logger } from "@/infrastructure/logger";

interface UseConversationFoldersReturn {
  folders: ConversationFolderRow[];
  /** conversation_id → folder_id, for the list filter. */
  folderOf: Map<string, string>;
  /** Conversations pinned INSIDE their folder. Nothing to do with All's pins. */
  folderPinned: Set<string>;
  loading: boolean;
  createFolder: (name: string) => Promise<void>;
  renameFolder: (folderId: string, name: string) => Promise<void>;
  deleteFolder: (folderId: string) => Promise<void>;
  /** Store the order arranged in the reorder sheet, in one transaction. */
  reorderFolders: (orderedFolderIds: string[]) => Promise<void>;
  assign: (conversationId: string, folderId: string | null) => Promise<void>;
  /** File a whole selection into one folder, in a single transaction. */
  assignMany: (conversationIds: string[], folderId: string) => Promise<void>;
  /** Pins or unpins a conversation within the folder it is already in. */
  setFolderPin: (conversationId: string, pinned: boolean) => Promise<void>;
}

const folderDeps = () => {
  const infra = getLocalFirstInfra();
  return { db: infra.db, folderRepo: infra.folderRepo, records: infra.accountRecords };
};

/**
 * Folders and items for one user, reloaded on every change event and on demand.
 *
 * Another user starts from nothing rather than showing the previous one's
 * folders until the first read lands, and a read made for the previous user —
 * even one started after the switch, by an action that was still writing —
 * never lands on the next.
 */
function useFolderState(userId: string | null | undefined) {
  const [folders, setFolders] = useState<ConversationFolderRow[]>([]);
  const [items, setItems] = useState<ConversationFolderItemRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [shownFor, setShownFor] = useState(userId);
  const [gate] = useState(createLatestGate);
  // The user on screen. Updated in a layout effect, which runs in the commit
  // itself, so no read can resolve between the switch and the update.
  const shownUser = useRef(userId);
  useLayoutEffect(() => {
    shownUser.current = userId;
  }, [userId]);

  // Adjusting state for a prop change during render: this commit already shows
  // the new user's (empty, loading) state, not the last one's folders.
  if (shownFor !== userId) {
    setShownFor(userId);
    setFolders([]);
    setItems([]);
    setLoading(true);
  }

  const reload = useCallback(async () => {
    if (!userId) {
      gate.invalidate();
      setLoading(false);
      return;
    }
    try {
      await runLatest(
        gate,
        () => readConversationFolders(userId, folderDeps()),
        snapshot => {
          setFolders(snapshot.folders);
          setItems(snapshot.items);
          setLoading(false);
        },
        () => shownUser.current === userId,
      );
    } catch (err) {
      logger.warn("conversation_folders.load_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      setLoading(false);
    }
  }, [gate, userId]);

  useReloadOnChange(userId, reload, gate);

  return { folders, items, loading, reload };
}

/**
 * Loads once, then again after every commit that touches this user's folders.
 * Leaving makes every read in flight stale.
 */
function useReloadOnChange(
  userId: string | null | undefined,
  reload: () => Promise<void>,
  gate: LatestGate,
) {
  const liveInfra = useInfra();
  useEffect(() => {
    void reload();
    if (!userId || !liveInfra) return;
    // A delivery already queued when the cleanup runs must not reload for the
    // user this effect belonged to.
    let active = true;
    const off = liveInfra.emitter.on(`conversation_folders_changed:${userId}`, () => {
      if (active) void reload();
    });
    return () => {
      active = false;
      off();
      gate.invalidate();
    };
  }, [gate, reload, userId, liveInfra]);
}

type FolderWrite = (run: (uid: string) => Promise<unknown>) => Promise<void>;

/**
 * Runs a write for the signed-in user, then shows its result — every action
 * reloads once its write has committed (see the header for why the change event
 * alone is not enough).
 */
function useFolderWrite(
  userId: string | null | undefined,
  reload: () => Promise<void>,
): FolderWrite {
  return useCallback(
    async (run: (uid: string) => Promise<unknown>) => {
      if (!userId) return;
      await run(userId);
      await reload();
    },
    [userId, reload],
  );
}

/** Creating, renaming, deleting and ordering folders. */
function useFolderEdits(
  userId: string | null | undefined,
  folders: ConversationFolderRow[],
  write: FolderWrite,
  reload: () => Promise<void>,
) {
  const createFolder = useCallback(
    // No sortOrder: appended, not inserted — a new folder goes to the end of the
    // strip, where the user last looked. The position is decided inside the
    // write, so two quick creates cannot share one.
    (name: string) =>
      write(uid =>
        saveConversationFolder({ folderId: generateUUID(), userId: uid, name }, folderDeps()),
      ),
    [write],
  );

  const renameFolder = useCallback(
    (folderId: string, name: string) => {
      // sort_order is read from the folder we already hold rather than asked
      // for: a rename must not silently reorder the strip, and a caller passing
      // it would eventually pass the wrong one.
      const existing = folders.find(f => f.folder_id === folderId);
      if (!existing) return Promise.resolve();
      return write(uid =>
        saveConversationFolder(
          { folderId, userId: uid, name, sortOrder: existing.sort_order },
          folderDeps(),
        ),
      );
    },
    [write, folders],
  );

  const deleteFolder = useCallback(
    (folderId: string) => write(() => deleteConversationFolder({ folderId }, folderDeps())),
    [write],
  );

  const reorderFolders = useCallback(
    async (orderedFolderIds: string[]) => {
      if (!userId) return;
      // See reorderConversationFolders for why it is one transaction and writes
      // only the folders that moved. Nothing moved, nothing to show.
      const written = await reorderConversationFolders({ userId, orderedFolderIds }, folderDeps());
      if (written > 0) await reload();
    },
    [userId, reload],
  );

  return { createFolder, renameFolder, deleteFolder, reorderFolders };
}

/** Filing chats into folders and pinning them there. */
function useFolderFiling(folderOf: Map<string, string>, write: FolderWrite) {
  const assign = useCallback(
    // No folderPinned: arriving in a folder is arriving unpinned, and a move that
    // carried a pin over would place the chat at the top of a folder its owner
    // never put it at the top of.
    (conversationId: string, folderId: string | null) =>
      write(() => assignConversationFolder({ conversationId, folderId }, folderDeps())),
    [write],
  );

  const assignMany = useCallback(
    // One transaction rather than a loop over `assign` — see assignConversationsFolder.
    (conversationIds: string[], folderId: string) =>
      conversationIds.length === 0
        ? Promise.resolve()
        : write(() => assignConversationsFolder({ conversationIds, folderId }, folderDeps())),
    [write],
  );

  const setFolderPin = useCallback(
    (conversationId: string, pinned: boolean) => {
      // The folder is read from what we already hold rather than passed in: a
      // caller supplying it could supply the wrong one and silently MOVE the
      // conversation while meaning only to pin it.
      const folderId = folderOf.get(conversationId);
      if (!folderId) return Promise.resolve();
      return write(() =>
        assignConversationFolder({ conversationId, folderId, folderPinned: pinned }, folderDeps()),
      );
    },
    [write, folderOf],
  );

  return { assign, assignMany, setFolderPin };
}

export function useConversationFolders(
  userId: string | null | undefined,
): UseConversationFoldersReturn {
  const { folders, items, loading, reload } = useFolderState(userId);

  const folderOf = useMemo(
    () => new Map(items.map(i => [i.conversation_id, i.folder_id])),
    [items],
  );

  const folderPinned = useMemo(
    () => new Set(items.filter(i => !!i.folder_pinned).map(i => i.conversation_id)),
    [items],
  );

  const write = useFolderWrite(userId, reload);
  const edits = useFolderEdits(userId, folders, write, reload);
  const filing = useFolderFiling(folderOf, write);

  return { folders, folderOf, folderPinned, loading, ...edits, ...filing };
}
