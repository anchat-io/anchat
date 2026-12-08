/**
 * A digest of the own profile as the local row holds it: what a first publish queued for the
 * person (`if_unpublished`) was made of. A refusal of such a row is not asked again over the same
 * row (`reconcileOwnProfile`): only a change of the profile makes it worth another try. The row
 * of an outbox never carries a profile value, so the digest stands for them.
 */
import { sha256 } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import type { ProfileColumns } from "./profileContent";

export function ownProfileDigest(c: ProfileColumns): string {
  const text = (v: string | null): string => v ?? "";
  const canonical = JSON.stringify([
    text(c.username),
    text(c.display_name),
    text(c.bio),
    text(c.profile_picture_url),
    text(c.avatar_encryption_key),
    c.ghost_trail_enabled === 1 ? 1 : 0,
    c.screenshot_block_enabled === 1 ? 1 : 0,
  ]);
  return toHex(sha256(new TextEncoder().encode(canonical)));
}
