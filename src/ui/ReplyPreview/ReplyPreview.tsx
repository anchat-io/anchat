import type { ReplyQuote } from "@/presentation/hooks/quotedMessages";
import { useTheme } from "@/ui/theme";
import React from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { PrivacyShield } from "@/features/touchReveal";
import { createStyles } from "./ReplyPreview.styles";
import { quotePreviewText } from "./quotePreviewText";

interface ReplyPreviewProps {
  /** What is quoted: the original, or what this device knows of it. */
  quote: ReplyQuote;
  /** Display name of the original message sender */
  senderName: string;
  /** Callback when user taps to scroll to original message */
  onPress?: () => void;
  /** Whether this is displayed inside a message bubble (more compact) */
  compact?: boolean;
  /** Whether this reply is from the current user (affects styling) */
  isFromUser?: boolean;
}

export function ReplyPreview({
  quote,
  senderName,
  onPress,
  compact = false,
  isFromUser = false,
}: ReplyPreviewProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);

  const Container = onPress ? TouchableOpacity : View;
  const containerProps = onPress ? { onPress, activeOpacity: 0.7 } : {};

  return (
    <Container
      {...containerProps}
      style={[
        styles.container,
        compact && styles.compactContainer,
        isFromUser && styles.userContainer,
      ]}
    >
      <View style={styles.bar} />
      <View style={styles.content}>
        {/* Privacy: the quoted sender + message preview is sensitive content, so
            shield it like the message text (the coloured bar stays as the visual
            cue that a reply is present). */}
        <PrivacyShield kind="text">
          {senderName ? (
            <Text style={styles.senderName} numberOfLines={1}>
              {senderName}
            </Text>
          ) : null}
          <Text
            style={[styles.messagePreview, isFromUser && styles.userMessagePreview]}
            numberOfLines={1}
          >
            {quotePreviewText(quote)}
          </Text>
        </PrivacyShield>
      </View>
    </Container>
  );
}
