import type { CleanupResult } from "./CacheCleanup";

/** What a manual clear tells the person, and whether it offers "Delete anyway". */
export interface ClearOutcome {
  title: string;
  body: string;
  /** The kept sole copies may be deleted on the person's word. */
  offerDelete: boolean;
}

/**
 * The answer to a manual clear (Clear All Cache, Clear by type). A file the
 * network no longer holds is kept, said with what deleting it would mean, and
 * offered for deletion: the clear never deletes it on its own. `clearedTitle`
 * is the title of a clear that kept nothing; `bytes` formats a size.
 */
export function clearOutcome(
  result: CleanupResult,
  clearedTitle: string,
  bytes: (n: number) => string,
): ClearOutcome {
  const cleared = result.deletedItems > 0;
  const { items, bytes: keptBytes } = result.keptSoleCopies;
  if (items > 0) {
    const kept =
      items === 1
        ? `1 file (${bytes(keptBytes)}) was kept: it is no longer on the network, so this phone has the only copy. Deleting it can't be undone.`
        : `${items} files (${bytes(keptBytes)}) were kept: they are no longer on the network, so this phone has the only copy. Deleting them can't be undone.`;
    return cleared
      ? { title: "Cleared", body: `Freed ${bytes(result.freedBytes)}. ${kept}`, offerDelete: true }
      : { title: "Nothing else to clear", body: kept, offerDelete: true };
  }
  if (!cleared) {
    return {
      title: "Nothing to clear",
      body: "There is no cached media here.",
      offerDelete: false,
    };
  }
  return { title: clearedTitle, body: `Freed ${bytes(result.freedBytes)}`, offerDelete: false };
}

/** The answer once the kept files were deleted on the person's word. */
export function deletedOutcome(
  result: CleanupResult,
  bytes: (n: number) => string,
): { title: string; body: string } {
  // Gone already by the time of the tap: nothing was freed, and it says so.
  if (result.deletedItems === 0) {
    return { title: "Nothing to clear", body: "There is no cached media here." };
  }
  return { title: "Deleted", body: `Freed ${bytes(result.freedBytes)}.` };
}
