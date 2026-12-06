/**
 * ClosableCard
 *
 * The one card that sits on top of the Chats list and can be closed: an accent
 * tinted card with the icon in a tinted circle, a bold title over a quiet line, a
 * chip saying what a tap does and a small X in the top-right corner. The
 * requests row and the trial notice's banner are both this, so the two cards
 * read as one family and cannot drift apart.
 *
 * The X is a sibling of the tap target, never inside it, so closing never runs
 * the tap. It holds no state: what closing records, and what a tap does, are the
 * caller's.
 */

import React, { useMemo } from "react";
import { View, Text, Pressable } from "react-native";
import { useTheme } from "@/ui/theme";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol/IconSymbol";
import { createStyles } from "./ClosableCard.styles";

interface ClosableCardProps {
  icon: IconSymbolName;
  title: string;
  detail: string;
  /** The chip's text: what a tap does. */
  cta: string;
  onPress: () => void;
  onClose: () => void;
  /** Read by the screen reader for the tap target. */
  accessibilityLabel: string;
  /** Read by the screen reader for the X. */
  closeAccessibilityLabel: string;
}

export function ClosableCard({
  icon,
  title,
  detail,
  cta,
  onPress,
  onClose,
  accessibilityLabel,
  closeAccessibilityLabel,
}: ClosableCardProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // The trial banner's look (ExpiryBanner): a card tinted with the accent, the
  // icon in a tinted circle, a bold title over a quiet line.
  const accent = theme.colors.primary;
  return (
    <View style={[styles.row, { backgroundColor: `${accent}1F`, borderColor: `${accent}66` }]}>
      <Pressable
        style={({ pressed }) => [styles.main, pressed && styles.mainPressed]}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
      >
        <View style={[styles.iconCircle, { backgroundColor: `${accent}33` }]}>
          <IconSymbol name={icon} size={16} color={accent} />
        </View>
        <View style={styles.text}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          <Text style={styles.detail} numberOfLines={1}>
            {detail}
          </Text>
        </View>
        <View style={[styles.cta, { backgroundColor: accent }]}>
          <Text style={styles.ctaText} numberOfLines={1}>
            {cta}
          </Text>
        </View>
      </Pressable>
      <Pressable
        style={({ pressed }) => [
          styles.close,
          { backgroundColor: `${accent}26` },
          pressed && styles.mainPressed,
        ]}
        onPress={onClose}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel={closeAccessibilityLabel}
      >
        <IconSymbol name="xmark" size={10} color={theme.colors.textSecondary} />
      </Pressable>
    </View>
  );
}
