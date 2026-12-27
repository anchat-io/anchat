// Auth domain models
// "pending_encryption" = user submitted username but hasn't completed mnemonic setup yet
// "store_unopenable" = the phone store cannot be opened and never will be as it stands (its key is
// lost, wrong or malformed, or the build cannot open encrypted files): not known as signed in or
// out, so nothing that signs out, erases or unregisters runs on it
export type AuthStatus =
  "authenticated" | "unauthenticated" | "loading" | "pending_encryption" | "store_unopenable";

export interface AuthState {
  status: AuthStatus;
  // The account on the server: `users.user_id`, a random UUID minted at signup
  // (`newId()` in shared/userCreateRequest.ts). NOT the wallet address. Keys
  // the local DB queries (`WHERE user_id = ?`), the per-account SQLite profile
  // directory (`profiles/{userId}/`) and the account's files.
  userId: string | null;
  // The seed on this device: the first 16 hex characters of
  // `computeIdentityHash(seed)` (SeedStorage). A DIFFERENT value from `userId`
  // — one names the account on the server, the other the seed that opens it.
  // Keys the seed and mnemonic, the v2 wrap key and anchors, the wallet SDK's
  // storage, the device-account registry and everything purgeWalletArtifacts
  // erases. Never use one where the other is meant.
  rootId: string | null;
  // The blockchain credential that authenticated this session. Distinct
  // from identity: a single rootId can have multiple linked wallets. Used
  // for signing / blockchain ops, NEVER as an account key.
  walletAddress: string | null;
  chainType: "ethereum" | "solana" | null;
}
