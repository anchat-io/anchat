/**
 * Add a friend in person with a QR code.
 *
 * Two halves of one meeting. "Show my code" draws a friend QR — a door of this
 * device with a secret, good for one use or 24 hours — and shows it with the time
 * it has left; "Scan a code" opens the camera. A scan does not add anyone by
 * itself: it opens the confirm screen (`/friend?…`), the same one a link opened
 * from outside the app lands on, so there is ONE way a code becomes a request.
 *
 * When the code on show is used, this screen closes into the result the scanner
 * gets ("You are now friends with …", useFriendInviteCode). A code the screen
 * stops showing — a new one asked for, the tab changed, the screen closed — is
 * withdrawn at once.
 *
 * The camera is the safety-number scanner (one component, one permission prompt,
 * the permissions module's status); this screen only says what the scan is for and
 * which texts are its own.
 */

import React, { useCallback, useMemo, useState } from "react";
import { ScrollView, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import QRCode from "react-native-qrcode-svg";

import { showAlert } from "@/shared/alert";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useAuthUser } from "@/shared/hooks";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { useDeviceServing } from "@/providers/useDeviceServing";
import { SafetyNumberScanner } from "@/features/profile/screens/SafetyNumberScanner";
import { friendQrRoute, parseFriendQr } from "@/core/use-cases/friends/friendQr";
import { deviceLinkProblem, formatUserError, friendCodeMalformed } from "@/shared/errorMessages";
import { isLinkQrText } from "@/data/crypto/v2/deviceLink";
import { usePeerTrust } from "@/presentation/hooks/usePeerTrust";
import { useFriendInviteCode } from "../hooks/useFriendInviteCode";
import { exitToTabs } from "@/shared/navigation/exitToTabs";
import { FriendAddedResult } from "../components/FriendAddedResult";
import { createStyles } from "./FriendQrScreen.styles";

const HEADER_CLEARANCE = 72;

const SCAN_WORDS = {
  instruction: "Point the camera at the code on your friend's phone.",
  deniedAlternative: "or go back and let your friend scan your code instead.",
};

/** The camera takes a text that is one of ours (a friend link, whole or cut short); a poster is not. */
const isOurs = (text: string): boolean => {
  // A device link's code too, to be refused by name (`link-qr-wrong-kind`).
  if (isLinkQrText(text)) return true;
  const parsed = parseFriendQr(text);
  return parsed.kind === "qr" || parsed.field !== "link";
};

const two = (n: number) => `${n < 10 ? "0" : ""}${n}`;

/** The time a code has left, up to its 24 hours: `h:mm:ss`. */
function clock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h}:${two(m)}:${two(total % 60)}`;
}

type Tab = "show" | "scan";

export default function FriendQrScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { userId } = useAuthUser();
  const serving = useDeviceServing(userId ?? undefined);
  const [tab, setTab] = useState<Tab>("show");
  // The code is asked for only while it is on show: a code made for a screen
  // nobody is looking at is one more live code.
  const { state, used, refresh } = useFriendInviteCode(serving && tab === "show");
  // The result's verification line, as `main` showed it on the showing phone: the
  // scanner's fingerprint is judged and recorded by this device when it applies
  // the request, a moment after the commit that turned this screen, so the
  // line is read from the trust the device holds and appears when it lands. A
  // scanner that sent no fingerprint, or one that did not match, is never
  // recorded and the screen claims nothing of it.
  const { trust } = usePeerTrust(used?.friendUserId ?? null);
  const shownVerified = trust.status.kind === "verified";

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)" as never);
  }, [router]);

  // A friend made: the whole add flow is finished, so its end goes to the Friends
  // tab past the Add friend choice, as the scanner's
  // confirm screen does.
  const finish = useCallback(() => exitToTabs(router), [router]);

  const onScanned = useCallback(
    (text: string) => {
      if (isLinkQrText(text)) {
        setTab("show");
        showAlert(
          "Not a friend code",
          formatUserError(deviceLinkProblem("link-qr-wrong-kind", null, "existing")),
        );
        return;
      }
      const parsed = parseFriendQr(text);
      if (parsed.kind !== "qr") {
        setTab("show");
        showAlert("Not a friend code", formatUserError(friendCodeMalformed));
        return;
      }
      // Replace: back from the confirm screen is the Add friend choice, not a camera.
      router.replace(friendQrRoute(parsed.qr) as never);
    },
    [router],
  );

  if (used) {
    return (
      <View style={styles.container}>
        <Stack.Screen options={{ headerShown: false }} />
        <InnerGlassHeader title="Add friend" onBackPress={finish} />
        <ScrollView
          contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        >
          <FriendAddedResult
            friendUserId={used.friendUserId}
            conversationId={used.conversationId}
            verification={shownVerified ? "verified" : undefined}
            onDone={finish}
          />
        </ScrollView>
      </View>
    );
  }

  if (tab === "scan") {
    return (
      <SafetyNumberScanner
        words={SCAN_WORDS}
        accepts={isOurs}
        onScanned={onScanned}
        onCancel={() => setTab("show")}
      />
    );
  }

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Add friend with QR" onBackPress={goBack} />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
      >
        <View style={styles.tabs}>
          <TouchableOpacity
            style={[styles.tab, styles.tabOn]}
            accessibilityRole="tab"
            accessibilityState={{ selected: true }}
          >
            <Text style={[styles.tabText, styles.tabTextOn]}>Show my code</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.tab}
            accessibilityRole="tab"
            accessibilityState={{ selected: false }}
            onPress={() => setTab("scan")}
          >
            <Text style={styles.tabText}>Scan a code</Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.intro}>
          Stand next to your friend. They scan this code and you become friends at once. The code
          works once, for 24 hours, and stops working when you leave this screen.
        </Text>

        {state.phase === "loading" && (
          <View style={styles.qrPlaceholder}>
            <Spinner size={20} tone="brand" />
          </View>
        )}

        {state.phase === "waiting_for_delivery" && (
          <View style={styles.qrPlaceholder}>
            <Spinner size={20} tone="brand" />
            <Text style={styles.hint}>Getting this phone ready to make a code…</Text>
          </View>
        )}

        {state.phase === "ready" && (
          <>
            <View style={styles.qrCard}>
              <QRCode value={state.uri} size={210} color="#000000" backgroundColor="#FFFFFF" />
            </View>
            <Text style={styles.countdown}>Valid for {clock(state.remainingMs)}</Text>
            <Text style={styles.hint}>
              Show this code only to someone next to you. Anyone who scans it can add you as a
              friend, whatever their plan.
            </Text>
          </>
        )}

        {state.phase === "expired" && (
          <>
            <Text style={styles.message}>This code has expired.</Text>
            <TouchableOpacity style={styles.button} onPress={refresh}>
              <Text style={styles.buttonText}>Show a new code</Text>
            </TouchableOpacity>
          </>
        )}

        {state.phase === "failed" && (
          <>
            <Text style={styles.message}>{formatUserError(state.error)}</Text>
            <TouchableOpacity style={styles.button} onPress={refresh}>
              <Text style={styles.buttonText}>Try again</Text>
            </TouchableOpacity>
          </>
        )}

        {state.phase === "ready" && (
          <TouchableOpacity style={[styles.button, styles.buttonGhost]} onPress={refresh}>
            <Text style={[styles.buttonText, styles.buttonGhostText]}>Show a new code</Text>
          </TouchableOpacity>
        )}
      </ScrollView>
    </View>
  );
}
