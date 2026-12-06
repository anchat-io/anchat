/**
 * MultiAttachmentPreview Component
 * Displays a preview of pending image/video attachments
 */

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { getFileIcon } from "@/shared/fileIcons";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { Image } from "expo-image";
import React, { useState, useEffect } from "react";
import { ScrollView, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import Animated, { FadeIn } from "react-native-reanimated";
import { styles, overlayColors } from "./MultiAttachmentPreview.styles";

export interface PendingAttachment {
  id: string;
  uri: string;
  type: "IMAGE" | "VIDEO" | "FILE";
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  duration?: number;
  name?: string;
  thumbnailUri?: string;
}

interface MultiAttachmentPreviewProps {
  attachments: PendingAttachment[];
  onDelete: (attachmentId: string) => void;
  isSending?: boolean;
  /** Upload progress percentage (0-100), shown during upload */
  uploadProgress?: number;
  /** Optional cancel handler shown while uploading */
  onCancel?: () => void;
}

export function MultiAttachmentPreview({
  attachments,
  onDelete,
  isSending = false,
  uploadProgress,
  onCancel,
}: MultiAttachmentPreviewProps) {
  const { theme } = useTheme();
  const isDark = theme.colors.background === "#000000";
  const hasGlassSupport = isLiquidGlassAvailable();

  // Smoothly animated display progress (prevents jumpy UI)
  const [displayProgress, setDisplayProgress] = useState(0);

  // Smooth animation for upload progress (same pattern as download progress)
  useEffect(() => {
    if (uploadProgress === undefined) {
      setDisplayProgress(0);
      return;
    }

    // Snap to 100 the instant the upload completes — the message bubble appears
    // right after (sendMessage), so without this the easing animation is still
    // catching up (~80%) when the bubble pops in, making it look like it "sent
    // at 80%". The intermediate 0→90 values still animate smoothly.
    if (uploadProgress >= 100) {
      setDisplayProgress(100);
      return;
    }

    const targetProgress = uploadProgress;
    let animationFrame: ReturnType<typeof setTimeout> | null = null;

    const animate = () => {
      setDisplayProgress(current => {
        if (current >= targetProgress) {
          return targetProgress;
        }
        // Move 15% closer each frame for smooth easing
        const step = Math.max(1, Math.ceil((targetProgress - current) * 0.15));
        const next = Math.min(current + step, targetProgress);
        if (next < targetProgress) {
          animationFrame = setTimeout(animate, 30);
        }
        return next;
      });
    };

    animate();

    return () => {
      if (animationFrame) {
        clearTimeout(animationFrame);
      }
    };
  }, [uploadProgress]);

  const renderAttachment = (attachment: PendingAttachment, index: number) => {
    // Calculate size based on number of attachments
    const attachmentCount = attachments.length;
    let width = 80;
    let height = 80;

    if (attachmentCount === 1) {
      width = 120;
      height = 120;
    } else if (attachmentCount === 2) {
      width = 100;
      height = 100;
    }

    const content = (
      <>
        {attachment.type === "FILE" ? (
          <View
            style={[
              styles.attachmentImage,
              {
                width,
                height,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: `${theme.colors.primary}22`,
              },
            ]}
          >
            <IconSymbol
              name={getFileIcon(attachment.mimeType)}
              size={28}
              color={theme.colors.primary}
            />
          </View>
        ) : (
          <Image
            source={{ uri: attachment.thumbnailUri || attachment.uri }}
            style={[styles.attachmentImage, { width, height }]}
            contentFit="cover"
          />
        )}

        {/* Video play icon overlay */}
        {attachment.type === "VIDEO" && !isSending && (
          <View style={styles.videoOverlay}>
            <View style={styles.playIconContainer}>
              <IconSymbol name="play.fill" size={20} color={overlayColors.white} />
            </View>
            {attachment.duration && (
              <Text style={styles.durationText}>
                {Math.floor(attachment.duration / 60000)}:
                {String(Math.floor((attachment.duration % 60000) / 1000)).padStart(2, "0")}
              </Text>
            )}
          </View>
        )}

        {/* Sending overlay with upload progress */}
        {isSending && uploadProgress !== undefined && (
          <View style={styles.sendingOverlay}>
            <Spinner size={20} tone="onPrimary" />
            <Text style={styles.sendingText}>{displayProgress}%</Text>
          </View>
        )}

        {/* Cancel-upload button — shown while uploading so the user can abort
            an in-flight upload (the abort propagates to the SDK and
            terminates the socket, code "ABORTED", never retried). Rendered
            after the overlay so it stays on top + tappable. */}
        {isSending && onCancel && (
          <TouchableOpacity
            style={[styles.deleteButton, { backgroundColor: theme.colors.error || "#FF3B30" }]}
            onPress={onCancel}
            activeOpacity={0.8}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <IconSymbol name="xmark" size={10} color={overlayColors.white} />
          </TouchableOpacity>
        )}

        {/* Delete button - hidden when sending */}
        {!isSending && (
          <TouchableOpacity
            style={[styles.deleteButton, { backgroundColor: theme.colors.error || "#FF3B30" }]}
            onPress={() => onDelete(attachment.id)}
            activeOpacity={0.8}
          >
            <IconSymbol name="xmark" size={10} color={overlayColors.white} />
          </TouchableOpacity>
        )}

        {/* Attachment count badge */}
        {index === 0 && attachments.length > 1 && !isSending && (
          <View style={[styles.countBadge, { backgroundColor: overlayColors.badgeBackground }]}>
            <Text style={[styles.countText, { color: overlayColors.white }]}>
              {attachments.length}
            </Text>
          </View>
        )}
      </>
    );

    const wrapperStyle = [
      styles.attachmentWrapper,
      {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.95)",
      },
    ];

    if (hasGlassSupport) {
      return (
        <Animated.View key={attachment.id} entering={FadeIn.duration(200).delay(index * 50)}>
          <GlassView style={wrapperStyle} glassEffectStyle="regular">
            {content}
          </GlassView>
        </Animated.View>
      );
    }

    return (
      <Animated.View key={attachment.id} entering={FadeIn.duration(200).delay(index * 50)}>
        <BlurView intensity={80} tint={isDark ? "dark" : "light"} style={wrapperStyle}>
          {content}
        </BlurView>
      </Animated.View>
    );
  };

  return (
    <Animated.View
      // Opacity only on the way in: the row takes its own height in the
      // composer's column, so a vertical slide on top of that read as a bounce.
      // And NO exit animation: on send the message lands in the list at once,
      // and a row still fading out kept its height for those frames — the list
      // was pushed up, then fell back when the row went.
      // Gone in the same frame, the list moves once.
      entering={FadeIn.duration(200)}
      style={styles.container}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {attachments.map((attachment, index) => renderAttachment(attachment, index))}
      </ScrollView>
    </Animated.View>
  );
}
