/**
 * The folders and what is filed in them, as the chat screen shows them.
 *
 * Read inside a transaction, which is what makes the result trustworthy right
 * after a write:
 *
 * - The read connection does not guarantee read-your-own-write. A
 *   reload issued right after a commit could return the rows from before it —
 *   measured on device, where it kept a deleted folder on screen until the
 *   server echoed the delete back.
 * - A plain read on the write handle is not the answer either: it does not take
 *   the transaction lock, so it can run while another transaction is open on
 *   that handle and see rows that are never committed.
 * - Inside a transaction the read waits its turn behind every writer, sees only
 *   committed rows, and gets folders and items from the same state — two
 *   separate reads could straddle a write and disagree.
 *
 * The transaction is requested SYNCHRONOUSLY — nothing is awaited before
 * `runInTransaction` claims its place in the queue. That place is what orders
 * overlapping reloads (a read started later also reads later), and an `await`
 * added in front of it would break that without any test failing.
 *
 * The cost is waiting for whichever transaction holds the lock when it asks. The
 * longest is a sync page, applied as one transaction with no network inside it.
 */

import type {
  ConversationFolderItemRow,
  ConversationFolderRow,
} from "@/data/repositories/ConversationFolderRepository";
import type { ConversationFolderDeps } from "./index";

/** One user's folders in strip order, and every chat filed in them, from one state. */
interface ConversationFolderSnapshot {
  folders: ConversationFolderRow[];
  items: ConversationFolderItemRow[];
}

/**
 * Read a user's folder state for display. Use it for every reload of the folder
 * strip — after this device's own write and on a change event alike — so what is
 * shown is always something that was committed.
 */
export async function readConversationFolders(
  userId: string,
  deps: Pick<ConversationFolderDeps, "db" | "folderRepo">,
): Promise<ConversationFolderSnapshot> {
  return deps.db.runInTransaction(async tx => {
    const folders = await deps.folderRepo.listFoldersInTx(userId, tx);
    const items = await deps.folderRepo.listItemsInTx(userId, tx);
    return { folders, items };
  });
}
