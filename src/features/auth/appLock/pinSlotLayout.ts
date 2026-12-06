/**
 * The fixed sizes of the PIN screens' slots (PinSlot.tsx). Apart from the
 * components so the sizes can be read without rendering
 * (`tests/specs/pin-screen-layout.test.ts`).
 */

import { StyleSheet } from "react-native";

/** The line height of a PIN screen's status text (an error, a lockout). */
export const PIN_STATUS_LINE_HEIGHT = 20;

/**
 * The height of the PIN pad's dots / spinner row: at least the small
 * ActivityIndicator (20 on iOS and Android) and the dots (14). Fixed, so the
 * spinner that replaces the dots while the PIN is checked does not push the
 * keys down.
 */
export const PIN_INDICATOR_HEIGHT = 24;

/** A status slot's height: `lines` lines of status text. */
export function pinStatusHeight(lines: 1 | 2): number {
  return lines * PIN_STATUS_LINE_HEIGHT;
}

export const pinSlotStyles = StyleSheet.create({
  slot: { width: "100%", alignItems: "center", justifyContent: "center" },
  status: { fontSize: 14, lineHeight: PIN_STATUS_LINE_HEIGHT, textAlign: "center" },
});
