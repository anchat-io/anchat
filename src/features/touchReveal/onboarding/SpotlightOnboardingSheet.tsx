/**
 * SpotlightOnboardingSheet — one-time tutorial shown the first time the user
 * enables Touch Reveal. Explains the single hold-and-slide gesture that
 * powers all reveals (no buttons, no taps).
 */

import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { BlurView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "@/ui/theme";

interface SpotlightOnboardingSheetProps {
  visible: boolean;
  onClose: () => void;
}

export function SpotlightOnboardingSheet({ visible, onClose }: SpotlightOnboardingSheetProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <LockAwareModal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <BlurView intensity={60} tint="dark" style={StyleSheet.absoluteFill}>
        <Pressable style={styles.backdrop} onPress={onClose}>
          <Pressable
            style={[
              styles.card,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                marginBottom: insets.bottom + 16,
              },
            ]}
            onPress={() => {}}
          >
            <View style={styles.headerRow}>
              <View style={[styles.iconBubble, { backgroundColor: theme.colors.primary + "22" }]}>
                <Ionicons name="eye-outline" size={22} color={theme.colors.primary} />
              </View>
              <Text style={[styles.title, { color: theme.colors.text }]}>Touch Reveal</Text>
            </View>

            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
              Names, photos and messages stay covered. Two ways to peek: tap a covered item to
              reveal it briefly, or hold and slide for a soft spotlight that follows your finger.
            </Text>

            <View style={styles.frameRow}>
              <View style={[styles.frameBadge, { backgroundColor: theme.colors.primary + "22" }]}>
                <Ionicons name="finger-print" size={16} color={theme.colors.primary} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.frameTitle, { color: theme.colors.text }]}>
                  Hold and slide to peek
                </Text>
                <Text style={[styles.frameBody, { color: theme.colors.textSecondary }]}>
                  Press and hold a finger anywhere on the screen, then slide. A soft spotlight
                  follows your finger and reveals what's underneath. Lift the finger and the cover
                  comes back.
                </Text>
              </View>
            </View>

            <Pressable
              onPress={onClose}
              style={[styles.cta, { backgroundColor: theme.colors.primary }]}
            >
              <Text style={[styles.ctaLabel, { color: theme.colors.background }]}>Got it</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </BlurView>
    </LockAwareModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
    paddingHorizontal: 16,
  },
  card: {
    padding: 20,
    borderRadius: 20,
    borderWidth: 1,
    gap: 16,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  iconBubble: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    fontSize: 18,
    fontWeight: "700",
    flex: 1,
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
  },
  frameRow: {
    flexDirection: "row",
    gap: 12,
    alignItems: "flex-start",
  },
  frameBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  frameNumber: {
    fontSize: 13,
    fontWeight: "700",
  },
  frameTitle: {
    fontSize: 15,
    fontWeight: "600",
    marginBottom: 4,
  },
  frameBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  cta: {
    marginTop: 4,
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: "center",
  },
  ctaLabel: {
    fontSize: 15,
    fontWeight: "700",
  },
});
