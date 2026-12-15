/**
 * Whether a member of a group may be made an admin, as the group's own rule decides it.
 *
 * A PUBLIC group keeps main's rule: the server refuses a Free admin, and the modal reads the
 * member's tier from the subscription cache. A PRIVATE group has no server row, so the rule is
 * the chain's T-ADMIN (`groupRules.ts`): a promotion needs the TARGET's paid tier certificate,
 * and none held is refused like a Free one. The author of the promotion reads the certificate
 * from the `tier_certs` cache, else the one the log's head link carries, valid now
 * (`certsForLink` in `authorLink.ts`). This is that same read, so the button the modal draws and the refusal the
 * author would make are one fact (a Free member's button was enabled
 * because the modal read the subscription cache while the rule read the certificate).
 *
 * UNPROVEN IS NOT FREE (architecture: two facts never share one representation). No valid
 * certificate is its own answer, with its own words; the rule refuses it, so the button is
 * disabled, but the hint never says the member is on the Free plan.
 */
import type { GroupFlowsRuntime } from "@/core/use-cases/groups/groupFlowsRuntime";
import type { Tier } from "@/features/subscription/types";
import { logHead } from "@/infrastructure/grouplog/head";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import {
  privateGroupRoleGate,
  type CertGate,
  type ProvenTier,
} from "@/features/subscription/gates";

export const ADMIN_NEEDS_PAID_HINT = "Only Premium or VIP members can be made an admin";
export const ADMIN_UNPROVEN_HINT =
  "This device holds no proof of their plan yet, so they can't be made an admin for now";

/** The tier the group's rule can prove for `userId` right now, or null: no valid certificate held. */
export async function provenTierOfMember(
  rt: Pick<GroupFlowsRuntime, "certOf" | "store" | "db">,
  conversationId: string,
  userId: string,
  nowMs: number,
): Promise<ProvenTier> {
  const cached = await rt.certOf(userId);
  if (cached) return cached.tier;
  const head = await rt.db.runInTransaction(tx => logHead(rt.store, conversationId, tx));
  const carried = head?.link.tierCerts.find(c => c.userId === userId);
  if (!carried) return null;
  const from = parseStrictTime(carried.validFrom, "valid_from");
  const until = parseStrictTime(carried.validUntil, "valid_until");
  return nowMs >= from && nowMs < until ? carried.tier : null;
}

/** What the modal draws for "Make Admin": the gate, and the words when it refuses. */
export interface AdminButtonState {
  blocked: boolean;
  hint: string | null;
}

export const ADMIN_OPEN: AdminButtonState = { blocked: false, hint: null };

export function adminButtonStateOf(gate: CertGate): AdminButtonState {
  if (gate.ok) return ADMIN_OPEN;
  return {
    blocked: true,
    hint: gate.reason === "free" ? ADMIN_NEEDS_PAID_HINT : ADMIN_UNPROVEN_HINT,
  };
}

/** A private group's button, from the proven tier. */
export const privateAdminButtonState = (proven: ProvenTier): AdminButtonState =>
  adminButtonStateOf(privateGroupRoleGate(proven));

/**
 * A public group's button, from the tier the server vouches for. Decided on a STATED tier only:
 * an unknown one (no answer yet, the device not acting yet) is the FREE placeholder, and drawing
 * it as "needs a paid plan" would refuse a paying member for a read that has not been made. Open
 * until then, as while it loads: the use case and the server still refuse a wrong promotion.
 */
export function publicAdminButtonState(
  tier: Tier,
  tierKnown: boolean,
  canBeAdmin: (tier: Tier) => boolean,
): AdminButtonState {
  // MUTATION: decided once loading ends — a paid member shown as needing a plan.
  if (!tierKnown || canBeAdmin(tier)) return ADMIN_OPEN;
  return { blocked: true, hint: ADMIN_NEEDS_PAID_HINT };
}
