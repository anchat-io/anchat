/**
 * A scripted group for the link v4 specs: parties with deterministic account
 * keys, a test tier key, a world of valid states, and the table of rule cases
 * (`ruleCases`) that both `group-rules.test.ts` (live) and the vector generator
 * (`group-state-v4-vectors.test.ts`) read, so a case written once is judged the
 * same way in both and the committed file cannot drift from the live table.
 */
import {
  deriveAccountIdentity,
  type AccountIdentityKeyPair,
} from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ed25519SignDetached, sha256 } from "@/data/crypto/core";
import { stringToBytes } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  GROUP_GENESIS_PREV_HASH,
  signGroupStateLinkV4,
  type GroupLinkKind,
  type GroupMemberV4,
  type GroupRole,
  type GroupSettings,
  type GroupStateLinkV4Fields,
  type SignedGroupStateLinkV4,
} from "@/data/crypto/v2/groupStateV4";
import {
  groupStateOf,
  type GroupRuleReason,
  type GroupState,
  type RuleContext,
} from "@/data/crypto/v2/groupRules";
import {
  TIER_CERT_LIFETIME_MS,
  tierCertBody,
  type CertTier,
  type TierCert,
} from "@/data/crypto/v2/tierCert";

runRngHealthCheck();

export const CONV = "g-v4";
export const T0 = Date.UTC(2026, 10, 12, 10, 0, 0);
export const iso = (ms: number): string => new Date(ms).toISOString();
/** The time of link `seq`: a minute apart, so a certificate's window is easy to place. */
export const linkTime = (seq: number): string => iso(T0 + seq * 60_000);

const partyIdentity = new Map<string, AccountIdentityKeyPair>();
export function party(userId: string): AccountIdentityKeyPair {
  let k = partyIdentity.get(userId);
  if (!k) {
    // From the NAME, so the vectors' keys do not depend on the order parties are first used.
    k = deriveAccountIdentity(sha256(stringToBytes(`test-party:${userId}`)));
    partyIdentity.set(userId, k);
  }
  return k;
}

// The namespace's TEST tier key (never a real one) and a stranger's.
export const TIER_KEY = deriveAccountIdentity(new Uint8Array(32).fill(0xa1));
export const OTHER_TIER_KEY = deriveAccountIdentity(new Uint8Array(32).fill(0xa2));

export function cert(
  userId: string,
  tier: CertTier,
  opts: { fromMs?: number; key?: AccountIdentityKeyPair } = {},
): TierCert {
  const from = opts.fromMs ?? T0 - 3_600_000;
  const base = {
    suite: CURRENT_SUITE.id,
    userId,
    tier,
    validFrom: iso(from),
    validUntil: iso(from + TIER_CERT_LIFETIME_MS),
  };
  return {
    ...base,
    sig: ed25519SignDetached(tierCertBody(base), (opts.key ?? TIER_KEY).secretKey),
  };
}

export const member = (
  userId: string,
  role: GroupRole,
  status: "INVITED" | "ACCEPTED",
  joinedAtSeq = 0,
): GroupMemberV4 => ({
  userId,
  accountPublicKey: party(userId).publicKey,
  role,
  status,
  joinedAtSeq,
});

export const DEFAULT_SETTINGS: GroupSettings = {
  name: "Trip",
  description: "",
  avatar: null,
  screenshotBlock: false,
  memberListHidden: false,
  backgroundId: "",
  settingsJson: "",
};

export interface Draft {
  members: GroupMemberV4[];
  settings: GroupSettings;
  rooms: GroupStateLinkV4Fields["rooms"] extends ReadonlyArray<infer R> ? R[] : never;
}

/** The next link over `prev`, built by changing a copy of its state. */
export function next(
  prev: GroupState,
  kind: GroupLinkKind,
  author: string,
  change: (d: Draft) => void,
  extra: { certs?: TierCert[]; proof?: Uint8Array | null; createdAt?: string } = {},
): GroupStateLinkV4Fields {
  const d: Draft = {
    members: prev.link.members.map(m => ({ ...m })),
    settings: { ...prev.link.settings },
    rooms: prev.link.rooms.map(r => ({ ...r })),
  };
  change(d);
  const seq = prev.link.seq + 1;
  return {
    suite: CURRENT_SUITE.id,
    conversationId: prev.link.conversationId,
    seq,
    prevStateHash: prev.hash,
    kind,
    members: d.members,
    settings: d.settings,
    rooms: d.rooms,
    tierCerts: extra.certs ?? [],
    proof: extra.proof ?? null,
    authorUserId: author,
    createdAt: extra.createdAt ?? linkTime(seq),
  };
}

export function genesis(
  creator = "own",
  extra: { certs?: TierCert[]; settings?: Partial<GroupSettings> } = {},
): GroupStateLinkV4Fields {
  return {
    suite: CURRENT_SUITE.id,
    conversationId: CONV,
    seq: 0,
    prevStateHash: GROUP_GENESIS_PREV_HASH,
    kind: "genesis",
    members: [member(creator, "OWNER", "ACCEPTED", 0)],
    settings: { ...DEFAULT_SETTINGS, ...extra.settings },
    rooms: [],
    tierCerts: extra.certs ?? [],
    proof: null,
    authorUserId: creator,
    createdAt: linkTime(0),
  };
}

export const sign = (f: GroupStateLinkV4Fields): SignedGroupStateLinkV4 =>
  signGroupStateLinkV4(f, party(f.authorUserId));

export const vanishProofOf = (userId: string): Uint8Array =>
  new TextEncoder().encode(`vanished:${userId}`);

export interface World {
  /** Every signed link of the world's chain, genesis first. */
  chain: SignedGroupStateLinkV4[];
  states: Record<string, GroupState>;
}

/**
 * The shared world. `B` is the base most cases extend:
 *   own  OWNER  accepted at 0
 *   adm  ADMIN  accepted at 2 (promoted with a Premium certificate)
 *   adm2 ADMIN  accepted at 4 (promoted with a Premium certificate)
 *   mem  MEMBER accepted at 3
 *   inv  MEMBER invited (five seats, a Free group's whole size)
 */
export function world(): World {
  const chain: SignedGroupStateLinkV4[] = [];
  const states: Record<string, GroupState> = {};
  const push = (name: string, f: GroupStateLinkV4Fields): GroupState => {
    chain.push(sign(f));
    const s = groupStateOf(f);
    states[name] = s;
    return s;
  };
  const g = push("G", genesis());
  const s1 = push(
    "S1",
    next(g, "invite", "own", d => {
      for (const id of ["adm", "mem", "adm2", "inv"])
        d.members.push(member(id, "MEMBER", "INVITED"));
    }),
  );
  let s = s1;
  for (const id of ["adm", "mem", "adm2"]) {
    const seq = s.link.seq + 1;
    s = push(
      `A_${id}`,
      next(s, "accept", id, d => {
        const m = d.members.find(x => x.userId === id)!;
        m.status = "ACCEPTED";
        m.joinedAtSeq = seq;
      }),
    );
  }
  s = push(
    "R1",
    next(
      s,
      "role",
      "own",
      d => {
        d.members.find(x => x.userId === "adm")!.role = "ADMIN";
      },
      { certs: [cert("adm", "PREMIUM")] },
    ),
  );
  s = push(
    "B",
    next(
      s,
      "role",
      "own",
      d => {
        d.members.find(x => x.userId === "adm2")!.role = "ADMIN";
      },
      { certs: [cert("adm2", "PREMIUM")] },
    ),
  );
  return { chain, states };
}

export interface CaseCtx {
  tierKey: boolean | "other";
  banned: string[];
  vanish: Array<{ userId: string; proof: Uint8Array }>;
}

export const ctxOf = (c: CaseCtx, tierKeyPub: Uint8Array | null): RuleContext => ({
  tierKey: tierKeyPub,
  isBanned: id => c.banned.includes(id),
  vanishProofHolds: (proof, userId) =>
    c.vanish.some(
      v =>
        v.userId === userId &&
        v.proof.length === proof.length &&
        v.proof.every((b, i) => b === proof[i]),
    ),
});

export interface RuleCase {
  name: string;
  /** Name of a state in the world (or `null` for a genesis). */
  prev: string | null;
  link: GroupStateLinkV4Fields;
  ctx: CaseCtx;
  expect: "ok" | GroupRuleReason;
}

const plainCtx: CaseCtx = { tierKey: true, banned: [], vanish: [] };
const vanishCtx: CaseCtx = {
  tierKey: true,
  banned: [],
  vanish: [{ userId: "own", proof: vanishProofOf("own") }],
};

/** Every rule case of a link and the T-* rules, accepted and refused. */
export function ruleCases(w: World): RuleCase[] {
  const S = w.states;
  const B = S.B;
  const cases: RuleCase[] = [];
  const add = (
    name: string,
    prev: string | null,
    link: GroupStateLinkV4Fields,
    expect: RuleCase["expect"],
    ctx: CaseCtx = plainCtx,
  ) => cases.push({ name, prev, link, ctx, expect });
  const on = (st: string) => S[st];
  const setRole = (id: string, role: GroupRole) => (d: Draft) => {
    d.members.find(x => x.userId === id)!.role = role;
  };
  const addInvitee = (id: string) => (d: Draft) => {
    d.members.push(member(id, "MEMBER", "INVITED"));
  };
  const drop =
    (...ids: string[]) =>
    (d: Draft) => {
      d.members = d.members.filter(m => !ids.includes(m.userId));
    };

  // genesis
  add("genesis: creator is owner and author", null, genesis(), "ok");
  add(
    "genesis: two members",
    null,
    {
      ...genesis(),
      members: [member("own", "OWNER", "ACCEPTED"), member("adm", "MEMBER", "ACCEPTED")],
    },
    "GROUP_KIND_DIFF",
  );
  add(
    "genesis: author is not the creator",
    null,
    { ...genesis(), authorUserId: "adm" },
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add("genesis: seq 1", null, { ...genesis(), seq: 1 }, "GROUP_NOT_AN_EXTENSION");
  add("genesis: over a previous state", "G", genesis(), "GROUP_NOT_AN_EXTENSION");
  add(
    "genesis: screenshot block without a certificate",
    null,
    genesis("own", { settings: { screenshotBlock: true } }),
    "GROUP_TIER_FEATURE",
  );
  add(
    "genesis: screenshot block with the creator's Premium certificate",
    null,
    genesis("own", { settings: { screenshotBlock: true }, certs: [cert("own", "PREMIUM")] }),
    "ok",
  );
  add(
    "genesis: carries a proof",
    null,
    { ...genesis(), proof: vanishProofOf("own") },
    "GROUP_PROOF_NOT_ALLOWED",
  );
  add(
    "non-genesis with nothing before it",
    null,
    next(B, "rekey", "own", () => {}),
    "GROUP_NOT_AN_EXTENSION",
  );

  // common
  add(
    "wrong previous hash",
    "B",
    { ...next(B, "rekey", "own", () => {}), prevStateHash: new Uint8Array(32).fill(1) },
    "GROUP_NOT_AN_EXTENSION",
  );
  add(
    "seq skips one",
    "B",
    { ...next(B, "rekey", "own", () => {}), seq: B.link.seq + 2 },
    "GROUP_NOT_AN_EXTENSION",
  );
  add(
    "unknown cipher suite",
    "B",
    { ...next(B, "rekey", "own", () => {}), suite: 9 },
    "GROUP_SUITE_UNSUPPORTED",
  );
  add(
    "outsider authors",
    "B",
    next(B, "rekey", "out", () => {}),
    "GROUP_AUTHOR_NOT_MEMBER",
  );
  add(
    "a member's key replaced",
    "B",
    next(B, "rekey", "own", d => {
      d.members.find(m => m.userId === "mem")!.accountPublicKey = party("out").publicKey;
    }),
    "GROUP_KEY_MISMATCH",
  );
  add(
    "a user listed twice",
    "B",
    next(B, "rekey", "own", d => {
      d.members.push({ ...d.members[0] });
    }),
    "GROUP_LINK_MALFORMED",
  );
  add(
    "createdAt in another spelling",
    "B",
    next(B, "rekey", "own", () => {}, { createdAt: "2026-11-12T10:30:00Z" }),
    "GROUP_LINK_MALFORMED",
  );
  add("two owners", "B", next(B, "role", "own", setRole("mem", "OWNER")), "GROUP_KIND_DIFF");
  add(
    "proof on an invitation",
    "B",
    next(B, "invite", "own", addInvitee("n1"), { proof: vanishProofOf("own") }),
    "GROUP_PROOF_NOT_ALLOWED",
  );
  add(
    "an expired certificate",
    "B",
    next(B, "rekey", "own", () => {}, {
      certs: [cert("own", "PREMIUM", { fromMs: T0 - 8 * 24 * 3600_000 })],
    }),
    "GROUP_TIER_CERT_INVALID",
  );
  add(
    "a certificate not yet valid",
    "B",
    next(B, "rekey", "own", () => {}, {
      certs: [cert("own", "PREMIUM", { fromMs: T0 + 3_600_000 })],
    }),
    "GROUP_TIER_CERT_INVALID",
  );
  add(
    "a certificate signed by another key",
    "B",
    next(B, "rekey", "own", () => {}, { certs: [cert("own", "PREMIUM", { key: OTHER_TIER_KEY })] }),
    "GROUP_TIER_CERT_INVALID",
  );
  add(
    "a certificate with no pinned key",
    "B",
    next(B, "rekey", "own", () => {}, { certs: [cert("own", "PREMIUM")] }),
    "GROUP_TIER_CERT_INVALID",
    { ...plainCtx, tierKey: false },
  );
  add(
    "two certificates for one user",
    "B",
    next(B, "rekey", "own", () => {}, { certs: [cert("own", "PREMIUM"), cert("own", "FREE")] }),
    "GROUP_LINK_MALFORMED",
  );

  // invite
  const ownerCert = [cert("own", "PREMIUM")];
  add(
    "invite: admin invites, sixth seat, owner's Premium certificate",
    "B",
    next(B, "invite", "adm", addInvitee("n1"), { certs: ownerCert }),
    "ok",
  );
  add(
    "invite: sixth seat without the owner's certificate",
    "B",
    next(B, "invite", "adm", addInvitee("n1")),
    "GROUP_TIER_CAP",
  );
  add(
    "invite: sixth seat with a Free owner certificate",
    "B",
    next(B, "invite", "adm", addInvitee("n1"), { certs: [cert("own", "FREE")] }),
    "GROUP_TIER_CAP",
  );
  add(
    "invite: a member invites",
    "B",
    next(B, "invite", "mem", addInvitee("n1"), { certs: ownerCert }),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "invite: someone banned",
    "B",
    next(B, "invite", "adm", addInvitee("n1"), { certs: ownerCert }),
    "GROUP_INVITEE_BANNED",
    { ...plainCtx, banned: ["n1"] },
  );
  add(
    "invite: also renames the group",
    "B",
    next(
      B,
      "invite",
      "adm",
      d => {
        addInvitee("n1")(d);
        d.settings.name = "Other";
      },
      { certs: ownerCert },
    ),
    "GROUP_KIND_DIFF",
  );
  add(
    "invite: invitee arrives accepted",
    "B",
    next(
      B,
      "invite",
      "adm",
      d => {
        d.members.push(member("n1", "MEMBER", "ACCEPTED", B.link.seq + 1));
      },
      { certs: ownerCert },
    ),
    "GROUP_KIND_DIFF",
  );
  add(
    "invite: invitee arrives as admin",
    "B",
    next(
      B,
      "invite",
      "adm",
      d => {
        d.members.push(member("n1", "ADMIN", "INVITED"));
      },
      { certs: ownerCert },
    ),
    "GROUP_KIND_DIFF",
  );
  add(
    "invite: nobody added",
    "B",
    next(B, "invite", "adm", () => {}, { certs: ownerCert }),
    "GROUP_KIND_DIFF",
  );

  // accept / decline / cancel
  const acceptInv =
    (author: string, joined = B.link.seq + 1, role: GroupRole = "MEMBER") =>
    (d: Draft) => {
      const m = d.members.find(x => x.userId === author)!;
      m.status = "ACCEPTED";
      m.joinedAtSeq = joined;
      m.role = role;
    };
  add("accept: the invitee accepts", "B", next(B, "accept", "inv", acceptInv("inv")), "ok");
  add(
    "accept: a member who is not invited",
    "B",
    next(B, "accept", "mem", acceptInv("mem")),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "accept: join floor is not this seq",
    "B",
    next(B, "accept", "inv", acceptInv("inv", 1)),
    "GROUP_KIND_DIFF",
  );
  add(
    "accept: also makes the invitee admin",
    "B",
    next(B, "accept", "inv", acceptInv("inv", B.link.seq + 1, "ADMIN")),
    "GROUP_KIND_DIFF",
  );
  add(
    "accept: also renames the group",
    "B",
    next(B, "accept", "inv", d => {
      acceptInv("inv")(d);
      d.settings.name = "x";
    }),
    "GROUP_KIND_DIFF",
  );
  add(
    "accept: an outsider",
    "B",
    next(B, "accept", "out", () => {}),
    "GROUP_AUTHOR_NOT_MEMBER",
  );
  add("decline: the invitee declines", "B", next(B, "decline", "inv", drop("inv")), "ok");
  add(
    "decline: a member who is not invited",
    "B",
    next(B, "decline", "mem", drop("mem")),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add("cancel: an admin cancels an invitation", "B", next(B, "cancel", "adm", drop("inv")), "ok");
  add(
    "cancel: a member cancels",
    "B",
    next(B, "cancel", "mem", drop("inv")),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "cancel: names an accepted member",
    "B",
    next(B, "cancel", "adm", drop("mem")),
    "GROUP_KIND_DIFF",
  );

  // remove
  add("remove: the owner removes a member", "B", next(B, "remove", "own", drop("mem")), "ok");
  add("remove: an admin removes a member", "B", next(B, "remove", "adm", drop("mem")), "ok");
  add("remove: the owner removes an admin", "B", next(B, "remove", "own", drop("adm2")), "ok");
  add(
    "remove: an admin removes an admin",
    "B",
    next(B, "remove", "adm", drop("adm2")),
    "GROUP_ADMIN_REMOVAL_BY_NON_OWNER",
  );
  add(
    "remove: an admin removes the owner",
    "B",
    next(B, "remove", "adm", drop("own")),
    "GROUP_CANNOT_REMOVE_OWNER",
  );
  add(
    "remove: names an invitee",
    "B",
    next(B, "remove", "adm", drop("inv")),
    "GROUP_TARGET_NOT_ACCEPTED",
  );
  add(
    "remove: a member removes a member",
    "B",
    next(B, "remove", "mem", drop("adm2")),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add("remove: removes oneself", "B", next(B, "remove", "adm", drop("adm")), "GROUP_KIND_DIFF");
  add(
    "remove: also renames the group",
    "B",
    next(B, "remove", "own", d => {
      drop("mem")(d);
      d.settings.name = "x";
    }),
    "GROUP_KIND_DIFF",
  );

  // leave
  add("leave: a member leaves", "B", next(B, "leave", "mem", drop("mem")), "ok");
  add("leave: an admin leaves", "B", next(B, "leave", "adm", drop("adm")), "ok");
  add(
    "leave: the owner leaves",
    "B",
    next(B, "leave", "own", drop("own")),
    "GROUP_OWNER_CANNOT_LEAVE",
  );
  add("leave: removes someone else", "B", next(B, "leave", "mem", drop("adm")), "GROUP_KIND_DIFF");

  // role
  add(
    "role: the owner demotes an admin",
    "B",
    next(B, "role", "own", setRole("adm2", "MEMBER")),
    "ok",
  );
  add(
    "role: the owner promotes a member with a Premium certificate",
    "B",
    next(B, "role", "own", setRole("mem", "ADMIN"), { certs: [cert("mem", "VIP")] }),
    "ok",
  );
  add(
    "role: promotion without a certificate",
    "B",
    next(B, "role", "own", setRole("mem", "ADMIN")),
    "GROUP_TIER_ADMIN",
  );
  add(
    "role: promotion with a Free certificate",
    "B",
    next(B, "role", "own", setRole("mem", "ADMIN"), { certs: [cert("mem", "FREE")] }),
    "GROUP_TIER_ADMIN",
  );
  add(
    "role: an admin promotes",
    "B",
    next(B, "role", "adm", setRole("mem", "ADMIN"), { certs: [cert("mem", "PREMIUM")] }),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "role: moves the owner",
    "B",
    next(B, "role", "own", setRole("own", "ADMIN")),
    "GROUP_KIND_DIFF",
  );
  add(
    "role: promotes an invitee",
    "B",
    next(B, "role", "own", setRole("inv", "ADMIN"), { certs: [cert("inv", "PREMIUM")] }),
    "GROUP_KIND_DIFF",
  );

  // owner
  const handOver = (to: string) => (d: Draft) => {
    setRole("own", "ADMIN")(d);
    setRole(to, "OWNER")(d);
  };
  add(
    "owner: hands over to a paid admin",
    "B",
    next(B, "owner", "own", handOver("adm"), { certs: [cert("adm", "PREMIUM")] }),
    "ok",
  );
  add(
    "owner: hands over without the heir's certificate",
    "B",
    next(B, "owner", "own", handOver("adm")),
    "GROUP_TIER_OWNER",
  );
  add(
    "owner: hands over to a plain member",
    "B",
    next(B, "owner", "own", handOver("mem"), { certs: [cert("mem", "PREMIUM")] }),
    "GROUP_KIND_DIFF",
  );
  add(
    "owner: an admin hands over",
    "B",
    next(
      B,
      "owner",
      "adm",
      d => {
        setRole("adm", "OWNER")(d);
        setRole("own", "ADMIN")(d);
      },
      { certs: [cert("adm", "PREMIUM")] },
    ),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );

  // settings
  const set = (patch: Partial<GroupSettings>) => (d: Draft) => {
    d.settings = { ...d.settings, ...patch };
  };
  add(
    "settings: an admin renames",
    "B",
    next(B, "settings", "adm", set({ name: "Holiday" })),
    "ok",
  );
  add(
    "settings: the owner turns screenshot block on, Premium certificate",
    "B",
    next(B, "settings", "own", set({ screenshotBlock: true }), { certs: [cert("own", "PREMIUM")] }),
    "ok",
  );
  add(
    "settings: screenshot block without a certificate",
    "B",
    next(B, "settings", "own", set({ screenshotBlock: true })),
    "GROUP_TIER_FEATURE",
  );
  add(
    "settings: a background with a Free certificate",
    "B",
    next(B, "settings", "adm", set({ backgroundId: "ocean" }), { certs: [cert("adm", "FREE")] }),
    "GROUP_TIER_FEATURE",
  );
  add(
    "settings: back to the default background, no certificate",
    "B",
    next(B, "settings", "adm", set({ backgroundId: "default" })),
    "ok",
  );
  add(
    "settings: a member changes them",
    "B",
    next(B, "settings", "mem", set({ name: "x" })),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "settings: a name of 101 characters",
    "B",
    next(B, "settings", "adm", set({ name: "x".repeat(101) })),
    "GROUP_SETTINGS_INVALID",
  );
  add(
    "settings: an avatar",
    "B",
    next(B, "settings", "adm", set({ avatar: { cid: "bafy123", key: "a2V5" } })),
    "ok",
  );
  add(
    "settings: also removes a member",
    "B",
    next(B, "settings", "adm", d => {
      set({ name: "x" })(d);
      drop("mem")(d);
    }),
    "GROUP_KIND_DIFF",
  );
  add(
    "settings: change nothing",
    "B",
    next(B, "settings", "adm", () => {}),
    "GROUP_KIND_DIFF",
  );

  // room
  const room = {
    roomId: "r1",
    conversationId: "c-r1",
    name: "Plans",
    emoji: "x",
    description: "",
    isDefault: false,
    sortOrder: 1,
  };
  add(
    "room: an admin creates a room",
    "B",
    next(B, "room", "adm", d => {
      d.rooms.push({ ...room });
    }),
    "ok",
  );
  add(
    "room: a member creates a room",
    "B",
    next(B, "room", "mem", d => {
      d.rooms.push({ ...room });
    }),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "room: a room that is the group's own conversation",
    "B",
    next(B, "room", "adm", d => {
      d.rooms.push({ ...room, conversationId: CONV });
    }),
    "GROUP_ROOMS_INVALID",
  );
  add(
    "room: also renames the group",
    "B",
    next(B, "room", "adm", d => {
      d.rooms.push({ ...room });
      d.settings.name = "x";
    }),
    "GROUP_KIND_DIFF",
  );
  add(
    "room: change nothing",
    "B",
    next(B, "room", "adm", () => {}),
    "GROUP_KIND_DIFF",
  );

  // rekey
  add(
    "rekey: a member rekeys",
    "B",
    next(B, "rekey", "mem", () => {}),
    "ok",
  );
  add(
    "rekey: an invitee",
    "B",
    next(B, "rekey", "inv", () => {}),
    "GROUP_AUTHOR_NOT_ALLOWED",
  );
  add(
    "rekey: changes a room",
    "B",
    next(B, "rekey", "mem", d => {
      d.rooms.push({ ...room });
    }),
    "GROUP_KIND_DIFF",
  );

  // succession (own vanished; adm joined at 2 and holds a Free plan now, adm2 joined at 4 and is paid)
  const successor = (to: string) => (d: Draft) => {
    drop("own")(d);
    setRole(to, "OWNER")(d);
  };
  const proof = vanishProofOf("own");
  const certsFreeThenPaid = [cert("adm", "FREE"), cert("adm2", "PREMIUM")];
  add(
    "succession: first paid admin takes over",
    "B",
    next(B, "succession", "mem", successor("adm2"), { certs: certsFreeThenPaid, proof }),
    "ok",
    vanishCtx,
  );
  add(
    "succession: the proof does not hold",
    "B",
    next(B, "succession", "mem", successor("adm2"), { certs: certsFreeThenPaid, proof }),
    "GROUP_SUCCESSION_PROOF",
  );
  add(
    "succession: no proof",
    "B",
    next(B, "succession", "mem", successor("adm2"), { certs: certsFreeThenPaid }),
    "GROUP_SUCCESSION_PROOF",
    vanishCtx,
  );
  add(
    "succession: an earlier admin's plan is not shown",
    "B",
    next(B, "succession", "mem", successor("adm2"), { certs: [cert("adm2", "PREMIUM")], proof }),
    "GROUP_SUCCESSION_UNPROVEN",
    vanishCtx,
  );
  add(
    "succession: the wrong admin takes over",
    "B",
    next(
      B,
      "succession",
      "mem",
      d => {
        drop("own")(d);
        setRole("adm", "OWNER")(d);
      },
      { certs: certsFreeThenPaid, proof },
    ),
    "GROUP_SUCCESSION_WRONG_SUCCESSOR",
    vanishCtx,
  );
  add(
    "succession: nobody is paid",
    "B",
    next(B, "succession", "mem", successor("adm2"), {
      certs: [cert("adm", "FREE"), cert("adm2", "FREE")],
      proof,
    }),
    "GROUP_SUCCESSION_NO_SUCCESSOR",
    vanishCtx,
  );
  add(
    "succession: the owner authors it",
    "B",
    next(B, "succession", "own", successor("adm2"), { certs: certsFreeThenPaid, proof }),
    "GROUP_AUTHOR_NOT_ALLOWED",
    vanishCtx,
  );

  // delete
  add(
    "delete: the owner deletes",
    "B",
    next(B, "delete", "own", () => {}),
    "ok",
  );
  add(
    "delete: the owner's delete carries a proof",
    "B",
    next(B, "delete", "own", () => {}, { proof }),
    "GROUP_PROOF_NOT_ALLOWED",
    vanishCtx,
  );
  add(
    "delete: a member, no proof",
    "B",
    next(B, "delete", "mem", () => {}),
    "GROUP_SUCCESSION_PROOF",
    vanishCtx,
  );
  add(
    "delete: a member while a successor exists",
    "B",
    next(B, "delete", "mem", () => {}, { certs: certsFreeThenPaid, proof }),
    "GROUP_SUCCESSOR_EXISTS",
    vanishCtx,
  );
  add(
    "delete: a member closes a vanished owner's group, nobody paid",
    "B",
    next(B, "delete", "mem", () => {}, {
      certs: [cert("adm", "FREE"), cert("adm2", "FREE")],
      proof,
    }),
    "ok",
    vanishCtx,
  );
  add(
    "delete: a member, an admin's plan not shown",
    "B",
    next(B, "delete", "mem", () => {}, { certs: [cert("adm", "FREE")], proof }),
    "GROUP_SUCCESSION_UNPROVEN",
    vanishCtx,
  );
  add(
    "delete: a member who is not accepted",
    "B",
    next(B, "delete", "inv", () => {}, { proof }),
    "GROUP_AUTHOR_NOT_ALLOWED",
    vanishCtx,
  );
  const deleted = groupStateOf(next(on("B"), "delete", "own", () => {}));
  S.DEL = deleted;
  add(
    "nothing follows a delete",
    "DEL",
    next(deleted, "rekey", "own", () => {}),
    "GROUP_DELETED",
  );

  return cases;
}
