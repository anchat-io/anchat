/**
 * The OWN profile, as a row of `users` and as the plaintext of a blob.
 *
 * A pure mapping, shared by the publisher (row -> blob) and by the reader that
 * applies a blob to a row (`ProfileSync`, blob -> row), so the two directions
 * cannot disagree about which column holds what:
 *
 *   profile_picture_url + avatar_encryption_key (hex, 32 bytes)  <->  avatar kind 1, ref + key
 *   profile_picture_url alone (an NFT's public image)             <->  avatar kind 2, ref
 *   neither                                                       <->  avatar kind 0
 *
 * Nothing here is defaulted silently: a username that is not a username, or a
 * key that is not 32 bytes, throws `ProfileWireError` by name. The profile a
 * person typed is never replaced by a guess.
 */
import {
  AVATAR_EXTERNAL_URL,
  AVATAR_KEY_BYTES,
  AVATAR_NONE,
  AVATAR_OWN_UPLOAD,
  ProfileWireError,
  checkProfileContent,
  profileSecondOf,
  type ProfileAvatar,
  type ProfileContent,
  type ProfileFieldTimes,
} from "@/data/crypto/v2/profileWire";

/** The fields a change can name. The VALUES are read from the local row when the publish flushes. */
export type ProfileField =
  | "username"
  | "display_name"
  | "bio"
  | "avatar"
  | "ghost_trail_enabled"
  | "screenshot_block_enabled";

export const PROFILE_FIELDS: readonly ProfileField[] = [
  "username",
  "display_name",
  "bio",
  "avatar",
  "ghost_trail_enabled",
  "screenshot_block_enabled",
];

export function isProfileField(v: unknown): v is ProfileField {
  return typeof v === "string" && (PROFILE_FIELDS as readonly string[]).includes(v);
}

/** The columns of local `users` a profile is made of. */
export interface ProfileColumns {
  username: string | null;
  display_name: string | null;
  bio: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  ghost_trail_enabled: number;
  screenshot_block_enabled: number;
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== AVATAR_KEY_BYTES * 2) {
    throw new ProfileWireError("the avatar key is not 32 bytes of hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
}

export function avatarOfColumns(
  c: Pick<ProfileColumns, "profile_picture_url" | "avatar_encryption_key">,
): ProfileAvatar {
  const ref = c.profile_picture_url ?? "";
  const key = c.avatar_encryption_key ?? "";
  if (ref === "" && key === "") return { kind: AVATAR_NONE };
  if (ref === "") throw new ProfileWireError("an avatar key without an avatar");
  if (key !== "") return { kind: AVATAR_OWN_UPLOAD, ref, key: hexToBytes(key) };
  return { kind: AVATAR_EXTERNAL_URL, ref };
}

/** The whole local row as a profile: what the first publish of an account is made of. */
export function contentFromColumns(c: ProfileColumns): ProfileContent {
  const content: ProfileContent = {
    username: c.username ?? "",
    displayName: c.display_name ?? "",
    bio: c.bio ?? "",
    avatar: avatarOfColumns(c),
    ghostTrail: c.ghost_trail_enabled === 1,
    screenshotBlock: c.screenshot_block_enabled === 1,
  };
  checkProfileContent(content);
  return content;
}

/**
 * `base` (the profile the server holds) with the named fields replaced by the
 * local row's values: a read-modify-write. Fields not named keep
 * what another device published, which is how two devices editing different
 * fields converge.
 */
export function applyFields(
  base: ProfileContent,
  local: ProfileColumns,
  fields: readonly ProfileField[],
): ProfileContent {
  const next: ProfileContent = { ...base };
  for (const f of fields) {
    switch (f) {
      case "username":
        next.username = local.username ?? "";
        break;
      case "display_name":
        next.displayName = local.display_name ?? "";
        break;
      case "bio":
        next.bio = local.bio ?? "";
        break;
      case "avatar":
        next.avatar = avatarOfColumns(local);
        break;
      case "ghost_trail_enabled":
        next.ghostTrail = local.ghost_trail_enabled === 1;
        break;
      case "screenshot_block_enabled":
        next.screenshotBlock = local.screenshot_block_enabled === 1;
        break;
    }
  }
  checkProfileContent(next);
  return next;
}

/** A profile as the columns of a row. "" is no value, as NULL is. */
export function columnsOfContent(c: ProfileContent): ProfileColumns {
  return {
    username: c.username,
    display_name: c.displayName === "" ? null : c.displayName,
    bio: c.bio === "" ? null : c.bio,
    profile_picture_url: c.avatar.kind === AVATAR_NONE ? null : c.avatar.ref,
    avatar_encryption_key: c.avatar.kind === AVATAR_OWN_UPLOAD ? bytesToHex(c.avatar.key) : null,
    ghost_trail_enabled: c.ghostTrail ? 1 : 0,
    screenshot_block_enabled: c.screenshotBlock ? 1 : 0,
  };
}

/** The content id of an avatar this account uploaded, for the server's claim; null for none/external. */
export function ownAvatarCid(a: ProfileAvatar): string | null {
  return a.kind === AVATAR_OWN_UPLOAD ? a.ref.replace(/^ipfs:\/\//, "") : null;
}

/**
 * Of the fields a queued publish names, the ones it still decides: a field another
 * device of the account set LATER (the profile's `setAt`, format 2) is that device's, and the
 * publish takes it as it stands. A tie (the same second) is this publish's: it arrives later.
 * One rule for the publish (ProfilePublisher) and the lay of the server's profile under a queued
 * publish (ProfileSync), so they never disagree about a field.
 */
export function fieldsStillOwn(
  fields: readonly ProfileField[],
  setAtMs: number,
  server: ProfileFieldTimes | undefined,
): ProfileField[] {
  const mine = profileSecondOf(setAtMs);
  return fields.filter(f => mine >= (server?.[f] ?? 0));
}

/** The profile's field times after a publish that set `fields` at `setAtMs`. */
export function fieldTimesAfter(
  server: ProfileFieldTimes | undefined,
  fields: readonly ProfileField[],
  setAtMs: number,
): ProfileFieldTimes {
  const next: ProfileFieldTimes = { ...(server ?? {}) };
  const mine = profileSecondOf(setAtMs);
  if (mine > 0) for (const f of fields) next[f] = Math.max(next[f] ?? 0, mine);
  return next;
}
