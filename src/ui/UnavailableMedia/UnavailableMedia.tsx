/**
 * UnavailableMedia — graceful placeholder for an attachment whose blob is no
 * longer on the network AND is not on this device. Two triggers, one look:
 *   1. Sender freed it via "Free up space" and this device kept no copy.
 *   2. Recipient after the sender's unpin — the `attachment.freed` sync event
 *      marked the row `unpinned_at` on every device — with no downloaded copy.
 *
 * The row is kept and a device that still holds the file shows it
 * instead: this placeholder is for the rows `useMessages.decodeRow` hands the
 * bubble no attachment for (`shownAttachmentRows`).
 *
 * One neutral, per-type message regardless of who/why (the sender already saw
 * the explicit free-up warning). No tombstone row is needed —
 * message.content_type / attachment_type is enough to pick the label + icon.
 *
 * Two shapes: PHOTO/VIDEO render as a large media-sized tile (big icon on top,
 * matching the visual weight of the image/video bubble they replace); VOICE/FILE
 * render as a compact row (icon left) matching their bubble.
 */

import React from "react";
import { View, Text, StyleSheet } from "react-native";
import { useTheme } from "@/ui/theme";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";

type UnavailableMediaType = "IMAGE" | "VIDEO" | "AUDIO" | "FILE";

const LABEL: Record<UnavailableMediaType, string> = {
  IMAGE: "Photo unavailable",
  VIDEO: "Video unavailable",
  AUDIO: "Voice message unavailable",
  FILE: "File unavailable",
};

const ICON: Record<UnavailableMediaType, IconSymbolName> = {
  IMAGE: "photo.fill",
  VIDEO: "video.fill",
  AUDIO: "waveform",
  FILE: "doc.fill",
};

const SUBTITLE = "No longer stored on the network";

export function UnavailableMedia({ type }: { type: UnavailableMediaType }) {
  const { theme } = useTheme();
  const isMedia = type === "IMAGE" || type === "VIDEO";
  const surface = { backgroundColor: theme.colors.surface, borderColor: theme.colors.border };

  if (isMedia) {
    return (
      <View style={[styles.mediaContainer, surface]}>
        <View style={styles.iconMuted}>
          <IconSymbol name={ICON[type]} size={40} color={theme.colors.textSecondary} />
        </View>
        <Text style={[styles.title, styles.mediaTitle, { color: theme.colors.text }]}>
          {LABEL[type]}
        </Text>
        <Text
          style={[styles.subtitle, styles.mediaSubtitle, { color: theme.colors.textSecondary }]}
        >
          {SUBTITLE}
        </Text>
      </View>
    );
  }

  return (
    <View style={[styles.rowContainer, surface]}>
      <IconSymbol name={ICON[type]} size={22} color={theme.colors.textSecondary} />
      <View style={styles.textCol}>
        <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
          {LABEL[type]}
        </Text>
        <Text style={[styles.rowSubtitle, { color: theme.colors.textSecondary }]}>{SUBTITLE}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // PHOTO / VIDEO — media tile, icon on top, centered text. Deliberately
  // understated (muted icon, modest size) — it marks an absence, so it should
  // not draw more attention than a real message.
  mediaContainer: {
    alignItems: "center",
    justifyContent: "center",
    width: 210,
    paddingVertical: 26,
    paddingHorizontal: 18,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  iconMuted: { opacity: 0.5 },
  mediaTitle: { marginTop: 12, textAlign: "center" },
  mediaSubtitle: { marginTop: 3, textAlign: "center" },
  // VOICE / FILE — wider compact row, icon left, smaller text.
  rowContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minWidth: 250,
    maxWidth: 340,
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  textCol: { flex: 1, gap: 1 },
  rowTitle: { fontSize: 13, fontWeight: "600" },
  rowSubtitle: { fontSize: 11, lineHeight: 15 },
  // PHOTO / VIDEO tile text (larger).
  title: { fontSize: 15, fontWeight: "600" },
  subtitle: { fontSize: 12, lineHeight: 16 },
});
