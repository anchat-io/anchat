/**
 * Removes the activity caches of retired layouts, for EVERY wallet this device
 * ever opened: each was removed only when its own wallet was
 * opened again, and one never opened again kept its rows on the disk for good.
 *
 * Once per process and prefix set: the keys are listed (`getAllKeys`) and every
 * key under a retired prefix removed. A failure is logged (`wallet.activity_cache_retire_failed`)
 * and asked again at the next call; nothing waits on it — a retired layout is
 * never read.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { logger } from "@/infrastructure/logger";

const done = new Set<string>();

export function retireActivityCaches(retiredPrefixes: readonly string[]): void {
  const key = retiredPrefixes.join("\u0000");
  if (done.has(key)) return;
  done.add(key);
  void (async () => {
    const keys = await AsyncStorage.getAllKeys();
    const retired = keys.filter(k => retiredPrefixes.some(p => k.startsWith(p)));
    if (retired.length > 0) await AsyncStorage.multiRemove(retired);
  })().catch((err: unknown) => {
    done.delete(key);
    logger.warn("wallet.activity_cache_retire_failed", {
      prefixes: retiredPrefixes.length,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}
