// Domain models for User entity.
//
// IMPORTANT: This shape MUST stay in sync with the User interface in
// `src/db/types.ts` until the legacy `src/db/` directory is finally removed
// and consolidated into the domain layer. The two are intentionally kept
// identical; consumers of `@/domain/user` and `@/db/types` get the same
// User shape. An earlier bug was this file silently lacking
// `avatar_encryption_key` while the production code path used the canonical
// shape from `src/db/types.ts`.

type UserStatus = "ONLINE" | "OFFLINE";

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
}
