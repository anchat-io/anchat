/**
 * Another account's KEYS, read on the road its relation names.
 *
 * A roster, a prekey bundle and a served signed prekey were read with
 * `roster.chain` and `prekeys.fetch` for whoever the caller named: a trust
 * badge on a contact's chat, a call's control frame, a hand-over. Each of
 * those calls told the server which account this one was looking at — a
 * contact, or a stranger a lookup had just found.
 *
 * ONE RULE, here, for every such read (`readRelationOf` is the decider: a contact we
 * asked who has not answered holds no door to read through, so it is read as the
 * public group we share with it would be, `planeOf.ts`):
 *
 * - this account itself, and `account` (a member of a PUBLIC group who is not a
 *   contact): the account plane. The server holds that pair already.
 * - `delivery` (a contact, or a private group's co-member): its door
 *   (`door.keys`), and only its door. A co-member's door asks no intro token: it
 *   is a pair door its owner minted for this account, so the read is a contact's.
 * - `none`: nothing is asked, anywhere. The caller is told so by the name the
 *   server's own refusal has (`NoSharedConversationError`, reason
 *   `no-relation`): no keys, until a relation appears — and every caller
 *   already treats that as what it is, not as a failure to retry.
 *
 * The roads are handed in, never chosen from inside one another: a read that
 * found no door does not fall to the account plane.
 */
import type {
  PrekeyBundleSource,
  ServedSignedPrekey,
} from "@/core/use-cases/session/establishSession";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import type { Relation } from "./planeOf";

type Road = "account" | "door";

interface Decider {
  /** This account, or null in a build with none (it is then nobody's own). */
  selfUserId: string | null;
  /**
   * Where this account's keys are read, not where traffic to it goes — and from what this
   * device has COMMITTED (`committedReadRelationOf`), because `none` is final here: the caller
   * is told "no relation" and does not ask again. A read that lags the commit which made the
   * relation would say that of a related account.
   */
  readRelationOf: (userId: string) => Promise<Relation>;
}

/** The road `userId`'s keys are read on; throws when this device holds no relation with it. */
async function roadOf(deps: Decider, userId: string): Promise<Road> {
  // This account's own keys name no other account: its own plane.
  if (userId === deps.selfUserId) return "account";
  // MUTATION: `relationOf` asked — a requested co-member's roster is read through a door it
  //   never handed us, and fails "no open door" until it answers.
  const relation = await deps.readRelationOf(userId);
  // MUTATION: `none` read as `account` — a stranger's roster or bundle is asked
  // of the server, which learns whom this account looked up.
  if (relation === "none") throw new NoSharedConversationError(userId, "no-relation");
  // MUTATION: `delivery` read as `account` — a contact is named in
  // `roster.chain` / `prekeys.fetch`, which is the pair the sealed delivery design hides.
  return relation === "delivery" ? "door" : "account";
}

/** A peer's roster refresh, by its relation. */
export function rosterRefreshByRelation(
  deps: Decider & {
    account: (userId: string) => Promise<RefreshPeerTrustResult>;
    door: (userId: string) => Promise<RefreshPeerTrustResult>;
  },
): (userId: string) => Promise<RefreshPeerTrustResult> {
  return async userId => deps[await roadOf(deps, userId)](userId);
}

/** A device's prekey bundle for a seal that is not a deposit, by its account's relation. */
export function prekeyBundleByRelation(
  deps: Decider & { account: PrekeyBundleSource; door: PrekeyBundleSource },
): PrekeyBundleSource {
  return async (peerUserId, peerDeviceId, domain) =>
    deps[await roadOf(deps, peerUserId)](peerUserId, peerDeviceId, domain);
}

/** The signed prekey a device serves now, by its account's relation. */
export function servedSignedPrekeyByRelation(
  deps: Decider & {
    account: (userId: string, deviceId: string) => Promise<ServedSignedPrekey>;
    door: (userId: string, deviceId: string) => Promise<ServedSignedPrekey>;
  },
): (userId: string, deviceId: string) => Promise<ServedSignedPrekey> {
  return async (userId, deviceId) => deps[await roadOf(deps, userId)](userId, deviceId);
}
