/**
 * Who banned a person from a group, and when, as a banned row says it ("Banned by Maria · 3
 * Nov"). Pure, so a spec holds the words.
 *
 * - The admin is named by `knownPeerName`: a display name, else a VERIFIED handle,
 *   else "an admin". Never the username inside a profile blob, which is its owner's
 *   claim. The viewer's own ban says "you".
 * - A date this device cannot read (none, not a positive number of milliseconds)
 *   is left out: absent is never drawn as the epoch.
 */
import type { BannedPerson } from "@/data/repositories/GroupBanRepository";
import { knownPeerName } from "@/shared/formatters/userDisplay";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type BanWho = Pick<
  BannedPerson,
  | "banned_by"
  | "banned_by_display_name"
  | "banned_by_username"
  | "banned_by_handle_verified_for"
  | "banned_by_deleted_at"
>;

/**
 * The banning admin's name, "you" for the viewer's own ban, or "an admin" when this
 * phone knows no name for them (no profile held, no verified handle, a vanished
 * account): a placeholder such as "Group member" would read as a person.
 */
export function bannedByName(person: BanWho, viewerUserId: string | null | undefined): string {
  if (viewerUserId && person.banned_by === viewerUserId) return "you";
  return (
    knownPeerName({
      display_name: person.banned_by_display_name,
      username: person.banned_by_username,
      handle_verified_for: person.banned_by_handle_verified_for,
      deleted_at: person.banned_by_deleted_at,
    }) ?? "an admin"
  );
}

/** "3 Nov" in the current year, "3 Nov 2025" in another; null for a date not known. */
export function banDate(
  bannedAt: number | null | undefined,
  now: Date = new Date(),
): string | null {
  if (typeof bannedAt !== "number" || !Number.isFinite(bannedAt) || bannedAt <= 0) return null;
  const d = new Date(bannedAt);
  const day = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? day : `${day} ${d.getFullYear()}`;
}

/** The row's second line: "Banned by Maria · 3 Nov", or without the date when it is not known. */
export function bannedLine(
  person: BanWho & Pick<BannedPerson, "banned_at">,
  viewerUserId: string | null | undefined,
  now: Date = new Date(),
): string {
  const who = `Banned by ${bannedByName(person, viewerUserId)}`;
  const when = banDate(person.banned_at, now);
  return when ? `${who} · ${when}` : who;
}
