/**
 * Action Menu Section Component
 * Displays action buttons (Copy, Delete) in a menu format
 */

import { IconSymbol } from "@/ui/IconSymbol";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import React from "react";
import { Text, TouchableOpacity, View, ViewStyle } from "react-native";
import { styles } from "./ActionMenuSection.styles";

interface ActionMenuSectionProps {
  onCopy: () => void;
  onDelete: () => void;
  onDownload?: () => void; // Download action for images (deprecated, use onSave)
  onSave?: () => void; // Save to Photos action for images/videos
  onShare?: () => void; // Share action for images/videos
  onEdit?: () => void; // Edit action for text messages
  onSeenBy?: () => void; // Seen by action to show read receipts
  onSelect?: () => void; // Select action for multi-select mode
  onReply?: () => void; // Reply action to reply to a message
  onPin?: () => void; // Pin this message for everyone
  onUnpin?: () => void; // Unpin this message
  colorScheme?: "light" | "dark";
  style?: ViewStyle;
  showPin?: boolean; // Show Pin (caller may pin + not already pinned)
  showUnpin?: boolean; // Show Unpin (caller may pin + already pinned)
  showDelete?: boolean; // Control whether to show delete button (only for own messages)
  showEdit?: boolean; // Control whether to show edit button (only for own text messages within 24h)
  showSeenBy?: boolean; // Control whether to show seen by button (only for own messages)
  showSelect?: boolean; // Control whether to show select button for multi-select
  showReply?: boolean; // Control whether to show reply button
  isImage?: boolean; // Whether the message is an image (shows download instead of copy)
  showCopy?: boolean; // Whether to show the copy button
  isAttachment?: boolean; // Whether it's an attachment (uses smaller, right-aligned style)
  isTextMessage?: boolean; // Whether it's a text message (uses horizontal layout without preview)
}

export function ActionMenuSection({
  onCopy,
  onDelete,
  onDownload,
  onSave,
  onShare,
  onEdit,
  onSeenBy,
  onSelect,
  onReply,
  onPin,
  onUnpin,
  colorScheme = "dark",
  style,
  showPin = false,
  showUnpin = false,
  showDelete = true,
  showEdit = false,
  showSeenBy = false,
  showSelect = false,
  showReply = false,
  isImage = false,
  showCopy = true,
  isAttachment = false,
  isTextMessage = false,
}: ActionMenuSectionProps) {
  const hasGlassSupport = isLiquidGlassAvailable();
  const _isDark = colorScheme === "dark";

  // Small style applies to all attachments (minimal UI)
  const isSmall = isAttachment;

  // Pin / Unpin are mutually exclusive (a message is pinned or not).
  const showPinAction = (showPin && !!onPin) || (showUnpin && !!onUnpin);
  const pinLabel = showUnpin ? "Unpin" : "Pin";
  const pinIcon = showUnpin ? "pin.slash.fill" : "pin.fill";
  const onPinPress = showUnpin ? onUnpin : onPin;

  const containerStyle = [
    styles.container,
    isSmall
      ? styles.containerSmall
      : isTextMessage
        ? styles.containerTextMessage
        : styles.containerDefault,
    style,
  ];

  const content = isTextMessage ? (
    // Vertical layout for text messages
    <View style={styles.actionHorizontalRow}>
      {/* Reply Button (Reply before Pin) */}
      {showReply && onReply && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onReply}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>Reply</Text>
          <IconSymbol name="arrowshape.turn.up.left" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Divider after Reply */}
      {showReply && (showPinAction || showCopy || showEdit || showDelete) && (
        <View style={styles.actionHorizontalDivider} />
      )}

      {/* Pin / Unpin Button */}
      {showPinAction && onPinPress && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onPinPress}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>{pinLabel}</Text>
          <IconSymbol name={pinIcon} size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Divider after Pin */}
      {showPinAction && (showCopy || showEdit || showDelete) && (
        <View style={styles.actionHorizontalDivider} />
      )}

      {/* Copy Button */}
      {showCopy && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onCopy}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>Copy</Text>
          <IconSymbol name="doc.on.doc" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Divider after Copy */}
      {showCopy && (showEdit || showDelete) && <View style={styles.actionHorizontalDivider} />}

      {/* Edit Button */}
      {showEdit && onEdit && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onEdit}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>Edit</Text>
          <IconSymbol name="pencil" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Divider after Edit */}
      {showEdit && (showSeenBy || showDelete) && <View style={styles.actionHorizontalDivider} />}

      {/* Seen By Button */}
      {showSeenBy && onSeenBy && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onSeenBy}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>Seen by</Text>
          <IconSymbol name="eye.fill" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Divider after Seen By */}
      {showSeenBy && showDelete && <View style={styles.actionHorizontalDivider} />}

      {/* Delete Button */}
      {showDelete && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onDelete}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>Delete</Text>
          <IconSymbol name="trash" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Divider before Select */}
      {showSelect && (showDelete || showSeenBy || showEdit || showCopy) && (
        <View style={styles.actionHorizontalDivider} />
      )}

      {/* Select Button */}
      {showSelect && onSelect && (
        <TouchableOpacity
          style={styles.actionHorizontalButton}
          onPress={onSelect}
          activeOpacity={0.7}
        >
          <Text style={[styles.actionHorizontalLabel, { color: "#FFFFFF" }]}>Select</Text>
          <IconSymbol name="checkmark.circle.fill" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      )}
    </View>
  ) : (
    // Original vertical layout for other message types
    <View
      style={isSmall ? [styles.actionIconRow, { alignItems: "stretch" }] : styles.actionIconRow}
    >
      {/* Reply Button (Reply before Pin) */}
      {showReply && onReply && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onReply}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Reply</Text>
              <IconSymbol name="arrowshape.turn.up.left" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="arrowshape.turn.up.left" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Reply</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider after Reply */}
      {showReply && (showPinAction || isImage || showCopy || showSeenBy || showDelete) && (
        <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
      )}

      {/* Pin / Unpin Button */}
      {showPinAction && onPinPress && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onPinPress}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>{pinLabel}</Text>
              <IconSymbol name={pinIcon} size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name={pinIcon} size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>{pinLabel}</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider after Pin */}
      {showPinAction && (isImage || showCopy || showSeenBy || showDelete) && (
        <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
      )}

      {/* Save Button - Show for images/videos */}
      {isImage && onSave && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onSave}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Save</Text>
              <IconSymbol name="arrow.down.circle" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="arrow.down.circle" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Save</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider between Save and Share */}
      {isImage && onSave && onShare && (
        <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
      )}

      {/* Share Button - Show for images/videos */}
      {isImage && onShare && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onShare}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Share</Text>
              <IconSymbol name="arrow.up" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="arrow.up" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Share</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Legacy Download Button - Fallback for backwards compatibility */}
      {isImage && onDownload && !onSave && !onShare && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onDownload}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Download</Text>
              <IconSymbol name="arrow.down.circle" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="arrow.down.circle" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Download</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider between Share/Download and Copy */}
      {showCopy && isImage && (onSave || onShare || onDownload) && (
        <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
      )}

      {/* Copy Button - Show when showCopy is true (includes text messages and attachments with captions) */}
      {showCopy && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onCopy}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Copy</Text>
              <IconSymbol name="doc.on.doc" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="doc.on.doc" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Copy</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider - Only show if we have multiple buttons in large menu or small menu */}
      {(showSeenBy || showDelete) &&
        ((isImage && (onSave || onShare || onDownload)) || showCopy) && (
          <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
        )}

      {/* Seen By Button */}
      {showSeenBy && onSeenBy && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onSeenBy}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Seen by</Text>
              <IconSymbol name="eye.fill" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="eye.fill" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Seen by</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider before Delete */}
      {showSeenBy && showDelete && (
        <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
      )}

      {/* Delete Button - Only show for own messages */}
      {showDelete && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onDelete}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Delete</Text>
              <IconSymbol name="trash" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="trash" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Delete</Text>
            </>
          )}
        </TouchableOpacity>
      )}

      {/* Divider before Select */}
      {showSelect && (showDelete || showSeenBy || isImage || showCopy) && (
        <View style={isSmall ? styles.actionDividerSmall : styles.actionDivider} />
      )}

      {/* Select Button */}
      {showSelect && onSelect && (
        <TouchableOpacity
          style={isSmall ? styles.actionIconButtonSmall : styles.actionIconButton}
          onPress={onSelect}
          activeOpacity={0.7}
        >
          {isSmall ? (
            <>
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Select</Text>
              <IconSymbol name="checkmark.circle.fill" size={18} color="#FFFFFF" />
            </>
          ) : (
            <>
              <IconSymbol name="checkmark.circle.fill" size={22} color="#FFFFFF" />
              <Text style={[styles.actionIconLabel, { color: "#FFFFFF" }]}>Select</Text>
            </>
          )}
        </TouchableOpacity>
      )}
    </View>
  );

  if (hasGlassSupport) {
    return (
      <GlassView style={containerStyle} glassEffectStyle="clear" isInteractive tintColor="dark">
        {content}
      </GlassView>
    );
  }

  return (
    <BlurView intensity={80} tint="dark" style={[containerStyle, styles.blurViewDark]}>
      {content}
    </BlurView>
  );
}
