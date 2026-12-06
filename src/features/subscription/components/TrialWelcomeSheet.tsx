/**
 * The trial welcome sheet: the tier badge, "<Tier> free for N
 * days", what the tier unlocks and "Got it" — or, for the device-used notice,
 * its words and "Got it". The store builds' free-trial welcome draws the same
 * sheet as an INVITATION: its action ("Start free week"), "Not now", and the
 * lines the offer owes under them (what it turns into, the store's terms).
 *
 * Built on LockAwareModal (it hides itself under the app lock) with the theme's
 * tokens, so it is the same on iOS and Android; the system alert is not themed
 * on iOS, which is why this exists. Nothing here branches on the OS. Text on
 * the tier's coloured badge is the theme's dark background, never white.
 */
import React, { useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { Spinner } from "@/ui/motion";

import { IconSymbol } from "@/ui/IconSymbol";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { useTheme } from "@/ui/theme";
import { TIER_COLORS } from "../constants";
import { getTierDisplayName } from "../helpers";
import { scrollThumb } from "../trialWelcome/scrollThumb";
import { WELCOME_DISMISS_LABEL, type WelcomeCopy } from "../trialWelcome/welcomeCopy";

type AppTheme = ReturnType<typeof useTheme>["theme"];

const SCRIM = "rgba(0, 0, 0, 0.72)";
const PERKS_MAX_HEIGHT = 340;
const SCROLL_TRACK_WIDTH = 4;

/** The sheet as an invitation: an action besides the dismissal. */
export interface WelcomeInvitation {
  /** The action's words, or null once there is nothing left to act on. */
  actionLabel: string | null;
  onAction: () => void;
  /** The action is under way: a spinner in its place, both buttons held. */
  busy: boolean;
  dismissLabel: string;
  /** Under the buttons, in order: what the offer turns into, its terms, an outcome. */
  lines: readonly string[];
}

interface Props {
  visible: boolean;
  copy: WelcomeCopy;
  onDismiss: () => void;
  /** Absent: a notice, dismissed with "Got it". */
  invitation?: WelcomeInvitation;
}

export function TrialWelcomeSheet({ visible, copy, onDismiss, invitation }: Props) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const tierColor = copy.badgeTier ? TIER_COLORS[copy.badgeTier] : null;
  const [viewport, setViewport] = useState(0);
  const [content, setContent] = useState(0);
  const [offset, setOffset] = useState(0);
  const thumb = scrollThumb(viewport, content, offset);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) =>
    setOffset(e.nativeEvent.contentOffset.y);

  return (
    <LockAwareModal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onDismiss}
    >
      <View style={styles.scrim}>
        <View style={styles.card} accessibilityViewIsModal>
          {copy.badgeTier && tierColor ? (
            <View style={[styles.badge, { backgroundColor: tierColor }]}>
              <IconSymbol name="sparkles" size={16} color={theme.colors.background} />
              <Text style={[styles.badgeText, { color: theme.colors.background }]}>
                {getTierDisplayName(copy.badgeTier)}
              </Text>
            </View>
          ) : null}
          <Text style={styles.title}>{copy.title}</Text>
          {copy.body ? <Text style={styles.body}>{copy.body}</Text> : null}
          {copy.sections.length > 0 ? (
            <View style={styles.perksBox}>
              <ScrollView
                style={styles.perks}
                showsVerticalScrollIndicator={false}
                onLayout={e => setViewport(e.nativeEvent.layout.height)}
                onContentSizeChange={(_w, h) => setContent(h)}
                onScroll={onScroll}
                scrollEventThrottle={16}
              >
                {copy.sections.map(section => (
                  <View key={section.heading}>
                    <Text style={styles.heading}>{section.heading}</Text>
                    {section.perks.map(perk => (
                      <View key={perk.id} style={styles.perkRow}>
                        <IconSymbol
                          name="checkmark"
                          size={16}
                          color={tierColor ?? theme.colors.primary}
                        />
                        <Text style={styles.perkText}>{perk.line}</Text>
                      </View>
                    ))}
                  </View>
                ))}
              </ScrollView>
              {thumb ? (
                <View style={styles.scrollTrack} pointerEvents="none">
                  <View
                    style={[
                      styles.scrollThumb,
                      {
                        height: thumb.height,
                        top: thumb.top,
                        backgroundColor: tierColor ?? theme.colors.primary,
                      },
                    ]}
                  />
                </View>
              ) : null}
            </View>
          ) : null}
          {invitation ? (
            <>
              {invitation.busy ? (
                <View style={styles.busy}>
                  <Spinner size={20} tone="brand" />
                </View>
              ) : invitation.actionLabel ? (
                <Pressable
                  style={[styles.button, { backgroundColor: tierColor ?? theme.colors.primary }]}
                  onPress={invitation.onAction}
                  accessibilityRole="button"
                >
                  <Text style={[styles.buttonText, { color: theme.colors.background }]}>
                    {invitation.actionLabel}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                style={styles.secondary}
                onPress={onDismiss}
                disabled={invitation.busy}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryText}>{invitation.dismissLabel}</Text>
              </Pressable>
              {invitation.lines.map(line => (
                <Text key={line} style={styles.line}>
                  {line}
                </Text>
              ))}
            </>
          ) : (
            <Pressable
              style={[styles.button, { backgroundColor: tierColor ?? theme.colors.primary }]}
              onPress={onDismiss}
              accessibilityRole="button"
            >
              <Text style={[styles.buttonText, { color: theme.colors.background }]}>
                {WELCOME_DISMISS_LABEL}
              </Text>
            </Pressable>
          )}
        </View>
      </View>
    </LockAwareModal>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    scrim: {
      flex: 1,
      backgroundColor: SCRIM,
      justifyContent: "center",
      paddingHorizontal: theme.spacing.lg,
    },
    card: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      padding: theme.spacing.lg,
      alignItems: "center",
      backgroundColor: theme.colors.surface,
      borderColor: theme.colors.border,
    },
    badge: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing.xs,
      borderRadius: theme.borderRadius.pill,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.xs + 2,
      marginBottom: theme.spacing.md,
    },
    badgeText: { fontSize: 14, fontWeight: "700" },
    title: {
      fontSize: 20,
      fontWeight: "700",
      color: theme.colors.text,
      textAlign: "center",
      marginBottom: theme.spacing.sm,
    },
    body: {
      fontSize: 15,
      lineHeight: 21,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: theme.spacing.md,
    },
    heading: {
      alignSelf: "flex-start",
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.textSecondary,
      marginTop: theme.spacing.sm,
      marginBottom: theme.spacing.sm,
    },
    perksBox: { alignSelf: "stretch", marginBottom: theme.spacing.md },
    perks: { maxHeight: PERKS_MAX_HEIGHT, paddingRight: SCROLL_TRACK_WIDTH + theme.spacing.sm },
    scrollTrack: {
      position: "absolute",
      top: 0,
      bottom: 0,
      right: 0,
      width: SCROLL_TRACK_WIDTH,
      borderRadius: SCROLL_TRACK_WIDTH / 2,
      backgroundColor: theme.colors.border,
    },
    scrollThumb: {
      position: "absolute",
      left: 0,
      right: 0,
      borderRadius: SCROLL_TRACK_WIDTH / 2,
    },
    perkRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: theme.spacing.sm,
      paddingVertical: theme.spacing.xs,
    },
    perkText: { flex: 1, fontSize: 15, lineHeight: 20, color: theme.colors.text },
    button: {
      alignSelf: "stretch",
      borderRadius: theme.borderRadius.md,
      paddingVertical: 13,
      alignItems: "center",
    },
    buttonText: { fontSize: 16, fontWeight: "600" },
    busy: { alignSelf: "stretch", paddingVertical: 13, alignItems: "center" },
    secondary: { alignSelf: "stretch", paddingVertical: 12, alignItems: "center" },
    secondaryText: { fontSize: 15, fontWeight: "600", color: theme.colors.textSecondary },
    line: {
      fontSize: 12,
      lineHeight: 17,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginTop: theme.spacing.xs,
    },
  });
