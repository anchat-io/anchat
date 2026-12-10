/**
 * AttachmentGrid Component
 * Displays multiple images/videos in a responsive collage grid
 * Supports 1-5 attachments with responsive layout
 */

import { HISTORY_UNLOCKED_TOPIC } from "@/presentation/hooks/historyLocked";
import type { AttachmentMetadata } from "@/services/AttachmentService";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { SealedImage } from "@/ui/SealedImage";
import React, {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  useSyncExternalStore,
} from "react";
import { InteractionManager, Pressable, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";

import { createStyles, GRID_MAX_WIDTH } from "./AttachmentGrid.styles";
import { cidOf, loadTileUri } from "./loadTileUri";
import { onConnectionRestored } from "@/shared/connectionRestored";
import { attachmentCapsArrived } from "@/data/repositories/AttachmentRepository";
import { shownUriOf, TileLoads, tileSignature } from "./tileLoads";
import {
  isOwnCopyOwed,
  onOwedOwnCopiesChanged,
  owedOwnCopiesEpoch,
} from "@/data/attachments/owedOwnCopies";
import { MediaViewer, type MediaViewerItem } from "@/ui/MediaViewer";
import { PrivacyShield } from "@/features/touchReveal";

interface AttachmentGridProps {
  attachments: AttachmentMetadata[];
  isFromUser: boolean;
  conversationId: string;
  userId: string;
  onLongPress?: (event: any) => void;
  /** Deleting from the viewer, same contract as a single-image bubble. */
  onDelete?: (messageId: string) => void;
  /** Delivery ticks. On a stack they sat on the last bubble; here, on the collage. */
  statusIndicator?: React.ReactNode;
  /**
   * A caption block is rendered directly below. Squares off the bottom corners
   * so the two read as ONE bubble, exactly as `AttachmentBubble` does for a
   * single image — otherwise the caption looks like a second message.
   */
  hasCaption?: boolean;
}

export function AttachmentGrid({
  attachments,
  isFromUser,
  conversationId,
  userId,
  onLongPress,
  onDelete,
  statusIndicator,
  hasCaption,
}: AttachmentGridProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = isLiquidGlassAvailable();
  const isDark = theme.colors.background === "#000000";

  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const longPressActiveRef = useRef<boolean>(false);

  // What a tile loads reads the CURRENT attachments through a ref, so the loader
  // (and the effect that starts it) depends on the attachments alone: the in-flight
  // and loaded sets live in `TileLoads`, outside render, and a load settling cannot
  // change the identity of anything the effect watches.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const tiles = useMemo(
    () =>
      new TileLoads(
        async id => {
          const attachment = attachmentsRef.current.find(a => a.attachment_id === id);
          return attachment ? loadTileUri(attachment, conversationId, userId) : null;
        },
        {
          waitingOffline: (id, err) =>
            logger.info("attachment.tile_waiting_offline", {
              cid: cidOf(attachmentsRef.current, id),
              reason: err instanceof Error ? err.message : String(err),
            }),
          failed: (id, failure, err) =>
            logger.error("attachment.tile_load_failed", err, {
              cid: cidOf(attachmentsRef.current, id),
              kind: failure.kind,
            }),
        },
      ),
    [conversationId, userId],
  );
  const revision = useSyncExternalStore(tiles.subscribe, tiles.getRevision, tiles.getRevision);

  // Load all images - defer heavy decryption work to prevent UI blocking.
  // Asking is idempotent per tile and inputs (`TileLoads.request`), so this
  // re-running on any re-render starts nothing that has an entry.
  useEffect(() => {
    // Defer image loading until after interactions complete to prevent UI blocking
    // when entering a chat with many images
    const interactionHandle = InteractionManager.runAfterInteractions(() => {
      attachments.forEach(attachment => {
        const id = attachment.attachment_id;
        if (!id) return;
        if (attachment.attachment_type === "IMAGE" || attachment.attachment_type === "VIDEO") {
          tiles.request(id, tileSignature(attachment));
        }
      });
    });

    return () => {
      interactionHandle.cancel();
    };
  }, [attachments, tiles]);

  // A tile that waited on the transport is tried again when the connection comes
  // back, once; never on a clock. With no infra (torn down) there is no
  // connection to watch and a tap is what is left.
  const infra = useInfra();
  useEffect(() => {
    if (!infra) return;
    return onConnectionRestored(infra.rpc, () => tiles.connectionRestored());
  }, [infra, tiles]);
  // A tile the lock held loads again when the account's history opens.
  useEffect(() => {
    if (!infra) return;
    return infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => tiles.historyUnlocked());
  }, [infra, tiles]);

  // Fresh fetch caps kept on a tile's row (the author's answer, or the server's for a
  // public group) re-arm the tile that waited for them, as the single image's bubble does.
  const tileIds = attachments.map(a => a.attachment_id ?? "").join(",");
  useEffect(() => {
    if (!infra || tileIds === "") return;
    const offs = tileIds
      .split(",")
      .filter(id => id !== "")
      .map(id => infra.emitter.on(attachmentCapsArrived(id), () => tiles.capsArrived(id)));
    return () => offs.forEach(off => off());
  }, [infra, tiles, tileIds]);

  const formatDuration = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const getGridLayout = () => {
    const count = attachments.length;

    switch (count) {
      case 1:
        return {
          columns: 1,
          rows: 1,
          itemWidth: GRID_MAX_WIDTH,
          itemHeight: GRID_MAX_WIDTH * 0.75,
        };
      case 2:
        return {
          columns: 2,
          rows: 1,
          itemWidth: GRID_MAX_WIDTH / 2 - 2,
          itemHeight: GRID_MAX_WIDTH / 2,
        };
      case 3:
        // 1 large on top, 2 small below
        return {
          columns: 2,
          rows: 2,
          itemWidth: GRID_MAX_WIDTH / 2 - 2,
          itemHeight: GRID_MAX_WIDTH / 2 - 2,
          firstLarge: true,
        };
      case 4:
        return {
          columns: 2,
          rows: 2,
          itemWidth: GRID_MAX_WIDTH / 2 - 2,
          itemHeight: GRID_MAX_WIDTH / 2 - 2,
        };
      case 5:
        // 2 on top, 3 below
        return {
          columns: 3,
          rows: 2,
          itemWidth: GRID_MAX_WIDTH / 3 - 3,
          itemHeight: GRID_MAX_WIDTH / 3,
        };
      default:
        return {
          columns: 2,
          rows: 2,
          itemWidth: GRID_MAX_WIDTH / 2 - 2,
          itemHeight: GRID_MAX_WIDTH / 2 - 2,
        };
    }
  };

  const layout = getGridLayout();

  const owedEpoch = useSyncExternalStore(onOwedOwnCopiesChanged, owedOwnCopiesEpoch);

  const renderAttachment = (attachment: AttachmentMetadata, index: number) => {
    const attachmentId = attachment.attachment_id || `temp-${index}`;
    // A tile this device sent is drawn from the sender's own copy at once, while
    // its file waits, uploads or was refused, and stays the same
    // element once stored: the load ran behind a spinner first. When the row
    // changes under a drawn tile (the stored id lands), the tile keeps its
    // picture while it loads again (`shownUriOf`), so the same uri stays on
    // the same element from the tap to sent.
    // One owed (the vault was closed at the send, `owedOwnCopies.ts`) is not there yet: the
    // tile draws loading until it is paid.
    const ownCopyOwed = owedEpoch >= 0 && isOwnCopyOwed(attachment.attachment_id);
    const ownCopy =
      attachment.local_uri &&
      !ownCopyOwed &&
      (attachment.upload_status === "PENDING" ||
        attachment.upload_status === "UPLOADING" ||
        attachment.upload_status === "FAILED")
        ? attachment.local_uri
        : undefined;
    const tile = tiles.stateOf(attachmentId);
    const loadedUri = shownUriOf(tile);
    const imageUri = loadedUri ?? ownCopy;
    const isLoading = !imageUri && (tile?.kind === "loading" || ownCopyOwed);
    // Owed and nothing loading: waiting for the vault, drawn still. A spinner per tile while the
    // vault is closed animated every owed tile of the chat at once, for as long as it stayed shut.
    const spins = isLoading && tile?.kind === "loading";
    // Two facts, two looks: the transport being down (waits, no tap needed) and a
    // load that failed (tap to try again, unless nothing can change it).
    const isWaiting = !imageUri && tile?.kind === "waiting";
    const isFailed = !imageUri && tile?.kind === "failed";
    const isVideo = attachment.attachment_type === "VIDEO";

    // Special layout for 3 images - first one is larger
    let itemWidth = layout.itemWidth;
    let itemHeight = layout.itemHeight;

    if (attachments.length === 3 && index === 0) {
      itemWidth = GRID_MAX_WIDTH;
      itemHeight = GRID_MAX_WIDTH * 0.5;
    }

    // Layout for 5 images - first 2 are larger
    if (attachments.length === 5) {
      if (index < 2) {
        itemWidth = GRID_MAX_WIDTH / 2 - 2;
        itemHeight = GRID_MAX_WIDTH / 2;
      } else {
        itemWidth = GRID_MAX_WIDTH / 3 - 3;
        itemHeight = GRID_MAX_WIDTH / 3;
      }
    }

    const handlePress = () => {
      if (longPressActiveRef.current) {
        longPressActiveRef.current = false;
        return;
      }
      // Nothing to show until the image is decrypted. Opening on an empty uri
      // is a black screen the user has to dismiss.
      if (!imageUri) {
        if (TileLoads.retryable(tile)) tiles.retry(attachmentId);
        return;
      }
      setViewerIndex(index);
    };

    const handleLongPress = (event: any) => {
      // Marks the tap handler off, so a long-press does not also open the
      // viewer on release.
      longPressActiveRef.current = true;
      // Deliberately NOT setViewerIndex: a long-press opens the MESSAGE action
      // menu, and arming the viewer here made it open behind that menu. The
      // menu acts on the message, not on the image under the finger.
      onLongPress?.(event);
      setTimeout(() => {
        longPressActiveRef.current = false;
      }, 100);
    };

    return (
      <Pressable
        key={attachmentId}
        onPress={handlePress}
        onLongPress={handleLongPress}
        delayLongPress={400}
        style={[styles.gridItem, { width: itemWidth, height: itemHeight }]}
      >
        {isLoading ? (
          <View
            style={[
              styles.loadingContainer,
              isDark ? styles.loadingContainerDark : styles.loadingContainerLight,
            ]}
          >
            {/* MUTATION: a spinner for an owed tile too — one animation per tile while shut. */}
            {spins ? <Spinner size={20} tone="brand" /> : null}
          </View>
        ) : imageUri ? (
          <>
            <SealedImage uri={imageUri} style={styles.gridImage} contentFit="cover" />
            {/* Waiting or uploading draws nothing over the tile: the message's
                status slot, a ring while its files upload, says it. */}
            {attachment.upload_status === "FAILED" && (
              <View style={styles.videoOverlay}>
                <IconSymbol name="exclamationmark.circle" size={22} color="#FF3B30" />
              </View>
            )}
            {isVideo &&
              attachment.upload_status !== "PENDING" &&
              attachment.upload_status !== "UPLOADING" && (
                <View style={styles.videoOverlay}>
                  <IconSymbol name="play.fill" size={24} color="#FFFFFF" />
                  {attachment.metadata?.duration && (
                    <Text style={styles.videoDuration}>
                      {formatDuration(attachment.metadata.duration)}
                    </Text>
                  )}
                </View>
              )}
          </>
        ) : (
          <View
            style={[
              styles.placeholderContainer,
              isDark ? styles.placeholderContainerDark : styles.placeholderContainerLight,
            ]}
          >
            <IconSymbol
              name={isWaiting ? "wifi.slash" : isFailed ? "arrow.clockwise" : "photo"}
              size={24}
              color={theme.colors.textSecondary}
            />
          </View>
        )}
      </Pressable>
    );
  };

  // The viewer is MediaViewer — the same one a single-image bubble opens.
  //
  // This file used to carry its own, and that copy is what broke the first
  // attempt at collages: no share, no save, no delete, no zoom, and a
  // `if (viewerIndex === null) return null` that UNMOUNTED the Modal — and with
  // it the GestureHandlerRootView — on every close, leaving the whole chat
  // unable to receive touches. It is deleted rather than left beside the shared
  // one; an unexercised parallel implementation reading as ready is exactly
  // what cost that round trip.
  const viewerItems = useMemo<MediaViewerItem[]>(
    () =>
      attachments.slice(0, 5).map((a, i) => ({
        uri: shownUriOf(tiles.stateOf(a.attachment_id || `temp-${i}`)) ?? "",
        mimeType: a.mime_type,
        messageId: a.message_id || a.attachment_id,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `revision` is what a tile settling changes
    [attachments, tiles, revision],
  );

  const closeViewer = useCallback(() => setViewerIndex(null), []);

  const gridStyle = [
    styles.grid,
    attachments.length === 3 && styles.gridThreeItems,
    attachments.length === 5 && styles.gridFiveItems,
  ];

  const content = (
    <>
      {/* Every media preview in AttachmentBubble sits inside a shield. Without
          one here the collage would be the only place in the app where images
          paint unshielded — and the place showing the most of them at once.
          The VIEWER stays outside it: opening a photo is itself an explicit
          reveal, which is how AttachmentBubble treats it too. */}
      <PrivacyShield kind="image">
        <View style={gridStyle}>
          {attachments.slice(0, 5).map((attachment, index) => renderAttachment(attachment, index))}
        </View>
      </PrivacyShield>
      {statusIndicator && <View style={styles.statusOverlay}>{statusIndicator}</View>}
      <MediaViewer
        visible={viewerIndex !== null}
        items={viewerItems}
        index={viewerIndex ?? 0}
        isFromUser={isFromUser}
        onClose={closeViewer}
        onDelete={onDelete}
      />
    </>
  );

  if (hasGlassSupport) {
    return (
      <GlassView
        style={[
          styles.container,
          isFromUser ? styles.userContainer : styles.otherContainer,
          hasCaption && styles.captionJoined,
        ]}
        glassEffectStyle="regular"
        tintColor={isFromUser ? undefined : "dark"}
      >
        {content}
      </GlassView>
    );
  }

  return (
    <View
      style={[
        styles.container,
        isFromUser ? styles.userContainer : styles.otherContainer,
        styles.transparentBackground,
        hasCaption && styles.captionJoined,
      ]}
    >
      {content}
    </View>
  );
}
