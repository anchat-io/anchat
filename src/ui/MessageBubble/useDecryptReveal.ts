/**
 * Whether the bubble is revealing its text now (I-6, `decryptReveal.ts`).
 *
 * The bubble passes `decrypt_pending` alone. The value of the render before is
 * held in a ref (the first render's own value, so a mount never reveals); the
 * change true → false takes one of the shared reveal slots for `REVEAL_MS`.
 * Under reduced motion nothing plays: the text appears.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { useReducedMotion } from "@/ui/motion";
import { REVEAL_MS, revealSlots, revealsOnChange } from "./decryptReveal";

export function useDecryptReveal(decryptPending: boolean): boolean {
  const reduced = useReducedMotion();
  const wasPending = useRef(decryptPending);
  const [revealing, setRevealing] = useState(false);

  // A layout effect: its state update renders again before the frame paints, so
  // the first frame after `decrypt_pending` turns false is already the scramble's.
  useLayoutEffect(() => {
    const was = wasPending.current;
    wasPending.current = decryptPending;
    if (reduced || !revealsOnChange(was, decryptPending)) return;
    if (!revealSlots.take()) return;
    let given = false;
    const end = () => {
      if (given) return;
      given = true;
      revealSlots.give();
      setRevealing(false);
    };
    setRevealing(true);
    const timer = setTimeout(end, REVEAL_MS);
    return () => {
      clearTimeout(timer);
      end();
    };
  }, [decryptPending, reduced]);

  return revealing;
}
