/**
 * The "Set up your phone" step, wired to the app. The
 * decision is `permSetupVerdict`; this reads each fact from where it already
 * lives and writes the account's mark when the owner continues — or at once when
 * there is nothing to ask (every permission already granted or not on this
 * platform), so the step never shows for nothing.
 *
 * The mark is the ACCOUNT's on this install (`setupMark`, by rootId): a second
 * account on the phone is shown the step too. The cards are read as soon as an
 * account is signed in with its mark unseen — under the arrival cover too — and
 * read again on every permission change and on return to the app, so the step
 * is ready the moment the cover drops, with no app frame between.
 *
 * The cards decide only until the step is first shown for the account: the hook
 * latches "shown once" per rootId (`shownLatchStore`, a module store: a cover
 * that unmounts the gate's tree does not reset it; a sign-out or a switch
 * clears it) and from then on the
 * step stays up while the owner grants its prompts — every one granted is not
 * "nothing to ask" any more (it closed itself before Continue).
 * A cover, a call or the App Lock screen still take it down for the moment; it
 * comes back after. Only Continue ends it. Another account starts unlatched.
 *
 * Continue is the only answer, and it always works: a permission left unasked
 * keeps its one-time OS prompt for the action that needs it. A mark that cannot
 * be written is logged loudly and the step stays down for this process; it
 * cannot be promised for the next launch, and the log says so.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { usePathname } from "expo-router";

import { useLocalFirstBootstrap } from "@/providers/useLocalFirstBootstrap";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { admissionCover } from "@/infrastructure/crypto/admissionCover";
import { useLinkArrival } from "@/features/deviceLink/linkArrival";
import { selectHasActiveCall, useCallStore } from "@/calling/state/callStore";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import {
  status as permissionStatus,
  subscribePermissionChanges,
  type PermissionKind,
  type PermissionStatus,
} from "@/infrastructure/permissions";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import {
  permSetupVerdict,
  setupCardsNeed,
  shownOnceFor,
  type SetupCards,
  type SetupMark,
  type SetupVerdict,
} from "./permSetupDecision";
import { shownLatchStore, useShownLatch } from "./shownLatchStore";
import { setupCardsFor } from "./setupCardList";
import { isPermissionsSetupDone, markPermissionsSetupDone } from "./setupMark";

export const APP_LOCK_ROUTE = "/settings/app-lock";

function readAuth() {
  return authStore.getState();
}

/** The permission cards the step shows on this platform: App Lock is not asked of the OS. */
const PERMISSION_CARDS: PermissionKind[] = setupCardsFor(Platform.OS).filter(
  (id): id is PermissionKind => id !== "appLock",
);

/** The account's mark: read for each account, `unknown` until it is (or if it cannot be). */
function usePermSetupMark(rootId: string | null) {
  const [state, setState] = useState<{ rootId: string | null; mark: SetupMark }>({
    rootId: null,
    mark: "unknown",
  });

  useEffect(() => {
    if (!rootId) return;
    let cancelled = false;
    isPermissionsSetupDone(rootId).then(
      done => {
        if (!cancelled) setState({ rootId, mark: done ? "seen" : "unseen" });
      },
      err => {
        // Unknown, not "unseen": the owner may well have been through it already.
        logger.error("permSetup.mark_unreadable", { err: String(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rootId]);

  const markSeen = useCallback(
    (why: "answered" | "nothing_to_ask") => {
      if (!rootId) return;
      setState({ rootId, mark: "seen" });
      logger.info(why === "answered" ? "permSetup.answered" : "permSetup.nothing_to_ask");
      markPermissionsSetupDone(rootId).catch(err => {
        logger.error("permSetup.mark_write_failed", { err: String(err) });
      });
    },
    [rootId],
  );

  return { mark: state.rootId === rootId ? state.mark : ("unknown" as const), markSeen };
}

/**
 * Whether the permission cards ask anything, read while `active` (signed in, mark unseen) and
 * again on every permission change and return to the app. `unknown` until every card is read.
 */
function usePermissionCardsNeed(active: boolean): SetupCards {
  const [cards, setCards] = useState<SetupCards>("unknown");
  useEffect(() => {
    if (!active) {
      setCards("unknown");
      return;
    }
    let cancelled = false;
    let reads = 0;
    const read = () => {
      const mine = ++reads;
      Promise.all(PERMISSION_CARDS.map(kind => permissionStatus(kind))).then(
        (statuses: PermissionStatus[]) => {
          if (!cancelled && mine === reads) setCards(setupCardsNeed(statuses));
        },
        err => {
          // Not read is not "nothing to ask": the step waits for the next read.
          logger.error("permSetup.cards_unreadable", { err: String(err) });
          if (!cancelled && mine === reads) setCards("unknown");
        },
      );
    };
    read();
    const offPermissions = subscribePermissionChanges(() => read());
    const foreground = AppState.addEventListener("change", next => {
      if (next === "active") read();
    });
    return () => {
      cancelled = true;
      offPermissions();
      foreground.remove();
    };
  }, [active]);
  return cards;
}

interface PermSetupGate {
  verdict: SetupVerdict;
  /** Continue: the owner has been through the step. */
  finish: () => void;
  /** The App Lock card: the existing setup, with the step down while it is open. */
  openAppLock: () => void;
}

export function usePermSetupGate(): PermSetupGate {
  const router = useGuardedRouter();
  const pathname = usePathname();
  const { userId, rootId, status } = useSyncExternalStore(authStore.subscribe, readAuth, readAuth);
  const { live } = useLocalFirstBootstrap(userId || undefined);
  const standing = useThisDeviceStanding();
  const link = useLinkArrival();
  const appCovered = useAppLockActive();
  const callActive = useCallStore(selectHasActiveCall);
  const signedIn = status === "authenticated" && !!userId;
  const { mark, markSeen } = usePermSetupMark(rootId ?? null);
  const cards = usePermissionCardsNeed(signedIn && mark === "unseen");
  const latch = useShownLatch();
  const shownOnce = shownOnceFor(latch, rootId ?? null);

  const verdict = permSetupVerdict({
    signedIn,
    mark,
    cards,
    shownOnce,
    member: live && standing?.kind === "member",
    admissionCover: admissionCover(status, standing, link) !== null,
    appCovered,
    callActive,
    onAppLockScreen: pathname.startsWith(APP_LOCK_ROUTE),
  });

  // Shown once for this account: from now on the cards no longer decide, only Continue ends it.
  const shown = verdict.show;
  useEffect(() => {
    shownLatchStore.record(rootId ?? null, shown);
  }, [shown, rootId]);

  const reason = verdict.show ? null : verdict.reason;
  // Nothing to ask on this phone: the account's mark is written, and the step never shows.
  // The verdict names it only while the step was never shown (`shownOnce`).
  useEffect(() => {
    if (reason === "nothing_to_ask") markSeen("nothing_to_ask");
  }, [reason, markSeen]);
  // Why it is down, said once per change of reason — never per render.
  useEffect(() => {
    if (reason !== null) logger.info("permSetup.hidden", { reason });
  }, [reason]);

  const finish = useCallback(() => markSeen("answered"), [markSeen]);
  const openAppLock = useCallback(() => router.push(APP_LOCK_ROUTE), [router]);

  return { verdict, finish, openAppLock };
}
