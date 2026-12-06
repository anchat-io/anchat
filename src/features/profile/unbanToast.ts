/**
 * The toast after an unban: what lifting the ban gives
 * the person back, in the words of what the ban stopped in that kind of group.
 * Pure, so a spec holds the words.
 *
 * - A public group (the archive kind): a ban stops the person asking to join and
 *   finding the group (`serverless/group-ban`, `BannedMembersSection`'s header).
 *   Lifted: "<Name> can ask to join again".
 * - A private group: there are no join requests, only invitations, and a ban stops
 *   an admin signing one for the person (`GROUP_INVITEE_BANNED`, the chain's
 *   author check; the server's `USER_BANNED_FROM_GROUP`). Lifted: "<Name> can be
 *   invited again".
 *
 * - The kind not known (not read yet, or its read failed): "<Name> is no longer
 *   banned", nothing that depends on the kind.
 *
 * The name follows the banned row's rule (`knownPeerName`): a display name, else a
 * verified handle. A person this phone knows no name for is "They", never a
 * placeholder that reads as a person.
 */

export type BanGroupKind = "public" | "private";

export function unbanToastText(name: string | null, kind: BanGroupKind | null): string {
  if (kind === null) return `${name ?? "They"} ${name ? "is" : "are"} no longer banned`;
  const who = name ?? "They";
  return kind === "private" ? `${who} can be invited again` : `${who} can ask to join again`;
}
