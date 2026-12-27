/**
 * The developer tools a bundle carries, as the app draws them (`src/variants/devTools.ts`).
 * The development app's are real components; the production app's are `null`s, so nothing of
 * the tools is in its bundle (`scripts/metro-variants.cjs`).
 */
import type { ComponentType } from "react";
import type { Tier } from "@/features/subscription/types";

export interface TierSwitchProps {
  userId: string;
  tier: Tier;
  /** The row that grants the tier now, if any: its source and end, shown as they are. */
  subscription: { source: string; expires_at: string | null } | null;
}

export interface DevTools {
  /** A string the bundle check finds: which variant's tools the bundle holds. */
  sentinel: string;
  /** The Settings rows that open the developer screens. */
  SettingsRows: ComponentType | null;
  /** The tier switch drawn under the plan card. */
  TierSwitch: ComponentType<TierSwitchProps> | null;
}
