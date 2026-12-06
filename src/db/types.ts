/**
 * Database Entity Types
 * TypeScript interfaces for all database entities
 */

// Enums
type ConversationType = "DIRECT" | "GROUP" | "CHANNEL";
export type ContentType = "TEXT" | "IMAGE" | "VIDEO" | "AUDIO" | "FILE" | "SYSTEM" | "EMOJI";
type ChainType = "ETH" | "SOL" | "BTC";
export type UserStatus = "ONLINE" | "OFFLINE";
type ClientStatus = "PENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "PARKED";

// Entity Interfaces
export interface User {
  user_id?: string;
  username: string;
  display_name: string;
  bio?: string;
  profile_picture_url?: string;
  /**
   * Per-user XSalsa20-Poly1305 key (hex) that decrypts the IPFS-hosted
   * avatar at `profile_picture_url`. NULL means the avatar is plaintext
   * (legacy / system users). Render paths that display a user avatar
   * need BOTH `profile_picture_url` AND this key to decrypt; forgetting
   * it makes `UserAvatar` refuse to fetch — an earlier bug was the
   * `useSummaries` participants query omitting this column.
   */
  avatar_encryption_key?: string | null;
  /**
   * The id of the own avatar chosen and not uploaded yet (migration 0180); null/undefined: none. While set, the row's own picture draws
   * from this phone's copy (`pendingAvatarCopyPathFor`), and `profile_picture_url`
   * is still the avatar the profile holds.
   */
  avatar_pending_id?: string | null;
  created_at?: string;
  updated_at?: string;
  last_seen?: string;
  is_active?: boolean;
  preferences?: string; // JSON string
  nft_token_id?: string; // NFT token ID if user owns an NFT
  status?: UserStatus;
  ghost_trail_enabled?: boolean; // True if user has incognito mode enabled
  incognito_enabled_at?: string; // Timestamp when incognito mode was enabled
  // Public profile flag (synced to contacts, like ghost_trail_enabled). When 1,
  // any DM with this user secures the screen on both devices (screenshot block).
  screenshot_block_enabled?: number;
  /**
   * Where this row's profile stands: NULL when the row
   * holds a profile, otherwise the NAMED reason it does not (`profile-grant-
   * missing`, `profile-key-stale`, `profile-not-published`, ...). Undefined only
   * on a projection that did not select the column — which reads as "does not
   * hold one", never as "does" (`holdsProfile`).
   */
  profile_state?: string | null;
  /** The version of the blob the profile was written from (was `server_seq`). */
  profile_version?: number | null;
  /** Which blob the profile was written from: 1 = `full`, 2 = `card`. */
  profile_tier?: number | null;
  /** The username the handle check (verifyHandle) confirmed: the handle is drawn only while it equals `username`. */
  handle_verified_for?: string | null;
  /**
   * In MEMORY only, never a column: how a lookup found this row ("username" or
   * "code"), carried to the request screen so it can say "Found by pair code".
   */
  found_by?: "username" | "code";
}

export interface Wallet {
  wallet_id?: string;
  user_id: string;
  chain_type: ChainType;
  wallet_address: string;
  is_primary?: boolean;
  verified_at?: string;
  created_at?: string;
  signature?: string;
}

export interface Conversation {
  conversation_id?: string;
  conversation_type: ConversationType;
  /**
   * "PENDING_ACCEPTANCE" until the recipient of a DIRECT-conversation
   * intro message accepts. Used by ChatScreen to render
   * PendingRequestSection (which blocks the sender from sending more
   * than one intro message). Groups/channels are "ACTIVE" from creation.
   */
  status?: "ACTIVE" | "PENDING_ACCEPTANCE" | "DELETED";
  name?: string;
  description?: string;
  avatar_url?: string;
  created_by: string;
  max_participants?: number;
  created_at?: string;
  updated_at?: string;
  last_message_at?: string;
  encryption_version?: number;
  settings?: string; // JSON string
  // Public groups (anyone can find via slug + request to join)
  is_public?: number; // 0 = private, 1 = public (visible in discovery list & via slug)
  slug?: string; // unique URL-safe handle (only when is_public = 1)
  public_avatar_cid?: string; // unencrypted avatar CID for web preview pages
  public_description?: string; // unencrypted description for web preview pages
  // Join allowlist CSV: "" = OPEN (anyone), "PREMIUM" = Premium-only,
  // "VIP" = VIP-only, "PREMIUM,VIP" = both. Literal whitelist (NOT hierarchy).
  // See canJoinByTiers() in subscription/gates.ts.
  join_allowed_tiers?: string;
  // When 1, every member's device activates native screenshot blocking
  // while the group chat is open. Owner/admin-managed.
  screenshot_block_enabled?: number;
  // When 1, non-admin/owner members do not see the member list in group
  // info (the chat header still shows the count). Owner/admin-managed.
  member_list_hidden?: number;
  background_id?: string | null;
}

export interface Message {
  message_id?: string;
  conversation_id: string;
  sender_id: string;
  encrypted_content: string;
  content_type: ContentType;
  content_hash?: string;
  reply_to_message_id?: string;
  sent_at?: string;
  /**
   * Where the message stands in its conversation, assigned by the server when
   * it stored it and never moved (migration 0067). Read state — unread,
   * divider, "Seen by", ticks — compares THIS; `sent_at` is what is shown.
   * Absent on this device's own send until the server has placed it.
   */
  created_seq?: number | null;
  /** A private group's message: the log rev it was first sealed at (migration 0352). */
  log_rev?: number | null;
  edited_at?: string;
  /** The version this row holds — identity; `edited_at` is its display time. */
  version_id?: string | null;
  deleted_at?: string;
  is_forwarded?: boolean;
  forwarded_from_message_id?: string;
  metadata?: string; // JSON string
  encryption_version?: number;
  is_edited?: boolean;
  /**
   * Outbox sync state for THIS row (additive column from migration 004).
   * 'PENDING' = enqueued locally, not yet acked by the server (clock icon).
   * 'SENT' = server acknowledged (single tick).
   * 'FAILED' = the server refused it for good (red exclamation).
   * 'PARKED' = the outbox tried it the whole budget without an answer and sends
   * it again at the next app start: neither a clock nor a refusal.
   * 'DELIVERED'/'READ' track per-recipient receipt cursors, but the
   * indicator typically derives those from the receipt-cursor join (see
   * useChatFlow.ts) — this column only carries the sender-side outbox
   * truth. Default in the schema is 'SENT' for received rows (they came
   * from the server already synced).
   */
  client_status?: ClientStatus;
}

export interface MessageReaction {
  reaction_id?: string;
  message_id: string;
  user_id: string;
  emoji: string;
  created_at?: string;
}

export interface BlockedUser {
  block_id?: string;
  blocker_user_id: string;
  blocked_user_id: string;
  blocked_at?: string;
  reason?: string;
}

export interface ConversationMute {
  mute_id?: string;
  user_id: string;
  conversation_id: string;
  muted_until?: string;
  created_at?: string;
}
