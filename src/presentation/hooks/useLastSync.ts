/**
 * When this account last synced (ST-2): the newest `last_synced_at` of its sync
 * topics (`SyncStateRepository.listAllTopics`, `lastSyncOf`), read through `useInfra()`.
 *
 * Read while `enabled` (the status drawer is open): on opening, at the end of a catch-up
 * (`sync_replay_active`), and every `LAST_SYNC_REREAD_MS` so "just now" ages. Nothing runs
 * while it is closed.
 *
 * - `undefined`: unknown (no infra, not read yet, or closed): the drawer draws no time.
 * - `null`: read, and no topic has synced yet.
 * - a number: the time, in ms since the epoch.
 */

import { useEffect, useState } from "react";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { lastSyncOf } from "./lastSync";
import { useInfra } from "./useInfraReactivity";

/** How often an open drawer reads the time again (the label counts minutes). */
export const LAST_SYNC_REREAD_MS = 15_000;

export function useLastSync(enabled: boolean): number | null | undefined {
  const infra = useInfra();
  const [read, setRead] = useState<{ infra: LocalFirstInfra; at: number | null } | null>(null);

  useEffect(() => {
    if (!infra || !enabled) return;
    let alive = true;
    let issued = 0;
    const load = () => {
      const mine = ++issued;
      infra.syncStateRepo
        .listAllTopics()
        .then(lastSyncOf)
        .then(
          at => {
            if (alive && mine === issued) setRead({ infra, at });
          },
          (err: unknown) => {
            logger.error("sync.last_sync_read_failed", err);
            if (alive && mine === issued) setRead(null);
          },
        );
    };
    load();
    const off = infra.emitter.on<{ active?: boolean }>("sync_replay_active", p => {
      if (!p?.active) load();
    });
    const timer = setInterval(load, LAST_SYNC_REREAD_MS);
    return () => {
      alive = false;
      off();
      clearInterval(timer);
    };
  }, [infra, enabled]);

  if (!enabled || !read || read.infra !== infra) return undefined;
  return read.at;
}
