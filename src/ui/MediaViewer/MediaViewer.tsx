/**
 * MediaViewer — the ONE full-screen image viewer.
 *
 * Extracted from `AttachmentBubble`, where it was the only one in daily use, so
 * the collage can borrow it instead of re-implementing it. `AttachmentGrid` had
 * its own second viewer, and the difference between the two is what broke the
 * first attempt at collages:
 *
 *   - it had no share, no save, no delete and no zoom
 *   - and it opened with `if (viewerIndex === null) return null`, which
 *     UNMOUNTS the Modal — and with it the GestureHandlerRootView and its
 *     detectors — every time the viewer closed. Closing a photo left the touch
 *     pipeline dead and froze the whole chat.
 *
 * So the rule this component exists to hold: **the Modal's mounting must never
 * depend on whether the viewer is open.** It mounts whenever there is anything
 * to show and toggles `visible`. Anyone editing this file needs to know that
 * `{isOpen && <LockAwareModal/>}` is not a simplification, it is the bug.
 *
 * ## Paging, and why closing is a BUTTON
 *
 * Three gestures wanted the same finger: horizontal pan (page), vertical pan
 * (swipe to dismiss), and pinch. Composing all three is what makes viewers like
 * this fragile, so the swipe-to-dismiss is gone by decision and closing is the
 * Close button. What is left composes cleanly:
 *
 *   horizontal  -> the FlatList's own paging, not a gesture of ours
 *   pinch + double tap + single tap -> per page, inside the page
 *   zoomed in   -> the list stops scrolling so the pan belongs to the image
 *
 * A page whose item is a video (`isVideoItem`) draws the attachment's player, not
 * an image, playing only while it is the page on screen (a
 * video in a collage, or opened from a profile's Media tab, was drawn as a broken
 * image). Zoom and pan are an image page's alone.
 *
 * Presentation only. Callers pass URIs they have already decrypted — both of
 * them decrypt for display anyway — so there is no second copy of the
 * download/decrypt path to drift either.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Text, View, useWindowDimensions, type ViewToken } from "react-native";
import { Spinner } from "@/ui/motion";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { SealedImage } from "@/ui/SealedImage";
import * as Haptics from "expo-haptics";
import * as Sharing from "expo-sharing";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  FadeIn,
  FadeOut,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import { showAlert } from "@/shared/alert";
import { IconSymbol } from "@/ui/IconSymbol";
import { logger } from "@/infrastructure/logger";
import { copyWithFriendlyFilename } from "@/shared/mediaFilename";
import { isVideoItem } from "./isVideoItem";
import { MediaViewerVideoPage } from "./MediaViewerVideoPage";
import { saveMediaToPhotos } from "@/shared/saveToPhotos";
import { createViewerStyles } from "./MediaViewer.styles";
import { MediaViewerChrome } from "./MediaViewerChrome";
import { chromeShownFor, closeShownFor } from "./viewerChrome";
import { useLockSuppressed } from "@/shared/hooks/useLockSuppressed";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";

export interface MediaViewerItem {
  /**
   * A local media path. The caller resolves it; this component does no I/O of its
   * own — the file is an envelope at rest and the page decrypts it for as long as
   * it is mounted (`SealedImage`), and save / share copy it out
   * through `plainMedia`.
   */
  uri: string;
  /** Used for the share mime type and to identify the message on delete. */
  mimeType?: string | null;
  messageId?: string | null;
}

interface MediaViewerProps {
  visible: boolean;
  items: MediaViewerItem[];
  /** Which item to OPEN on. The viewer owns the page from there — swipe to change it. */
  index: number;
  /** Only the sender may delete. */
  isFromUser: boolean;
  onClose: () => void;
  onDelete?: (messageId: string) => void;
  /** The image failed to render — the caller may want to drop its cached uri. */
  onImageError?: (index: number) => void;
}

/**
 * One zoomable page.
 *
 * Its own component so each page owns its own shared values: a single set
 * shared across pages leaves page 2 opening at whatever zoom page 1 was left
 * at, and resetting them centrally means reaching into a page from outside.
 */
function MediaViewerPage({
  uri,
  width,
  style,
  resetToken,
  onToggleControls,
  onZoomChange,
  onError,
}: {
  uri: string;
  width: number;
  style: ReturnType<typeof createViewerStyles>;
  /**
   * Bumped on every open. The Modal deliberately does NOT unmount its children
   * (that is the rule this whole component exists to hold), so a page zoomed to
   * 2.5x and then closed would reopen at 2.5x — and with its pan still enabled,
   * which blocks the swipe. Resetting on the parent alone is not enough: the
   * zoom lives here.
   */
  resetToken: number;
  onToggleControls: () => void;
  onZoomChange: (zoomed: boolean) => void;
  onError: () => void;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const offsetX = useSharedValue(0);
  const offsetY = useSharedValue(0);
  const savedOffsetX = useSharedValue(0);
  const savedOffsetY = useSharedValue(0);
  // Mirrors the zoom on the JS side, because the pan gesture below must be
  // BUILT enabled or disabled — a shared value cannot decide that.
  const [isZoomed, setIsZoomed] = useState(false);

  const setZoomed = useCallback(
    (z: boolean) => {
      setIsZoomed(z);
      onZoomChange(z);
    },
    [onZoomChange],
  );

  useEffect(() => {
    scale.value = 1;
    savedScale.value = 1;
    offsetX.value = 0;
    offsetY.value = 0;
    savedOffsetX.value = 0;
    savedOffsetY.value = 0;
    setIsZoomed(false);
  }, [resetToken, scale, savedScale, offsetX, offsetY, savedOffsetX, savedOffsetY]);

  const resetZoom = () => {
    "worklet";
    scale.value = withTiming(1, { duration: 200 });
    savedScale.value = 1;
    offsetX.value = withTiming(0, { duration: 200 });
    offsetY.value = withTiming(0, { duration: 200 });
    savedOffsetX.value = 0;
    savedOffsetY.value = 0;
    runOnJS(setZoomed)(false);
  };

  // Pans the image within its bounds — and is DISABLED unless zoomed.
  //
  // Not "enabled but ignores the event": a Pan that activates has already
  // claimed the touch, and the enclosing FlatList never sees it. Returning
  // early inside onUpdate leaves the gesture active, which is exactly why the
  // horizontal swipe did nothing at all. Disabled, the finger
  // reaches the list and the page turns.
  const panGesture = Gesture.Pan()
    .enabled(isZoomed)
    .maxPointers(1)
    .minDistance(10)
    .onUpdate(event => {
      const maxX = (scale.value - 1) * (width / 2);
      const maxY = (scale.value - 1) * 350;
      offsetX.value = Math.max(-maxX, Math.min(maxX, savedOffsetX.value + event.translationX));
      offsetY.value = Math.max(-maxY, Math.min(maxY, savedOffsetY.value + event.translationY));
    })
    .onEnd(() => {
      savedOffsetX.value = offsetX.value;
      savedOffsetY.value = offsetY.value;
    });

  const pinchGesture = Gesture.Pinch()
    .onUpdate(event => {
      scale.value = Math.max(1, Math.min(5, savedScale.value * event.scale));
    })
    .onEnd(() => {
      savedScale.value = scale.value;
      if (scale.value <= 1.05) resetZoom();
      else runOnJS(setZoomed)(true);
    });

  // The single tap waits for the double to fail (`Gesture.Exclusive` below): the double gives
  // up a quarter second after the first tap, and the single may last half a second, twice
  // that, so a tap is never lost to the wait. A single that also waited on its own (an extra
  // `requireExternalGestureToFail`) or ended at a quarter second failed most taps.
  const doubleTapGesture = Gesture.Tap()
    .numberOfTaps(2)
    .maxDuration(250)
    .maxDelay(250)
    .onEnd(() => {
      if (scale.value > 1.05) {
        resetZoom();
      } else {
        scale.value = withTiming(2.5, { duration: 250 });
        savedScale.value = 2.5;
        runOnJS(setZoomed)(true);
      }
    });

  const singleTapGesture = Gesture.Tap()
    .numberOfTaps(1)
    .maxDuration(500)
    .onEnd(() => {
      runOnJS(onToggleControls)();
    });

  const composed = Gesture.Simultaneous(
    pinchGesture,
    panGesture,
    Gesture.Exclusive(doubleTapGesture, singleTapGesture),
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: offsetX.value },
      { translateY: offsetY.value },
      { scale: scale.value },
    ],
  }));

  // Not decrypted yet. Reachable now that you can swipe: the grid starts every
  // thumbnail downloading at once, but a page can be reached before its file
  // has landed. A spinner says "coming"; an Image with an empty uri is a black
  // rectangle that looks broken.
  if (!uri) {
    return (
      <View style={[{ width, height: "100%" }, style.pagePlaceholder]}>
        <Spinner size={20} tone="brand" />
      </View>
    );
  }

  return (
    <View style={{ width, height: "100%" }}>
      <GestureDetector gesture={composed}>
        <Animated.View style={[style.fullImage, animatedStyle]}>
          <SealedImage uri={uri} style={style.fullImage} contentFit="contain" onError={onError} />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

export function MediaViewer({
  visible,
  items,
  index,
  isFromUser,
  onClose,
  onDelete,
  onImageError,
}: MediaViewerProps) {
  const suppressWhile = useLockSuppressed();
  const { width } = useWindowDimensions();
  const styles = useMemo(() => createViewerStyles(), []);

  const [showControls, setShowControls] = useState(true);
  const [showSavedIndicator, setShowSavedIndicator] = useState(false);
  const [page, setPage] = useState(index);
  const [zoomed, setZoomed] = useState(false);
  const [openToken, setOpenToken] = useState(0);
  const listRef = useRef<FlatList<MediaViewerItem>>(null);

  // Every open starts on the tapped photo, unzoomed, chrome showing. Without
  // this a viewer closed while zoomed or on page 3 reopens that way — which is
  // what `AttachmentGrid`'s viewer did, since it reset nothing and relied on
  // unmounting to forget.
  // Whether the Modal has been presented (its fade-in ended): the buttons are
  // mounted only then, shown, so a glass button is never laid under a view that
  // is still nearly transparent, nor first laid hidden. Closing sets it back to
  // false, and so does an iOS dismissal (the app lock hides the Modal without
  // closing the viewer); Android reports no dismissal, and draws no glass. A
  // dismissal that lands while the Modal is meant to show (a reopen inside the
  // fade-out) is not taken, so Close can never be left unmounted.
  const appLocked = useAppLockActive();
  const meantToShow = visible && !appLocked;
  const meantToShowRef = useRef(meantToShow);
  meantToShowRef.current = meantToShow;
  const [presented, setPresented] = useState(false);
  const onShown = useCallback(() => setPresented(true), []);
  const onDismissed = useCallback(() => {
    if (!meantToShowRef.current) setPresented(false);
  }, []);
  useEffect(() => {
    if (!visible) {
      setPresented(false);
      return;
    }
    setPage(index);
    setZoomed(false);
    setShowControls(true);
    setOpenToken(t => t + 1);
  }, [visible, index]);

  const toggleControls = useCallback(() => setShowControls(prev => !prev), []);

  const item = items[page];
  // A video page keeps the chrome: it has no tap of ours to bring it back (the
  // player's taps are its own), and the player is laid out between it. Hidden on
  // an image page, it comes back on a video page.
  const chromeShown = chromeShownFor({
    showControls,
    isVideo: !!item && isVideoItem(item),
    presented,
  });
  const closeShown = closeShownFor({ presented });
  // The chrome's measured heights, which a video page is inset by.
  const [headerHeight, setHeaderHeight] = useState(0);
  const [footerHeight, setFooterHeight] = useState(0);

  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    const first = viewableItems[0];
    if (first?.index != null) {
      setPage(first.index);
      // A new page is a fresh page: it mounts unzoomed, so the list must scroll
      // again even if the one left behind was zoomed in.
      setZoomed(false);
    }
  }).current;
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 60 }).current;

  const handleSaveToPhotos = useCallback(async () => {
    if (!item?.uri) {
      showAlert("Error", "Media not loaded yet");
      return;
    }
    // Permission, the gallery write, and every failure message live in
    // saveMediaToPhotos. Only success is this component's business.
    if (!(await saveMediaToPhotos(item.uri, isVideoItem(item)))) return;

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setShowSavedIndicator(true);
    setTimeout(() => setShowSavedIndicator(false), 1500);
  }, [item]);

  const handleShare = useCallback(async () => {
    if (!item?.uri) {
      showAlert("Error", "Media not loaded yet");
      return;
    }
    try {
      if (!(await Sharing.isAvailableAsync())) {
        showAlert("Error", "Sharing is not available on this device");
        return;
      }
      const video = isVideoItem(item);
      // This share's own copy, ended when the sheet returns.
      const copy = await copyWithFriendlyFilename(item.uri, video);
      try {
        // The share sheet hands the screen over: not a return to lock.
        await suppressWhile(() =>
          Sharing.shareAsync(copy.uri, {
            mimeType: item.mimeType || (video ? "video/mp4" : "image/jpeg"),
            dialogTitle: video ? "Share Video" : "Share Image",
          }),
        );
      } finally {
        await copy.discard();
      }
    } catch (err) {
      logger.error("mediaviewer.share_failed", err instanceof Error ? err : undefined);
      showAlert("Error", "Failed to share media");
    }
  }, [item, suppressWhile]);

  const handleDelete = useCallback(() => {
    const messageId = item?.messageId;
    if (!messageId) {
      showAlert("Error", "Message ID not found");
      return;
    }
    // DELETE IS PER MESSAGE, and a collage is ONE message.
    //
    // There is no per-attachment delete anywhere in this app — client or
    // server. The only operation is `deleteMessage`, and attachments are
    // cleaned up by message id. With one photo per message that distinction
    // was invisible; with five it is not, and "Are you sure you want to delete
    // this?" over a single photo promised something the app cannot do. It
    // removed all five, which is what the owner hit.
    //
    // So the prompt says what will actually happen. Removing one photo from a
    // sent message is a separate feature, not a wording problem.
    const count = items.length;
    const isCollage = count > 1;
    showAlert(
      isCollage ? "Delete all photos" : "Delete Media",
      isCollage
        ? `These ${count} photos were sent as one message, so they are deleted together.`
        : "Are you sure you want to delete this?",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: isCollage ? `Delete all ${count}` : "Delete",
          style: "destructive",
          onPress: () => {
            onDelete?.(messageId);
            onClose();
          },
        },
      ],
    );
  }, [item?.messageId, items.length, onDelete, onClose]);

  const renderPage = useCallback(
    ({ item: pageItem, index: pageIndex }: { item: MediaViewerItem; index: number }) =>
      isVideoItem(pageItem) ? (
        <MediaViewerVideoPage
          uri={pageItem.uri}
          width={width}
          style={styles}
          playing={visible && pageIndex === page}
          insetTop={headerHeight}
          insetBottom={footerHeight}
          onError={() => {
            onClose();
            onImageError?.(pageIndex);
          }}
        />
      ) : (
        <MediaViewerPage
          uri={pageItem.uri}
          width={width}
          style={styles}
          resetToken={openToken}
          onToggleControls={toggleControls}
          onZoomChange={setZoomed}
          onError={() => {
            onClose();
            onImageError?.(pageIndex);
          }}
        />
      ),
    [
      width,
      styles,
      openToken,
      toggleControls,
      onClose,
      onImageError,
      visible,
      page,
      headerHeight,
      footerHeight,
    ],
  );

  const getItemLayout = useCallback(
    (_: unknown, i: number) => ({ length: width, offset: width * i, index: i }),
    [width],
  );

  // NOTHING here may be gated on `visible`. Mounting the Modal only while open
  // is exactly what left the gesture pipeline dead on close.
  if (items.length === 0) return null;

  return (
    <LockAwareModal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      onShow={onShown}
      onDismiss={onDismissed}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaView
          style={styles.container}
          // A screen reader stays inside the viewer, and its escape gesture closes it.
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
        >
          <FlatList
            ref={listRef}
            data={items}
            renderItem={renderPage}
            // NOT messageId: every photo in a collage belongs to the SAME
            // message, so that would be five identical keys.
            keyExtractor={(it, i) => `${i}:${it.uri}`}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            // Zoomed in, the finger belongs to the image. Leaving the list
            // scrollable there makes a pan half-move the photo and half-turn
            // the page, which is the interaction this design avoids.
            scrollEnabled={!zoomed && items.length > 1}
            initialScrollIndex={index}
            getItemLayout={getItemLayout}
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={viewabilityConfig}
            // A video page plays only while it is the page on screen: the list
            // draws its pages again when the page or the viewer's visibility changes.
            extraData={`${visible}:${page}:${headerHeight}:${footerHeight}`}
            style={styles.fullImage}
          />

          {presented && (
            <MediaViewerChrome
              shown={chromeShown}
              closeShown={closeShown}
              counter={items.length > 1 ? `${page + 1} / ${items.length}` : null}
              canDelete={isFromUser}
              onClose={onClose}
              onSave={handleSaveToPhotos}
              onShare={handleShare}
              onDelete={handleDelete}
              onHeaderLayout={setHeaderHeight}
              onFooterLayout={setFooterHeight}
            />
          )}

          {showSavedIndicator && (
            <Animated.View
              entering={FadeIn.duration(200)}
              exiting={FadeOut.duration(200)}
              style={styles.savedIndicatorOverlay}
            >
              <View style={styles.savedIndicatorContent}>
                <IconSymbol name="checkmark.circle.fill" size={60} color="#4CD964" />
                <Text style={styles.savedIndicatorText}>Done</Text>
              </View>
            </Animated.View>
          )}
        </SafeAreaView>
      </GestureHandlerRootView>
    </LockAwareModal>
  );
}
