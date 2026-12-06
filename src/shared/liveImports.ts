/**
 * The accounts an import is putting on this phone right now, in this process: a
 * typed restore (`restoreFromPhrase`) or a QR link's session, from its first
 * write until it ends. The launch sweep of orphan seeds (`sweepOrphanSeeds`)
 * never clears one of these: a seed saved moments ago has no registry entry yet.
 * Memory only, by design: a killed process has no import
 * running, and its leftover is exactly what the next launch clears.
 */
const live = new Map<string, number>();

/** Mark `rootId`'s import as running; the returned release ends it (once). */
export function holdLiveImport(rootId: string): () => void {
  live.set(rootId, (live.get(rootId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (live.get(rootId) ?? 1) - 1;
    if (n <= 0) live.delete(rootId);
    else live.set(rootId, n);
  };
}

/** Whether an import of `rootId` is running in this process. */
export function isLiveImport(rootId: string): boolean {
  return live.has(rootId);
}
