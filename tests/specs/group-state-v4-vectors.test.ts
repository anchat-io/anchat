/**
 * Link v4 as bytes, and `judgeLink` as decisions, pinned in two committed files:
 *
 *
 *   tests/vectors/group-state-chain-v4.json   the canonical bytes, the hash and the
 *                                              signed wire of each link, and the
 *                                              encodings a reader must refuse
 *   tests/vectors/group-rules.json            a state, a link, a context and the
 *                                              verdict, for every row of the rules table
 *
 * Link v4 is read by TypeScript alone (no server verifier remains for a private
 * group), so unlike `group-state-chain.json` (v3, still read by the Go guard for
 * public groups) these files have no Go reader. The v3 vectors are untouched.
 *
 * Regenerate only when the format or a rule changes, deliberately:
 *
 *   WRITE_GROUP_V4_VECTORS=1 pnpm --filter @anchat/tests exec jest specs/group-state-v4-vectors -w 1
 *
 * THE READERS NEVER BUILD A LINK: they decode what the file holds and judge it,
 * so the file, not the table that wrote it, is what the build is held to.
 *
 * tests/vectors/group-state-chain-v4.json: { version, parties: {user: public_key_hex},
 *   tier_key_hex, links: [{ name, signed_hex, canonical_hex, hash_hex }],
 *   refused: [{ name, hex, reason }] }
 * tests/vectors/group-rules.json: { version, tier_key_hex, bases: {name: signed_hex},
 *   cases: [{ name, prev, link_hex, ctx: { tier_key: "pinned"|"none", banned,
 *   vanish: [{ user_id, proof_hex }] }, expect }] }
 */
import fs from "node:fs";
import path from "node:path";

import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { groupStateOf, judgeLink, type GroupRuleReason } from "@/data/crypto/v2/groupRules";
import {
  GroupLinkDecodeError,
  canonicalGroupStateLinkV4,
  decodeGroupStateLinkV4,
  decodeSignedGroupStateLinkV4,
  encodeSignedGroupStateLinkV4,
  groupStateHashV4,
  signGroupStateLinkV4,
  verifyGroupStateLinkV4Signature,
  type GroupStateLinkV4Fields,
  type SignedGroupStateLinkV4,
} from "@/data/crypto/v2/groupStateV4";
import { toHex } from "@/data/crypto/utils/encoding";
import {
  TIER_KEY,
  cert,
  ctxOf,
  member,
  next,
  party,
  ruleCases,
  vanishProofOf,
  world,
  type CaseCtx,
} from "../helpers/groupFixtures";

const DIR = path.join(__dirname, "..", "vectors");
const CHAIN_FILE = path.join(DIR, "group-state-chain-v4.json");
const RULES_FILE = path.join(DIR, "group-rules.json");
const WRITE = process.env.WRITE_GROUP_V4_VECTORS === "1";

const fromHex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, "hex"));
const enc = new TextEncoder();

/** Signed when the shape allows; a link refused for its shape cannot be signed, and its signature is not what a case is about. */
function trySign(f: GroupStateLinkV4Fields): SignedGroupStateLinkV4 {
  try {
    return signGroupStateLinkV4(f, party(f.authorUserId));
  } catch {
    return { ...f, authorSig: new Uint8Array(64) };
  }
}

const W = world();

/** A link that uses every field: avatar, rooms, certificates, a proof, wide user ids. */
function richLink(): GroupStateLinkV4Fields {
  const f = next(
    W.states.B,
    "succession",
    "own",
    d => {
      d.members.push(
        member("｡wide", "MEMBER", "INVITED"),
        member("\u{1f600}astral", "MEMBER", "INVITED"),
      );
      d.settings = {
        name: "Trip \u{1f600}",
        description: "d",
        avatar: { cid: "bafy123", key: "a2V5" },
        screenshotBlock: true,
        memberListHidden: true,
        backgroundId: "ocean",
        settingsJson: '{"a":1}',
      };
      d.rooms.push(
        {
          roomId: "r2",
          conversationId: "c-r2",
          name: "B",
          emoji: "",
          description: "",
          isDefault: true,
          sortOrder: 2,
        },
        {
          roomId: "r1",
          conversationId: "c-r1",
          name: "A",
          emoji: "x",
          description: "y",
          isDefault: false,
          sortOrder: 1,
        },
      );
    },
    { certs: [cert("own", "PREMIUM"), cert("adm", "FREE")], proof: vanishProofOf("own") },
  );
  return f;
}

function chainVectors() {
  const parties: Record<string, string> = {};
  for (const u of ["own", "adm", "adm2", "mem", "inv", "out", "n1", "｡wide"]) {
    parties[u] = toHex(party(u).publicKey);
  }
  const named: Array<[string, SignedGroupStateLinkV4]> = [
    ...Object.entries(W.states)
      .filter(([k]) => k !== "DEL")
      .map(([k, s]) => [`world:${k}`, trySign(s.link)] as [string, SignedGroupStateLinkV4]),
    ["rich", trySign(richLink())],
    ["genesis with no avatar and no proof", trySign(W.states.G.link)],
  ];
  const links = named.map(([name, l]) => ({
    name,
    signed_hex: toHex(encodeSignedGroupStateLinkV4(l)),
    canonical_hex: toHex(canonicalGroupStateLinkV4(l)),
    hash_hex: toHex(groupStateHashV4(l)),
  }));

  // What a reader must refuse, built from the rich link's frames.
  const rich = canonicalGroupStateLinkV4(richLink());
  const frames = parseCanonical(rich);
  const memberCount = Number(new TextDecoder().decode(frames[6]));
  const settingsAt = 7 + memberCount * 5;
  const withFrame = (i: number, v: string | Uint8Array): Uint8Array => {
    const copy = frames.map(f => f);
    copy[i] = typeof v === "string" ? enc.encode(v) : v;
    return concat(copy);
  };
  const concat = (fs_: Uint8Array[]): Uint8Array => canonicalBytes(fs_);
  const swapped = frames.map(f => f);
  for (let k = 0; k < 5; k++) {
    const t = swapped[7 + k];
    swapped[7 + k] = swapped[12 + k];
    swapped[12 + k] = t;
  }
  const plainFrames = parseCanonical(canonicalGroupStateLinkV4(W.states.G.link));
  const plainSettingsAt = 7 + 5;
  const plain = plainFrames.map(f => f);
  plain[plainSettingsAt + 3] = enc.encode("x");
  const refused: Array<{ name: string; hex: string; reason: GroupLinkDecodeError["reason"] }> = [
    {
      name: "the v3 label",
      hex: toHex(withFrame(0, "anchat-group-state-v3")),
      reason: "GROUP_LINK_VERSION",
    },
    {
      name: "an unknown label",
      hex: toHex(withFrame(0, "anchat-group-state-v9")),
      reason: "GROUP_LINK_MALFORMED",
    },
    {
      name: "a trailing frame",
      hex: toHex(canonicalBytes([...frames, enc.encode("x")])),
      reason: "GROUP_LINK_MALFORMED",
    },
    {
      name: "a truncated link",
      hex: toHex(rich.slice(0, rich.length - 3)),
      reason: "GROUP_LINK_MALFORMED",
    },
    {
      name: "members out of canonical order",
      hex: toHex(concat(swapped)),
      reason: "GROUP_LINK_MALFORMED",
    },
    { name: "an unknown kind", hex: toHex(withFrame(5, "banana")), reason: "GROUP_LINK_MALFORMED" },
    { name: "an unknown role", hex: toHex(withFrame(9, "KING")), reason: "GROUP_LINK_MALFORMED" },
    {
      name: "an absent avatar that carries bytes",
      hex: toHex(concat(plain)),
      reason: "GROUP_LINK_MALFORMED",
    },
    {
      name: "a flag that is not a flag",
      hex: toHex(withFrame(settingsAt + 2, "yes")),
      reason: "GROUP_LINK_MALFORMED",
    },
    {
      name: "a seq with a leading zero",
      hex: toHex(withFrame(3, "007")),
      reason: "GROUP_LINK_MALFORMED",
    },
  ];
  return { version: 1, parties, tier_key_hex: toHex(TIER_KEY.publicKey), links, refused };
}

function ruleVectors() {
  const cases = ruleCases(W).filter(c => c.link.suite === CURRENT_SUITE.id);
  const needed = new Set(cases.map(c => c.prev).filter((p): p is string => p !== null));
  const bases: Record<string, string> = {};
  for (const name of needed) {
    bases[name] = toHex(encodeSignedGroupStateLinkV4(trySign(W.states[name].link)));
  }
  return {
    version: 1,
    tier_key_hex: toHex(TIER_KEY.publicKey),
    bases,
    cases: cases.map(c => ({
      name: c.name,
      prev: c.prev,
      link_hex: toHex(encodeSignedGroupStateLinkV4(trySign(c.link))),
      ctx: {
        tier_key: c.ctx.tierKey === false ? "none" : "pinned",
        banned: c.ctx.banned,
        vanish: c.ctx.vanish.map(v => ({ user_id: v.userId, proof_hex: toHex(v.proof) })),
      },
      expect: c.expect,
    })),
  };
}

// Written at load, before the readers below collect: they read the file, never the table.
if (WRITE) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(CHAIN_FILE, JSON.stringify(chainVectors(), null, 2) + "\n");
  fs.writeFileSync(RULES_FILE, JSON.stringify(ruleVectors(), null, 2) + "\n");
}

interface ChainFile {
  parties: Record<string, string>;
  tier_key_hex: string;
  links: Array<{ name: string; signed_hex: string; canonical_hex: string; hash_hex: string }>;
  refused: Array<{ name: string; hex: string; reason: string }>;
}
interface RulesFile {
  tier_key_hex: string;
  bases: Record<string, string>;
  cases: Array<{
    name: string;
    prev: string | null;
    link_hex: string;
    ctx: {
      tier_key: "pinned" | "none";
      banned: string[];
      vanish: Array<{ user_id: string; proof_hex: string }>;
    };
    expect: string;
  }>;
}
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;

describe("link v4 bytes (tests/vectors/group-state-chain-v4.json)", () => {
  const file = readJson<ChainFile>(CHAIN_FILE);

  it.each(file.links.map(l => [l.name, l] as const))(
    "%s: canonical bytes, hash, wire",
    (name, l) => {
      const signed = decodeSignedGroupStateLinkV4(fromHex(l.signed_hex));
      // MUTATION: reordering or dropping any field of canonicalGroupStateLinkV4 changes these bytes.
      expect(toHex(canonicalGroupStateLinkV4(signed))).toBe(l.canonical_hex);
      expect(toHex(groupStateHashV4(signed))).toBe(l.hash_hex);
      // The wire is its own inverse.
      expect(toHex(encodeSignedGroupStateLinkV4(signed))).toBe(l.signed_hex);
      expect(
        toHex(canonicalGroupStateLinkV4(decodeGroupStateLinkV4(fromHex(l.canonical_hex)))),
      ).toBe(l.canonical_hex);
      void name;
    },
  );

  it("every signature in the file verifies under the author's recorded key", () => {
    for (const l of file.links) {
      const signed = decodeSignedGroupStateLinkV4(fromHex(l.signed_hex));
      const key = fromHex(file.parties[signed.authorUserId]);
      // MUTATION: signing other bytes than canonical (or hashing a different prefix) fails here.
      expect(verifyGroupStateLinkV4Signature(signed, key)).toBe(true);
      const flipped = {
        ...signed,
        settings: { ...signed.settings, name: signed.settings.name + "!" },
      };
      expect(verifyGroupStateLinkV4Signature(flipped, key)).toBe(false);
    }
  });

  it("member and room order never change the bytes", () => {
    const rich = decodeGroupStateLinkV4(
      fromHex(file.links.find(l => l.name === "rich")!.canonical_hex),
    );
    const reordered: GroupStateLinkV4Fields = {
      ...rich,
      members: [...rich.members].reverse(),
      rooms: [...rich.rooms].reverse(),
      tierCerts: [...rich.tierCerts].reverse(),
    };
    // MUTATION: dropping the sort of members, rooms or certificates in the canonical form fails this.
    expect(toHex(canonicalGroupStateLinkV4(reordered))).toBe(
      toHex(canonicalGroupStateLinkV4(rich)),
    );
  });

  it("an absent avatar and an empty one are different bytes; so are an absent and an empty proof", () => {
    const g = decodeGroupStateLinkV4(
      fromHex(file.links.find(l => l.name === "world:G")!.canonical_hex),
    );
    const emptyAvatar = { ...g, settings: { ...g.settings, avatar: { cid: "", key: "" } } };
    const emptyProof = { ...g, proof: new Uint8Array(0) };
    // MUTATION: writing no flag (just the strings) makes these equal.
    expect(toHex(canonicalGroupStateLinkV4(emptyAvatar))).not.toBe(
      toHex(canonicalGroupStateLinkV4(g)),
    );
    expect(toHex(canonicalGroupStateLinkV4(emptyProof))).not.toBe(
      toHex(canonicalGroupStateLinkV4(g)),
    );
  });

  it.each(file.refused.map(r => [r.name, r] as const))("refuses %s", (_name, r) => {
    let thrown: unknown;
    try {
      decodeGroupStateLinkV4(fromHex(r.hex));
    } catch (e) {
      thrown = e;
    }
    // MUTATION: a decoder that tolerates trailing bytes, a reorder or a v3 label returns instead of throwing.
    expect(thrown).toBeInstanceOf(GroupLinkDecodeError);
    expect((thrown as GroupLinkDecodeError).reason).toBe(r.reason);
  });

  it("a link of an unknown cipher suite is named, not read", () => {
    const l = file.links.find(x => x.name === "world:G")!;
    const frames = parseCanonical(fromHex(l.canonical_hex));
    frames[1] = enc.encode("9");
    expect(() => decodeGroupStateLinkV4(canonicalBytes(frames))).toThrow(
      /UNSUPPORTED_CIPHER_SUITE|suite/i,
    );
  });
});

describe("judgeLink decisions (tests/vectors/group-rules.json)", () => {
  const file = readJson<RulesFile>(RULES_FILE);
  const pinned = fromHex(file.tier_key_hex);

  it("the file covers every refusal and the accepted rows", () => {
    const seen = new Set(file.cases.map(c => c.expect));
    expect(seen.has("ok")).toBe(true);
    expect(file.cases.length).toBeGreaterThan(90);
    expect(seen.size).toBeGreaterThanOrEqual(26);
  });

  it.each(file.cases.map(c => [c.name, c] as const))("%s", (_name, c) => {
    const prev =
      c.prev === null
        ? null
        : groupStateOf(decodeSignedGroupStateLinkV4(fromHex(file.bases[c.prev])));
    const link = decodeSignedGroupStateLinkV4(fromHex(c.link_hex));
    const ctx: CaseCtx = {
      tierKey: c.ctx.tier_key === "pinned",
      banned: c.ctx.banned,
      vanish: c.ctx.vanish.map(v => ({ userId: v.user_id, proof: fromHex(v.proof_hex) })),
    };
    const verdict = judgeLink(prev, link, ctxOf(ctx, ctx.tierKey ? pinned : null));
    // MUTATION: the same guards the live table is mutation-checked against.
    expect(verdict.ok ? "ok" : (verdict.reason as GroupRuleReason)).toBe(c.expect);
  });
});
