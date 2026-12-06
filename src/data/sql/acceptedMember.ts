/**
 * The client's mirror of oramahost.AcceptedMemberSQL: a right is read
 * off a membership that is ACCEPTED. A row still PENDING — an invitation, or a
 * join request such as a removed owner's — carries the role it was written with
 * and no right to use it. A row with no status counts as accepted, as it does on
 * the server (COALESCE).
 */
export const ACCEPTED_MEMBER_SQL = `COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'`;

/** ACCEPTED_MEMBER_SQL on the participant row aliased `alias` — the one text, not a copy. */
export function acceptedMemberOfSql(alias: string): string {
  return ACCEPTED_MEMBER_SQL.replace("acceptance_status", `${alias}.acceptance_status`);
}

type WireAcceptanceStatus = "ACCEPTED" | "PENDING" | "DECLINED";

/**
 * The acceptance status a participant row of the wire carries. The server's row
 * JSON says a missing status as '' (ParticipantJSON), and the column's NULL
 * means ACCEPTED (COALESCE above): so absent, null and '' all read ACCEPTED, and
 * the local row never stores an empty status that no query would recognise.
 * Any other value is not a status the server writes: an error, not a cast.
 */
export function acceptanceStatusOf(raw: unknown): WireAcceptanceStatus {
  if (raw === null || raw === undefined || raw === "") return "ACCEPTED";
  if (raw === "ACCEPTED" || raw === "PENDING" || raw === "DECLINED") return raw;
  throw new Error(`acceptanceStatusOf: unknown acceptance status ${JSON.stringify(raw)}`);
}
