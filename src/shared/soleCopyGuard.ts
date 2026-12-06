/**
 * Which cache entries hold the ONLY copy of a file.
 *
 * The media cache is an index of files on this phone, and most of it is a copy:
 * the storage network holds the original, so evicting an entry costs a
 * re-download. When the network has RELEASED its copy (`message_attachments.
 * unpinned_at`: the sender's "Free up space", tier retention, a lost owner) the
 * file the phone holds is the last one there is, and evicting it destroys it for
 * good. Every path that evicts entries on its own — the retention sweep, the size
 * cap, the LRU prune inside the cache itself — asks first.
 *
 * The cache cannot read the database (it is a shared module under the data
 * layer, bound to an account by the composition root), so the composition root
 * registers the question, exactly as `setAttachmentStillNamed` does. No reader
 * registered is an ERROR, never "nothing is protected": a cleanup that cannot
 * tell must not run, because deleting is the one thing it cannot take back.
 */

/** Cache keys whose file is the only copy; see `soleCopyKeysOf` for how a row maps to them. */
type SoleCopyKeys = ReadonlySet<string>;

type SoleCopyReader = () => Promise<SoleCopyKeys>;

let reader: SoleCopyReader | null = null;

/**
 * Registered by the composition root with the open account's database. Returns
 * the disposer, which unregisters ONLY while this reader is still the current
 * one: a stack closing after the next account's has opened must not take the
 * next account's reader with it.
 */
export function registerSoleCopyReader(fn: SoleCopyReader): () => void {
  reader = fn;
  return () => {
    if (reader === fn) reader = null;
  };
}

/**
 * The keys to keep, read now (one local read). Throws when no account's stack
 * is up to answer.
 */
export async function readSoleCopyKeys(): Promise<SoleCopyKeys> {
  if (!reader) {
    throw new Error("[soleCopyGuard] no reader registered: refusing to evict cache entries");
  }
  return reader();
}
