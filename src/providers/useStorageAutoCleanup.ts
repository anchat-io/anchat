/**
 * useStorageAutoCleanup — runs the storage auto-cleanup once after the
 * local-first infra is ready.
 *
 * This is what makes the "Auto-Cleanup Settings" real: the configured retention
 * (keep-days per chat type) + max-size LRU cap are enforced on every boot, not
 * only when the user manually taps "Smart Cleanup". Local-only (operates on the
 * on-device media cache), fire-and-forget, runs at most once per session.
 */

import { useEffect, useRef } from "react";
import { runStorageAutoCleanup } from "@/features/settings/services/CacheCleanup";
import { logger } from "@/infrastructure/logger";

export function useStorageAutoCleanup({ ready }: { ready: boolean }): void {
  const didRun = useRef(false);
  useEffect(() => {
    if (!ready || didRun.current) return;
    didRun.current = true;
    void runStorageAutoCleanup().catch(err =>
      logger.warn("[useStorageAutoCleanup] boot cleanup failed", { err: String(err) }),
    );
  }, [ready]);
}
