/**
 * Chat background catalog.
 *
 * Each design is a frozen WebP asset produced by `pnpm bg:generate`; the app
 * loads it as a plain <Image>. There is no runtime SVG, so the whole class of
 * react-native-svg problems is gone: no global-id collisions (the backgrounds
 * that "randomly turned bright"), no Android/iOS rendering differences, and the
 * artwork can never silently change between runs.
 *
 * The generated module is the single source of truth for both metadata and the
 * asset, so a design's category/tier cannot drift from its picture. This module
 * adds only presentation: category display labels, the default, and lookups.
 *
 * Ids are stable and are what the server stores — never an image, just a short
 * opaque string. An id the client does not recognise (older build, retired
 * limited edition) resolves to the default rather than erroring.
 */

import type { ImageSourcePropType } from "react-native";

import type { Tier } from "@/features/subscription/types";
import {
  BACKGROUND_ASSETS,
  BACKGROUND_META,
  type GeneratedBackgroundMeta,
} from "./_generated/backgrounds.generated";

type BackgroundCategoryId = GeneratedBackgroundMeta["category"];

export interface BackgroundDesign extends GeneratedBackgroundMeta {
  /** WebP asset for <Image source>. */
  asset: ImageSourcePropType;
  /** VIP designs are the limited editions; shown with a badge in the picker. */
  limited: boolean;
}

interface BackgroundCategory {
  id: BackgroundCategoryId;
  label: string;
}

/** Display order in the picker. Labels are English to match the rest of the app. */
const BACKGROUND_CATEGORIES: readonly BackgroundCategory[] = [
  { id: "LIGHT", label: "Light" },
  { id: "PATTERNS", label: "Patterns" },
  { id: "GENERATIVE", label: "Generative" },
  { id: "WORLDS", label: "Worlds" },
  { id: "CRYPTO", label: "Crypto" },
  { id: "OFFICIAL", label: "Official" },
];

/**
 * The background used when a conversation has none set, when the stored id is
 * unknown, and for every FREE user. Rendered from the existing bundled photo so
 * nothing changes for anyone who never opens the picker.
 */
export const DEFAULT_BACKGROUND_ID = "default";

const BACKGROUNDS: readonly BackgroundDesign[] = BACKGROUND_META.map(meta => ({
  ...meta,
  asset: BACKGROUND_ASSETS[meta.id],
  limited: meta.minTier === "VIP",
}));

const BY_ID = new Map(BACKGROUNDS.map(d => [d.id, d]));

/** Null for the default id and for anything unrecognised — callers render the default. */
export function findBackground(id: string | null | undefined): BackgroundDesign | null {
  if (!id || id === DEFAULT_BACKGROUND_ID) return null;
  return BY_ID.get(id) ?? null;
}

/** Categories that actually have designs, in display order. */
export function populatedCategories(): BackgroundCategory[] {
  return BACKGROUND_CATEGORIES.filter(c => BACKGROUNDS.some(d => d.category === c.id));
}

export function backgroundsInCategory(categoryId: BackgroundCategoryId): BackgroundDesign[] {
  return BACKGROUNDS.filter(d => d.category === categoryId);
}

/**
 * Whether `tier` may SELECT this design.
 *
 * Note this gates selection only. A background already applied keeps rendering
 * for everyone — including a user who has since dropped to FREE, and including
 * FREE members of a group whose admin set it. Same split as
 * a tier-limited setting anywhere: the gate is on choosing, never on rendering
 * what was chosen.
 */
export function canSelectBackground(tier: Tier, design: BackgroundDesign): boolean {
  if (design.minTier === "VIP") return tier === "VIP";
  return tier === "PREMIUM" || tier === "VIP";
}
