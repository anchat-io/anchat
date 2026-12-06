/**
 * Move a group's head past members who left it without signing their departure
 * (migration 0092).
 *
 * A departure rotates the group's keys only by moving the head, and
 * the one who leaves signs it as the departure is sent (departureSigning). That
 * is the leaver's to do — and a modified client, or a device that could not
 * sign, leaves the head listing someone who is gone, with every member sending
 * under keys that member holds. The members who stay close it — the owner and
 * the admins only: signing someone else out is a removal, and the chain's rule
 * gives a removal to a manager (`judgePublicGroupChange`). A plain member's
 * device clears its debt without signing; it has nothing it may sign.
 *
 * AN OWNER WHOSE ACCOUNT VANISHED is closed by one device only: the admin the
 * vanish handed the group to (the served rows name it owner, the chain still an
 * admin), with a succession carrying the vanish proof (`succeedVanishedOwner`).
 * Until it lands the others wait; a gone admin is the owner's alone to close.
 *
 * WHO IS GONE IS THE SERVER'S WORD, READ WITH THE CHAIN. `group-state.fetch`
 * serves the current participants alongside the links, in one answer — an
 * admin's invitation not yet answered counting as in, a join request still
 * pending as out (a leaver could otherwise send one to stay in the chain). This device's own copy of the
 * membership is not used to decide: it can lag the chain it just fetched (a
 * member who left and was re-invited, the invitation not applied here yet), and
 * signing out someone who is in the group, or invited back into it, locks them
 * out — every key is then minted under a head without them, and nothing adds
 * them back. Trusting the server here risks only what the server can already
 * do: drop a member.
 *
 * WHO SIGNS. Not every remaining manager — a group of many admins would race
 * them all for one position. The first of the present managers the chain lists,
 * in an order every device computes the same way from the same chain: the owner,
 * then the admins, each by user id — roles read from the verified chain, never
 * from the served rows. If that manager's device has not done it within
 * `DEPARTURE_FALLBACK_MS` (offline, uninstalled), every manager does, and the
 * server's one-link-per-position settles who wins; a link that loses is a
 * refused publish, nothing more. Until then the others do not re-read the chain
 * on every sync (`next_check_at`). While no manager has synced, the head still
 * lists the gone member: no send waits on it, and the server serves them nothing.
 *
 * WHEN IT IS PAID. When the served chain, verified, no longer lists the member
 * — whoever signed the link: the leaver's own signature normally pays it before
 * anyone else looks. Also when the server lists them as a participant again
 * (re-added or re-invited), the group has no chain (nothing is keyed to one), or
 * this account is no longer in the group (its keys are no longer ours to rotate).
 */

import type { Tx } from "@/infrastructure/db";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type {
  GroupDepartureOwedRepository,
  OwedDeparture,
} from "@/data/repositories/GroupDepartureOwedRepository";
import { extendGroupState, type ExtendGroupStateDeps } from "./extendGroupState";
import { isPresent, refreshGroupState, type ServedMember } from "./refreshGroupState";

/** How long the first signer has before every member signs. */
export const DEPARTURE_FALLBACK_MS = 60 * 60 * 1000;
/** How long a debt that could not be decided (no chain read, no membership) rests. */
const DEPARTURE_RETRY_MS = 5 * 60 * 1000;
/**
 * How long a debt this device may never sign rests (a gone admin held by an
 * admin, a vanished owner held by an admin the vanish did not name). Nothing
 * this device does pays it; the chain moving does, and a settled sync after
 * the link that pays it runs the drain anyway — this is only the backstop.
 */
export const NOT_MINE_REST_MS = DEPARTURE_FALLBACK_MS;

/** The account's signing identity, as a due debt reads and signs the chain with it. */
export interface DepartureSigner {
  accountIdentity: AccountIdentityKeyPair;
  selfAccountPublicKey: Uint8Array;
}

interface DrainGroupDeparturesDeps extends Omit<ExtendGroupStateDeps, "accountIdentity"> {
  owed: Pick<GroupDepartureOwedRepository, "list" | "clear" | "deferUntil" | "owe">;
  /** The groups this account is an active member of now. */
  activeGroupIds: () => Promise<string[]>;
  /** A link of ours for this group still on its way: wait for it, never race it. */
  publishInFlight: (conversationId: string) => Promise<boolean>;
  /**
   * The signing identity, derived from the seed. Asked at most once a
   * pass, and only when a debt is DUE: this pass runs on every settled sync, and
   * a debt resting until its `next_check_at` needs neither the chain nor the
   * seed — reading the keychain for it, dozens of times a minute, was the whole
   * cost of a pass that then did nothing.
   */
  signer: () => Promise<DepartureSigner>;
  /**
   * The public groups whose served rows name this account the owner while the
   * chain this device holds names another: a vanish handed this account the
   * group. Owed here as that owner's departure, so the succession does not
   * depend on this device having applied the hand-over's event.
   */
  pendingSuccessions: () => Promise<Array<{ conversationId: string; userId: string }>>;
  /**
   * The vanish proof of an owner whose account is gone, as a succession carries
   * it (`fetchOwnerVanishProof`); null while the server holds none yet.
   */
  vanishProofOf: (userId: string) => Promise<Uint8Array | null>;
}

interface DrainGroupDeparturesInput {
  selfUserId: string;
  nowIso: string;
}

/**
 * Why a debt still stands. Categories only — never a user id or an error's
 * text, which can carry one (this lands in the log).
 */
export type DepartureWait =
  | "own-link-in-flight"
  | "not-yet"
  | "unverifiable"
  | "membership-unknown"
  | "another-signer"
  | "not-mine"
  | "vanish-unproved"
  | "not-extended"
  | "failed";

export interface DrainGroupDeparturesResult {
  /** Links queued this pass, and the position each claims. */
  proposed: Array<{ conversationId: string; seq: number }>;
  /** Debts paid this pass, and by what. */
  paid: Array<{ conversationId: string; userId: string; by: PaidBy }>;
  /** Still owed, and what it waits for. */
  waiting: Array<{ conversationId: string; outcome: DepartureWait }>;
  /**
   * The earliest instant a debt still standing falls due, after this pass; null
   * when none waits on a time (none owed, or each waits on a fact — its own
   * link on its way — that a settled sync brings). What the caller wakes the
   * drain at, so a debt is looked at when it is due and not on every settle.
   */
  nextCheckAt: string | null;
}

type PaidBy = "off-chain" | "back-in-group" | "no-chain" | "left" | "not-a-manager";

export async function drainGroupDepartures(
  input: DrainGroupDeparturesInput,
  deps: DrainGroupDeparturesDeps,
): Promise<DrainGroupDeparturesResult> {
  const result: DrainGroupDeparturesResult = {
    proposed: [],
    paid: [],
    waiting: [],
    nextCheckAt: null,
  };
  // WHAT IS OWED ON STATE, NOT ON EVENTS: a succession this account may owe is
  // owed again from what it holds, so a missed hand-over event never leaves it
  // unsigned. A debt already owed is left as it is.
  // MUTATION: the succession owed only by the live event — a device that was
  // offline through it never takes the group.
  const successions = await deps.pendingSuccessions();
  if (successions.length > 0) {
    await deps.db.runInTransaction(async (tx: Tx) => {
      for (const s of successions) {
        await deps.owed.owe(s.conversationId, s.userId, input.selfUserId, input.nowIso, tx);
      }
    });
  }
  const owed = await deps.owed.list();
  if (owed.length === 0) return result;

  const now = Date.parse(input.nowIso);
  const active = new Set(await deps.activeGroupIds());
  const byGroup = new Map<string, OwedDeparture[]>();
  for (const row of owed) {
    const rows = byGroup.get(row.conversationId) ?? [];
    rows.push(row);
    byGroup.set(row.conversationId, rows);
  }

  // The instants a debt left standing falls due: a row not due yet keeps its
  // own, a row deferred by this pass takes the deferral's.
  const dueTimes: number[] = [];
  const pay = (
    conversationId: string,
    paidHere: Set<string>,
    users: readonly OwedDeparture[],
    by: PaidBy,
  ) => {
    for (const r of users) {
      paidHere.add(r.userId);
      result.paid.push({ conversationId, userId: r.userId, by });
    }
  };

  // Decided BEFORE anything is read or signed: which debts are due now. A group
  // this account left is paid without the chain; a debt resting until its
  // `next_check_at` is left alone.
  const dueGroups: Array<{ conversationId: string; due: OwedDeparture[] }> = [];
  for (const [conversationId, rows] of byGroup) {
    if (!active.has(conversationId)) {
      pay(conversationId, new Set(), rows, "left");
      continue;
    }
    const due: OwedDeparture[] = [];
    for (const r of rows) {
      if (r.nextCheckAt === null || Date.parse(r.nextCheckAt) <= now) due.push(r);
      else dueTimes.push(Date.parse(r.nextCheckAt));
    }
    if (due.length === 0) {
      result.waiting.push({ conversationId, outcome: "not-yet" });
      continue;
    }
    dueGroups.push({ conversationId, due });
  }

  const deferrals: Array<{ conversationId: string; userIds: string[]; until: string }> = [];
  // When a resting debt is looked at again. Never in the past: a debt the first
  // signer's hour has passed and this device may not sign would otherwise be
  // due on every wake.
  const restUntil = (rows: readonly OwedDeparture[], why: DepartureWait): number => {
    const oldest = Math.min(...rows.map(r => Date.parse(r.recordedAt)));
    if (why === "not-mine") return Math.max(oldest + DEPARTURE_FALLBACK_MS, now + NOT_MINE_REST_MS);
    if (why === "another-signer") {
      return Math.max(oldest + DEPARTURE_FALLBACK_MS, now + DEPARTURE_RETRY_MS);
    }
    return now + DEPARTURE_RETRY_MS;
  };
  const defer = (conversationId: string, rows: readonly OwedDeparture[], why: DepartureWait) => {
    const untilMs = restUntil(rows, why);
    dueTimes.push(untilMs);
    deferrals.push({
      conversationId,
      userIds: rows.map(r => r.userId),
      until: new Date(untilMs).toISOString(),
    });
  };
  if (dueGroups.length > 0) {
    // Outside the per-group guard below: a seed this device cannot load is not
    // one group's failure, and the pass says so as it always has.
    const signer = await deps.signer();
    const signing = { ...deps, accountIdentity: signer.accountIdentity };
    const signingInput = { ...input, selfAccountPublicKey: signer.selfAccountPublicKey };
    for (const { conversationId, due } of dueGroups) {
      const paidHere = new Set<string>();
      const asideHere = new Set<string>();
      let outcome: GroupOutcome;
      try {
        outcome = await drainOne(
          conversationId,
          due,
          signingInput,
          signing,
          (users, by) => pay(conversationId, paidHere, users, by),
          (rows, why) => {
            if (rows.length === 0) return;
            for (const r of rows) asideHere.add(r.userId);
            result.waiting.push({ conversationId, outcome: why });
            defer(conversationId, rows, why);
          },
        );
      } catch {
        // One group that cannot be read or extended never stops the others.
        outcome = { kind: "waiting", why: "failed" };
      }
      if (outcome.kind === "proposed") {
        result.proposed.push({ conversationId, seq: outcome.seq });
        continue;
      }
      if (outcome.kind !== "waiting") continue;
      result.waiting.push({ conversationId, outcome: outcome.why });
      const pending = due.filter(r => !paidHere.has(r.userId) && !asideHere.has(r.userId));
      if (pending.length === 0 || outcome.why === "own-link-in-flight") continue;
      defer(conversationId, pending, outcome.why);
    }
  }

  if (result.paid.length > 0 || deferrals.length > 0) {
    await deps.db.runInTransaction(async (tx: Tx) => {
      for (const p of result.paid) await deps.owed.clear(p.conversationId, p.userId, tx);
      for (const d of deferrals) {
        await deps.owed.deferUntil(d.conversationId, d.userIds, d.until, tx);
      }
    });
  }
  if (dueTimes.length > 0) result.nextCheckAt = new Date(Math.min(...dueTimes)).toISOString();
  return result;
}

type GroupOutcome =
  { kind: "settled" } | { kind: "proposed"; seq: number } | { kind: "waiting"; why: DepartureWait };

async function drainOne(
  conversationId: string,
  rows: readonly OwedDeparture[],
  input: DrainGroupDeparturesInput & { selfAccountPublicKey: Uint8Array },
  deps: DrainGroupDeparturesDeps & ExtendGroupStateDeps,
  pay: (users: readonly OwedDeparture[], by: PaidBy) => void,
  setAside: (rows: readonly OwedDeparture[], why: DepartureWait) => void,
): Promise<GroupOutcome> {
  // Checked before the round trip: a link of ours on its way changes the head.
  if (await deps.publishInFlight(conversationId)) {
    return { kind: "waiting", why: "own-link-in-flight" };
  }

  const { verdict, servedMembers } = await refreshGroupState(
    {
      conversationId,
      selfUserId: input.selfUserId,
      selfAccountPublicKey: input.selfAccountPublicKey,
    },
    deps,
  );
  if (verdict.kind === "empty") {
    pay(rows, "no-chain");
    return { kind: "settled" };
  }
  if (!servedMembers) return { kind: "waiting", why: "membership-unknown" };

  // In: accepted, or invited by an admin — not a join request still pending,
  // which a leaver could send to stay in the chain (isPresent).
  const current = new Set(servedMembers.filter(isPresent).map(m => m.userId));
  pay(
    rows.filter(r => current.has(r.userId)),
    "back-in-group",
  );
  const gone = rows.filter(r => !current.has(r.userId));
  if (gone.length === 0) return { kind: "settled" };
  if (verdict.kind !== "verified") return { kind: "waiting", why: "unverifiable" };

  const listed = new Set(verdict.members.map(m => m.userId));
  pay(
    gone.filter(r => !listed.has(r.userId)),
    "off-chain",
  );
  const stillListed = gone.filter(r => listed.has(r.userId));
  if (stillListed.length === 0) return { kind: "settled" };

  // WHO MAY CLOSE WHAT is the chain's: the roles the verified head records.
  const roleOf = new Map(verdict.members.map(m => [m.userId, m.role ?? ""]));
  const selfRole = roleOf.get(input.selfUserId) ?? "";
  // A plain member signs nobody out: its debt is cleared, unsigned.
  // MUTATION: a plain member's device still signing — its removal is refused by
  // every reader and the gateway, and retried for ever.
  if (selfRole !== "OWNER" && selfRole !== "ADMIN") {
    pay(stillListed, "not-a-manager");
    return { kind: "settled" };
  }
  // THE GONE OWNER is the vanish's successor's alone (a succession on the proof).
  // Its row rests on its own; the other departures go on below meanwhile — an
  // admin may remove a member while the owner is still listed.
  const goneOwner = stillListed.find(r => roleOf.get(r.userId) === "OWNER");
  if (goneOwner) {
    const succession = await succeedOwner(
      conversationId,
      goneOwner,
      selfRole,
      servedMembers,
      input,
      deps,
      setAside,
    );
    // One link a pass: a succession proposed is this pass's link.
    if (succession) return succession;
  }
  const others = stillListed.filter(r => r !== goneOwner);
  if (others.length === 0) return { kind: "settled" };
  // A gone admin is the owner's to close: never this admin's, however long it waits.
  // MUTATION: a debt this device may never sign left on the first signer's hour —
  // past it, the drain is woken every second for nothing.
  if (selfRole !== "OWNER") {
    setAside(
      others.filter(r => roleOf.get(r.userId) === "ADMIN"),
      "not-mine",
    );
  }
  const closable =
    selfRole === "OWNER" ? others : others.filter(r => roleOf.get(r.userId) !== "ADMIN");
  if (closable.length === 0) return { kind: "settled" };

  // The first of the present managers the chain lists signs; the rest wait for
  // it, then fall back. Every device ranks the same chain the same way.
  const present = new Set(servedMembers.filter(m => m.accepted).map(m => m.userId));
  const signer = firstSigner(verdict.members.filter(m => present.has(m.userId)));
  const oldest = Math.min(...closable.map(r => Date.parse(r.recordedAt)));
  const overdue = Date.parse(input.nowIso) - oldest >= DEPARTURE_FALLBACK_MS;
  if (signer !== input.selfUserId && !overdue) return { kind: "waiting", why: "another-signer" };

  const extended = await extendGroupState(
    {
      conversationId,
      selfUserId: input.selfUserId,
      selfAccountPublicKey: input.selfAccountPublicKey,
      remove: closable.map(r => r.userId),
      // Judged again on the read the link is built on: a re-add landing
      // between that read and this one is not signed out.
      removeOnlyGone: true,
      nowIso: input.nowIso,
    },
    deps,
  );
  if (extended.kind === "extended") return { kind: "proposed", seq: extended.seq };
  // Paid by the next pass, which reads the head this one could not move.
  return { kind: "waiting", why: "not-extended" };
}

/**
 * The chain's owner is gone. Only the admin the rows now name owner — the
 * vanish's successor — may close it, with a succession on the vanish proof;
 * every other manager sets the row aside as never its own. Returns the
 * succession's outcome when this device proposed one, or null to go on with
 * the other departures (the row set aside).
 */
async function succeedOwner(
  conversationId: string,
  owner: OwedDeparture,
  selfRole: string,
  servedMembers: readonly ServedMember[],
  input: DrainGroupDeparturesInput & { selfAccountPublicKey: Uint8Array },
  deps: DrainGroupDeparturesDeps & ExtendGroupStateDeps,
  setAside: (rows: readonly OwedDeparture[], why: DepartureWait) => void,
): Promise<GroupOutcome | null> {
  const servedSelf = servedMembers.find(m => m.userId === input.selfUserId);
  // MUTATION: any admin signing the succession — the vanish named one successor,
  // and the others' links race it for a position the gateway gives the first.
  if (selfRole !== "ADMIN" || servedSelf?.role !== "OWNER" || !servedSelf.accepted) {
    setAside([owner], "not-mine");
    return null;
  }
  const proof = await deps.vanishProofOf(owner.userId);
  if (!proof) {
    setAside([owner], "vanish-unproved");
    return null;
  }
  const extended = await extendGroupState(
    {
      conversationId,
      selfUserId: input.selfUserId,
      selfAccountPublicKey: input.selfAccountPublicKey,
      succeed: { proof },
      nowIso: input.nowIso,
    },
    deps,
  );
  if (extended.kind === "extended") return { kind: "proposed", seq: extended.seq };
  return { kind: "waiting", why: "not-extended" };
}

const ROLE_ORDER: Record<string, number> = { OWNER: 0, ADMIN: 1 };

/**
 * The manager who signs first: the owner, then the admins, each by user id —
 * from the chain's roles. A plain member never signs anyone out, and ranks
 * nowhere.
 */
export function firstSigner(
  members: ReadonlyArray<{ userId: string; role?: string }>,
): string | null {
  // MUTATION: plain members still ranked — a group with no manager online has a
  // member's device sign removals every reader refuses.
  const ranked = members
    .filter(m => m.role !== undefined && m.role in ROLE_ORDER)
    .sort((a, b) => {
      const ra = ROLE_ORDER[a.role!];
      const rb = ROLE_ORDER[b.role!];
      return ra !== rb ? ra - rb : a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
    });
  return ranked[0]?.userId ?? null;
}
