/**
 * Settings → My devices → Link a new device (the existing phone).
 *
 *   1. The preconditions, each its own sentence, before any QR.
 *   2. The QR, under the screen-capture block, with a 5-minute countdown.
 *   3. Once the new phone's reveal verified: "Type the 6 digits your new phone
 *      shows." One try. Then the step-up.
 *   4. "Sending your account…", "Adding the new phone…", then "Linked" or the
 *      failure's sentence.
 *
 * Leaving the screen before the grant aborts the link; after it the session
 * approves the join for 10 minutes in the foreground (`linkSessions.ts`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import QRCode from "react-native-qrcode-svg";
import { useWallet } from "@rootwallet-io/root/react";

import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import { deviceLinkProblem, formatUserError } from "@/shared/errorMessages";
import {
  leaveLinkOffer,
  linkOfferApproving,
  startLinkOffer,
  submitLinkCode,
  useLinkOfferState,
  type OfferWallet,
} from "../linkSessions";

const HEADER_CLEARANCE = 72;
const CAPTURE_OWNER = "link-device-qr";

type AppTheme = ReturnType<typeof useTheme>["theme"];

function useNowEverySecond(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

export default function LinkDeviceScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const state = useLinkOfferState();
  const wallet = useWallet();
  // The latest SDK refs without restarting the link on every wallet render.
  const walletRef = useRef<OfferWallet>(wallet);
  walletRef.current = wallet;
  const [code, setCode] = useState("");
  const now = useNowEverySecond(state?.kind === "showing-qr");

  useEffect(() => {
    // A link already approving its join (the screen was left after the grant)
    // is followed, not replaced by a new QR.
    if (!linkOfferApproving()) startLinkOffer(() => walletRef.current);
    return () => leaveLinkOffer();
  }, []);

  // The QR is the rendezvous secret: no screenshot or recording while it shows.
  const showingQr = state?.kind === "showing-qr";
  useEffect(() => {
    if (!showingQr) return;
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, [showingQr]);

  const submit = useCallback(() => {
    if (!/^[0-9]{6}$/.test(code)) return;
    submitLinkCode(code);
  }, [code]);

  // Leaving an open link tells the new phone at once: the offer writes its cancel before the
  // screen goes, whichever way it is left (Cancel, the header back). An ended link has nothing
  // to tell; the unmount leaves it.
  const open = state?.kind !== "linked" && state?.kind !== "failed";
  const cancel = useCallback(() => {
    if (open) leaveLinkOffer();
    router.back();
  }, [open, router]);

  const restart = useCallback(() => {
    setCode("");
    startLinkOffer(() => walletRef.current);
  }, []);

  let body: React.ReactNode;
  if (!state || state.kind === "checking") {
    body = <Working styles={styles} theme={theme} label="Checking your account…" />;
  } else if (state.kind === "showing-qr") {
    body = (
      <>
        <View style={styles.qrBox}>
          <QRCode value={state.qrText} size={230} color="#000000" backgroundColor="#FFFFFF" />
        </View>
        <Text style={styles.body}>
          On your new phone, open AnChat, choose &apos;I already have an account&apos;, then
          &apos;Scan a code from your other device&apos;.
        </Text>
        <Text style={styles.timer}>Time left {countdown(state.expiresAtMs - now)}</Text>
        <Text style={styles.note}>Only link a phone you are holding.</Text>
        <TouchableOpacity onPress={cancel} activeOpacity={0.7}>
          <Text style={styles.back}>Cancel</Text>
        </TouchableOpacity>
      </>
    );
  } else if (state.kind === "enter-code") {
    body = (
      <>
        <Text style={styles.body}>
          Type the 6 digits your new phone{state.displayName ? ` (${state.displayName})` : ""}{" "}
          shows.
        </Text>
        <PrivateTextInput
          style={styles.codeInput}
          value={code}
          onChangeText={t => setCode(t.replace(/[^0-9]/g, "").slice(0, 6))}
          keyboardType="number-pad"
          maxLength={6}
          noSuggestions
          autoFocus
          accessibilityLabel="Code from your new phone"
        />
        <Text style={styles.note}>You have one try. Every phone you link holds your wallet.</Text>
        <TouchableOpacity
          style={[styles.button, code.length !== 6 && styles.disabled]}
          disabled={code.length !== 6}
          onPress={submit}
          activeOpacity={0.8}
        >
          <Text style={styles.buttonText}>Continue</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={cancel} activeOpacity={0.7}>
          <Text style={styles.back}>Cancel</Text>
        </TouchableOpacity>
      </>
    );
  } else if (state.kind === "sending") {
    body = <Working styles={styles} theme={theme} label="Sending your account…" />;
  } else if (state.kind === "approving") {
    body = <Working styles={styles} theme={theme} label="Adding the new phone…" />;
  } else if (state.kind === "linked") {
    body = (
      <>
        <Text style={styles.title}>Linked{state.displayName ? `: ${state.displayName}` : ""}</Text>
        <TouchableOpacity style={styles.button} onPress={() => router.back()} activeOpacity={0.8}>
          <Text style={styles.buttonText}>Done</Text>
        </TouchableOpacity>
      </>
    );
  } else {
    body = (
      <>
        <Text style={styles.error}>
          {formatUserError(
            deviceLinkProblem(state.reason, state.peerReason, "existing", state.retryAtMs ?? null),
          )}
        </Text>
        {/* A join the account cannot take now (the day's quota, another phone waiting) is not
            ended by starting again. */}
        {state.reason !== "link-not-member" &&
          state.reason !== "link-join-quota" &&
          state.reason !== "link-join-pending" &&
          state.reason !== "link-no-phrase" &&
          state.reason !== "link-device-limit" &&
          state.reason !== "link-request-mismatch" &&
          state.reason !== "link-challenge-taken" &&
          state.reason !== "link-approval-interrupted" && (
            <TouchableOpacity style={styles.button} onPress={restart} activeOpacity={0.8}>
              <Text style={styles.buttonText}>Start again</Text>
            </TouchableOpacity>
          )}
      </>
    );
  }

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Link a new device" onBackPress={cancel} />
      {/* The code field's keyboard lifts the centred content, so the field
          and its Continue button stay above it. */}
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {
              paddingTop: insets.top + HEADER_CLEARANCE,
              paddingBottom: Math.max(insets.bottom, 40),
            },
          ]}
          keyboardShouldPersistTaps="handled"
        >
          {body}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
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
      <Spinner size={20} tone="brand" />
      <Text style={styles.body}>{label}</Text>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    flex: { flex: 1 },
    // Centred in the screen below the header: the QR, the code field and every
    // state sit in the middle, not at the top.
    content: {
      flexGrow: 1,
      justifyContent: "center",
      paddingHorizontal: 20,
      gap: 16,
      alignItems: "stretch",
    },
    qrBox: {
      alignSelf: "center",
      padding: 16,
      borderRadius: 16,
      backgroundColor: "#FFFFFF",
    },
    title: {
      fontSize: 20,
      fontWeight: "700",
      color: theme.colors.text,
      textAlign: "center",
    },
    body: { fontSize: 15, color: theme.colors.text, textAlign: "center", lineHeight: 22 },
    note: { fontSize: 13, color: theme.colors.textSecondary, textAlign: "center" },
    timer: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
      fontVariant: ["tabular-nums"],
    },
    codeInput: {
      fontSize: 32,
      letterSpacing: 8,
      textAlign: "center",
      color: theme.colors.text,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.18)",
      borderRadius: 12,
      paddingVertical: 12,
      fontVariant: ["tabular-nums"],
    },
    button: {
      height: 50,
      borderRadius: 12,
      backgroundColor: theme.colors.primary,
      alignItems: "center",
      justifyContent: "center",
    },
    buttonText: { fontSize: 16, fontWeight: "700", color: "#000" },
    disabled: { opacity: 0.5 },
    // The secondary action, as the new phone's Back is drawn.
    back: {
      textAlign: "center",
      color: theme.colors.textSecondary,
      fontSize: 14,
      paddingVertical: 12,
    },
    error: { fontSize: 15, color: theme.colors.error, textAlign: "center", lineHeight: 22 },
    working: { alignItems: "center", gap: 12, paddingVertical: 40 },
  });
