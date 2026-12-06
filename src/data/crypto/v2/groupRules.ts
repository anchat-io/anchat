/**
 * Who may change what in a group: `judgeLink`, the one rules function.
 *
 * WHY ONE FUNCTION. On main the server decided these things in a dozen places
 * (`adminguard.go`, `participant-add`, `conversation-update`, ...), each with its
 * own copy of the question. There is no server for a private group, so
 * the rules move to the members, and they must be ONE answer: the author's UI
 * asks `judgeLink` before it signs, and every reader asks the same function
 * about the same bytes. Two functions would be two groups.
 *
 * THE LINK IS A SNAPSHOT, SO THE RULES ARE ABOUT A DIFFERENCE. A link records
 * the whole membership, settings and rooms after the change. For each kind the
 * rules compute what changed between the previous state and the link and demand
 * it is exactly what that kind allows, with everything else untouched: a
 * `settings` link that also promotes someone, or an `accept` that also renames
 * the group, is refused as a mismatch of kind and difference. That is what keeps
 * "kind" a statement the readers can trust rather than a label.
 *
 * PURE. No clock (a tier certificate is judged at the link's own `createdAt`),
 * no storage, no network. What a rule needs from outside arrives in `ctx`.
 *
 * SIGNATURES ARE NOT HERE. `judgeLink` answers whether the content may be
 * authored by that member; `verifyGroupLinkExtension` / `verifyGroupChainV4` below
 * also check the signature and the linkage.
 *
 * WHAT IS DELIBERATELY NOT A CHAIN RULE
 *  - Bans. A ban list is admins-only data (the log's admin layer); a plain member
 *    cannot judge it. `ctx.isBanned` is the AUTHOR'S check on its own device, so
 *    an admin never signs an invitation for someone banned; a reader without the
 *    list simply does not pass it.
 *  - "A Free account owns at most one private group": creating a group is local
 *    and nothing here can see another group.
 *  - A device revocation behind a `rekey`: that fact lives in the roster, the
 *    caller's.
 */

import {
  GROUP_GENESIS_PREV_HASH,
  canonicalGroupStateLinkV4,
  groupLinkV4Shape,
  groupStateHashV4,
  verifyGroupStateLinkV4Signature,
  type GroupLinkKind,
  type GroupMemberV4,
  type GroupRoom,
  type GroupSettings,
  type GroupStateLinkV4Fields,
  type SignedGroupStateLinkV4,
} from "./groupStateV4";
import { requireKnownSuite } from "./cipherSuite";
import { parseStrictTime } from "./strictTime";
import { isPaidTier, verifyTierCert, type TierCert } from "./tierCert";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";

/**
 * The largest PRIVATE group, its members and invitees together:
 * `PRIVATE_GROUP_MAX_MEMBERS`, the server's
 * `oh.PrivateGroupMaxMembers` / `GlogMaxSetTokens` (`oramahost/grouplimits.go`).
 * A public group (the server's) holds more: `PUBLIC_GROUP_MAX_MEMBERS`.
 */
export const GROUP_MAX_MEMBERS = 256;
/** A Free-plan group's size, creator included (`FREE_GROUP_MEMBER_LIMIT`). */
export const FREE_GROUP_MAX_MEMBERS = 5;

// Field bounds, the server's own (`oramahost/grouplimits.go`), moved with the
// rule: a group the server would have refused for a field too long is a group
// no member accepts.
const NAME_MAX_RUNES = 100;
const DESCRIPTION_MAX_RUNES = 500;
const AVATAR_REF_MAX_BYTES = 256;
const BACKGROUND_MAX_BYTES = 64;
const SETTINGS_JSON_MAX_BYTES = 4096;
const ROOM_EMOJI_MAX_BYTES = 64;
const ROOM_SORT_ORDER_MAX = 100_000;

/** Every refusal, by name. */
export type GroupRuleReason =
  | "GROUP_LINK_MALFORMED"
  | "GROUP_SUITE_UNSUPPORTED"
  | "GROUP_NOT_AN_EXTENSION"
  | "GROUP_DELETED"
  | "GROUP_KEY_MISMATCH"
  | "GROUP_OWNERSHIP_BROKEN"
  | "GROUP_FULL"
  | "GROUP_AUTHOR_NOT_MEMBER"
  | "GROUP_AUTHOR_NOT_ALLOWED"
  | "GROUP_KIND_DIFF"
  | "GROUP_INVITEE_BANNED"
  | "GROUP_TARGET_NOT_ACCEPTED"
  | "GROUP_CANNOT_REMOVE_OWNER"
  | "GROUP_ADMIN_REMOVAL_BY_NON_OWNER"
  | "GROUP_OWNER_CANNOT_LEAVE"
  | "GROUP_SETTINGS_INVALID"
  | "GROUP_ROOMS_INVALID"
  | "GROUP_PROOF_NOT_ALLOWED"
  | "GROUP_SUCCESSION_PROOF"
  | "GROUP_SUCCESSION_UNPROVEN"
  | "GROUP_SUCCESSION_NO_SUCCESSOR"
  | "GROUP_SUCCESSOR_EXISTS"
  | "GROUP_SUCCESSION_WRONG_SUCCESSOR"
  | "GROUP_TIER_CERT_INVALID"
  | "GROUP_TIER_CAP"
  | "GROUP_TIER_ADMIN"
  | "GROUP_TIER_OWNER"
  | "GROUP_TIER_FEATURE";

export type RuleVerdict = { ok: true } | { ok: false; reason: GroupRuleReason; detail?: string };

export class GroupRuleError extends Error {
  constructor(
    readonly reason: GroupRuleReason,
    readonly detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "GroupRuleError";
  }
}

/** For the author's UI: sign nothing the readers would refuse. */
export function assertLinkAllowed(
  prev: GroupState | null,
  link: GroupStateLinkV4Fields,
  ctx: RuleContext,
): void {
  const v = judgeLink(prev, link, ctx);
  if (!v.ok) throw new GroupRuleError(v.reason, v.detail);
}

export interface RuleContext {
  /**
   * The namespace's tier key, pinned by the caller (the config overlay's `keys/tierKeys.json`).
   * `null` when the build has none: a rule that needs a certificate then
   * refuses, never assumes.
   */
  tierKey: Uint8Array | null;
  /** The author's own admin-state: an invitee on it is refused. Absent on a device that is no admin. */
  isBanned?: (userId: string) => boolean;
  /**
   * Whether `proof` shows that `userId`'s account vanished. The proof's format
   * is the vanish flow's, not the chain's: the chain only requires
   * that the caller's check holds. Absent: no proof ever holds.
   */
  vanishProofHolds?: (proof: Uint8Array, userId: string) => boolean;
  /**
   * The rules of a private group's LOG: set only by the log's reader and writer.
   * It admits what only the log allows: the kinds `keys`, `rejoin` and `owner-offer`. A state chain is
   * judged without it, so none of these is ever valid there. A delete is the owner's on both
   * (as on main).
   */
  groupLog?: true;
}

/** A link as the state it leaves: the fields and the hash its successor must name. */
export interface GroupState {
  link: GroupStateLinkV4Fields;
  hash: Uint8Array;
}

export function groupStateOf(link: GroupStateLinkV4Fields): GroupState {
  return { link, hash: groupStateHashV4(link) };
}

const OK: RuleVerdict = { ok: true };
const refuse = (reason: GroupRuleReason, detail?: string): RuleVerdict => ({
  ok: false,
  reason,
  detail,
});

const utf8Len = (s: string): number => new TextEncoder().encode(s).length;
const runes = (s: string): number => Array.from(s).length;

/** The bare minimum of what the three T-* rules and the succession read. */
interface Certs {
  byUser: Map<string, TierCert>;
}

function paidCertOf(certs: Certs, userId: string): boolean {
  const c = certs.byUser.get(userId);
  return !!c && isPaidTier(c.tier);
}

function sameMember(a: GroupMemberV4, b: GroupMemberV4): boolean {
  return (
    a.role === b.role &&
    a.status === b.status &&
    a.joinedAtSeq === b.joinedAtSeq &&
    constantTimeEqual(a.accountPublicKey, b.accountPublicKey)
  );
}

interface MemberDiff {
  added: GroupMemberV4[];
  removed: GroupMemberV4[];
  changed: Array<{ before: GroupMemberV4; after: GroupMemberV4 }>;
}

function diffMembers(
  prev: ReadonlyArray<GroupMemberV4>,
  next: ReadonlyArray<GroupMemberV4>,
): MemberDiff {
  const before = new Map(prev.map(m => [m.userId, m]));
  const after = new Map(next.map(m => [m.userId, m]));
  const d: MemberDiff = { added: [], removed: [], changed: [] };
  for (const m of next) {
    const b = before.get(m.userId);
    if (!b) d.added.push(m);
    else if (!sameMember(b, m)) d.changed.push({ before: b, after: m });
  }
  for (const m of prev) if (!after.has(m.userId)) d.removed.push(m);
  return d;
}

const noMemberChange = (d: MemberDiff): boolean =>
  d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0;

/** Whether two settings are the same in every field the rules compare. */
export function settingsEqual(a: GroupSettings, b: GroupSettings): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    (a.avatar === null
      ? b.avatar === null
      : b.avatar !== null && a.avatar.cid === b.avatar.cid && a.avatar.key === b.avatar.key) &&
    a.screenshotBlock === b.screenshotBlock &&
    a.memberListHidden === b.memberListHidden &&
    a.backgroundId === b.backgroundId &&
    a.settingsJson === b.settingsJson
  );
}

/** Whether two room lists hold the same rooms, field for field (order of the list aside). */
export function roomsEqual(a: ReadonlyArray<GroupRoom>, b: ReadonlyArray<GroupRoom>): boolean {
  if (a.length !== b.length) return false;
  const rb = new Map(b.map(r => [r.roomId, r]));
  return a.every(x => {
    const y = rb.get(x.roomId);
    return (
      !!y &&
      x.conversationId === y.conversationId &&
      x.name === y.name &&
      x.emoji === y.emoji &&
      x.description === y.description &&
      x.isDefault === y.isDefault &&
      x.sortOrder === y.sortOrder
    );
  });
}

/** The default look of a group: what "setting" a gated feature means is a change from it. */
const isDefaultBackground = (id: string): boolean => id === "" || id === "default";

function validateSettings(s: GroupSettings): string | null {
  if (runes(s.name) > NAME_MAX_RUNES) return "name too long";
  if (runes(s.description) > DESCRIPTION_MAX_RUNES) return "description too long";
  if (s.avatar) {
    if (utf8Len(s.avatar.cid) > AVATAR_REF_MAX_BYTES) return "avatar reference too long";
    if (utf8Len(s.avatar.key) > AVATAR_REF_MAX_BYTES) return "avatar key too long";
    if (s.avatar.cid === "") return "avatar without a reference";
  }
  if (utf8Len(s.backgroundId) > BACKGROUND_MAX_BYTES) return "background too long";
  if (utf8Len(s.settingsJson) > SETTINGS_JSON_MAX_BYTES) return "settings too long";
  return null;
}

function validateRooms(
  rooms: ReadonlyArray<GroupRoom>,
  groupConversationId: string,
): string | null {
  const conv = new Set<string>();
  for (const r of rooms) {
    if (r.conversationId === "" || r.conversationId === groupConversationId) {
      return "room conversation";
    }
    if (conv.has(r.conversationId)) return "two rooms share a conversation";
    conv.add(r.conversationId);
    if (runes(r.name) > NAME_MAX_RUNES || r.name === "") return "room name";
    if (runes(r.description) > DESCRIPTION_MAX_RUNES) return "room description";
    if (utf8Len(r.emoji) > ROOM_EMOJI_MAX_BYTES) return "room emoji";
    if (r.sortOrder < 0 || r.sortOrder > ROOM_SORT_ORDER_MAX) return "room sort order";
  }
  return null;
}

/**
 * Check every certificate the link carries, against the namespace key and the
 * link's own time. One bad certificate refuses the link: an honest author
 * carries only what it holds valid, and a link that carries a lapsed one is the
 * stale cache of a device that should have renewed before signing.
 */
function readCerts(link: GroupStateLinkV4Fields, tierKey: Uint8Array | null): Certs | RuleVerdict {
  const byUser = new Map<string, TierCert>();
  if (link.tierCerts.length > GROUP_MAX_MEMBERS + 2) {
    return refuse("GROUP_LINK_MALFORMED", "too many certificates");
  }
  const atMs = parseStrictTime(link.createdAt, "createdAt");
  for (const c of link.tierCerts) {
    if (byUser.has(c.userId))
      return refuse("GROUP_LINK_MALFORMED", "two certificates for one user");
    const v = verifyTierCert(c, tierKey, atMs);
    if (!v.ok) return refuse("GROUP_TIER_CERT_INVALID", `${c.userId}: ${v.reason}`);
    byUser.set(c.userId, c);
  }
  return { byUser };
}

function isCerts(x: Certs | RuleVerdict): x is Certs {
  return "byUser" in x;
}

/**
 * Walk the ACCEPTED admins in the one order every device uses: the longest
 * standing first (`joinedAtSeq`, then user id), as `GroupSuccessor` did with the
 * server's `join_seq`. An admin whose plan the link does not PROVE stops the
 * walk: "the first paid admin" cannot be shown by leaving out the certificate
 * of an earlier one, so every admin ahead of the chosen one must be proven Free
 * by a certificate in the link.
 */
type Succession =
  { kind: "successor"; userId: string } | { kind: "none" } | { kind: "unproven"; userId: string };

function successionOutcome(members: ReadonlyArray<GroupMemberV4>, certs: Certs): Succession {
  const admins = members
    .filter(m => m.role === "ADMIN" && m.status === "ACCEPTED")
    .sort((a, b) =>
      a.joinedAtSeq !== b.joinedAtSeq
        ? a.joinedAtSeq - b.joinedAtSeq
        : a.userId < b.userId
          ? -1
          : a.userId > b.userId
            ? 1
            : 0,
    );
  for (const a of admins) {
    const c = certs.byUser.get(a.userId);
    if (!c) return { kind: "unproven", userId: a.userId };
    if (isPaidTier(c.tier)) return { kind: "successor", userId: a.userId };
  }
  return { kind: "none" };
}

const ownerOf = (members: ReadonlyArray<GroupMemberV4>): GroupMemberV4 | undefined =>
  members.find(m => m.role === "OWNER");

const isManager = (m: GroupMemberV4 | undefined): boolean =>
  !!m && m.status === "ACCEPTED" && (m.role === "OWNER" || m.role === "ADMIN");

/** The gates a `settings` change (and a genesis) must pass: paid features need the AUTHOR's certificate. */
function featureGate(
  before: GroupSettings,
  after: GroupSettings,
  author: string,
  certs: Certs,
): RuleVerdict {
  const screenshotTurnedOn = after.screenshotBlock && !before.screenshotBlock;
  const backgroundSet =
    after.backgroundId !== before.backgroundId && !isDefaultBackground(after.backgroundId);
  if ((screenshotTurnedOn || backgroundSet) && !paidCertOf(certs, author)) {
    return refuse("GROUP_TIER_FEATURE", screenshotTurnedOn ? "screenshot block" : "background");
  }
  return OK;
}

const DEFAULT_SETTINGS: GroupSettings = {
  name: "",
  description: "",
  avatar: null,
  screenshotBlock: false,
  memberListHidden: false,
  backgroundId: "",
  settingsJson: "",
};

/**
 * The rules. `prev` is the state this link extends, `null` for a genesis.
 *
 * Returns a verdict, never throws on a bad link: the reader needs the name, and
 * a throw would make every caller a try/catch.
 */
export function judgeLink(
  prev: GroupState | null,
  link: GroupStateLinkV4Fields,
  ctx: RuleContext,
): RuleVerdict {
  const shape = groupLinkV4Shape(link);
  if (!shape.ok) return refuse("GROUP_LINK_MALFORMED", shape.detail);
  try {
    requireKnownSuite(link.suite, "group-state link");
  } catch (e) {
    return refuse("GROUP_SUITE_UNSUPPORTED", (e as Error).message);
  }
  if (link.members.length > GROUP_MAX_MEMBERS) return refuse("GROUP_FULL", "256 members");
  const settingsBad = validateSettings(link.settings);
  if (settingsBad) return refuse("GROUP_SETTINGS_INVALID", settingsBad);
  const roomsBad = validateRooms(link.rooms, link.conversationId);
  if (roomsBad) return refuse("GROUP_ROOMS_INVALID", roomsBad);

  const certs = readCerts(link, ctx.tierKey);
  if (!isCerts(certs)) return certs;

  const proofAllowed = link.kind === "succession" || link.kind === "delete";
  if (link.proof !== null && !proofAllowed) {
    return refuse("GROUP_PROOF_NOT_ALLOWED", link.kind);
  }

  const verdict =
    link.kind === "genesis"
      ? judgeGenesis(prev, link, certs)
      : prev === null
        ? refuse("GROUP_NOT_AN_EXTENSION", "no state before a non-genesis link")
        : judgeExtension(prev, link, ctx, certs);
  if (!verdict.ok) return verdict;
  // WHAT EVERY STATE A LINK LEAVES MUST BE, asked after the kind's own rules so
  // that a refusal names the rule that was broken ("the owner cannot be
  // removed") rather than its consequence ("there is no owner").
  const owners = link.members.filter(m => m.role === "OWNER");
  if (owners.length !== 1 || owners[0].status !== "ACCEPTED") {
    return refuse("GROUP_OWNERSHIP_BROKEN", "a state has exactly one accepted owner");
  }
  for (const m of link.members) {
    if (m.status === "INVITED" && (m.role !== "MEMBER" || m.joinedAtSeq !== 0)) {
      return refuse("GROUP_KIND_DIFF", "an invitee is a member who has not joined");
    }
    if (m.status === "ACCEPTED" && m.joinedAtSeq > link.seq) {
      return refuse("GROUP_KIND_DIFF", "joined after this link");
    }
  }

  return OK;
}

function judgeGenesis(
  prev: GroupState | null,
  link: GroupStateLinkV4Fields,
  certs: Certs,
): RuleVerdict {
  if (prev !== null) return refuse("GROUP_NOT_AN_EXTENSION", "genesis extends nothing");
  if (link.seq !== 0 || !constantTimeEqual(link.prevStateHash, GROUP_GENESIS_PREV_HASH)) {
    return refuse("GROUP_NOT_AN_EXTENSION", "genesis is seq 0 over the zero hash");
  }
  if (link.members.length !== 1) return refuse("GROUP_KIND_DIFF", "genesis has one member");
  const m = link.members[0];
  if (m.userId !== link.authorUserId || m.role !== "OWNER" || m.joinedAtSeq !== 0) {
    return refuse("GROUP_AUTHOR_NOT_ALLOWED", "the creator is the owner and the author");
  }
  if (link.proof !== null) return refuse("GROUP_PROOF_NOT_ALLOWED", "genesis");
  return featureGate(DEFAULT_SETTINGS, link.settings, link.authorUserId, certs);
}

function judgeExtension(
  prev: GroupState,
  link: GroupStateLinkV4Fields,
  ctx: RuleContext,
  certs: Certs,
): RuleVerdict {
  const p = prev.link;
  if (p.kind === "delete") return refuse("GROUP_DELETED");
  if (
    link.conversationId !== p.conversationId ||
    link.seq !== p.seq + 1 ||
    !constantTimeEqual(link.prevStateHash, prev.hash)
  ) {
    return refuse("GROUP_NOT_AN_EXTENSION");
  }

  const d = diffMembers(p.members, link.members);

  // ONE KEY PER USER ID, FOR THE LIFE OF THE CHAIN (v3's rule): a member listed
  // under another key would let its author sign in that member's name.
  const everKnown = new Map(p.members.map(m => [m.userId, m.accountPublicKey]));
  for (const m of link.members) {
    const k = everKnown.get(m.userId);
    if (k && !constantTimeEqual(k, m.accountPublicKey)) {
      return refuse("GROUP_KEY_MISMATCH", m.userId);
    }
  }

  const author = p.members.find(m => m.userId === link.authorUserId);
  if (!author) return refuse("GROUP_AUTHOR_NOT_MEMBER", link.authorUserId);

  // Everything a kind does not own stays as it was.
  const settingsSame = settingsEqual(p.settings, link.settings);
  const roomsSame = roomsEqual(p.rooms, link.rooms);
  const onlyMembers = (): RuleVerdict =>
    settingsSame && roomsSame
      ? OK
      : refuse("GROUP_KIND_DIFF", `${link.kind} changes only the membership`);

  const accepted = (m: GroupMemberV4): boolean => m.status === "ACCEPTED";
  const need = (ok: boolean, detail: string): RuleVerdict =>
    ok ? OK : refuse("GROUP_AUTHOR_NOT_ALLOWED", detail);

  switch (link.kind as GroupLinkKind) {
    case "invite": {
      const a = need(isManager(author), "only the owner or an admin invites");
      if (!a.ok) return a;
      const o = onlyMembers();
      if (!o.ok) return o;
      if (d.added.length < 1 || d.removed.length > 0 || d.changed.length > 0) {
        return refuse("GROUP_KIND_DIFF", "an invitation only adds invitees");
      }
      for (const m of d.added) {
        if (m.status !== "INVITED" || m.role !== "MEMBER" || m.joinedAtSeq !== 0) {
          return refuse("GROUP_KIND_DIFF", "an invitee arrives as an invited member");
        }
        if (ctx.isBanned?.(m.userId)) return refuse("GROUP_INVITEE_BANNED", m.userId);
      }
      // The cap follows the OWNER's plan: the seats after, invitees included.
      if (
        link.members.length > FREE_GROUP_MAX_MEMBERS &&
        !paidCertOf(certs, ownerOf(link.members)?.userId ?? "")
      ) {
        return refuse("GROUP_TIER_CAP", `${link.members.length} seats`);
      }
      return OK;
    }
    case "accept": {
      if (author.status !== "INVITED") return refuse("GROUP_AUTHOR_NOT_ALLOWED", "not invited");
      const o = onlyMembers();
      if (!o.ok) return o;
      const c = d.changed[0];
      if (
        d.added.length ||
        d.removed.length ||
        d.changed.length !== 1 ||
        c.after.userId !== author.userId ||
        c.after.status !== "ACCEPTED" ||
        c.after.role !== "MEMBER" ||
        c.after.joinedAtSeq !== link.seq
      ) {
        return refuse("GROUP_KIND_DIFF", "an acceptance only joins the author at this seq");
      }
      const accepted = link.members.filter(m => m.status === "ACCEPTED").length;
      if (
        accepted > FREE_GROUP_MAX_MEMBERS &&
        !paidCertOf(certs, ownerOf(link.members)?.userId ?? "")
      ) {
        return refuse("GROUP_TIER_CAP", `${accepted} members`);
      }
      return OK;
    }
    case "decline": {
      if (author.status !== "INVITED") return refuse("GROUP_AUTHOR_NOT_ALLOWED", "not invited");
      const o = onlyMembers();
      if (!o.ok) return o;
      if (
        d.added.length ||
        d.changed.length ||
        d.removed.length !== 1 ||
        d.removed[0].userId !== author.userId
      ) {
        return refuse("GROUP_KIND_DIFF", "a decline only removes the author");
      }
      return OK;
    }
    case "cancel": {
      const a = need(isManager(author), "only the owner or an admin cancels an invitation");
      if (!a.ok) return a;
      const o = onlyMembers();
      if (!o.ok) return o;
      if (d.added.length || d.changed.length || d.removed.length < 1) {
        return refuse("GROUP_KIND_DIFF", "a cancellation only removes invitees");
      }
      for (const m of d.removed) {
        if (m.status !== "INVITED") return refuse("GROUP_KIND_DIFF", "cancel names an invitee");
      }
      return OK;
    }
    case "remove": {
      const a = need(isManager(author), "only the owner or an admin removes");
      if (!a.ok) return a;
      const o = onlyMembers();
      if (!o.ok) return o;
      if (d.added.length || d.changed.length || d.removed.length < 1) {
        return refuse("GROUP_KIND_DIFF", "a removal only removes");
      }
      for (const t of d.removed) {
        if (t.userId === author.userId) return refuse("GROUP_KIND_DIFF", "leaving is its own link");
        if (t.role === "OWNER") return refuse("GROUP_CANNOT_REMOVE_OWNER");
        if (!accepted(t)) return refuse("GROUP_TARGET_NOT_ACCEPTED", t.userId);
        // The rule of `AdminRemovalAuthority` and `canBanMember`: an admin only by the owner.
        if (t.role === "ADMIN" && author.role !== "OWNER") {
          return refuse("GROUP_ADMIN_REMOVAL_BY_NON_OWNER", t.userId);
        }
      }
      return OK;
    }
    case "leave": {
      if (!accepted(author)) return refuse("GROUP_AUTHOR_NOT_ALLOWED", "not a member");
      if (author.role === "OWNER") return refuse("GROUP_OWNER_CANNOT_LEAVE");
      const o = onlyMembers();
      if (!o.ok) return o;
      if (
        d.added.length ||
        d.changed.length ||
        d.removed.length !== 1 ||
        d.removed[0].userId !== author.userId
      ) {
        return refuse("GROUP_KIND_DIFF", "a leave only removes the author");
      }
      return OK;
    }
    case "role": {
      const a = need(author.role === "OWNER" && accepted(author), "only the owner changes roles");
      if (!a.ok) return a;
      const o = onlyMembers();
      if (!o.ok) return o;
      if (d.added.length || d.removed.length || d.changed.length < 1) {
        return refuse("GROUP_KIND_DIFF", "a role change only changes roles");
      }
      for (const { before, after } of d.changed) {
        const roleMove =
          before.role !== after.role &&
          before.role !== "OWNER" &&
          after.role !== "OWNER" &&
          before.status === "ACCEPTED" &&
          after.status === "ACCEPTED" &&
          before.joinedAtSeq === after.joinedAtSeq;
        if (!roleMove) return refuse("GROUP_KIND_DIFF", "only an accepted member's role moves");
        // T-ADMIN: an admin is a paid capability; a Free admin could do nothing.
        if (after.role === "ADMIN" && !paidCertOf(certs, after.userId)) {
          return refuse("GROUP_TIER_ADMIN", after.userId);
        }
      }
      return OK;
    }
    case "owner": {
      const a = need(author.role === "OWNER" && accepted(author), "only the owner hands it over");
      if (!a.ok) return a;
      const o = onlyMembers();
      if (!o.ok) return o;
      if (d.added.length || d.removed.length || d.changed.length !== 2) {
        return refuse("GROUP_KIND_DIFF", "a hand-over changes the owner and the successor");
      }
      const oldOwner = d.changed.find(c => c.before.userId === author.userId);
      const heir = d.changed.find(c => c.before.userId !== author.userId);
      if (
        !oldOwner ||
        !heir ||
        oldOwner.after.role !== "ADMIN" ||
        oldOwner.after.status !== "ACCEPTED" ||
        oldOwner.after.joinedAtSeq !== oldOwner.before.joinedAtSeq ||
        heir.before.role !== "ADMIN" ||
        heir.before.status !== "ACCEPTED" ||
        heir.after.role !== "OWNER" ||
        heir.after.status !== "ACCEPTED" ||
        heir.after.joinedAtSeq !== heir.before.joinedAtSeq
      ) {
        return refuse(
          "GROUP_KIND_DIFF",
          "the old owner becomes an admin, an accepted admin becomes owner",
        );
      }
      if (!paidCertOf(certs, heir.after.userId))
        return refuse("GROUP_TIER_OWNER", heir.after.userId);
      return OK;
    }
    case "settings": {
      const a = need(isManager(author), "only the owner or an admin changes settings");
      if (!a.ok) return a;
      if (!roomsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "settings change only the settings");
      }
      if (settingsSame) return refuse("GROUP_KIND_DIFF", "settings change nothing");
      return featureGate(p.settings, link.settings, author.userId, certs);
    }
    case "room": {
      const a = need(isManager(author), "only the owner or an admin changes rooms");
      if (!a.ok) return a;
      if (!settingsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "rooms change only the rooms");
      }
      if (roomsSame) return refuse("GROUP_KIND_DIFF", "rooms change nothing");
      return OK;
    }
    case "rekey": {
      if (!accepted(author)) return refuse("GROUP_AUTHOR_NOT_ALLOWED", "not a member");
      if (!settingsSame || !roomsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "a rekey changes nothing in the state");
      }
      return OK;
    }
    case "succession": {
      const owner = ownerOf(p.members)!;
      const a = need(accepted(author) && author.userId !== owner.userId, "a member, not the owner");
      if (!a.ok) return a;
      const proofVerdict = vanishProof(link, owner.userId, ctx);
      if (!proofVerdict.ok) return proofVerdict;
      if (!settingsSame || !roomsSame)
        return refuse("GROUP_KIND_DIFF", "succession changes only the owner");
      const outcome = successionOutcome(p.members, certs);
      if (outcome.kind === "unproven") return refuse("GROUP_SUCCESSION_UNPROVEN", outcome.userId);
      if (outcome.kind === "none")
        return refuse("GROUP_SUCCESSION_NO_SUCCESSOR", "close it with a delete");
      const expected = p.members
        .filter(m => m.userId !== owner.userId)
        .map(m => (m.userId === outcome.userId ? { ...m, role: "OWNER" as const } : m));
      const dd = diffMembers(expected, link.members);
      if (!noMemberChange(dd)) {
        return refuse("GROUP_SUCCESSION_WRONG_SUCCESSOR", `the successor is ${outcome.userId}`);
      }
      return OK;
    }
    case "keys": {
      if (!ctx.groupLog) return refuse("GROUP_KIND_DIFF", "a key rotation is a group log's");
      // Any accepted member rotates its own keys; the claim beside the link is
      // judged by the log's reader (device signature, roster, 7-day bound).
      if (!accepted(author)) return refuse("GROUP_AUTHOR_NOT_ALLOWED", "not a member");
      if (!settingsSame || !roomsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "a key rotation changes nothing in the state");
      }
      return OK;
    }
    case "rejoin": {
      if (!ctx.groupLog) return refuse("GROUP_KIND_DIFF", "a rejoin is a group log's");
      // Managerial (the log's reader also asks the admin key); the member it
      // re-records is named by the embedded request, judged by the reader.
      const a = need(isManager(author), "only the owner or an admin writes a rejoin");
      if (!a.ok) return a;
      if (!settingsSame || !roomsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "a rejoin changes nothing in the state");
      }
      return OK;
    }
    case "owner-offer": {
      if (!ctx.groupLog) return refuse("GROUP_KIND_DIFF", "an offer is a group log's");
      // The offer of an accepted admin; the `owner` link that takes it is the owner's.
      const a = need(author.role === "ADMIN" && accepted(author), "only an admin offers");
      if (!a.ok) return a;
      if (!settingsSame || !roomsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "an offer changes nothing in the state");
      }
      return OK;
    }
    case "delete": {
      if (!settingsSame || !roomsSame || !noMemberChange(d)) {
        return refuse("GROUP_KIND_DIFF", "a delete changes nothing in the state");
      }
      if (author.role === "OWNER" && accepted(author)) {
        return link.proof === null ? OK : refuse("GROUP_PROOF_NOT_ALLOWED", "the owner's delete");
      }
      // Only the owner deletes a group, a private one included (as on main): an
      // admin's delete is never valid, and the log's reader asks the owner key besides
      // (`clear.final = delete`). A member closes the group of an owner who vanished and left no successor.
      if (!accepted(author)) return refuse("GROUP_AUTHOR_NOT_ALLOWED", "not a member");
      const owner = ownerOf(p.members)!;
      const proofVerdict = vanishProof(link, owner.userId, ctx);
      if (!proofVerdict.ok) return proofVerdict;
      const outcome = successionOutcome(p.members, certs);
      if (outcome.kind === "successor") return refuse("GROUP_SUCCESSOR_EXISTS", outcome.userId);
      if (outcome.kind === "unproven") return refuse("GROUP_SUCCESSION_UNPROVEN", outcome.userId);
      return OK;
    }
    case "restate":
      // Never an extension: applied only by `judgeRestate`, under the owner key.
      return refuse("GROUP_NOT_AN_EXTENSION", "a restate is judged under the owner key");
    default:
      // `genesis` reaches here only as an extension, which judgeLink already refused.
      return refuse("GROUP_NOT_AN_EXTENSION", "genesis extends nothing");
  }
}

/**
 * The owner's restate: a link of kind `restate` is the state the owner
 * asserts, applied as the new head WHATEVER links came before it, so it is exempt from
 * both halves of the extension rule (`seq = prev.seq + 1`, `prevStateHash = prev.hash`).
 * Valid only when the entry carrying it is signed by the owner key (`ownerSigned`: the
 * caller verified `sig_owner` under the log's owner key chain); then judged as a state on
 * its own: its shape, its fields, its certificates, exactly one accepted owner who is
 * its author. `judgeExtension` never accepts the kind, so no other path applies it.
 */
export function judgeRestate(
  link: GroupStateLinkV4Fields,
  ctx: RuleContext,
  ownerSigned: boolean,
): RuleVerdict {
  if (link.kind !== "restate") return refuse("GROUP_KIND_DIFF", "not a restate");
  if (!ownerSigned) return refuse("GROUP_AUTHOR_NOT_ALLOWED", "a restate needs the owner key");
  const shape = groupLinkV4Shape(link);
  if (!shape.ok) return refuse("GROUP_LINK_MALFORMED", shape.detail);
  try {
    requireKnownSuite(link.suite, "group-state link");
  } catch (e) {
    return refuse("GROUP_SUITE_UNSUPPORTED", (e as Error).message);
  }
  if (link.members.length > GROUP_MAX_MEMBERS) return refuse("GROUP_FULL", "256 members");
  const settingsBad = validateSettings(link.settings);
  if (settingsBad) return refuse("GROUP_SETTINGS_INVALID", settingsBad);
  const roomsBad = validateRooms(link.rooms, link.conversationId);
  if (roomsBad) return refuse("GROUP_ROOMS_INVALID", roomsBad);
  const certs = readCerts(link, ctx.tierKey);
  if (!isCerts(certs)) return certs;
  if (link.proof !== null) return refuse("GROUP_PROOF_NOT_ALLOWED", "restate");
  const owners = link.members.filter(m => m.role === "OWNER");
  if (owners.length !== 1 || owners[0].status !== "ACCEPTED") {
    return refuse("GROUP_OWNERSHIP_BROKEN", "a state has exactly one accepted owner");
  }
  if (owners[0].userId !== link.authorUserId) {
    return refuse("GROUP_AUTHOR_NOT_ALLOWED", "the owner restates");
  }
  for (const m of link.members) {
    if (m.status === "INVITED" && (m.role !== "MEMBER" || m.joinedAtSeq !== 0)) {
      return refuse("GROUP_KIND_DIFF", "an invitee is a member who has not joined");
    }
    if (m.status === "ACCEPTED" && m.joinedAtSeq > link.seq) {
      return refuse("GROUP_KIND_DIFF", "joined after this link");
    }
  }
  if (
    link.members.filter(m => m.status === "ACCEPTED").length > FREE_GROUP_MAX_MEMBERS &&
    !paidCertOf(certs, owners[0].userId)
  ) {
    return refuse("GROUP_TIER_CAP", `${link.members.length} seats`);
  }
  return OK;
}

function vanishProof(link: GroupStateLinkV4Fields, ownerId: string, ctx: RuleContext): RuleVerdict {
  if (link.proof === null || !ctx.vanishProofHolds?.(link.proof, ownerId)) {
    return refuse("GROUP_SUCCESSION_PROOF", ownerId);
  }
  return OK;
}

export type GroupExtensionVerdict =
  | { kind: "verified"; state: GroupState }
  | { kind: "broken"; atSeq: number }
  | { kind: "rule-refused"; atSeq: number; reason: GroupRuleReason; detail?: string }
  | { kind: "key-mismatch"; atSeq: number; userId: string }
  | { kind: "bad-signature"; atSeq: number };

export interface ChainOptions {
  ctx: RuleContext;
  /** This account: listed in a link under any other key, the chain is refused. */
  self?: { userId: string; accountPublicKey: Uint8Array };
  /** The key this device has pinned for someone, or null. */
  accountKeyFor?: (userId: string) => Uint8Array | null;
}

/**
 * One link, checked as an extension of `prev`: linkage, the rules, the keys this
 * device holds, and the author's signature under the key `prev` records for it
 * (the genesis under the key it records for itself). The step the invitee takes
 * on the head link it is shown, and the step the chain below repeats.
 */
export function verifyGroupLinkExtension(
  prev: GroupState | null,
  link: SignedGroupStateLinkV4,
  opts: ChainOptions,
): GroupExtensionVerdict {
  const atSeq = link.seq;
  if (
    prev === null
      ? link.seq !== 0
      : link.seq !== prev.link.seq + 1 || !constantTimeEqual(link.prevStateHash, prev.hash)
  ) {
    return { kind: "broken", atSeq };
  }
  const rules = judgeLink(prev, link, opts.ctx);
  if (!rules.ok) return { kind: "rule-refused", atSeq, reason: rules.reason, detail: rules.detail };
  for (const m of link.members) {
    const held =
      opts.self && m.userId === opts.self.userId
        ? opts.self.accountPublicKey
        : (opts.accountKeyFor?.(m.userId) ?? null);
    if (held && !constantTimeEqual(held, m.accountPublicKey)) {
      return { kind: "key-mismatch", atSeq, userId: m.userId };
    }
  }
  const recordedIn = prev ? prev.link : link;
  const recorded = recordedIn.members.find(m => m.userId === link.authorUserId);
  if (!recorded || !verifyGroupStateLinkV4Signature(link, recorded.accountPublicKey)) {
    return { kind: "bad-signature", atSeq };
  }
  return { kind: "verified", state: groupStateOf(link) };
}

export type GroupChainVerdictV4 =
  | { kind: "verified"; head: GroupState; states: ReadonlyArray<GroupState> }
  | { kind: "empty" }
  | Exclude<GroupExtensionVerdict, { kind: "verified" }>;

/** A whole chain from genesis; fails at the first problem, as v3's does. */
export function verifyGroupChainV4(
  links: ReadonlyArray<SignedGroupStateLinkV4>,
  opts: ChainOptions,
): GroupChainVerdictV4 {
  if (links.length === 0) return { kind: "empty" };
  const states: GroupState[] = [];
  let prev: GroupState | null = null;
  for (let i = 0; i < links.length; i++) {
    if (links[i].seq !== i) return { kind: "broken", atSeq: i };
    const v = verifyGroupLinkExtension(prev, links[i], opts);
    if (v.kind !== "verified") return v;
    states.push(v.state);
    prev = v.state;
  }
  return { kind: "verified", head: states[states.length - 1], states };
}

/** For callers that need the bytes a signature covers. */
export { canonicalGroupStateLinkV4 };
