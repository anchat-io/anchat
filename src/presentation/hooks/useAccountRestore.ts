/**
 * Where a recovery (or a join that restores from siblings) stands on this device:
 * the restore's rows of the arrival screen (`arrivalView`), drawn from what the device holds
 * (`AccountRestoreRepository.facts`, `accountRestoreView`) and read again on every change that
 * can move one of those facts — never ended by a timer.
 *
 * The facts are read through the write connection ("fresh"): each change event fires after the
 * commit that moved it, and the read connection may not see that commit yet. A
 * clock tick (`RESTORE_STEP_SILENT_MS`) only renames a step with no answer; it ends nothing.
 *
 * When every fact holds, the restore is recorded as ended (`restored`) and the cover goes; a
 * failed step stays until the person continues (`continuePastFailure`).
 *
 * One fact is not stored: whether anything is updating now (the header's own signal, the sync
 * replay or the mailbox catching up, `watchUpdating`). A join's last row waits while it stands;
 * it is read as it stands when the cover mounts and again on each change. Once the restore is
 * recorded ended it never reopens, so a later flap cannot bring the cover back.
 *
 * Whether the cover shows is NOT this hook's: the standing reads the open restore with
 * the listing (`thisDeviceStanding`, `admissionCover`), so the app never shows while this read
 * is on its way. This hook fills the cover: its steps, or the read's failure by name.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";

import {
  AccountRestoreRepository,
  GROUP_RESTORE_CHANGED,
  type RestorePath,
} from "@/data/repositories/AccountRestoreRepository";
import { OWN_HANDOVER_CHANGED } from "@/data/repositories/OwnHandoverRepository";
import { logger } from "@/infrastructure/logger";
import { useNetworkStatus } from "@/infrastructure/sync/connection/useNetworkStatus";
import { watchUpdating } from "@/infrastructure/sync/connection/updatingSignal";
import {
  accountRestoreView,
  readsOnUsersChanged,
  restoreCoverView,
  restoreReadFor,
  type RestoreCoverView,
  type RestoreRead,
  type StampedRestoreRead,
} from "@/shared/accountRestoreState";
import { restoreContinueFailed, type FriendlyError } from "@/shared/errorMessages";
import { authStore } from "@/state/stores/authStore";
import { useInfra } from "./useInfraReactivity";

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

/**
 * The topics after which a fact may have moved, each emitted by the commit that moved it: every
 * restore fact's own writer; and the account's own users row (its profile state) — read only
 * while a cover is shown, and only for this account (a write-lane read on every
 * users_changed of every account, for the life of the app, was the cost of a cover nobody saw).
 */
const RESTORE_TOPIC = GROUP_RESTORE_CHANGED;

/**
 * How often the shown cover re-reads the clock: half of `PROFILE_ASK_GRACE_MS`, so a profile
 * row names the device to open within a few seconds of its grace. Renames only.
 */
const RESTORE_CLOCK_TICK_MS = 5_000;

export function useAccountRestore(path: RestorePath | null): {
  view: RestoreCoverView | null;
  continuePastFailure: () => void;
  /** Why the last "Continue" was not recorded, or null: the cover says so and keeps the button. */
  continueError: FriendlyError | null;
  /** Whether the network is there: the arrival screen says it waits for it when not. */
  online: boolean;
} {
  const infra = useInfra();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const net = useNetworkStatus();
  const online = net.isLoading || (net.isConnected && net.isInternetReachable);
  // Each read is stamped with the restore it was read for: only a read for the path named now is
  // drawn (`restoreReadFor`).
  const [stamped, setStamped] = useState<StampedRestoreRead>({
    forPath: null,
    read: { status: "unread" },
  });
  const read = restoreReadFor(path, stamped);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [updating, setUpdating] = useState(false);
  const [continueError, setContinueError] = useState<FriendlyError | null>(null);

  useEffect(() => {
    setContinueError(null);
    // Nothing is read, and nothing listened to, while no restore is open (every
    // member paid a fresh read on each foreground and restore event, for a cover nobody saw).
    if (!infra || !userId || !path) return;
    const setRead = (next: RestoreRead) => setStamped({ forPath: path, read: next });
    const repo = new AccountRestoreRepository(infra.db);
    let alive = true;
    // Whether a cover is being shown: only then does the account's own row matter.
    let active = false;
    let reading = false;
    let again = false;
    // What the header's signal says now: read as it stands, then on every change.
    let updatingNow = false;
    const readFacts = async (): Promise<void> => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const next = await repo.facts(userId, "fresh");
          if (!alive) return;
          const view = accountRestoreView(next, {
            nowMs: Date.now(),
            online: true,
            updating: updatingNow,
          });
          if (view.kind === "restored") {
            if (await repo.end(userId, "restored", Date.now())) logger.info("restore.completed");
            active = false;
            if (alive) setRead({ status: "read", facts: null });
          } else {
            active = next !== null;
            if (alive) setRead({ status: "read", facts: next });
          }
        } while (again && alive);
      } finally {
        reading = false;
      }
    };
    // Said by name, and shown by name (`RESTORE_READ_FAILED_VIEW`, with the way on): never taken
    // for "no restore", never retried on a timer. The next change event reads again.
    const fail = (err: unknown) => {
      logger.error("restore.read_failed", err instanceof Error ? err : new Error(String(err)));
      if (alive) setRead({ status: "failed" });
    };
    const offUpdating = watchUpdating(infra.emitter, next => {
      updatingNow = next;
      if (alive) setUpdating(next);
      // MUTATION: not read again — the last row waits for a fact that already fell.
      void readFacts().catch(fail);
    });
    readFacts().catch(fail);
    const offs = [
      offUpdating,
      infra.emitter.on(RESTORE_TOPIC, () => void readFacts().catch(fail)),
      // The join's ask for the root reached its sibling (the profile row may name it), a part of
      // its key package landed, a conversation it named was reconciled: the last row may move.
      infra.emitter.on(OWN_HANDOVER_CHANGED, () => void readFacts().catch(fail)),
      // MUTATION: read on every users_changed — a fresh write-lane read per profile write, for ever.
      infra.emitter.on("users_changed", payload => {
        if (!readsOnUsersChanged(active, payload, userId)) return;
        void readFacts().catch(fail);
      }),
    ];
    // The user's return (`onAppStanding`): a photo picked reads nothing again.
    const offForeground = onAppStanding(edge => {
      if (edge === "return") readFacts().catch(fail);
    });
    return () => {
      alive = false;
      for (const off of offs) off();
      offForeground();
    };
  }, [infra, userId, path]);

  // Only while a restore is shown: the clock renames a step (no answer yet, another device to
  // open); it ends nothing.
  const showing = read.status === "read" && read.facts !== null;
  useEffect(() => {
    if (!showing) return;
    const timer = setInterval(() => setNowMs(Date.now()), RESTORE_CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [showing]);

  const continuePastFailure = useCallback(() => {
    if (!infra || !userId) return;
    setContinueError(null);
    // The cover goes when the standing reads the restore ended (`GROUP_RESTORE_CHANGED`).
    void new AccountRestoreRepository(infra.db)
      .end(userId, "continued", Date.now())
      .then(ended => {
        if (ended) logger.warn("restore.continued_past_failure");
      })
      .catch(err => {
        logger.error(
          "restore.continue_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        // MUTATION: logged only — the button does nothing, and nothing says why.
        setContinueError(restoreContinueFailed);
      });
  }, [infra, userId]);

  return {
    view: path ? restoreCoverView(path, read, { nowMs, online, updating }) : null,
    continuePastFailure,
    continueError,
    online,
  };
}
