/**
 * Universal Action Button Types
 */

import type { IconSymbolName } from "@/ui/IconSymbol/IconSymbol";

export type ScreenKey = "chats" | "friends" | "calls" | "wallet" | "settings";

interface ActionItem {
  id: string;
  label: string;
  icon: IconSymbolName;
  onPress: () => void;
  /**
   * How many things this action has waiting (the requests). The plus
   * button wears the sum of its current actions' counts as a badge; the menu row
   * wears its own. Absent or 0 means nothing waits, and nothing is drawn.
   */
  badge?: number;
}

export type { ActionItem };

export type ScreenActions = Record<ScreenKey, ActionItem[]>;

export interface UniversalActionButtonProps {
  activeScreen: ScreenKey;
  actions: ScreenActions;
  /** When true, uses relative positioning (flex child) instead of absolute */
  inline?: boolean;
  /** When true, uses liquid glass styling */
  liquidGlass?: boolean;
  /** Bottom inset for positioning (includes safe area) */
  bottomInset?: number;
}

export interface ActionPopupMenuProps {
  visible: boolean;
  actions: ActionItem[];
  onClose: () => void;
  liquidGlass?: boolean;
  extraBottomOffset?: number;
}
