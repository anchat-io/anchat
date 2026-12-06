/**
 * The wire form of a group state link — one definition for both directions.
 *
 * Same discipline as `rosterWire`, for the same reason: the bytes a member
 * verifies are `canonicalGroupStateLink`, not this JSON, so key order and
 * whitespace are irrelevant — but a field the reader drops is a field the
 * signature covers and the verifier no longer does. Writer and reader live in
 * one file so they cannot drift apart into a link that verifies against a
 * structure nobody meant.
 *
 * PARSING IS STRICT. A link that cannot be parsed cannot be verified, and a
 * partially-parsed one checked against partially-rebuilt bytes fails anyway —
 * just with a misleading reason. A member without a role, a role nobody knows
 * and a key nobody writes are refused here, as the gateway refuses them
 * (`ParseGroupStateFields`): a link of an older shape is named, not misread.
 */

import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { requireKnownSuite } from "./cipherSuite";
import { PUBLIC_GROUP_ROLES, type GroupStateLinkFields, type PublicGroupRole } from "./canonical";
import type { SignedGroupStateLink } from "./groupState";

interface WireMember {
  user_id: string;
  account_public_key: string;
  role: PublicGroupRole;
}

interface WireLink {
  /** Also the field after the label in the signed bytes: this copy is the signed one. */
  suite: number;
  conversation_id: string;
  seq: number;
  prev_state_hash: string;
  members: WireMember[];
  /** Base64, or null on every link that is not a succession. */
  proof: string | null;
  author_user_id: string;
  created_at: string;
}

const LINK_KEYS: ReadonlySet<string> = new Set([
  "suite",
  "conversation_id",
  "seq",
  "prev_state_hash",
  "members",
  "proof",
  "author_user_id",
  "created_at",
]);
const MEMBER_KEYS: ReadonlySet<string> = new Set(["user_id", "account_public_key", "role"]);

/** The blob `group-state.publish` stores opaquely. */
export function serializeGroupStateLinkBlob(f: GroupStateLinkFields): string {
  const wire: WireLink = {
    suite: f.suite,
    conversation_id: f.conversationId,
    seq: f.seq,
    prev_state_hash: toBase64(f.prevStateHash),
    members: f.members.map(m => ({
      user_id: m.userId,
      account_public_key: toBase64(m.accountPublicKey),
      role: m.role,
    })),
    proof: f.proof ? toBase64(f.proof) : null,
    author_user_id: f.authorUserId,
    created_at: f.createdAt,
  };
  return JSON.stringify(wire);
}

function requireString(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") {
    throw new Error(`parseGroupStateLinkBlob: ${what} must be a non-empty string`);
  }
  return v;
}

function requireOnlyKeys(o: object, allowed: ReadonlySet<string>, what: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) throw new Error(`parseGroupStateLinkBlob: unknown key ${k} in ${what}`);
  }
}

function requireRole(v: unknown, what: string): PublicGroupRole {
  if (v === undefined) throw new Error(`parseGroupStateLinkBlob: ${what} is missing`);
  if (typeof v !== "string" || !PUBLIC_GROUP_ROLES.has(v)) {
    throw new Error(`parseGroupStateLinkBlob: ${what} is not a known role`);
  }
  return v as PublicGroupRole;
}

/**
 * Rebuild a link from what the server served.
 *
 * `authorSigBase64` arrives in its own field rather than inside the blob — a
 * signature cannot be part of the bytes it signs.
 */
export function parseGroupStateLinkBlob(
  blob: string,
  authorSigBase64: string,
): SignedGroupStateLink {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    throw new Error("parseGroupStateLinkBlob: blob is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("parseGroupStateLinkBlob: blob is not an object");
  }
  const w = raw as Partial<WireLink>;

  // An unknown suite is the reader's fact (`UnsupportedSuiteError`), an absent
  // one an older link's (`MissingSuiteError`): neither is a malformed blob, so
  // the suite is read before anything else is judged.
  const suite = requireKnownSuite(w.suite, "group-state link");
  requireOnlyKeys(raw, LINK_KEYS, "the link");
  // seq 0 is the genesis link, so the bound is >= 0 rather than > 0 — the one
  // place this differs from a roster version, which starts at 1.
  if (!Number.isInteger(w.seq) || (w.seq as number) < 0) {
    throw new Error("parseGroupStateLinkBlob: seq must be a non-negative integer");
  }
  if (!Array.isArray(w.members) || w.members.length === 0) {
    throw new Error("parseGroupStateLinkBlob: members must be a non-empty array");
  }
  // Present on every link, null on all but a succession: an absent key is a link
  // of the role-less shape, never read as "no proof".
  if (!("proof" in w)) {
    throw new Error("parseGroupStateLinkBlob: proof is missing: a link without roles");
  }
  if (w.proof !== null && (typeof w.proof !== "string" || w.proof === "")) {
    throw new Error("parseGroupStateLinkBlob: proof must be null or base64");
  }

  return {
    suite,
    conversationId: requireString(w.conversation_id, "conversation_id"),
    seq: w.seq as number,
    prevStateHash: fromBase64(requireString(w.prev_state_hash, "prev_state_hash")),
    members: w.members.map((m: unknown, i) => {
      if (typeof m !== "object" || m === null || Array.isArray(m)) {
        throw new Error(`parseGroupStateLinkBlob: members[${i}] is not an object`);
      }
      requireOnlyKeys(m, MEMBER_KEYS, `members[${i}]`);
      const wm = m as Partial<WireMember>;
      return {
        userId: requireString(wm.user_id, `members[${i}].user_id`),
        accountPublicKey: fromBase64(
          requireString(wm.account_public_key, `members[${i}].account_public_key`),
        ),
        role: requireRole(wm.role, `members[${i}].role`),
      };
    }),
    proof: w.proof === null ? null : fromBase64(w.proof as string),
    authorUserId: requireString(w.author_user_id, "author_user_id"),
    createdAt: requireString(w.created_at, "created_at"),
    authorSig: fromBase64(requireString(authorSigBase64, "author_sig")),
  };
}

/** A stored or served chain parsed whole, or the first link that does not parse. */
export type ParsedGroupStateChain =
  { ok: true; links: SignedGroupStateLink[] } | { ok: false; atSeq: number; reason: string };

/**
 * Parse a chain, rows in order. A link that does not parse ends it with its
 * position and why, never a throw: a reader over many groups (a drain, a key
 * pull, the signed-prekey purge) must meet one group's bad link as that group's
 * verdict, or a server serving junk for one group stops every other.
 */
export function parseGroupStateChain(
  rows: ReadonlyArray<{ seq?: number; link_blob: string; author_sig: string }>,
): ParsedGroupStateChain {
  const links: SignedGroupStateLink[] = [];
  for (const [i, row] of rows.entries()) {
    try {
      links.push(parseGroupStateLinkBlob(row.link_blob, row.author_sig));
    } catch (err) {
      return {
        ok: false,
        atSeq: typeof row.seq === "number" ? row.seq : i,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { ok: true, links };
}
