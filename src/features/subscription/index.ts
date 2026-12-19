/**
 * Subscription feature — barrel exports
 */

export type { Tier } from "./types";
export { TIER_COLORS, STORAGE_QUOTA_BYTES, GROUP_MEMBER_LIMIT } from "./constants";
export { getNftCollectionType, getTierColor, formatExpiryDate } from "./tier";
export {
  canSendContactRequestTo,
  canCreatePrivateGroup,
  canCreatePublicGroup,
  canBeGroupAdmin,
  canAddGroupMember,
  canJoinByTiers,
  joinRequirement,
  joinLockFor,
  joinPresetToTiers,
  joinTiersToPreset,
  canSetJoinPreset,
  JOIN_PRESET_HELP,
  canEditUsername,
  canUseGhostTrail,
  canUseWalletChain,
  canUseScreenshotBlock,
  canUseTouchReveal,
  canUseVoiceMask,
  canUseWalletCloak,
  canUseFolders,
  canManageGroup,
} from "./gates";
export type { JoinPreset, WalletChain } from "./gates";
export { getTierDisplayName } from "./helpers";
export { subscriptionService } from "./services/SubscriptionService";
// NOTE: UpgradeRequiredModal is intentionally NOT re-exported from the
// subscription barrel — it pulls in `expo-blur` which breaks Jest. Import it
// directly from "@/features/subscription/components/UpgradeRequiredModal".
export { useSubscription } from "./hooks/useSubscription";
export { useTierLapseReset } from "./hooks/useTierLapseReset";
export { useTierBadgeColors } from "./hooks/useTierBadgeColors";
export { useTierRefreshTick } from "./hooks/useTierRefreshTick";
export { useStorageQuota } from "./hooks/useStorageQuota";
export { useStorageClearQueued } from "./hooks/useStorageClearQueued";
export { storageCardState, storageStatusText } from "./storageUsage";
export { useGroupManagementGate } from "./hooks/useGroupManagementGate";
