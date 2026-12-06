import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import React from "react";
import { Image, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import Animated, { FadeInDown, FadeOutDown } from "react-native-reanimated";
import { styles } from "./ImagePreview.styles";

interface ImagePreviewProps {
  uri: string;
  onDelete: () => void;
  isSending?: boolean;
}

export function ImagePreview({ uri, onDelete, isSending = false }: ImagePreviewProps) {
  const { theme } = useTheme();
  const isDark = theme.colors.background === "#000000";
  const hasGlassSupport = isLiquidGlassAvailable();

  const imageContent = (
    <View>
      <Image source={{ uri }} style={styles.previewImage} />
      {isSending && (
        <View style={localStyles.sendingOverlay}>
          <Spinner size={20} tone="onPrimary" />
          <Text style={localStyles.sendingText}>Sending...</Text>
        </View>
      )}
    </View>
  );

  return (
    <Animated.View
      entering={FadeInDown.duration(300)}
      exiting={FadeOutDown.duration(200)}
      style={styles.imagePreviewContainer}
    >
      <View style={styles.imagePreviewWrapper}>
        {hasGlassSupport ? (
          <GlassView style={styles.imagePreviewGlass} glassEffectStyle="regular">
            {imageContent}
          </GlassView>
        ) : (
          <BlurView
            intensity={80}
            tint={isDark ? "dark" : "light"}
            style={[
              styles.imagePreviewGlass,
              {
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.95)",
              },
            ]}
          >
            {imageContent}
          </BlurView>
        )}
        {!isSending && (
          <TouchableOpacity
            style={[styles.deleteImageButton, { backgroundColor: theme.colors.error || "#FF3B30" }]}
            onPress={onDelete}
            activeOpacity={0.8}
          >
            <IconSymbol name="xmark" size={12} color="#FFFFFF" />
          </TouchableOpacity>
        )}
      </View>
    </Animated.View>
  );
}

const localStyles = StyleSheet.create({
  sendingOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    borderRadius: 14,
    justifyContent: "center",
    alignItems: "center",
    gap: 4,
  },
  sendingText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "600",
  },
});
