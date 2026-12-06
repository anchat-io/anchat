/**
 * The tier's tick beside a profile's name: the same
 * seal the chats and calls draw beside a name, in the tier's colour (#09ced2
 * Premium, #FBBF24 VIP). Nothing for Free. Shielded as an image: its colour names
 * a tier.
 */
import React from "react";
import { PrivacyShield } from "@/features/touchReveal";
import { IconSymbol } from "@/ui/IconSymbol";

export function TierTick({ color, size = 20 }: { color: string | null; size?: number }) {
  if (!color) return null;
  return (
    <PrivacyShield kind="avatar">
      <IconSymbol name="checkmark.seal.fill" size={size} color={color} />
    </PrivacyShield>
  );
}
