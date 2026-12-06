/**
 * The proof a public group's successor carries when its owner's account vanished.
 *
 * WHO AND WHEN. A vanish hands each public group its owner held to the
 * longest-standing paid admin (`ResolveOwnedGroups`), in the rows, and tells
 * every member (`conversation.owner-changed`). The chain still names the old
 * owner: only a signed link moves it, and the old owner can sign nothing any
 * more. Every staying device records the departure it owes
 * (`group_departure_owed`); the drain hands the old owner's to the one device
 * that may close it — the admin the rows now name owner — which signs the
 * succession (`extendGroupState`, `succeed`) on the proof fetched here.
 *
 * WHERE THE PROOF COMES FROM. `account.vanish-status`: the vanish exactly as the
 * owner's device signed it, with the roster links up to the version it was
 * signed over — served for any account to any signed-in wallet, so a co-member
 * who was never the owner's contact (and holds no door of it, which is how a
 * private group's member learns a vanish) can ask. The server learns nothing it
 * did not tell: it named the vanish in the hand-over.
 *
 * The proof carries the statement and the one roster link at the statement's
 * version — what every member's check reads (`chainVanishProofHolds`, against
 * the key the chain records for the owner), and what the gateway compares with
 * its own record of the vanish before it stores the link.
 *
 * NOT VANISHED YET is ordinary: the hand-over commits before the vanish itself
 * (a vanish refused after its hand-overs keeps whatever it can of its groups),
 * so the successor can hear of it first. The debt waits and is asked again.
 */
import type { RpcClient } from "@/infrastructure/sync/types";
import { encodeVanishProof } from "@/core/use-cases/groups/vanishProof";
import type { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { parseGroupStateChain } from "@/data/crypto/v2/groupStateWire";

/**
 * The successions this account may owe, from state alone: a group the server's
 * rows say it owns, whose chain as this device holds it names another owner.
 * The drain owes each as that owner's departure and judges it on the chain it
 * reads (a succession only when the server says the old owner is gone).
 * A group with no chain held here owes nothing: there is no owner to succeed.
 */
export async function pendingSuccessions(
  selfUserId: string,
  deps: {
    ownedGroups: (selfUserId: string) => Promise<string[]>;
    groupState: Pick<GroupStateRepository, "findChain">;
  },
): Promise<Array<{ conversationId: string; userId: string }>> {
  const out: Array<{ conversationId: string; userId: string }> = [];
  for (const conversationId of await deps.ownedGroups(selfUserId)) {
    const rows = await deps.groupState.findChain(conversationId);
    const head = rows[rows.length - 1];
    if (!head) continue;
    // A held head that does not parse names no owner to succeed.
    const parsed = parseGroupStateChain([head]);
    const owner = parsed.ok ? parsed.links[0].members.find(m => m.role === "OWNER") : undefined;
    if (owner && owner.userId !== selfUserId) out.push({ conversationId, userId: owner.userId });
  }
  return out;
}

interface StatusWire {
  vanished: boolean;
  statement?: { user_id?: unknown; roster_version?: unknown } & Record<string, unknown>;
  links?: Array<{ roster_version?: unknown } & Record<string, unknown>>;
}

/**
 * The vanish proof of `userId` as a succession carries it, or null when the
 * server holds no vanish of that account (yet). Throws what the call throws.
 */
export async function fetchOwnerVanishProof(
  rpc: Pick<RpcClient, "invoke">,
  userId: string,
): Promise<Uint8Array | null> {
  const ask = (afterVersion: number) =>
    rpc.invoke<{ user_id: string; after_version: number }, StatusWire>("account.vanish-status", {
      user_id: userId,
      after_version: afterVersion,
    });
  const first = await ask(0);
  const version = first.statement?.roster_version;
  if (!first.vanished || first.statement?.user_id !== userId || !Number.isInteger(version)) {
    return null;
  }
  const at = (res: StatusWire) => (res.links ?? []).find(l => l.roster_version === version);
  // A page holds the links after the version asked for, a bounded number of
  // them: the one at the signed version is asked for by name when the first
  // page stopped short of it.
  const link = at(first) ?? at(await ask((version as number) - 1));
  if (!link) return null;
  // MUTATION: every link of the page carried — a proof of hundreds of KB, past
  // the gateway's bound, refused for good.
  return encodeVanishProof({ statement: first.statement, links: [link] });
}
