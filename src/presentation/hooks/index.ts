/**
 * Presentation hooks — reactive read layer over local DB.
 *
 * - `*Query` hooks: thin wrappers over `infra.<repo>` + `infra.emitter` —
 *   the v3 read layer. Use these in new code.
 * - Legacy domain hooks (e.g. `useMessages`, `useConversation`, `useUsers`):
 *   wrapped public API preserved from the old orchestrator/hooks layer.
 *   Routes internally through the new infra (CompositionRoot / use-cases /
 *   ChangeEmitter). Slated for replacement by feature-local hooks + use-case
 *   imports as screens migrate.
 */

export { useBlockedGroupsQuery } from "./useRequestsBlocksQuery";

// ─── Legacy domain hooks (moved from src/orchestrator/hooks/) ────────────
export { useMessages } from "./useMessages";

export { useConversation } from "./useConversation";

export { useSummaries } from "./useSummaries";
export type { ConversationSummary } from "./useSummaries";

export { useChatPresence } from "./useChatPresence";

export { useReactions } from "./useReactions";

export { useUnreadMentions } from "./useUnreadMentions";

export { useProfile } from "./useProfile";

export { useUsers } from "./useUsers";
export type { ReceiveAddress } from "./useUsers";

export { useWallets } from "./useWallets";

export { useBlockedUsers } from "./useBlockedUsers";

export { useGroupMembers } from "./useGroupMembers";

export { useGroupHiddenMembers } from "./useGroupHiddenMembers";

export { useSpaceLiveBadge } from "./useSpaces";
