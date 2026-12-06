/**
 * What this device calls itself, for the owner's device list and a join
 * request (never signed, never shown to a contact).
 *
 * The model name when the OS gives one; otherwise the platform, which is still
 * true — "an iPhone is asking to join" is a thing the owner can check against
 * the phone in their hand, and an empty label is not.
 *
 * Cleaned to the rules the server holds a join request to (at most 64
 * characters, no control, line-break or bidi-override characters): a label
 * the server refuses would be refused on every request, and the phone could
 * never ask to join at all.
 */

import * as Device from "expo-device";
import { Platform } from "react-native";

export const DEVICE_LABEL_MAX = 64;

/** C0/C1 controls, line/paragraph separators, and the bidi marks/overrides/isolates. */
function forbidden(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0x061c
  );
}

export function cleanDeviceLabel(label: string): string {
  const kept = Array.from(label).filter(ch => !forbidden(ch.codePointAt(0) ?? 0));
  return Array.from(kept.join("").trim()).slice(0, DEVICE_LABEL_MAX).join("").trim();
}

export function thisDeviceLabel(): string {
  const model = Device.modelName ? cleanDeviceLabel(Device.modelName) : "";
  if (model) return model;
  return Platform.OS === "ios"
    ? "iPhone"
    : Platform.OS === "android"
      ? "Android phone"
      : Platform.OS;
}
