/**
 * Run something once the modal this hook belongs to has finished closing.
 *
 * A screen pushed while a native modal is still dismissing is drawn under it on iOS and
 * shows black ("View plans" from Create Group). iOS says when the
 * dismissal ended (`Modal` `onDismiss`); the work waits for it there. Android's `onDismiss`
 * is not called, and its modal is gone when `visible` turns false, so the work runs on the
 * next tick.
 *
 * Usage: pass `onDismiss` to the modal, call `then(work)` right before closing it.
 */
import { useCallback, useRef } from "react";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";

export function useAfterModalDismiss(): {
  onDismiss: () => void;
  then: (work: () => void) => void;
} {
  const pending = useRef<(() => void) | null>(null);
  const onDismiss = useCallback(() => {
    const work = pending.current;
    pending.current = null;
    logger.info("modal.after_dismiss", { pending: work !== null });
    work?.();
  }, []);
  const then = useCallback((work: () => void) => {
    logger.info("modal.after_dismiss_queued", { platform: Platform.OS });
    if (Platform.OS === "ios") pending.current = work;
    else setTimeout(work, 0);
  }, []);
  return { onDismiss, then };
}
