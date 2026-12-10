/**
 * Holds Screenshot Block while a 1:1 or group call that needs it covers the app
 * (`callScreenshotGuard.ts`): always mounted beside the call overlay, renders nothing.
 * Reads the call store and this device's own `users` rows on the read connection, and
 * reads one person's row again (fresh) on that person's `users_changed`, so a flag turned
 * on mid-call protects the call at once. Until a person's row is read, their flag reads as
 * unknown: the call is protected.
 */

import { useEffect, useMemo, useState } from "react";
import { Platform } from "react-native";
import type { User } from "@/db/types";
import { useAuthUser } from "@/shared/hooks";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useCallStore, selectCallSurfaceCoversApp } from "@/calling/state/callStore";
import { logger } from "@/infrastructure/logger";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "../ScreenCaptureBridge";
import {
  callGuardActive,
  callScreenshotOwner,
  callScreenshotPeople,
  publishCallScreenshotDecision,
} from "../callScreenshotGuard";

export function CallScreenshotGuard() {
  const { userId } = useAuthUser();
  const self = userId ?? "";
  const infra = useInfra();
  const call = useCallStore(s => s.currentCall);
  const callId = call?.callId ?? null;
  const tileKey = useCallStore(s => s.meshTiles.map(t => t.userId).join("|"));
  const covers = useCallStore(s => selectCallSurfaceCoversApp(s, Platform.OS));
  const people = useMemo(
    () => callScreenshotPeople(call, self, tileKey ? tileKey.split("|") : []),
    // The people of the call, not the object: its id, its two ends, its tiles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [callId, call?.callerId, call?.calleeId, call?.mesh, call?.isGroupCall, self, tileKey],
  );
  const peopleKey = people?.join("|") ?? null;

  // This device's rows of everyone in the call and its own: read once on the read
  // connection (never queued behind the call's own writes), and one person's again,
  // fresh, when that person's row changed (the read connection can still answer with the
  // row as it was before the commit).
  const [rows, setRows] = useState<{ key: string; byId: Map<string, User | null> } | null>(null);
  useEffect(() => {
    if (!infra || peopleKey === null || !self) return;
    let live = true;
    const ids = [self, ...(peopleKey ? peopleKey.split("|") : [])];
    const byId = new Map<string, User | null>();
    const readOne = async (id: string, fresh: boolean) => {
      try {
        const row = fresh
          ? await infra.userRepo.findByIdFresh(id)
          : await infra.userRepo.findById(id);
        byId.set(id, (row as unknown as User) ?? null);
      } catch (err) {
        // Unread is unknown: the guard stays on for them.
        logger.warn("screenshot_block.call_row_unread", { error: String(err) });
        byId.set(id, null);
      }
    };
    const publish = () => {
      if (live) setRows({ key: peopleKey, byId: new Map(byId) });
    };
    void Promise.all(ids.map(id => readOne(id, false))).then(publish);
    // MUTATION: every row read again on any change — the call's first seconds queue
    // behind each profile write of anyone.
    const off = infra.emitter.on("users_changed", (p?: { userId?: string }) => {
      const changed = p?.userId;
      if (changed && ids.includes(changed)) void readOne(changed, true).then(publish);
    });
    return () => {
      live = false;
      off();
    };
  }, [infra, peopleKey, self]);

  // Every row of the call's people read: until then `active` is the fail-closed guess.
  const rowsRead = people !== null && rows?.key === peopleKey;
  const active = useMemo(() => {
    if (people === null) return false;
    const byId = rows?.key === peopleKey ? rows.byId : new Map<string, User | null>();
    return callGuardActive(
      byId.get(self) ?? null,
      people.map(id => byId.get(id) ?? null),
    );
  }, [people, peopleKey, rows, self]);

  // MUTATION: held for the whole call — the mini player over another chat blocks it too.
  const hold = callId !== null && active && covers;
  useEffect(() => {
    if (!hold || callId === null) return;
    const owner = callScreenshotOwner(callId);
    acquireScreenCaptureBlock(owner);
    return () => releaseScreenCaptureBlock(owner);
  }, [hold, callId]);
  // Said after the acquire above (effects run in order): the in-app ring opens only once the
  // block it needs is no longer on its way (`ringModalMayShow`).
  useEffect(() => {
    publishCallScreenshotDecision(
      callId === null
        ? null
        : { callId, active: hold, needed: callId !== null && active, read: rowsRead },
    );
  }, [hold, active, callId, rowsRead]);

  return null;
}
