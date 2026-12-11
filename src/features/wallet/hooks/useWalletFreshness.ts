/**
 * Read a wallet screen's chain data again at its focus and foreground edges
 * (F18b). The rule is `WalletFreshness` (walletFreshness.ts): one read
 * per edge, an edge during a read in flight joins it, no timer.
 *
 * `read` is held in a ref: callers write it inline, and the focus effect must not
 * re-register on every render (each registration would be a focus of its own).
 */
import { useCallback, useEffect, useRef } from "react";
import { useFocusEffect } from "expo-router";
import { logger } from "@/infrastructure/logger";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { WalletFreshness, type FreshnessEdge } from "../walletFreshness";

export function useWalletFreshness(
  screen: string,
  read: (edge: FreshnessEdge) => Promise<unknown> | void,
): void {
  const readRef = useRef(read);
  readRef.current = read;
  const ctlRef = useRef<WalletFreshness | null>(null);
  if (ctlRef.current === null) {
    ctlRef.current = new WalletFreshness(
      screen,
      async edge => {
        await readRef.current(edge);
      },
      {
        info: (event, fields) => logger.info(event, fields),
        warn: (event, fields) => logger.warn(event, fields),
      },
    );
  }
  const ctl = ctlRef.current;

  useFocusEffect(
    useCallback(() => {
      void ctl.focus();
      return () => ctl.blur();
    }, [ctl]),
  );

  // The user's leave and return (`onAppStanding`): a held excursion (a photo picker, the
  // camera) is neither, and reads nothing again.
  useEffect(
    () =>
      onAppStanding(edge => {
        void ctl.appState(edge === "return" ? "active" : "background");
      }),
    [ctl],
  );
}
