/**
 * Reorder the chat folders.
 *
 * A folder's position is already its `order`, in the folder's account record: the
 * strip lists by its projection's `sort_order`. So a reorder adds no state. It puts
 * the record of each folder that actually moved — in ONE transaction, so the strip
 * is never seen half-reordered — and of nobody else.
 *
 * Why not one write per drag step: a drag crosses several rows, and every step
 * would be a queued server round trip for a position the finger has already
 * left. The sheet collects the order and hands it over once, on Done.
 */

import type { ConversationFolderDeps } from "./index";

interface FolderPosition {
  folder_id: string;
  sort_order: number;
}

interface FolderOrderChange<T extends FolderPosition> {
  folder: T;
  sortOrder: number;
}

/**
 * The writes a requested order needs, given the folders as they are now.
 *
 * `current` is in display order. The requested order is taken as far as it
 * names folders that still exist, once each; a folder it does not name — one
 * created on another device while the sheet was open — keeps its relative place
 * after the ordered ones rather than being dropped from the strip.
 *
 * Nothing is written when the resulting order is the one already shown, even if
 * the stored numbers have gaps: renumbering an unchanged strip would ship a
 * folder-set per folder for no visible change. Once anything moves, positions
 * become 0…n-1, and only folders whose number changes are returned — each with
 * its own row, so the caller writes exactly what it was handed.
 */
export function folderOrderChanges<T extends FolderPosition>(
  current: readonly T[],
  orderedFolderIds: readonly string[],
): FolderOrderChange<T>[] {
  const byId = new Map(current.map(f => [f.folder_id, f]));
  const placed = new Set<string>();
  const finalOrder: T[] = [];
  for (const id of orderedFolderIds) {
    const folder = byId.get(id);
    if (folder && !placed.has(id)) {
      placed.add(id);
      finalOrder.push(folder);
    }
  }
  for (const folder of current) {
    if (!placed.has(folder.folder_id)) finalOrder.push(folder);
  }

  if (finalOrder.every((folder, index) => folder === current[index])) return [];

  return finalOrder.flatMap((folder, sortOrder) =>
    folder.sort_order === sortOrder ? [] : [{ folder, sortOrder }],
  );
}

/**
 * Store the order the user arranged. Returns how many folders were written.
 *
 * The current folders are read INSIDE the transaction, so the decision and the
 * writes see the same rows even if a sync apply lands between Done and commit.
 * Names travel unchanged: a folder's record is one value, so a reorder carrying
 * any other name would rename the folder on every device.
 */
export async function reorderConversationFolders(
  input: { userId: string; orderedFolderIds: readonly string[] },
  deps: ConversationFolderDeps,
): Promise<number> {
  return deps.db.runInTransaction(async tx => {
    const current = await deps.folderRepo.listFoldersInTx(input.userId, tx);
    const changes = folderOrderChanges(current, input.orderedFolderIds);
    for (const { folder, sortOrder } of changes) {
      await deps.records.put(
        "folder",
        folder.folder_id,
        { name: folder.name, order: sortOrder },
        tx,
      );
    }
    return changes.length;
  });
}
