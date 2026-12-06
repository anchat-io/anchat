/**
 * AvatarViewer Component
 * Displays a full-screen image preview for avatars with swipe-to-close functionality
 */

import React, { useEffect, useState } from "react";
import { View, TouchableOpacity, StyleSheet } from "react-native";
import { Spinner } from "@/ui/motion";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { Image } from "expo-image";
import { IconSymbol } from "@/ui/IconSymbol";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  runOnJS,
  interpolate,
  Extrapolate,
} from "react-native-reanimated";
import { getCachedAvatarUri } from "@/shared/avatarCache";
import { SealedImage } from "@/ui/SealedImage";
import { loadUserAvatarFile, userAvatarCacheKey } from "@/ui/UserAvatar/avatarFetch";
import { logger } from "@/infrastructure/logger";

interface AvatarViewerProps {
  visible: boolean;
  onClose: () => void;
  uri?: string;
  source?: any;
  isLoading?: boolean;
  /** For encrypted user avatars */
  encryptionKey?: string;
  /** User ID for cache key */
  userId?: string;
  /** Whether this is a custom user avatar (encrypted) */
  isUserAvatar?: boolean;
}

export function AvatarViewer({
  visible,
  onClose,
  uri,
  source,
  isLoading = false,
  encryptionKey,
  userId,
  isUserAvatar = false,
}: AvatarViewerProps) {
  const insets = useSafeAreaInsets();
  const translateY = useSharedValue(0);
  const viewerOpacity = useSharedValue(1);
  const [decryptedUri, setDecryptedUri] = useState<string | null>(null);
  const [decrypting, setDecrypting] = useState(false);

  // Reset animation values when viewer opens
  useEffect(() => {
    if (visible) {
      translateY.value = 0;
      viewerOpacity.value = 1;
    }
  }, [visible]);

  // Decrypt encrypted user avatars when viewer opens
  useEffect(() => {
    if (!visible || !isUserAvatar || !encryptionKey || !uri) {
      return;
    }

    let cancelled = false;
    setDecrypting(true);

    const loadDecryptedAvatar = async () => {
      try {
        // The file the profile image reads, under the key it reads it by: one cache entry and one download path for both, so a
        // download the profile image started is joined, not repeated, and what
        // this one stores is what the profile image finds. The user's own prefix
        // is what a purge of them owes it too (0094).
        const cacheKey = userAvatarCacheKey(userId, uri);
        const cachedUri = await getCachedAvatarUri(cacheKey);
        if (cachedUri && !cancelled) {
          setDecryptedUri(cachedUri);
          setDecrypting(false);
          return;
        }

        const outcome = await loadUserAvatarFile(uri, encryptionKey, userId);
        if (cancelled) return;
        if (outcome.kind === "ready") {
          setDecryptedUri(outcome.uri);
        } else {
          // Not a file: nothing to draw (`no_account` included: the viewer has no
          // account to show a picture of). The download logged why
          // (`attachment.avatar_download_failed` or `..._waiting_for_session`);
          // the encrypted CID is never handed to the image as if it were a URI.
          setDecryptedUri(null);
        }
        setDecrypting(false);
      } catch (error) {
        // The disk cache lookup or write failed: not a download outcome.
        logger.error("avatar_viewer.load_failed", error);
        if (!cancelled) {
          setDecryptedUri(null);
          setDecrypting(false);
        }
      }
    };

    loadDecryptedAvatar();

    return () => {
      cancelled = true;
    };
  }, [visible, isUserAvatar, encryptionKey, uri, userId]);

  const handleClose = () => {
    onClose();
  };

  const panGesture = Gesture.Pan()
    .onUpdate(event => {
      translateY.value = event.translationY;
      viewerOpacity.value = interpolate(
        event.translationY,
        [-200, 0, 200],
        [0.5, 1, 0.5],
        Extrapolate.CLAMP,
      );
    })
    .onEnd(event => {
      if (Math.abs(event.translationY) > 100 || Math.abs(event.velocityY) > 500) {
        const dest = event.translationY > 0 ? 1000 : -1000;
        translateY.value = withTiming(dest, { duration: 250 }, () => {
          runOnJS(handleClose)();
        });
        viewerOpacity.value = withTiming(0, { duration: 250 });
      } else {
        translateY.value = withSpring(0, { damping: 20, stiffness: 200 });
        viewerOpacity.value = withSpring(1);
      }
    });

  const animatedViewerStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: viewerOpacity.value,
  }));

  if (!visible) return null;

  return (
    <LockAwareModal visible={visible} transparent animationType="fade" onRequestClose={handleClose}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <GestureDetector gesture={panGesture}>
          <Animated.View style={[styles.container, animatedViewerStyle]}>
            {/* Close button */}
            <TouchableOpacity
              style={[styles.closeButton, { top: insets.top + 12 }]}
              onPress={handleClose}
              activeOpacity={0.7}
            >
              <IconSymbol name="xmark.circle.fill" size={36} color="#FFFFFF" />
            </TouchableOpacity>

            {/* Avatar preview — leave breathing room at the top so the image
                doesn't touch the status bar / dynamic island, plus matching
                bottom padding so the framing stays balanced. */}
            <View
              style={[
                styles.imageContainer,
                {
                  paddingTop: insets.top + 64,
                  paddingBottom: insets.bottom + 32,
                  paddingHorizontal: 16,
                },
              ]}
            >
              {isLoading || decrypting ? (
                <Spinner size={36} tone="brand" />
              ) : (
                // An encrypted user avatar that did not open draws nothing: its
                // `uri` is a storage CID, not an image.
                (source || !isUserAvatar || decryptedUri) &&
                (source ? (
                  <Image source={source} style={styles.fullImage} contentFit="contain" />
                ) : (
                  // The avatar file is an envelope at rest: shown
                  // through the gate, a remote URL passes it unchanged.
                  <SealedImage
                    uri={isUserAvatar ? decryptedUri : uri}
                    style={styles.fullImage}
                    contentFit="contain"
                  />
                ))
              )}
            </View>
          </Animated.View>
        </GestureDetector>
      </GestureHandlerRootView>
    </LockAwareModal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.95)",
    justifyContent: "center",
    alignItems: "center",
  },
  closeButton: {
    position: "absolute",
    top: 60,
    right: 20,
    zIndex: 10,
  },
  imageContainer: {
    width: "100%",
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
  },
  fullImage: {
    width: "100%",
    height: "100%",
  },
});
