/**
 * The trial welcome, wired to the app. The decision is
 * `trialWelcomeVerdict`; this reads what it needs from where each fact lives:
 *
 *   - the welcome: the phone store, per account (`pendingWelcome`), re-read when the
 *     claim queues one;
 *   - the account and the surfaces: the auth store, `useDeviceServing`,
 *     `admissionCover`, `useAppLockActive`, the call store and the route;
 *   - the permissions step: the account's mark on this install (`isPermissionsSetupDone`),
 *     asked only once everything else says yes, and asked again each time that
 *     becomes true, so a step finished since is seen.
 *
 * A mark or a welcome that cannot be read is logged loudly and keeps the sheet
 * down; it is never read as "nothing to show" silently.
 *
 * It also says when the screen is the user's with no trial welcome up
 * (`screenReady`), for the store builds' free-trial welcome, which decides its
 * own content (`IntroOfferWelcome`, payment channel) but shows at this moment.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useSegments } from "expo-router";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

import { selectHasActiveCall, useCallStore } from "@/calling/state/callStore";
import {
  isPermissionsSetupDone,
  subscribePermissionsSetupMark,
} from "@/features/permissions/setupMark";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import { admissionCover } from "@/infrastructure/crypto/admissionCover";
import { useLinkArrival } from "@/features/deviceLink/linkArrival";
import { logger } from "@/infrastructure/logger";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { useDeviceServing } from "@/providers/useDeviceServing";
import { authStore } from "@/state/stores/authStore";
import {
  dismissWelcome,
  readPendingWelcomeOrErase,
  subscribePendingWelcome,
  type PendingWelcome,
} from "./pendingWelcome";
import { isChatListRoute, trialWelcomeVerdict, type WelcomeVerdict } from "./trialWelcomeDecision";

/**
 * One snapshot of the auth store, so the account the device is judged for
 * (`userId`) and the account the welcome is kept for (`rootId`) can never come
 * from two frames of a switch.
 */
function readAuth() {
  return authStore.getState();
}

/** The welcome of the active account, re-read whenever the claim queues or a dismissal clears one. */
function usePendingWelcome(rootId: string | null): PendingWelcome | null {
  const [state, setState] = useState<{ rootId: string | null; pending: PendingWelcome | null }>({
    rootId: null,
    pending: null,
  });

  useEffect(() => {
    if (!rootId) return;
    let cancelled = false;
    const load = () => {
      readPendingWelcomeOrErase(rootId, phoneStorage).then(
        pending => {
          if (!cancelled) setState({ rootId, pending });
        },
        err => {
          logger.error("trialWelcome.pending_unreadable", { err: String(err) });
          if (!cancelled) setState({ rootId, pending: null });
        },
      );
    };
    load();
    const off = subscribePendingWelcome(changed => {
      if (changed === rootId) load();
    });
    return () => {
      cancelled = true;
      off();
      // A welcome is trusted only after it was read for the account that is active.
      setState({ rootId: null, pending: null });
    };
  }, [rootId]);

  return state.rootId === rootId ? state.pending : null;
}

/**
 * The permissions mark, read only while it is the one fact left to learn, and
 * read again when the step writes it: the step is drawn over the chat list, so
 * the first read may come while it is still up.
 */
function usePermissionsDone(askNow: boolean, rootId: string | null): boolean {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!askNow || !rootId) {
      setDone(false);
      return;
    }
    let cancelled = false;
    const read = () =>
      isPermissionsSetupDone(rootId).then(
        value => {
          if (!cancelled) setDone(value);
        },
        err => {
          logger.error("trialWelcome.permissions_mark_unreadable", { err: String(err) });
          if (!cancelled) setDone(false);
        },
      );
    void read();
    // MUTATION: drop this → the welcome waits for a route change.
    const off = subscribePermissionsSetupMark(() => void read());
    return () => {
      cancelled = true;
      off();
    };
  }, [askNow, rootId]);
  return done;
}

interface TrialWelcome {
  verdict: WelcomeVerdict;
  /** "Got it". */
  dismiss: () => void;
  /** The accounts the screen is judged for, from one auth snapshot. */
  userId: string | null;
  rootId: string | null;
  /**
   * The screen is the user's (the same facts as the verdict, the permissions
   * step included) and no trial welcome is up. Read only when `surfaceWanted`.
   */
  screenReady: boolean;
}

/**
 * `surfaceWanted`: another welcome waits for this moment (the store builds'),
 * so the permissions mark is asked even when no trial welcome is pending.
 */
export function useTrialWelcome(surfaceWanted: boolean): TrialWelcome {
  const segments = useSegments();
  const { userId, rootId, status } = useSyncExternalStore(authStore.subscribe, readAuth, readAuth);
  const deviceServing = useDeviceServing(userId || undefined);
  const standing = useThisDeviceStanding();
  const link = useLinkArrival();
  const appCovered = useAppLockActive();
  const callActive = useCallStore(selectHasActiveCall);
  const pending = usePendingWelcome(rootId ?? null);

  const covered = appCovered || admissionCover(status, standing, link) !== null;
  const onChatList = isChatListRoute(segments);
  const surfaceFree = deviceServing && !covered && !callActive && onChatList;
  const otherwiseReady = (pending !== null || surfaceWanted) && surfaceFree;
  const permissionsDone = usePermissionsDone(otherwiseReady, rootId ?? null);

  const verdict = trialWelcomeVerdict({
    pending,
    deviceServing,
    covered,
    callActive,
    onChatList,
    permissionsDone,
  });

  const shown = verdict.show ? verdict.welcome : null;
  const dismiss = useCallback(() => {
    if (!rootId || !shown) return;
    logger.info("trialWelcome.dismissed", { kind: shown.kind });
    // The welcome stays up when the write fails: it is owed until it is cleared.
    dismissWelcome(rootId, shown, phoneStorage).catch(err => {
      logger.error("trialWelcome.dismiss_failed", { err: String(err) });
    });
  }, [rootId, shown]);

  return {
    verdict,
    dismiss,
    userId: userId || null,
    rootId: rootId ?? null,
    screenReady: surfaceWanted && surfaceFree && permissionsDone && !verdict.show,
  };
}
