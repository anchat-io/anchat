/**
 * Network Status Drawer
 * Bottom drawer displaying AnChat network status (the same look, real rows).
 *
 * Every row says what the phone knows, and nothing is asked of the network for it:
 * - Connection: the app's own socket (`useConnectionStatusLabel`: connected, reconnecting,
 *   offline), with the last sync under it (`useLastSync`, the newest `last_synced_at`);
 * - Post-quantum E2E encryption, which is always on;
 * - Orama proxy and Proxy location (with copy), as before.
 *
 * The pill under the globe says "Connected to the Orama network" only while connected, and the
 * header's words for the state otherwise (two facts never share one look). The globe follows the state (`NetworkGraph`) and
 * runs only while the drawer is shown.
 */

import { useTheme } from "@/ui/theme";
import { motion } from "@/ui/theme/motion";
import { fireHaptic, ReduceMotion } from "@/ui/motion";
import { AppModal } from "@/ui";
import React, { useState, useEffect } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import NetworkGraph, { type NetworkGraphState } from "./NetworkGraph";
import StatusLine from "./StatusLine";
import * as Clipboard from "expo-clipboard";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import {
  useConnectionStatusLabel,
  type ConnectionStatusMode,
} from "@/infrastructure/sync/connection/useConnectionStatusLabel";
import { LAST_SYNC_REREAD_MS, useLastSync } from "@/presentation/hooks/useLastSync";
import { lastSyncLabel } from "@/presentation/hooks/lastSync";
import { connectionRow, networkPillText } from "./networkStatusRows";

interface NetworkStatusDrawerProps {
  visible: boolean;
  onClose: () => void;
  location?: string;
}

/** The globe's state for the connection's mode: a catch-up is connected. */
function graphStateOf(mode: ConnectionStatusMode): NetworkGraphState {
  return mode === "offline" ? "offline" : mode === "reconnecting" ? "reconnecting" : "connected";
}

/** How long "Copied" stays. */
const COPIED_FOR_MS = 2000;

export function NetworkStatusDrawer({
  visible,
  onClose,
  location = "NYÍREGYHÁZA • HUNGARY",
}: NetworkStatusDrawerProps) {
  const { theme } = useTheme();
  const [showCopied, setShowCopied] = useState(false);
  const { mode, label: statusLabel } = useConnectionStatusLabel();
  const lastSync = useLastSync(visible);
  // The label counts minutes: the clock it is read against moves with each re-read, and on
  // the same interval while the drawer is shown, so "5 min ago" ages with nothing new synced.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (lastSync !== undefined) setNow(Date.now());
  }, [lastSync]);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), LAST_SYNC_REREAD_MS);
    return () => clearInterval(timer);
  }, [visible]);

  useEffect(() => {
    if (!visible) {
      setShowCopied(false);
    }
  }, [visible]);

  const handleCopyLocation = async () => {
    await Clipboard.setStringAsync(location);
    fireHaptic("success");
    setShowCopied(true);
    setTimeout(() => {
      setShowCopied(false);
    }, COPIED_FOR_MS);
  };

  const connection = connectionRow(mode);
  // The pill's colour follows its words, as the header's label does: the brand while
  // connected, amber while reconnecting, the error colour offline (hex, for the alphas below).
  const pillColor =
    connection.status === "active"
      ? theme.colors.primary
      : connection.status === "warning"
        ? theme.colors.warning
        : theme.colors.error;

  return (
    <AppModal visible={visible} onClose={onClose} title="Status">
      {/* Network Graph */}
      <View style={styles.graphSection}>
        <NetworkGraph state={graphStateOf(mode)} active={visible} />
        <View
          style={[
            styles.nodePill,
            { backgroundColor: `${pillColor}1A`, borderColor: `${pillColor}59` },
          ]}
        >
          <View style={[styles.nodeDot, { backgroundColor: pillColor, shadowColor: pillColor }]} />
          <Text style={[styles.nodePillText, { color: pillColor }]}>
            {networkPillText(mode, statusLabel)}
          </Text>
        </View>
      </View>

      {/* Status Lines */}
      <View style={styles.statusContainer}>
        <StatusLine
          label="CONNECTION"
          value={connection.value}
          // Absent until read: no line, never a made-up time.
          detail={lastSync === undefined ? undefined : lastSyncLabel(lastSync, now)}
          status={connection.status}
          animated={connection.status === "active"}
          icon={Platform.OS === "android" ? "globe" : "network"}
        />

        <StatusLine
          label="POST-QUANTUM E2E ENCRYPTION"
          value="ACTIVE"
          status="active"
          animated
          icon="lock.fill"
        />

        <StatusLine
          label="ORAMA PROXY"
          value="ACTIVE"
          status="active"
          animated
          icon="shield.fill"
        />

        <StatusLine
          label="PROXY LOCATION"
          value={location}
          status="active"
          valueColor={theme.colors.text}
          icon="mappin"
          onCopy={handleCopyLocation}
        />
      </View>

      {/* Copied Overlay */}
      {showCopied && (
        <Animated.View
          entering={FadeIn.duration(motion.duration.normal).reduceMotion(ReduceMotion.System)}
          exiting={FadeOut.duration(motion.duration.fast).reduceMotion(ReduceMotion.System)}
          style={[styles.copiedOverlay, { backgroundColor: "rgba(0,0,0,0.8)" }]}
        >
          <Text style={styles.copiedText}>Copied</Text>
        </Animated.View>
      )}
    </AppModal>
  );
}

const styles = StyleSheet.create({
  graphSection: {
    paddingHorizontal: 24,
    marginBottom: 24,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  // The pill's fill, border, dot and label are one colour at four opacities, so
  // they take it from the theme at render rather than each carrying its own
  // literal here -- see the note in StatusLine on why the status page reads the
  // brand accent from a single place.
  nodePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 8,
  },
  nodeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 1,
    shadowRadius: 4,
  },
  nodePillText: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.8,
    textTransform: "uppercase",
  },
  statusContainer: {
    paddingHorizontal: 20,
    marginBottom: 12,
  },
  copiedOverlay: {
    position: "absolute",
    top: "40%",
    alignSelf: "center",
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 20,
    zIndex: 1000,
  },
  copiedText: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "600",
  },
});
