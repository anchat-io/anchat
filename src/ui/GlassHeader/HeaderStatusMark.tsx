/**
 * The mark at the start of the header's status pill (ST-1; owner): nothing while connected (the location alone), the small muted spinner in every
 * other state (reconnecting, offline, catching up). No dots.
 */
import React from "react";
import { StyleSheet } from "react-native";
import type { ConnectionStatusMode } from "@/infrastructure/sync/connection/useConnectionStatusLabel";
import { Spinner } from "@/ui/motion";
import { statusMarkOf } from "./headerStatus";

const SPINNER_LABEL: Record<ConnectionStatusMode, string> = {
  ok: "",
  reconnecting: "Reconnecting",
  offline: "Offline",
  updating: "Updating",
};

export function HeaderStatusMark({ mode }: { mode: ConnectionStatusMode }) {
  if (statusMarkOf(mode) === "none") return null;
  return (
    <Spinner size={12} tone="muted" style={styles.mark} accessibilityLabel={SPINNER_LABEL[mode]} />
  );
}

const styles = StyleSheet.create({
  mark: {
    marginRight: 6,
    width: 12,
    height: 12,
  },
});
