/**
 * A vanished owner and the groups it leaves.
 *
 * THE PROOF THE CHAIN ASKS FOR IS THE VANISH FLOW'S OWN, NOT A NEW ONE. The statement a
 * vanishing device signs for the server (`account.vanishing` deposit, `ACCOUNT_VANISHED`
 * on a door) is judged by `judgeVanishStatement` against the account's roster at the
 * version it names. A succession link carries that statement and the roster link it was
 * signed over, so a member who never heard of the vanish can check the link on its own:
 * `ctx.vanishProofHolds(proof, ownerId)` is `makeVanishProofCheck`.
 *
 * WHAT IS CHECKED: the proof names the owner, one of its roster links is at the statement's
 * version, that link's account signature and co-signature verify under the account key this
 * device pinned for the owner (`accountKeyFor`; none pinned, no proof holds), and the
 * statement verifies under the roster. No network, nothing new asked of the server.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { verifyStandaloneLink } from "@/data/crypto/v2/rosterChain";
import {
  judgeVanishStatement,
  statementOfProof,
  vanishProofBytes,
} from "@/core/use-cases/dm/peerVanished";
import { logHead } from "@/infrastructure/grouplog/head";
import type { GroupFlowsRuntime } from "./groupFlowsRuntime";
import { queueGroupChange } from "./authorLink";
import type { ChainVanishProofHolds } from "@/core/use-cases/groupState/chainVanishProof";

/** What a succession link carries as `proof`: the door's `ACCOUNT_VANISHED` proof, as JSON bytes. */
export interface GroupVanishProof {
  statement: unknown;
  links: unknown[];
}

export const encodeVanishProof = (p: GroupVanishProof): Uint8Array =>
  vanishProofBytes(p.statement, p.links);

function decodeVanishProof(bytes: Uint8Array): GroupVanishProof | null {
  try {
    const p = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as Partial<GroupVanishProof>;
    if (!p || typeof p !== "object" || !Array.isArray(p.links)) return null;
    return { statement: p.statement, links: p.links };
  } catch {
    return null;
  }
}

/** C1's `ctx.vanishProofHolds`, from the vanish flow's own judgement. */
export function makeVanishProofCheck(
  accountKeyFor: (userId: string) => Uint8Array | null,
): (proof: Uint8Array, userId: string) => boolean {
  return (proof, userId) => {
    const p = decodeVanishProof(proof);
    const key = accountKeyFor(userId);
    if (!p || !key) return false;
    const st = statementOfProof(userId, p.statement);
    if (!st) return false;
    for (const raw of p.links) {
      const l = raw as { roster_blob?: unknown; account_sig?: unknown; cosig?: unknown } | null;
      if (
        !l ||
        typeof l.roster_blob !== "string" ||
        typeof l.account_sig !== "string" ||
        typeof l.cosig !== "string"
      ) {
        continue;
      }
      try {
        const roster = parseRosterBlob(l.roster_blob, l.account_sig, l.cosig);
        if (roster.userId !== userId || roster.rosterVersion !== st.roster_version) continue;
        // MUTATION: the roster's signatures not checked under the pinned key — any account's
        // roster at that version, and a made-up statement, would pass for the owner's.
        if (!verifyStandaloneLink(roster, key)) continue;
        return judgeVanishStatement(userId, st, roster).kind === "vanished";
      } catch {
        continue;
      }
    }
    return false;
  };
}

/**
 * A PUBLIC group's succession, judged as a private group's would be, against the
 * account key the group's chain records for the owner — always present there, so
 * a co-member who never pinned the owner's key (never a contact) can judge it.
 * The proof is the one `account.vanish-status` serves (succeedVanishedOwner).
 */
export const chainVanishProofHolds: ChainVanishProofHolds = (proof, userId, accountPublicKey) =>
  // MUTATION: the key looked up instead of the chain's — a member with no pinned key refuses every succession.
  makeVanishProofCheck(id => (id === userId ? accountPublicKey : null))(proof, userId);

/**
 * The vanishing device's half: before the account goes, every private group
 * it is an ACCEPTED member of gets its `leave` change, and every group it OWNS its `delete`
 * (the owner cannot leave; a hand-over needs an heir's offer first, which a vanish
 * — a duress vanish above all — cannot wait for, so the group is closed).
 * An invitation never taken is declined. The rows are the vanish's children, bounded
 * (the vanish waits for them at most 120 s); that wiring is the vanish service's.
 */
export async function leaveGroupsBeforeVanish(
  rt: GroupFlowsRuntime,
  tx: Tx,
): Promise<{ deleted: number; left: number; declined: number; outboxIds: string[] }> {
  const out = { deleted: 0, left: 0, declined: 0, outboxIds: [] as string[] };
  const groups = await tx.getAll<{ conversation_id: string }>(
    `SELECT conversation_id FROM group_logs WHERE state = 'live' ORDER BY conversation_id`,
    [],
  );
  for (const g of groups) {
    const head = await logHead(rt.store, g.conversation_id, tx);
    const me = head?.link.members.find(m => m.userId === rt.selfUserId);
    if (!head || !me) continue;
    // A departure already queued (a second run) is not queued again.
    const queued = (await rt.store.overlaysOf(g.conversation_id, tx)).some(o =>
      ["delete", "leave", "decline"].includes((JSON.parse(o.intent) as { kind: string }).kind),
    );
    if (queued) continue;
    let kind: "delete" | "leave" | "decline";
    if (me.status === "INVITED") kind = "decline";
    else if (me.role === "OWNER") kind = "delete";
    else kind = "leave";
    const { outboxId } = await queueGroupChange(rt, tx, g.conversation_id, { kind });
    out.outboxIds.push(outboxId);
    if (kind === "delete") out.deleted++;
    else if (kind === "leave") out.left++;
    else out.declined++;
  }
  logger.info("group.vanish_departures", {
    deleted: out.deleted,
    left: out.left,
    declined: out.declined,
  });
  return out;
}
