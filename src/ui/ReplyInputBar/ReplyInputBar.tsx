import type { Message } from "@/db/types";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import React from "react";
import { Text, TouchableOpacity, View } from "react-native";
import Animated, { SlideInDown, SlideOutDown } from "react-native-reanimated";
import { createStyles } from "./ReplyInputBar.styles";

const hasGlassSupport = isLiquidGlassAvailable();

interface ReplyInputBarProps {
  /** The message being replied to */
  replyingTo: Message;
  /** Display name of the original message sender */
  senderName: string;
  /** Callback when user cancels the reply */
  onCancel: () => void;
}

export function ReplyInputBar({ replyingTo, senderName, onCancel }: ReplyInputBarProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);

  // Get the message content - prefer decrypted content
  const content = (replyingTo as any).decrypted_content || replyingTo.encrypted_content || "";

  // Get preview content based on message type
  const getPreviewContent = () => {
    switch (replyingTo.content_type) {
      case "IMAGE":
        return content || "📷 Image";
      case "VIDEO":
        return content || "🎬 Video";
      case "AUDIO":
        return "🎤 Voice memo";
      case "FILE":
        return content || "📎 File";
      default:
        // Truncate text if too long
        return content.length > 50 ? content.substring(0, 50) + "..." : content;
    }
  };

  const innerContent = (
    <>
      <View style={styles.previewContainer}>
        <View style={styles.iconContainer}>
          <IconSymbol name="arrowshape.turn.up.left" size={14} color={theme.colors.primary} />
        </View>
        <View style={styles.textContainer}>
          <Text style={styles.replyingTo} numberOfLines={1}>
            Replying to {senderName}
          </Text>
          <Text style={styles.preview} numberOfLines={1}>
            {getPreviewContent()}
          </Text>
        </View>
      </View>
      <TouchableOpacity onPress={onCancel} style={styles.cancelButton} activeOpacity={0.7}>
        <IconSymbol name="xmark" size={16} color="rgba(255, 255, 255, 0.6)" />
      </TouchableOpacity>
    </>
  );

  if (hasGlassSupport) {
    return (
      <View style={styles.wrapper}>
        <GlassView
          style={styles.glassContainer}
          glassEffectStyle="regular"
          tintColor="dark"
          isInteractive={true}
        >
          <View style={styles.glassInner}>{innerContent}</View>
        </GlassView>
      </View>
    );
  }

  return (
    <Animated.View
      entering={SlideInDown.duration(200)}
      exiting={SlideOutDown.duration(150)}
      style={styles.wrapper}
    >
      <BlurView intensity={80} tint="dark" style={styles.blurContainer}>
        <View style={styles.blurInner}>{innerContent}</View>
      </BlurView>
    </Animated.View>
  );
}
