/**
 * useStorageQuota — currently-PINNED network attachment bytes for a user.
 *
 * Server-authoritative via the `storage.usage` RPC (sums `message_attachments`
 * file_size WHERE unpinned_at IS NULL — the "quota = pinned bytes" model,
 * migration 0014). The server is the source of truth because
 * retention prune unpins old attachments server-side, which a purely-local sum
 * would never learn about. Falls back to the local pinned sum when offline so
 * the card still shows a sensible number. Used for the network-storage card +
 * the client-side upload pre-check (the server enforces the real cap).
 *
 * Also `releasingBytes`: the bytes the user released that the server is still
 * removing from the network, and `releasingSinceMs`, since when. `null` until
 * the server has said (and when only the local sum was available) — never 0 in
 * its place (see storageUsage.ts). While bytes are being removed the hook reads
 * again every few seconds: the removal has no event of its own.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useSubscription } from "./useSubscription";
import { getStorageQuotaBytes } from "../gates";
import { readStorageUsage } from "../storageUsage";

/** How long the hook waits before its `polls`-th read of a removal still running. */
export function removalPollDelayMs(polls: number): number {
  return polls < 10 ? 3_000 : 10_000;
}

interface UseStorageQuotaReturn {
  usedBytes: number;
  /** Bytes released and still being removed from the network; null = the server has not said. */
  releasingBytes: number | null;
  /** When the oldest of them was queued (unix ms); null when none is or not said. */
  releasingSinceMs: number | null;
  limitBytes: number | null; // null = unlimited
  isOverLimit: boolean;
  loading: boolean;
  refresh: () => Promise<void>;
}

export function useStorageQuota(userId?: string): UseStorageQuotaReturn {
  const { tier } = useSubscription(userId);
  const limitBytes = getStorageQuotaBytes(tier);
  const [usedBytes, setUsedBytes] = useState(0);
  const [releasingBytes, setReleasingBytes] = useState<number | null>(null);
  const [releasingSinceMs, setReleasingSinceMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const isMountedRef = useRef(true);
  // Monotonic load counter. Triggers overlap (mount, tier change via
  // users_changed, and the storage_changed emitted on the clear op's SYNCED),
  // and `storage.usage` can take up to 8s — so an older in-flight load can
  // resolve AFTER a newer one and clobber the correct value (e.g. the stale
  // pre-clear number overwriting the fresh 0 → "Free up space did nothing").
  // Last-STARTED wins: a load discards its result if a newer one began.
  const loadSeqRef = useRef(0);
  // A clear of thousands announces thousands of releases (`storage_changed`),
  // and every one re-reads: while a read is in flight the next ones fold into
  // ONE more read after it, so the card follows the release with two requests
  // at a time at most, never one per file.
  const reloadingRef = useRef(false);
  const reloadAgainRef = useRef(false);

  const load = useCallback(async () => {
    if (!userId) {
      loadSeqRef.current++; // supersede any in-flight load for the previous user
      setUsedBytes(0);
      setReleasingBytes(null);
      setReleasingSinceMs(null);
      return;
    }
    const seq = ++loadSeqRef.current;
    const stale = () => seq !== loadSeqRef.current || !isMountedRef.current;
    try {
      setLoading(true);
      const infra = getLocalFirstInfra();
      // Server-authoritative first — reflects server-side retention/clear unpins
      // (pinned bytes only). A local sum can't see those.
      try {
        const res = await infra.rpc.invoke<
          Record<string, never>,
          { used_bytes?: number; releasing_bytes?: number; releasing_since_ms?: number }
        >("storage.usage", {}, { timeoutMs: 8000 });
        if (stale()) return;
        const usage = readStorageUsage(res);
        if (usage) {
          setUsedBytes(usage.usedBytes);
          setReleasingBytes(usage.releasingBytes);
          setReleasingSinceMs(usage.releasingSinceMs);
          return;
        }
      } catch (rpcErr) {
        if (stale()) return;
        // Offline / transient — fall back to the local pinned sum so the card
        // still shows a sensible value (excludes locally-cleared rows).
        console.warn("[useStorageQuota] storage.usage RPC failed, using local sum:", rpcErr);
      }
      const rows = await infra.db.getAll<{ total: number | null }>(
        `SELECT COALESCE(SUM(a.file_size), 0) AS total
         FROM message_attachments a
         INNER JOIN messages m ON m.message_id = a.message_id
         WHERE m.sender_id = ? AND a.unpinned_at IS NULL`,
        [userId],
      );
      if (stale()) return;
      setUsedBytes(Number(rows[0]?.total || 0));
      // The local sum cannot know what the server is still releasing: what it
      // last said stands, so a removal the card follows is read again rather
      // than dropped on one failed read.
    } catch (err) {
      if (!stale()) console.warn("[useStorageQuota] failed:", err);
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [userId]);

  // Null once the account's stack is torn down under the open card:
  // it keeps what it shows and reads nothing until an infra is back.
  const infra = useInfra();

  const reload = useCallback(async () => {
    if (reloadingRef.current) {
      reloadAgainRef.current = true;
      return;
    }
    reloadingRef.current = true;
    try {
      do {
        reloadAgainRef.current = false;
        await load();
      } while (reloadAgainRef.current && isMountedRef.current);
    } finally {
      reloadingRef.current = false;
    }
  }, [load]);

  useEffect(() => {
    isMountedRef.current = true;
    const unmounted = () => {
      isMountedRef.current = false;
    };
    if (!infra) return unmounted;
    load();
    // Re-read when attachments are added/cleared (e.g. Delete All Data) so the
    // network-storage card reflects the freed space without a remount — and
    // when a file of this account's is released in the background.
    const off = infra.emitter.on("storage_changed", () => {
      void reload();
    });
    return () => {
      unmounted();
      off();
    };
  }, [load, reload, infra]);

  // While files are being removed from the network the card follows them: the
  // removal announces nothing, so the hook reads again — every few seconds at
  // first, then less often — until the server says nothing is left.
  const pollsRef = useRef(0);
  // Counts the reads done, so the next is scheduled whether or not the answer
  // changed.
  const [polled, setPolled] = useState(0);
  useEffect(() => {
    if (!infra || releasingBytes === null || releasingBytes <= 0) {
      pollsRef.current = 0;
      return;
    }
    const timer = setTimeout(() => {
      pollsRef.current++;
      void reload().finally(() => {
        if (isMountedRef.current) setPolled(n => n + 1);
      });
    }, removalPollDelayMs(pollsRef.current));
    return () => clearTimeout(timer);
  }, [infra, releasingBytes, polled, reload]);

  const isOverLimit = limitBytes !== null && usedBytes >= limitBytes;

  return {
    usedBytes,
    releasingBytes,
    releasingSinceMs,
    limitBytes,
    isOverLimit,
    loading,
    refresh: load,
  };
}
