/**
 * Says once how long a screen took from mount to everything it shows being
 * there: `<event> { ms, warm, ...extra }`.
 *
 * `isWarm` is read ONCE, in the first render: whether the background warm had
 * completed before this screen mounted is a fact about the mount, and a warm
 * that completes later must not rewrite it. The line is written from an effect,
 * never in render, and once per mount.
 */

import { useEffect, useRef, useState } from "react";
import { logger } from "@/infrastructure/logger";
import { firstPaintFields } from "@/shared/warm/firstPaint";

export function useFirstPaintLog(
  event: "wallet.first_paint" | "profile.first_paint",
  painted: boolean,
  isWarm: () => boolean,
  extra?: Record<string, unknown>,
): void {
  const [mountedAt] = useState(() => performance.now());
  const [warm] = useState(isWarm);
  const said = useRef(false);
  useEffect(() => {
    if (!painted || said.current) return;
    said.current = true;
    logger.info(event, { ...firstPaintFields(mountedAt, performance.now(), warm), ...extra });
    // `extra` describes the moment of the paint; it is read there and is not a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [painted]);
}
