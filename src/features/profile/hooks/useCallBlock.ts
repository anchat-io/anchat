/**
 * useCallBlock — per-peer "don't accept calls from this user" state + toggle for
 * the friend profile (under Mute Notifications). Reads call_blocks (the
 * `call-block` record's projection) via the repo, re-loads on the
 * `call_blocked_changed:<self>` emit, and toggles through the blockCallsFromUser /
 * unblockCallsFromUser use-cases (the record and the doors' ring flags, queued).
 * Every tier may block: there is no gate at the call
 * site or here.
 */

import { useCallback, useEffect, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { blockCallsFromUser, unblockCallsFromUser } from "@/core/use-cases/blocks";
import { endCallsOnBlock } from "@/calling/endCallsOnBlock";
import { showAlert } from "@/shared/alert";
import { doorsNotReady, formatUserError, isDoorsNotReady } from "@/shared/errorMessages";

interface UseCallBlockReturn {
  isCallBlocked: boolean;
  toggleCallBlock: () => Promise<void>;
  busy: boolean;
}

export function useCallBlock(selfId: string | null, peerId: string): UseCallBlockReturn {
  const [isCallBlocked, setIsCallBlocked] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!selfId || !peerId) return;
    try {
      const infra = getLocalFirstInfra();
      setIsCallBlocked(await infra.blockRepo.isCallBlocked(selfId, peerId));
    } catch {
      /* infra not ready — re-runs on the emitter */
    }
  }, [selfId, peerId]);

  const liveInfra = useInfra();
  useEffect(() => {
    if (!selfId || !liveInfra) return;
    void load();
    return liveInfra.emitter.on(`call_blocked_changed:${selfId}`, () => void load());
  }, [selfId, load, liveInfra]);

  const toggleCallBlock = useCallback(async () => {
    if (!selfId || !peerId || busy) return;
    const next = !isCallBlocked;
    setBusy(true);
    setIsCallBlocked(next); // optimistic; the emitter reload confirms/corrects
    try {
      const { db, records, doors, selfUserId, now } = getLocalFirstInfra().relations.block;
      const deps = { db, records, doors, selfUserId, now };
      if (next) {
        await blockCallsFromUser(
          { blockerUserId: selfId, blockedUserId: peerId },
          { ...deps, endCallsOnBlock },
        );
      } else {
        await unblockCallsFromUser({ blockerUserId: selfId, blockedUserId: peerId }, deps);
      }
    } catch (e) {
      setIsCallBlocked(!next); // revert on failure
      console.warn("[useCallBlock] toggle failed:", e);
      // The account had just opened and its first doors were not ready: said, nothing was sent.
      if (isDoorsNotReady(e)) showAlert("Try again", formatUserError(doorsNotReady));
    } finally {
      setBusy(false);
    }
  }, [selfId, peerId, busy, isCallBlocked]);

  return { isCallBlocked, toggleCallBlock, busy };
}
