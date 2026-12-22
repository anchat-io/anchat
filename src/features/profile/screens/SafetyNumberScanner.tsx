/**
 * The camera half of verification.
 *
 * A full-screen overlay rather than a route: it is a momentary act inside the
 * verification screen, and pushing a route would let the user land here with
 * the back stack pointing somewhere that no longer has the contact in context.
 *
 * THE PERMISSION PROMPT IS THE OS DIALOG, AND NOTHING PRECEDES IT
 *
 * `requestPermission()` IS the system alert. An explanatory screen in front of
 * it asks the same question twice — once in our words, once in the OS's — and
 * the first ask buys nothing here: the user arrived by pressing "Scan their
 * code", so there is no context left to establish. The request therefore fires
 * as soon as this mounts.
 *
 * A screen of our own appears in exactly one case: the OS will not ask again.
 * Then the dialog is never coming, and the only way forward is Settings — so
 * that is the screen that says so, with a button that opens them.
 *
 * ONE SCAN, THEN STOP. `handled` latches on the first decode. A camera fires
 * `onScanned` continuously while a code is in frame — without the latch
 * a single QR produces a stream of verification attempts, and the user sees a
 * result dialog behind a result dialog behind a result dialog.
 *
 * Frames that are not a code we understand are IGNORED here, not reported. A
 * camera pointed at a room reads posters, receipts and wifi codes; surfacing
 * each as a failure would bury the outcome that matters. The screen that owns
 * this decides what to say — see `describeScanOutcome`.
 *
 * The screen stays on while the camera shows, for a while after each touch
 * (`useCodeOnScreen`): lining up two phones is slow, and a screen that sleeps
 * meanwhile ends the scan.
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import React, { useCallback, useEffect, useRef } from "react";
import { Linking, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { qrChannel } from "@/channels/qr";
import { useTheme } from "@/ui/theme";
import { logger } from "@/infrastructure/logger";
import { request, usePermissionStatus } from "@/infrastructure/permissions";
import { useCodeOnScreen } from "@/shared/hooks/useCodeOnScreen";

/** What the scanner says when its subject is the safety number: the original wording, unchanged. */
const SAFETY_NUMBER_WORDS = {
  instruction: "Point the camera at the code on your contact's phone.",
  deniedAlternative: "or go back and compare the number by reading it out instead.",
};

interface Props {
  onScanned: (text: string) => void;
  onCancel: () => void;
  /**
   * What the scan is for, when it is not the safety number (the friend code):
   * the line over the camera, and what to do instead when the camera is off. The
   * permission handling is the same for every scan: one component, one prompt.
   */
  words?: { instruction: string; deniedAlternative: string };
  /**
   * Whether a decoded text is one this scan is for. A text that is not is IGNORED
   * without spending the one scan (a camera pointed at a poster keeps looking);
   * absent, every text is taken, as the safety number always did.
   */
  accepts?: (text: string) => boolean;
}

export function SafetyNumberScanner({
  onScanned,
  onCancel,
  words = SAFETY_NUMBER_WORDS,
  accepts,
}: Props) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const permission = usePermissionStatus("camera");
  const handled = useRef(false);
  const asked = useRef(false);
  // MUTATION: not held — the screen sleeps while two phones are lined up.
  const touched = useCodeOnScreen(permission?.state === "granted", "code-scanner");

  useEffect(() => {
    // Opening the scanner is the action that needs the camera, so a prompt never
    // spent is spent here. Once per mount: the status changes as the request
    // resolves, and without the latch that re-entry would ask again.
    if (asked.current || permission?.state !== "undetermined") return;
    asked.current = true;
    request("camera").catch(err =>
      logger.error("safetyNumberScanner.camera_request_failed", { err: String(err) }),
    );
  }, [permission]);

  const handleScan = useCallback(
    (data: string) => {
      if (handled.current) return;
      if (accepts && !accepts(data)) return;
      handled.current = true;
      onScanned(data);
    },
    [onScanned, accepts],
  );

  // Permission still resolving, or the OS dialog is on screen over this. Both
  // are momentary and neither is a state worth captioning.
  if (!permission || permission.state === "undetermined") {
    return <View style={[styles.fill, { backgroundColor: theme.colors.background }]} />;
  }

  if (permission.state !== "granted") {
    return (
      <View style={[styles.fill, styles.centered, { backgroundColor: theme.colors.background }]}>
        <Text style={[styles.message, { color: theme.colors.text }]}>
          {permission.state === "denied" && !permission.canAskAgain
            ? `Camera access is off for AnChat, and the system will not ask again. Turn it on in Settings to scan — ${words.deniedAlternative}`
            : `Camera access is off for AnChat. Turn it on in Settings to scan — ${words.deniedAlternative}`}
        </Text>
        <View style={styles.buttonRow}>
          <TouchableOpacity
            style={[styles.button, { backgroundColor: theme.colors.primary }]}
            onPress={() => {
              beginAppExcursion("settings");
              void Linking.openSettings();
            }}
          >
            <Text style={[styles.buttonText, { color: theme.colors.background }]}>
              Open Settings
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.button, styles.buttonGhost, { borderColor: theme.colors.border }]}
            onPress={onCancel}
          >
            <Text style={[styles.buttonText, { color: theme.colors.text }]}>Back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.fill, { backgroundColor: "#000000" }]} onTouchStart={touched}>
      <qrChannel.QrView style={StyleSheet.absoluteFill} onScanned={handleScan} />
      <View
        style={[styles.overlay, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 }]}
      >
        <Text style={[styles.message, { color: "#FFFFFF" }]}>{words.instruction}</Text>
        <View style={styles.reticle} />
        <TouchableOpacity
          style={[styles.button, styles.buttonGhost, { borderColor: "rgba(255,255,255,0.5)" }]}
          onPress={onCancel}
        >
          <Text style={[styles.buttonText, { color: "#FFFFFF" }]}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

// Only the overlay ON TOP of the live camera uses fixed white: there is no
// surface behind it to tint, and a themed foreground over moving video is
// unreadable half the time. Everything else here is themed.
const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill },
  centered: { alignItems: "center", justifyContent: "center", paddingHorizontal: 32, gap: 24 },
  overlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "space-between",
  },
  message: { fontSize: 16, lineHeight: 23, textAlign: "center", paddingHorizontal: 24 },
  reticle: {
    width: 240,
    height: 240,
    borderRadius: 24,
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.85)",
  },
  buttonRow: { flexDirection: "row", gap: 12 },
  button: { borderRadius: 12, paddingVertical: 13, paddingHorizontal: 22 },
  buttonGhost: { backgroundColor: "transparent", borderWidth: 1 },
  buttonText: { fontSize: 16, fontWeight: "600" },
});
