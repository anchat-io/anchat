import { useEffect, useState } from "react";
import { logger } from "@/infrastructure/logger";
import { status, subscribePermissionChanges } from "./permissions";
import type { PermissionKind, PermissionStatus } from "./types";

/**
 * A permission's status for a screen: `null` while the first read is in flight,
 * then the OS's answer, kept current by changes (a request, a grant made in
 * Settings). Reading never shows a prompt.
 */
export function usePermissionStatus(kind: PermissionKind): PermissionStatus | null {
  const [current, setCurrent] = useState<PermissionStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Listen first, so a change that lands during the first read is not lost.
    const off = subscribePermissionChanges(change => {
      if (change.kind === kind && !cancelled) setCurrent(change.status);
    });
    status(kind).then(
      read => {
        if (!cancelled) setCurrent(read);
      },
      err => logger.error("permissions.status_unreadable", { kind, err: String(err) }),
    );
    return () => {
      cancelled = true;
      off();
    };
  }, [kind]);

  return current;
}
