/**
 * AlertProvider — the one host of the app's alert.
 *
 * Mounted once at the root (AppProviders). It registers with `@/shared/alert`,
 * so `showAlert(...)` from anywhere — a screen, a hook, a service, an outbox
 * failure handler — is drawn here as the themed alert on Android. On iOS
 * `showAlert` shows the system alert itself and never reaches this host,
 * which is mounted on both regardless.
 *
 * Alerts are shown ONE AT A TIME, in the order asked. The next one is mounted
 * only once the one before is gone from the screen (its modal's dismissal
 * ended), and a button's action runs at that moment too: a screen pushed, or
 * another modal presented, while a modal is still dismissing is drawn under it
 * on iOS and shows black (the same fact `useAfterModalDismiss` waits for).
 *
 * While an in-tree cover is up (the app lock, the removed-device or admission
 * screen), only an alert asked `aboveCover` is drawn; the others wait
 * in the queue and appear when the cover lowers.
 *
 * `useAlert().showAlert` is the same function, for components that prefer a hook.
 */

import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  ReactNode,
} from "react";
import { ThemedAlert } from "@/ui/ThemedAlert";
import {
  registerAlertHost,
  showAlert,
  type AlertButton,
  type AlertOptions,
  type AlertRequest,
} from "@/shared/alert";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";

interface AlertContextValue {
  showAlert: (
    title: string,
    message?: string,
    buttons?: AlertButton[],
    options?: AlertOptions,
  ) => void;
}

const AlertContext = createContext<AlertContextValue | null>(null);

const CONTEXT_VALUE: AlertContextValue = { showAlert };

/** The alert to draw now: the one closing, else the first a cover lets through. */
function activeOf(
  queue: AlertRequest[],
  closingId: number | null,
  covered: boolean,
): AlertRequest | undefined {
  if (closingId !== null) return queue.find(a => a.id === closingId);
  return covered ? queue.find(a => a.options.aboveCover) : queue[0];
}

export function AlertProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<AlertRequest[]>([]);
  const [closingId, setClosingId] = useState<number | null>(null);
  const covered = useAppLockActive();

  const enqueue = useCallback((request: AlertRequest) => {
    setQueue(prev => [...prev, request]);
  }, []);

  // Unregister THIS provider's own host on unmount, so a stale tree's teardown
  // can never drop a surviving provider's registration.
  useEffect(() => registerAlertHost(enqueue), [enqueue]);

  const active = activeOf(queue, closingId, covered);
  const activeId = active?.id ?? null;

  const handleDismiss = useCallback(() => {
    if (activeId !== null) setClosingId(activeId);
  }, [activeId]);

  const handleClosed = useCallback(
    (button: AlertButton | null) => {
      if (activeId === null) return;
      const closed = active;
      setQueue(prev => prev.filter(a => a.id !== activeId));
      setClosingId(null);
      // ThemedAlert has run the button's own onPress; closed without a button
      // is React Native's onDismiss.
      if (button === null) closed?.options.onDismiss?.();
    },
    [activeId, active],
  );

  return (
    <AlertContext.Provider value={CONTEXT_VALUE}>
      {children}
      {active && (
        <ThemedAlert
          key={active.id}
          visible={closingId !== active.id}
          title={active.title}
          message={active.message}
          buttons={active.buttons}
          dismissable={active.options.cancelable !== false}
          aboveCover={active.options.aboveCover === true}
          onDismiss={handleDismiss}
          onClosed={handleClosed}
        />
      )}
    </AlertContext.Provider>
  );
}

export function useAlert(): AlertContextValue {
  const context = useContext(AlertContext);
  if (!context) {
    throw new Error("useAlert must be used within an AlertProvider");
  }
  return context;
}
