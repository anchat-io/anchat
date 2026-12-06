/**
 * SeedRevealWarning — full-screen warning + single acknowledgement checkbox
 * before a recovery phrase / private key is revealed. Continue stays disabled
 * until the box is checked. The first layer of the security gauntlet.
 *
 * Parameterized by `subject` so each flow shows ONLY its own wording — the
 * recovery-phrase screen never mentions "private key" and vice-versa.
 */

import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Stack } from "expo-router";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";

// Clears the absolute-positioned InnerGlassHeader (insets.top + ~68px tall).
const HEADER_CLEARANCE = 72;

type RevealSubject = "recovery phrase";

interface SubjectCopy {
  hero: string;
  reasons: { icon: IconSymbolName; text: string }[];
  ack: string;
}

const COPY: Record<RevealSubject, SubjectCopy> = {
  "recovery phrase": {
    hero: "This Phrase Is Your Account",
    reasons: [
      {
        icon: "key.fill",
        text: "Anyone who has this phrase can open your whole AnChat account — your messages, your chats, and your wallets.",
      },
      {
        icon: "eye.slash.fill",
        text: "There's no undo. If someone gets it, they can take over and there's no way to lock them back out or recover what's lost.",
      },
      {
        icon: "hand.raised.fill",
        text: "So keep it to yourself — never share it, type it on a website, or store it in photos or the cloud. We'll never ask for it.",
      },
    ],
    ack: "I understand that anyone with my recovery phrase gets full access to my account, messages, and funds.",
  },
};

interface Props {
  /** Header title — e.g. "Recovery phrase" or "ETH private key". */
  title: string;
  /** Drives the hero title, reasons and acknowledgement wording. */
  subject: RevealSubject;
  /** Continue label — e.g. "Continue" or "Reveal". */
  continueLabel?: string;
  /** Surfaced if the reveal attempt fails (e.g. wallet locked, SDK error). */
  error?: string | null;
  onContinue: () => void;
  onCancel: () => void;
}

export function SeedRevealWarning({
  title,
  subject,
  continueLabel = "Continue",
  error,
  onContinue,
  onCancel,
}: Props) {
  const { theme } = useTheme();
  const { colors } = theme;
  const insets = useSafeAreaInsets();
  const [acknowledged, setAcknowledged] = useState(false);

  const copy = COPY[subject];

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title={title} onBackPress={onCancel} />
      <ScrollView
        contentContainerStyle={[styles.container, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.heroIcon, { backgroundColor: colors.error }]}>
          <IconSymbol name="lock.shield.fill" size={36} color={colors.background} />
        </View>

        <Text style={[styles.hero, { color: colors.text }]}>{copy.hero}</Text>

        <View style={styles.reasons}>
          {copy.reasons.map(reason => (
            <View key={reason.icon} style={styles.reasonRow}>
              <View style={[styles.reasonIcon, { backgroundColor: colors.error }]}>
                <IconSymbol name={reason.icon} size={18} color={colors.background} />
              </View>
              <Text style={[styles.reasonText, { color: colors.text }]}>{reason.text}</Text>
            </View>
          ))}
        </View>
      </ScrollView>

      <View
        style={[
          styles.footer,
          { paddingBottom: insets.bottom + 16, borderTopColor: colors.border },
        ]}
      >
        {error ? <Text style={[styles.errorLine, { color: colors.error }]}>{error}</Text> : null}

        <Pressable
          style={styles.checkboxRow}
          onPress={() => setAcknowledged(v => !v)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: acknowledged }}
        >
          <View
            style={[
              styles.checkbox,
              {
                borderColor: colors.text,
                backgroundColor: acknowledged ? colors.primary : "transparent",
              },
            ]}
          >
            {acknowledged && (
              <Text style={[styles.checkmark, { color: colors.background }]}>✓</Text>
            )}
          </View>
          <Text style={[styles.checkboxLabel, { color: colors.text }]}>{copy.ack}</Text>
        </Pressable>

        <View style={styles.actions}>
          <Pressable
            style={[styles.button, styles.cancelButton, { borderColor: colors.border }]}
            onPress={onCancel}
          >
            <Text style={[styles.buttonText, { color: colors.text }]}>Cancel</Text>
          </Pressable>
          <Pressable
            style={[
              styles.button,
              {
                backgroundColor: acknowledged ? colors.primary : colors.textSecondary,
                opacity: acknowledged ? 1 : 0.5,
              },
            ]}
            onPress={acknowledged ? onContinue : undefined}
            disabled={!acknowledged}
          >
            <Text style={[styles.buttonText, { color: colors.background, fontWeight: "600" }]}>
              {continueLabel}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  container: {
    paddingHorizontal: 24,
    paddingBottom: 24,
    alignItems: "center",
  },
  heroIcon: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 8,
    marginBottom: 20,
  },
  hero: {
    fontSize: 28,
    fontWeight: "800",
    textAlign: "center",
    lineHeight: 34,
    marginBottom: 28,
  },
  reasons: {
    alignSelf: "stretch",
    gap: 20,
  },
  reasonRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 14,
  },
  reasonIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  reasonText: {
    flex: 1,
    fontSize: 16,
    lineHeight: 23,
  },
  footer: {
    paddingHorizontal: 24,
    paddingTop: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  errorLine: {
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 12,
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    marginBottom: 16,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderWidth: 1.5,
    borderRadius: 4,
    marginRight: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  checkmark: {
    fontSize: 14,
    fontWeight: "700",
  },
  checkboxLabel: {
    fontSize: 14,
    lineHeight: 20,
    flex: 1,
  },
  actions: {
    flexDirection: "row",
    gap: 12,
  },
  button: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: "center",
  },
  cancelButton: {
    borderWidth: 1,
  },
  buttonText: {
    fontSize: 15,
  },
});
