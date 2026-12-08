/**
 * WHO THE SERVER SEATS THAT NO MEMBER SIGNED FOR — the group safety check's finding.
 *
 * The chain says who the members authorised; the finding is someone the SERVER puts in the
 * group outside it. It used to compare the chain with this device's own participant list, a
 * cache of old server statements: a departure this device missed (a sign-out across it, a week
 * away, an approval replayed after the member left) read as an injected member, in red.
 *
 * So the finding is judged on the server's word, read fresh with the chain (`servedMembers`):
 *   - seated = the members it serves as accepted; confirmed = seated minus the chain. These are
 *     the finding — after a SECOND read of the chain, so a member approved a moment ago whose
 *     link had not reached this device yet does not flash it. A second read that fails leaves
 *     the first standing: it is the server's own word, read fresh, and a network blip does not
 *     silence a finding.
 *   - local only = this device's active members that neither the chain nor the server name: a
 *     stale cache, not the finding by itself. The group's participants are read whole and
 *     converged (`reconcile`), silently; a reconcile that fails (offline) is logged and reports
 *     nothing. One the reconcile KEEPS (the group read whole still seats them while the chain's
 *     read left them out: a server answering two reads differently) IS the finding.
 *   - an older server that serves no members: the device's list is all there is, and it is
 *     judged only after one reconcile succeeded and a second chain read — never the finding
 *     on data nobody confirmed.
 *
 * One reconcile per conversation at a time: a second ask while one runs reads as not confirmed.
 */
import { logger } from "@/infrastructure/logger";
import type { ServedMember } from "./refreshGroupState";

export interface MembersRead {
  /** The members the verified chain names. */
  chain: readonly string[];
  /** What the server read with the chain; null from a server that does not say. */
  served: readonly ServedMember[] | null;
}

export interface UnattestedMembersDeps {
  /** This device's active members of the group (accepted, not left), read fresh. */
  localActive(): Promise<string[]>;
  /** Read the group's participants whole and converge this device's to them. */
  reconcile(): Promise<void>;
  /** The chain and the server's members read again; null when the chain does not verify now. */
  refetch(): Promise<MembersRead | null>;
}

const reconciling = new Set<string>();

export async function unattestedMembers(
  conversationId: string,
  first: MembersRead,
  deps: UnattestedMembersDeps,
): Promise<string[]> {
  const chain = new Set(first.chain);
  if (first.served !== null) {
    const seated = seatedOf(first.served);
    const local = await deps.localActive();
    const localOnly = local.filter(id => !chain.has(id) && !seated.has(id));
    // What only this device holds is a stale cache — unless the group, read whole, still holds it.
    // MUTATION: judged as the finding at once — a member this device missed leaving reads as
    //   injected.
    let kept: string[] = [];
    if (localOnly.length > 0) {
      logger.info("groupState.local_members_unconfirmed", {
        conversationId,
        count: localOnly.length,
      });
      // A reconcile that keeps them: the server seats them in the group read whole while the
      // chain's read left them out — a server answering two reads differently. That IS the
      // finding. A reconcile that failed (offline) confirms nothing, and nothing is reported.
      // MUTATION: not read again — a server that omits a seated member from the chain's read
      //   silences the check.
      if (await quietReconcile(conversationId, deps)) {
        kept = (await deps.localActive()).filter(id => !chain.has(id) && !seated.has(id));
      }
    }
    const confirmed = [...seated].filter(id => !chain.has(id));
    if (confirmed.length === 0 && kept.length === 0) return [];
    return confirmedAgain(conversationId, [...confirmed, ...kept], seated, deps, new Set(kept));
  }
  // An older server: the device's list, but only once a reconcile confirmed it.
  if ((await deps.localActive()).every(id => chain.has(id))) return [];
  // MUTATION: judged without a reconcile — the red finding on a list nobody confirmed.
  if (!(await quietReconcile(conversationId, deps))) return [];
  const strangers = (await deps.localActive()).filter(id => !chain.has(id));
  if (strangers.length === 0) return [];
  return confirmedAgain(conversationId, strangers, null, deps, new Set(strangers));
}

/** The finding, judged on a second read of the chain (and of the server's members, when served). */
async function confirmedAgain(
  conversationId: string,
  found: string[],
  seated: ReadonlySet<string> | null,
  deps: UnattestedMembersDeps,
  /** Kept by this device's own converged list: judged against the chain alone. */
  heldHere: ReadonlySet<string>,
): Promise<string[]> {
  let again: MembersRead | null;
  try {
    again = await deps.refetch();
  } catch (err) {
    logger.warn("groupState.second_read_failed", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return found;
  }
  // MUTATION: not read again — a member approved a moment ago flashes as nobody's addition.
  if (again === null) return found;
  const chain = new Set(again.chain);
  const stillSeated = again.served !== null ? seatedOf(again.served) : seated;
  // MUTATION: the converged list's members filtered by the server's own read — the omission that
  //   made them a finding hides them again.
  return found.filter(
    id => !chain.has(id) && (heldHere.has(id) || stillSeated === null || stillSeated.has(id)),
  );
}

function seatedOf(served: readonly ServedMember[]): Set<string> {
  return new Set(served.filter(m => m.accepted).map(m => m.userId));
}

/** Converge the group's participants; whether it did. Never throws. */
async function quietReconcile(
  conversationId: string,
  deps: Pick<UnattestedMembersDeps, "reconcile">,
): Promise<boolean> {
  if (reconciling.has(conversationId)) return false;
  reconciling.add(conversationId);
  try {
    await deps.reconcile();
    return true;
  } catch (err) {
    logger.warn("groupState.members_not_confirmed", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    reconciling.delete(conversationId);
  }
}
