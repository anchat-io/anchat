/**
 * The own profile's background warm: what the Settings screen has
 * to fetch or compute that is not already a local row.
 *
 * The users row is local: the screen reads it from SQLite and needs no help.
 * Two things are not:
 *
 *   - the TIER. `useSubscription` seeds its first frame from the service's warm
 *     tier map (`peekTier`) and otherwise paints FREE until its own resolve
 *     lands (the gold ring and the hero backdrop arrive late). Resolving it once
 *     fills that map.
 *   - the AVATAR FILE. A custom avatar is a CID the screen downloads, decrypts
 *     and stores in the avatar cache on mount. Doing it earlier, through the one
 *     download path (`loadUserAvatarFile`: single-flight, admission-capped,
 *     stores under the key `UserAvatar` reads), leaves a file on disk and in the
 *     session map for the first frame.
 *
 * An external avatar (an NFT image) is a plain URL with no key and is left to the
 * screen; so is an account with no avatar. Both are reported as what they are.
 *
 * Deps injected, as for the wallet's: a spec runs the decisions without the app.
 */

import { createWarmGate } from "@/shared/warm/warmGate";
import type { AvatarFetchOutcome } from "@/ui/UserAvatar/avatarFetchOutcome";

/**
 * The same window as the wallet's (two minutes, `WALLET_WARM_STALE_MS`), kept as
 * its own constant: the tier is a local read and the avatar file is addressed by
 * its CID, so nothing here goes stale by age. A foreground inside the window has
 * nothing to add; one outside it re-reads the tier and notices a new avatar a
 * second device set.
 */
export const PROFILE_WARM_STALE_MS = 2 * 60 * 1000;

export const ownProfileWarmGate = createWarmGate({ staleMs: PROFILE_WARM_STALE_MS, now: Date.now });

/** The warm gate's key for an account's own profile. */
export const profileWarmKey = (userId: string): string => `profile:${userId}`;

export interface OwnProfileWarmDeps {
  userId: string;
  /** Fills the tier map the screen seeds from. */
  resolveTier: () => Promise<unknown>;
  /** The account's own avatar as its users row names it, or null when there is no row. */
  ownAvatar: () => Promise<{ avatarUrl?: string; avatarEncryptionKey?: string } | null>;
  /** The avatar file already on disk under this key, or null. */
  cachedFile: (cacheKey: string) => Promise<string | null>;
  /** Records a file found on disk in the session map, as `UserAvatar` does on a hit. */
  rememberFile: (cacheKey: string, uri: string) => void;
  cacheKeyOf: (userId: string, avatarUrl: string) => string;
  /** The one download path. */
  download: (avatarUrl: string, key: string, userId: string) => Promise<AvatarFetchOutcome>;
  log: {
    info: (event: string, fields: Record<string, unknown>) => void;
    warn: (event: string, fields: Record<string, unknown>) => void;
  };
}

export type OwnAvatarWarm =
  "no_row" | "no_avatar" | "external_left_to_screen" | "on_disk" | "downloaded";

export async function warmOwnProfile(deps: OwnProfileWarmDeps): Promise<{ avatar: OwnAvatarWarm }> {
  const startedAt = Date.now();
  await deps.resolveTier();

  const own = await deps.ownAvatar();
  let avatar: OwnAvatarWarm;
  if (!own) {
    avatar = "no_row";
  } else if (!own.avatarUrl) {
    avatar = "no_avatar";
  } else if (!own.avatarEncryptionKey) {
    avatar = "external_left_to_screen";
  } else {
    const cacheKey = deps.cacheKeyOf(deps.userId, own.avatarUrl);
    const onDisk = await deps.cachedFile(cacheKey);
    if (onDisk) {
      deps.rememberFile(cacheKey, onDisk);
      avatar = "on_disk";
    } else {
      const outcome = await deps.download(own.avatarUrl, own.avatarEncryptionKey, deps.userId);
      if (outcome.kind !== "ready") {
        // A download that did not produce the file is a failed warm, named by how
        // it ended (no session and a failed gateway are different facts).
        throw new Error(
          `own profile warm: avatar download ended ${outcome.kind}${
            outcome.kind === "failed" ? `/${outcome.cause}` : ""
          }`,
        );
      }
      avatar = "downloaded";
    }
  }
  deps.log.info("profile.warmed", { ms: Date.now() - startedAt, avatar });
  return { avatar };
}
