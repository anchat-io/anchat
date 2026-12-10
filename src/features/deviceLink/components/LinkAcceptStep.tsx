/**
 * "Scan a code from your other device" (the new phone).
 *
 *   1. The camera (the build's QR scanner; a refused permission points to the
 *      typed phrase).
 *   2. The code, large: "Type this code on your other phone." Shown only once
 *      the reveal is written.
 *   3. The arrival screen, "Adding this phone": its rows say
 *      "Receiving your account…", then "Waiting for your other phone"; the sign-in
 *      hands the same screen to the admission gate, which follows it through the
 *      approval and the restore — one screen from here to the permission setup.
 *
 * The phrase is never rendered.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useWallet } from "@rootwallet-io/root/react";

import { useTheme } from "@/ui/theme";
import { navigateAfterTeardown } from "@/providers/navigateAfterTeardown";
import { SafetyNumberScanner } from "@/features/profile/screens/SafetyNumberScanner";
import { parseFriendQr } from "@/core/use-cases/friends/friendQr";
import { isLinkQrText } from "@/data/crypto/v2/deviceLink";
import type { LinkedDeviceKeys } from "@/data/crypto/v2/linkedDeviceKeys";
import { deviceLinkProblem, formatUserError } from "@/shared/errorMessages";
import { authStore } from "@/state/stores/authStore";
import { logoutAndForget } from "@/features/settings/services/accountTeardown";
import {
  leaveLinkAccept,
  retryLinkSignIn,
  startLinkAccept,
  useLinkAcceptState,
} from "../linkSessions";
import { useLinkArrival } from "../linkArrival";
import { ArrivalScreen } from "@/features/deviceAdmission/components/ArrivalScreen";
import { linkArrivalView } from "@/shared/arrivalView";
import { useNetworkStatus } from "@/infrastructure/sync/connection/useNetworkStatus";

type AppTheme = ReturnType<typeof useTheme>["theme"];

const SCAN_WORDS = {
  instruction: "Point the camera at the code on your other phone.",
  deniedAlternative: "or go back and type your recovery phrase instead.",
};

/** The camera takes a link code, or a friend code to say it is the wrong one; a poster is not. */
const isOurs = (text: string): boolean => {
  if (isLinkQrText(text)) return true;
  const friend = parseFriendQr(text);
  return friend.kind === "qr" || friend.field !== "link";
};

export default function LinkAcceptStep({
  onImport,
  onBack,
}: {
  /** The typed restore's import, for the grant (`useAuthFlow.handleLinkedImport`). */
  onImport: (input: { phrase: string; userId: string; device: LinkedDeviceKeys }) => Promise<void>;
  onBack: () => void;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { lock } = useWallet();
  const state = useLinkAcceptState();
  const arrival = useLinkArrival();
  const net = useNetworkStatus();
  const [scanning, setScanning] = useState(true);

  useEffect(() => () => leaveLinkAccept(), []);

  const onScanned = useCallback(
    (text: string) => {
      setScanning(false);
      startLinkAccept(text, {
        importAndSignIn: onImport,
        // The account the link imported, by the root the link session named. Its database is named only when it is the one signed
        // in; with nobody signed in its seed, entry and wallet data still go.
        eraseImport: async rootId => {
          const current = authStore.getState();
          await logoutAndForget({
            forgetSeed: true,
            forAccount: { rootId },
            userId: current.rootId === rootId ? (current.userId ?? null) : null,
            lockWallet: lock,
            navigate: () => navigateAfterTeardown("/login"),
          });
        },
      });
    },
    [onImport, lock],
  );

  // Leaves this phone's link only: nothing is written to the relay. The other phone, if it
  // still runs, ends by its own leave or at the link's life.
  const back = useCallback(() => {
    leaveLinkAccept();
    onBack();
  }, [onBack]);

  const scanAgain = useCallback(() => {
    leaveLinkAccept();
    setScanning(true);
  }, []);

  if (scanning) {
    return (
      <SafetyNumberScanner
        words={SCAN_WORDS}
        accepts={isOurs}
        onScanned={onScanned}
        onCancel={onBack}
      />
    );
  }

  // Receiving, importing, finishing: the arrival screen, as the gate draws it after the sign-in.
  const arrivalScreen = linkArrivalView(
    arrival?.kind ?? null,
    net.isLoading || (net.isConnected && net.isInternetReachable),
  );
  if (arrivalScreen) return <ArrivalScreen view={arrivalScreen} actions={null} />;

  let body: React.ReactNode;
  if (!state || state.kind === "connecting") {
    // The other phone may have gone before it answered: the way out is here too, and it
    // leaves on this phone alone, writing nothing.
    body = (
      <>
        <Working styles={styles} theme={theme} label="Connecting to your other phone…" />
        <TouchableOpacity
          onPress={back}
          activeOpacity={0.7}
          accessibilityRole="button"
          style={styles.backButton}
        >
          <IconSymbol name="chevron.left" size={16} color={theme.colors.text} />
          <Text style={styles.back}>Back</Text>
        </TouchableOpacity>
      </>
    );
  } else if (state.kind === "show-code") {
    body = (
      <>
        <Text style={styles.code} selectable={false} accessibilityLabel={`Code ${state.code}`}>
          {`${state.code.slice(0, 3)} ${state.code.slice(3)}`}
        </Text>
        <Text style={styles.body}>Type this code on your other phone.</Text>
        <TouchableOpacity
          onPress={back}
          activeOpacity={0.7}
          accessibilityRole="button"
          style={styles.backButton}
        >
          <IconSymbol name="chevron.left" size={16} color={theme.colors.text} />
          <Text style={styles.back}>Back</Text>
        </TouchableOpacity>
      </>
    );
  } else if (state.kind === "sign-in-retry") {
    // The account is on this phone; its sign-in did not reach the network. Tried
    // again on the owner's word, as the typed restore is.
    body = (
      <>
        <Text style={styles.error}>
          {formatUserError(deviceLinkProblem(state.reason, null, "new"))}
        </Text>
        <TouchableOpacity style={styles.button} onPress={retryLinkSignIn} activeOpacity={0.8}>
          <Text style={styles.buttonText}>Try again</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={onBack}
          activeOpacity={0.7}
          accessibilityRole="button"
          style={styles.backButton}
        >
          <IconSymbol name="chevron.left" size={16} color={theme.colors.text} />
          <Text style={styles.back}>Back</Text>
        </TouchableOpacity>
      </>
    );
  } else if (
    state.kind === "ordinary" ||
    state.kind === "receiving" ||
    state.kind === "importing" ||
    state.kind === "finishing" ||
    state.kind === "joined"
  ) {
    // Signed in by now: the admission gate covers this step with the join's own screen (an
    // ordinary join) or the arrival screen; this frame is under it.
    body = <Working styles={styles} theme={theme} label="Opening your account…" />;
  } else {
    body = (
      <>
        <Text style={styles.error}>
          {formatUserError(deviceLinkProblem(state.reason, state.peerReason, "new"))}
        </Text>
        {/* The account cannot take a join now (the day's quota, another phone waiting): a new
            code would end the same way. */}
        {state.peerReason !== "link-join-quota" && state.peerReason !== "link-join-pending" && (
          <TouchableOpacity style={styles.button} onPress={scanAgain} activeOpacity={0.8}>
            <Text style={styles.buttonText}>Scan again</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          onPress={onBack}
          activeOpacity={0.7}
          accessibilityRole="button"
          style={styles.backButton}
        >
          <IconSymbol name="chevron.left" size={16} color={theme.colors.text} />
          <Text style={styles.back}>Back</Text>
        </TouchableOpacity>
      </>
    );
  }
  return <View style={styles.container}>{body}</View>;
}

function Working({
  styles,
  theme,
  label,
}: {
  styles: ReturnType<typeof makeStyles>;
  theme: AppTheme;
  label: string;
}) {
  return (
    <View style={styles.working}>
      <Spinner size={36} tone="brand" />
      <Text style={styles.body}>{label}</Text>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
      paddingHorizontal: 24,
      justifyContent: "center",
      gap: 16,
    },
    code: {
      fontSize: 48,
      fontWeight: "700",
      letterSpacing: 6,
      color: theme.colors.primary,
      textAlign: "center",
      fontVariant: ["tabular-nums"],
    },
    body: { fontSize: 16, color: theme.colors.text, textAlign: "center", lineHeight: 22 },
    error: { fontSize: 15, color: theme.colors.error, textAlign: "center", lineHeight: 22 },
    button: {
      height: 50,
      borderRadius: 12,
      backgroundColor: theme.colors.primary,
      alignItems: "center",
      justifyContent: "center",
    },
    buttonText: { fontSize: 16, fontWeight: "700", color: "#000" },
    // The Back of the step before it (ImportChoiceStep): one look across the way in.
    backButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      alignSelf: "center",
      gap: 6,
      paddingVertical: 12,
      paddingHorizontal: 24,
      minWidth: 120,
      marginTop: theme.spacing.md,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.25)",
      borderRadius: theme.borderRadius.md,
    },
    back: {
      color: theme.colors.text,
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.bold,
    },
    working: { alignItems: "center", gap: 16 },
  });
