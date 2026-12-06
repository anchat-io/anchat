/**
 * ShowRecoveryPhraseScreen — Settings flow for revealing the 12-word
 * mnemonic.
 *
 * Two-stage UX:
 *   stage = "warning" → full-screen disclaimer + 2 mandatory checkboxes
 *   stage = "revealed" → numbered grid of tap-to-reveal cells + auto-hide
 *                        countdown + copy-to-clipboard with 60s wipe
 *
 * A third state, apart from both: an account imported from a private key has no
 * recovery phrase (the SDK stores none). Its own named screen, never an empty
 * grid and never an error.
 */

import { useCallback, useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useSecretClipboard } from "@/shared/hooks/useSecretClipboard";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { useSeedReveal } from "@/features/settings/hooks/useSeedReveal";
import { SecureRevealCell } from "@/features/settings/components/SecureRevealCell";
import { SeedRevealWarning } from "@/features/settings/components/SeedRevealWarning";

// Clears the absolute-positioned InnerGlassHeader (insets.top + ~68px tall).
const HEADER_CLEARANCE = 72;

export default function ShowRecoveryPhraseScreen() {
  const { theme } = useTheme();
  const { colors } = theme;
  const router = useGuardedRouter();
  const insets = useSafeAreaInsets();
  const [stage, setStage] = useState<"warning" | "revealed">("warning");
  const [copyHint, setCopyHint] = useState<string | null>(null);
  const reveal = useSeedReveal();
  const secretClipboard = useSecretClipboard();

  // When auto-hide fires (revealed flips back to false), pop back to settings.
  useEffect(() => {
    if (stage === "revealed" && !reveal.revealed && !reveal.loading) {
      router.back();
    }
  }, [reveal.revealed, reveal.loading, stage, router]);

  const onContinue = useCallback(async () => {
    const ok = await reveal.reveal();
    if (ok) setStage("revealed");
  }, [reveal]);

  const onCancel = useCallback(() => {
    router.back();
  }, [router]);

  const onCopy = useCallback(async () => {
    const phrase = reveal.getFullPhrase();
    if (!phrase) return;
    await secretClipboard.copy(phrase);
    setCopyHint("Copied — the clipboard clears in 60s, or when you close this screen");
  }, [reveal, secretClipboard]);

  if (reveal.noPhrase) {
    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <InnerGlassHeader title="Recovery phrase" onBackPress={onCancel} />
        <View style={[styles.centered, styles.noPhrase]}>
          <Text style={[styles.noPhraseTitle, { color: colors.text }]}>
            No recovery phrase for this account
          </Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            This account was imported from a key and has no recovery phrase. Keep the private key
            you imported it from: it is the only way back into it.
          </Text>
          <Pressable style={styles.linkButton} onPress={onCancel}>
            <Text style={[styles.linkText, { color: colors.primary }]}>Go back</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (stage === "warning") {
    return (
      <SeedRevealWarning
        title="Recovery phrase"
        subject="recovery phrase"
        continueLabel={reveal.loading ? "Authenticating..." : "Continue"}
        error={reveal.error}
        onContinue={onContinue}
        onCancel={onCancel}
      />
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Recovery phrase" onBackPress={onCancel} />

      {reveal.loading ? (
        <View style={styles.centered}>
          <Spinner size={20} tone="brand" />
        </View>
      ) : reveal.error ? (
        <View style={styles.centered}>
          <Text style={[styles.errorText, { color: colors.text }]}>{reveal.error}</Text>
          <Pressable style={styles.linkButton} onPress={onCancel}>
            <Text style={[styles.linkText, { color: colors.primary }]}>Go back</Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[styles.container, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        >
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            Tap each cell to reveal a word. Write the phrase down in the order shown.
          </Text>

          <View style={styles.grid}>
            {Array.from({ length: 12 }, (_, i) => i + 1).map(index => {
              const word = reveal.getWord(index) ?? "";
              return <SecureRevealCell key={index} index={index} word={word} />;
            })}
          </View>

          <Text style={[styles.countdown, { color: colors.textSecondary }]}>
            Auto-hides in {reveal.secondsRemaining}s
          </Text>

          <View style={styles.actions}>
            <Pressable style={[styles.button, { borderColor: colors.border }]} onPress={onCopy}>
              <Text style={[styles.buttonText, { color: colors.text }]}>Copy to clipboard</Text>
            </Pressable>
            <Pressable
              style={[styles.button, { backgroundColor: colors.primary }]}
              onPress={() => {
                reveal.dismiss();
                router.back();
              }}
            >
              <Text style={[styles.buttonText, { color: colors.background, fontWeight: "600" }]}>
                Done
              </Text>
            </Pressable>
          </View>

          {copyHint && (
            <Text style={[styles.hint, { color: colors.textSecondary }]}>{copyHint}</Text>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  container: { padding: 24, paddingBottom: 48 },
  centered: { flex: 1, alignItems: "center", justifyContent: "center" },
  noPhrase: { paddingHorizontal: 24 },
  noPhraseTitle: { fontSize: 18, fontWeight: "600", marginBottom: 12, textAlign: "center" },
  subtitle: { fontSize: 14, marginBottom: 20 },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    marginBottom: 16,
  },
  countdown: { fontSize: 12, textAlign: "center", marginBottom: 20 },
  actions: { flexDirection: "row", gap: 12 },
  button: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: "center",
    borderWidth: 1,
  },
  buttonText: { fontSize: 15 },
  errorText: { fontSize: 15, marginBottom: 12 },
  linkButton: { padding: 8 },
  linkText: { fontSize: 14, fontWeight: "500" },
  hint: { fontSize: 12, textAlign: "center", marginTop: 12 },
});
