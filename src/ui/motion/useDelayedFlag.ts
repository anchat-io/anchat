/**
 * `flag`, shown only once it has held for `showAfter` (300 ms) and then kept at
 * least `holdFor` (400 ms). Every spinner waits through this (`delayedFlag.ts`).
 */
import { useEffect, useRef, useState } from "react";
import { motion } from "@/ui/theme/motion";
import { DelayedFlag } from "./delayedFlag";

export function useDelayedFlag(
  flag: boolean,
  showAfter: number = motion.spinner.showAfter,
  holdFor: number = motion.spinner.holdFor,
): boolean {
  const [shown, setShown] = useState(false);
  const gate = useRef<DelayedFlag | null>(null);

  useEffect(() => {
    const created = new DelayedFlag({ showAfter, holdFor, onChange: setShown });
    gate.current = created;
    setShown(false);
    return () => {
      created.dispose();
      gate.current = null;
    };
  }, [showAfter, holdFor]);

  useEffect(() => {
    gate.current?.set(flag);
  }, [flag, showAfter, holdFor]);

  return shown;
}
