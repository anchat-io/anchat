/**
 * ST-2's rows, pure so a spec holds what each state says. Absent is never a
 * zero: a waiting count not read yet has no row, exactly like nothing waiting.
 */

import type { ConnectionStatusMode } from "@/infrastructure/sync/connection/useConnectionStatusLabel";

export interface ConnectionRow {
  value: string;
  status: "active" | "warning" | "inactive";
}

/** The Connection row for the socket's mode (a catch-up is connected). */
export function connectionRow(mode: ConnectionStatusMode): ConnectionRow {
  switch (mode) {
    case "ok":
    case "updating":
      return { value: "CONNECTED", status: "active" };
    case "reconnecting":
      return { value: "RECONNECTING…", status: "warning" };
    case "offline":
      return { value: "OFFLINE", status: "inactive" };
  }
}

/** The Waiting to send row's value, or `null` for no row (nothing waiting, or not read yet). */
export function waitingRowValue(count: number | null): string | null {
  if (count === null || count <= 0) return null;
  return count === 1 ? "1 ITEM" : `${count} ITEMS`;
}

/**
 * The pill under the globe: "Connected to the Orama network" only while connected (a
 * catch-up is connected), otherwise the header's own words for the state (`label` of
 * `useConnectionStatusLabel`), so "offline" and "connected" never read the same.
 */
export function networkPillText(mode: ConnectionStatusMode, headerLabel: string): string {
  return mode === "ok" || mode === "updating" ? "Connected to the Orama network" : headerLabel;
}
