/**
 * The snapshot marks of an earlier layout, in the app's settings store, keyed by user id.
 *
 * The marks now live in each account's own database (`SnapshotMarksRepository`), and nothing
 * reads these keys. A sign-out sweeps them; a phone that never signs out would keep them for
 * good, so every launch removes them for every user id. It runs at every launch whatever the
 * phone's history, so it says nothing about a wipe. These prefixes are named here and nowhere
 * else.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

export const RETIRED_SNAPSHOT_MARK_PREFIXES: readonly string[] = [
  "@anchat:initial_backfill_done:",
  "@anchat:backfill_cursor:",
  "@anchat:backfill_incomplete:",
  "@anchat:backfill_tips:",
  "@anchat:members_stated_v1:",
];

/** Removes every key under a retired snapshot-mark prefix, for every user id. */
export async function sweepRetiredSnapshotMarks(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const retired = keys.filter(k => RETIRED_SNAPSHOT_MARK_PREFIXES.some(p => k.startsWith(p)));
  if (retired.length > 0) await AsyncStorage.multiRemove(retired);
}
