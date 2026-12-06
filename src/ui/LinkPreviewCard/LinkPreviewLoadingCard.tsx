/**
 * The composer's card for a link whose preview is still on its way.
 *
 * It sits where the ready card will be drawn and has that card's frame (border,
 * radius, background), so the ready card takes its place without a jump. It
 * names the link's own host, as the ready card does, and the app's one spinner says the
 * preview is coming. It fetches nothing and reads nothing but the link itself.
 */

import React from "react";
import { StyleSheet, Text, View } from "react-native";

import { parsePreviewUrl } from "@/shared/linkPreviewParse";
import { useTheme } from "@/ui/theme";
import { Spinner } from "@/ui/motion";

interface LinkPreviewLoadingCardProps {
  url: string;
}

function LinkPreviewLoadingCardInner({ url }: LinkPreviewLoadingCardProps) {
  const { theme } = useTheme();
  const parsed = parsePreviewUrl(url);
  const host = parsed.ok ? parsed.host : "";

  return (
    <View
      style={[
        styles.card,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.backgroundSecondary },
      ]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading link preview"
      accessibilityState={{ busy: true }}
      testID="draft-link-preview-loading"
    >
      <View style={styles.textBlock}>
        {host ? (
          <Text numberOfLines={1} style={[styles.site, { color: theme.colors.textSecondary }]}>
            {host}
          </Text>
        ) : null}
        <View style={styles.row}>
          <Spinner size={16} tone="muted" />
          <Text numberOfLines={1} style={[styles.status, { color: theme.colors.textSecondary }]}>
            Loading preview…
          </Text>
        </View>
      </View>
    </View>
  );
}

// The frame and the text sizes are LinkPreviewCard's (its `card`, `body` and
// `site`), so the two cards are drawn alike in the composer.
const styles = StyleSheet.create({
  card: {
    marginTop: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    overflow: "hidden",
    alignSelf: "stretch",
    paddingHorizontal: 10,
    paddingVertical: 8,
    // Room for the × on the card's top-right corner.
    paddingRight: 36,
  },
  textBlock: {
    gap: 4,
  },
  site: {
    fontSize: 11,
    fontWeight: "500",
    textTransform: "uppercase",
    letterSpacing: 0.3,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  status: {
    fontSize: 14,
  },
});

export const LinkPreviewLoadingCard = React.memo(LinkPreviewLoadingCardInner);
