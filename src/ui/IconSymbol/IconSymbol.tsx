// Fallback for using MaterialIcons on Android and web.

import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { SymbolView, SymbolWeight } from "expo-symbols";
import { OpaqueColorValue, Platform, type StyleProp, type TextStyle } from "react-native";

export type IconSymbolName = keyof typeof MAPPING;

/**
 * Add your SF Symbols to Material Icons mappings here.
 * - see Material Icons in the [Icons Directory](https://icons.expo.fyi).
 * - see SF Symbols in the [SF Symbols](https://developer.apple.com/sf-symbols/) app.
 */
const MAPPING = {
  // Navigation
  "house.fill": "home",
  "chevron.right": "chevron-right",
  "chevron.left": "chevron-left",
  "chevron.down": "expand-more",
  "chevron.up": "expand-less",
  "chevron.left.forwardslash.chevron.right": "code",

  // Actions
  paperplane: "send",
  "paperplane.fill": "send",
  "envelope.badge": "mark-email-unread",
  "arrow.turn.right.up": "send",
  "arrow.up.circle.fill": "arrow-circle-up",
  "arrow.up": "arrow-upward",
  // A link that opens outside the app.
  "arrow.up.right.square": "open-in-new",
  // Expand the composer to the full screen, and collapse it. The SF symbols are the ones whose
  // arrows run on the same diagonal as Material's "open-in-full" / "close-fullscreen" (bottom-left
  // to top-right), so both phones draw the same arrow.
  "arrow.up.right.and.arrow.down.left": "open-in-full",
  "arrow.down.left.and.arrow.up.right": "close-fullscreen",
  "arrow.down": "file-download",
  // The full-screen viewer's Save and Share: each system's own symbols.
  "square.and.arrow.down": "save-alt",
  "square.and.arrow.up": "share",
  plus: "add",
  magnifyingglass: "search",
  // Add friend in person: the choice screen's QR card.
  qrcode: "qr-code",
  trash: "delete",
  "trash.fill": "delete",
  pencil: "edit",
  // Drag handle on reorderable rows (folders).
  "line.3.horizontal": "drag-handle",
  "hand.raised.fill": "block",
  // A raised hand in a Space (asking to speak) — not the block glyph above.
  "hand.raised": "back-hand",

  // Media
  "mic.fill": "mic",
  "mic.slash.fill": "mic-off",
  // Keyboard suggestions setting.
  keyboard: "keyboard",
  // Settings → Link previews.
  link: "link",
  "play.fill": "play-arrow",
  "pause.fill": "pause",
  "video.slash.fill": "videocam-off",
  "speaker.fill": "volume-up",
  "speaker.slash.fill": "volume-off",
  "speaker.wave.3.fill": "volume-up",
  "arrow.triangle.2.circlepath.camera.fill": "flip-camera-ios",

  // User & Profile
  "person.2": "people",
  "person.crop.circle.badge.xmark": "person-remove",
  "person.crop.circle.badge.questionmark": "help-outline",

  // Communication
  at: "alternate-email",
  message: "message",
  "message.fill": "message",
  bell: "notifications",
  "bubble.right.fill": "chat",
  "bubble.left.fill": "comment",
  phone: "phone",
  "phone.fill": "phone",
  "phone.down.fill": "call-end",
  "phone.arrow.up.right": "phone-forwarded",
  "video.fill": "videocam",
  "arrow.left.arrow.right": "swap-horiz",
  "arrow.right": "arrow-forward",
  "arrow.up.right": "call-made",
  "arrow.down.left": "call-received",

  // Settings & Appearance
  gear: "settings",
  gearshape: "settings",
  "sun.max": "wb-sunny",
  moon: "nights-stay",

  // Biometric
  faceid: "face",
  touchid: "fingerprint",
  "lock.fill": "lock",
  "shield.fill": "shield",
  "lock.shield.fill": "security",
  "camera.metering.none": "no-photography",
  // Privacy redesign (WS2): Invite Only / Voice Mask.
  "key.fill": "vpn-key",
  "theatermasks.fill": "theater-comedy",

  // Documents
  "doc.on.doc": "content-copy",
  "doc.on.clipboard": "content-paste",
  "doc.text": "description",
  doc: "insert-drive-file",
  tablecells: "grid-on",
  paperclip: "attach-file",

  // Info
  "info.circle": "info-outline",

  // Network & Status
  "wifi.slash": "wifi-off",
  network: "hub",
  globe: "public",
  mappin: "place",
  "location.fill": "place",
  xmark: "close",
  "xmark.circle": "highlight-off",
  clock: "access-time",
  "exclamationmark.circle": "error-outline",
  exclamationmark: "priority-high",
  // A message parked by the outbox: waiting for the next start.
  "pause.circle": "pause-circle-outline",
  checkmark: "check",
  "exclamationmark.triangle": "warning",
  "xmark.circle.fill": "close",
  "arrow.clockwise": "refresh",
  "checkmark.circle.fill": "check-circle",
  "checkmark.seal.fill": "verified",

  // Media & Playback
  "stop.fill": "stop",
  "play.circle.fill": "play-circle-filled",
  "arrow.down.circle": "cloud-download",
  photo: "image",
  "photo.fill": "photo",
  video: "videocam",

  // People
  "person.fill": "person",
  "person.2.fill": "group",
  "person.3.fill": "groups",
  "person.2.badge.plus": "group-add",
  "person.badge.plus": "person-add",
  "person.crop.circle": "account-circle",
  "person.slash": "person-off",
  "person.2.slash": "group-off",
  // Incognito
  "eye.slash.fill": "visibility-off",
  // Android had no glyph for these three: the row drew no icon.
  "eye.slash": "visibility-off",
  "exclamationmark.triangle.fill": "warning",
  "person.badge.key.fill": "admin-panel-settings",
  "eye.slash.circle": "visibility-off",

  // Account
  "rectangle.portrait.and.arrow.right": "logout",

  // Plus
  "plus.circle.fill": "add-circle",

  // Notifications
  "bell.fill": "notifications",
  "bell.slash.fill": "notifications-off",
  "eye.fill": "visibility",

  "face.smiling.inverse": "face",

  // Reactions
  "heart.fill": "favorite",

  // Selection
  circle: "radio-button-unchecked",

  // Documents & Files
  "doc.fill": "insert-drive-file",
  "doc.text.fill": "description",
  "doc.plaintext.fill": "article",
  "tablecells.fill": "grid-view",
  "rectangle.stack.fill": "layers",
  "archivebox.fill": "archive",

  // More UI elements
  "gearshape.fill": "settings",
  "ellipsis.circle": "more-horiz",
  waveform: "graphic-eq",

  // Reply
  "arrowshape.turn.up.left": "reply",

  // Folders
  folder: "folder",
  "folder.fill": "folder",

  // Storage & System
  internaldrive: "storage",
  "internaldrive.fill": "storage",
  externaldrive: "folder",
  "externaldrive.fill": "storage",
  sparkles: "auto-awesome",
  "megaphone.fill": "campaign",

  // Wallet
  creditcard: "credit-card",
  "creditcard.fill": "credit-card",
  "dollarsign.circle": "attach-money",
  "eurosign.circle": "euro",
  // A gift code.
  "gift.fill": "card-giftcard",

  // Pins. MaterialIcons has no "off" pin glyph — both map to push-pin;
  // the "Pin"/"Unpin" label disambiguates on Android.
  "pin.fill": "push-pin",
  "pin.slash.fill": "push-pin",
} as const;

/**
 * An icon component that uses native SF Symbols on iOS, and Material Icons on Android and web.
 * This ensures a consistent look across platforms, and optimal resource usage.
 * Icon `name`s are based on SF Symbols and require manual mapping to Material Icons.
 */
export function IconSymbol({
  name,
  size = 24,
  color,
  style,
  weight = "regular",
}: {
  name: IconSymbolName;
  size?: number;
  color: string | OpaqueColorValue;
  style?: StyleProp<TextStyle>;
  weight?: SymbolWeight;
}) {
  if (Platform.OS === "ios") {
    return (
      <SymbolView
        weight={weight}
        tintColor={color}
        resizeMode="scaleAspectFit"
        name={name}
        style={[
          {
            width: size,
            height: size,
          },
          style as any,
        ]}
      />
    );
  }

  return <MaterialIcons color={color} size={size} name={MAPPING[name]} style={style} />;
}
