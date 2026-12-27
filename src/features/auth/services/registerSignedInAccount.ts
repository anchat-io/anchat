/**
 * Registering the account a sign-in opens, and publishing its session after it: the ONE way a
 * session is published signed in (`publishSignedIn`). A signed-in account the registry does not
 * list is "no longer on this phone" to the next launch's sweeps, which erase its files; the syncs
 * that run once signed in only update an entry, never create one.
 */
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { subscriptionService } from "@/features/subscription";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import type { AuthState } from "@/domain/auth";

/** What a sign-in knows of the account's own profile: the names are a best effort. */
export interface SignedInUser {
  user_id?: string;
  username?: string;
  display_name?: string;
  profile_picture_url?: string;
  avatar_encryption_key?: string | null;
}

/**
 * Register the account a sign-in opens on this phone, BEFORE its session is published: the last
 * account record (survives logout), the device account registry, the active-wallet pointer. The
 * root id and the address it signs in with are passed in, never read from a session not
 * published yet.
 *
 * THROWS when the account's entry is not written: the sign-in fails by name and no session is
 * published. Only the entry's existence is strict (`SeedStorage.registerDeviceAccount`): the
 * names are a best effort, and a Keystore that is unlocked but not counted yet never fails a
 * sign-in. An entry that exists costs one phone-store write (the last account) and two reads
 * (the registry's, and the active-wallet pointer's), and no Keystore work when the caller saw the
 * entry (`seenUserId`, the resume of a known account). Says how long it took
 * (`auth.sign_in_registered`).
 */
export async function registerSignedInAccount(
  ids: {
    rootId: string | null | undefined;
    walletAddress: string | null | undefined;
    /** The user id the caller read in this root's entry a moment ago, if it did. */
    seenUserId?: string;
  },
  user: SignedInUser,
): Promise<void> {
  const t0 = Date.now();
  // REGISTERED BY ITS IDS, NOT ITS NAME. `user.find-by-wallet` answers no username since the
  // profile is encrypted. The picker's name and avatar fill from the account's own decrypted
  // profile once it applies (useDeviceAccountAvatarSync).
  const userId = user.user_id;
  const rootId = ids.rootId;
  // MUTATION: returned quietly — a sign-in goes on with an account the registry never lists.
  if (!userId) throw new Error("auth.register: the account signing in has no user id");
  // Only under its root id. An entry written with "" while the root id was still unknown was an
  // orphan: no seed to open, and nothing removed it on its own.
  if (!rootId) {
    logger.error("auth.device_account_without_root_id");
    throw new Error("auth.register: the account signing in has no root id");
  }

  // Its ids only, what the launch sweep reads (`readAccountsOnDevice`): the names are the
  // registry's, in the Keychain.
  await phoneStorage.setItem("@anchat:last_account", JSON.stringify({ userId, rootId }));

  // The avatar's url, read as everything that records it reads it. The key stays in the
  // encrypted database.
  const { avatarUrl } = ownAvatarOf(user);
  // The tier the account picker badges, only when it is known (the warm cache: no read, no
  // network); the tier sync writes it once the account is live.
  const tier = subscriptionService.peekTier(userId);

  // MUTATION: a failed create swallowed — the session is published for an unlisted account.
  const outcome = await SeedStorage.registerDeviceAccount(
    {
      rootId,
      userId,
      username: user.username || undefined,
      displayName: user.display_name || undefined,
      solAddress: ids.walletAddress || undefined,
      avatarUrl,
      tier,
    },
    { seenUserId: ids.seenUserId },
  );

  // Set as active wallet so auto-unlock knows which prefix to use; written only when it moves.
  if ((await SeedStorage.getActiveWallet()) !== rootId) await SeedStorage.setActiveWallet(rootId);
  logger.info("auth.sign_in_registered", { ms: Date.now() - t0, entry: outcome });
}

/**
 * Publish a signed-in session: the account is registered first (`registerSignedInAccount`, which
 * throws when it is not), then the session is published. Every path that ends signed in goes
 * through here — the wallet sign-in (a typed restore and a QR link end in it), the recovery's
 * confirm, the signup's finalize, the resume of a known account — and nothing else in `src/`
 * writes an authenticated session (`tests/specs/sign-in-registers.test.ts`).
 */
export async function publishSignedIn(
  session: {
    userId: string;
    rootId: string;
    walletAddress: string;
    chainType: AuthState["chainType"];
  },
  user: SignedInUser,
  opts: {
    seenUserId?: string;
    /** Run after the registration, before the session is published (the SDK's session slot). */
    beforePublish?: () => void;
  } = {},
): Promise<void> {
  await registerSignedInAccount(
    { rootId: session.rootId, walletAddress: session.walletAddress, seenUserId: opts.seenUserId },
    { ...user, user_id: session.userId },
  );
  opts.beforePublish?.();
  authStore.setState({
    status: "authenticated",
    userId: session.userId,
    rootId: session.rootId,
    walletAddress: session.walletAddress,
    chainType: session.chainType,
  });
}

/**
 * After the launch restored a signed-in session: the account's entry, healed with its ids when it
 * is missing (a sign-in of an older build whose registration was lost). An entry that is there
 * costs a read and no write. Never throws: the session stays as it is, and the sweeps count it
 * as on this phone either way (`readAccountsOnDevice` reads the stored session).
 */
export async function healSignedInEntry(state: AuthState): Promise<void> {
  if (state.status !== "authenticated" || !state.userId || !state.rootId) return;
  try {
    const outcome = await SeedStorage.registerDeviceAccount({
      rootId: state.rootId,
      userId: state.userId,
    });
    if (outcome === "created") logger.warn("auth.session_entry_healed");
  } catch (err) {
    logger.warn("auth.session_entry_heal_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
  }
}
