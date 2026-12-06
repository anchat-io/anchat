/**
 * How a private group's flow asks for a change.
 *
 * A flow never signs a link here: it queues a CHANGE (`GroupLogIntent`) on the group's log, in
 * the caller's transaction (`enqueueGroupLogChange`: the outbox row `grp.log-append` and its
 * overlay row), and returns. The write loop builds the entry against the head it reads, judges
 * it with the rules every reader applies (`judgeLink`), sends it, and applies what landed; a
 * change the head no longer allows is refused by name (`GROUP_CHANGE_SUPERSEDED`). A flow
 * asks the same rules first over the head this device holds (`judgeChange`), so a change they
 * refuse is refused at the tap, by name, and nothing is queued.
 */
import type { Tx } from "@/infrastructure/db";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import {
  decodeTierCert,
  encodeTierCert,
  isPaidTier,
  type TierCert,
} from "@/data/crypto/v2/tierCert";
import { bannedUsersOf } from "@/infrastructure/grouplog/projection";
import { assertLinkAllowed, type GroupState } from "@/data/crypto/v2/groupRules";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import type {
  GroupLinkKind,
  GroupMemberV4,
  GroupRoom,
  GroupSettings,
} from "@/data/crypto/v2/groupStateV4";
import { DomainError } from "@/core/use-cases/messages";
import type { GroupLogIntent } from "@/infrastructure/grouplog/GroupLogBuilder";
import { enqueueGroupLogChange } from "@/infrastructure/grouplog/GroupLogWriter";
import { logHead } from "@/infrastructure/grouplog/head";
import type { GroupFlowsRuntime } from "./groupFlowsRuntime";

export class GroupUnknownError extends DomainError {
  constructor(conversationId: string) {
    super("GROUP_UNKNOWN", `no group log followed for ${conversationId}`);
  }
}

/** The head of a group this device applied, or `GroupUnknownError`. */
export async function headOrThrow(
  rt: Pick<GroupFlowsRuntime, "store">,
  conversationId: string,
  tx: Tx,
): Promise<GroupState> {
  const head = await logHead(rt.store, conversationId, tx);
  if (!head) throw new GroupUnknownError(conversationId);
  return head;
}

/**
 * Tier certificates a change's link carries (the rules ask for some: an admin's plan, a feature,
 * the seats past the free cap), base64 for the overlay row: those this device holds for
 * `users`, valid now. A lapsed certificate refuses the whole link (`readCerts`), so only what
 * holds is carried; the rules refuse by name when one is missing.
 */
export async function certsForLink(
  rt: Pick<GroupFlowsRuntime, "certOf" | "now">,
  users: Iterable<string>,
  tx: Tx,
): Promise<string[]> {
  const atMs = rt.now?.() ?? Date.now();
  const out = new Map<string, TierCert>();
  for (const userId of users) {
    if (out.has(userId)) continue;
    const c = await rt.certOf(userId, tx);
    if (!c) continue;
    const from = parseStrictTime(c.validFrom, "valid_from");
    const until = parseStrictTime(c.validUntil, "valid_until");
    if (atMs >= from && atMs < until) out.set(userId, c);
  }
  return [...out.values()].map(c => toBase64(encodeTierCert(c)));
}

/** The owner and this account, the accounts whose plan most rules read. */
export function ownerAndSelf(
  rt: Pick<GroupFlowsRuntime, "selfUserId">,
  head: GroupState,
): string[] {
  const owner = head.link.members.find(m => m.role === "OWNER")?.userId;
  return [rt.selfUserId, ...(owner ? [owner] : [])];
}

/** Queue one change on the group's log, in the caller's transaction. */
export async function queueGroupChange(
  rt: Pick<GroupFlowsRuntime, "outbox" | "store">,
  tx: Tx,
  conversationId: string,
  intent: GroupLogIntent,
  opts: { parentOutboxId?: string; intentId?: string } = {},
): Promise<{ outboxId: string; intentId: string }> {
  return enqueueGroupLogChange(
    tx,
    { outbox: rt.outbox, store: rt.store },
    {
      conversationId,
      intent,
      ...(opts.intentId ? { intentId: opts.intentId } : {}),
      ...(opts.parentOutboxId ? { parentOutboxId: opts.parentOutboxId } : {}),
    },
  );
}

export const hasPaidCert = (c: TierCert | null | undefined): boolean => !!c && isPaidTier(c.tier);

/**
 * The rules (`judgeLink`) over the change as this device's head would take it, BEFORE it is
 * queued: the same function the write loop judges the built entry with, so a change the rules
 * refuse on the head this device holds is refused here by name (`GroupRuleError`) and nothing
 * is written. The write loop judges again against the head it reads when it builds; a change
 * the head no longer allows then is refused there (`GROUP_CHANGE_SUPERSEDED`).
 */
export async function judgeChange(
  rt: Pick<GroupFlowsRuntime, "selfUserId" | "ruleContext" | "now">,
  head: GroupState,
  kind: GroupLinkKind,
  change: {
    members?: ReadonlyArray<GroupMemberV4>;
    settings?: GroupSettings;
    rooms?: ReadonlyArray<GroupRoom>;
    certs?: string[];
  },
  tx: Tx,
): Promise<void> {
  const p = head.link;
  const banned = await bannedUsersOf(tx, p.conversationId);
  assertLinkAllowed(
    head,
    {
      suite: CURRENT_SUITE.id,
      conversationId: p.conversationId,
      seq: p.seq + 1,
      prevStateHash: head.hash,
      kind,
      members: change.members ?? p.members,
      settings: change.settings ?? p.settings,
      rooms: change.rooms ?? p.rooms,
      tierCerts: (change.certs ?? []).map(c => decodeTierCert(fromBase64(c))),
      proof: null,
      authorUserId: rt.selfUserId,
      createdAt: new Date(rt.now?.() ?? Date.now()).toISOString(),
    },
    { ...rt.ruleContext(), isBanned: u => banned.has(u), groupLog: true },
  );
}
