/**
 * A roster proof carried by a deposit (deposit kind `0x06`):
 * what lets a contact judge a device of ours it has never seen WITHOUT a door of ours to read
 * our roster through.
 *
 * WHY IT EXISTS. A contact reads our roster only through a door we handed it (never the
 * account plane). When every device of ours is gone (a full recovery), every door we handed died
 * with them, and the new device's first deposit — the hand-over of a new door — names a device
 * the contact's held roster does not list. The contact cannot judge it without a roster read,
 * cannot read without a door, and the door is inside the deposit it cannot judge. The proof
 * breaks that circle: roster links are signed under the account key the contact already pinned
 * and co-signed by the chain rule's authority, so they need no door to be trusted.
 *
 * TWO FORMS, one label:
 *
 *   proof = canonical([ "anchat-roster-proof-v1", "links", link₁, …, linkₙ ])   1 ≤ n ≤ 64
 *   link  = canonical([ roster_blob (UTF-8), account_sig (64), cosig (64) ])
 *
 *   proof = canonical([ "anchat-roster-proof-v1", "door", door_token ])
 *
 * `links`: the chain segment from the version the contact last said it holds (its hand-over's
 * `holds_roster`) to our head, in order — what `door.keys` would serve it after that version.
 * Walked by the ONE chain judge (`judgeServedChain`) under the key the contact pinned; nothing
 * the deposit says replaces the pin.
 *
 * `door`: the segment does not fit the deposit (`DEPOSIT_MAX_CLASSES`): a door of ours handed to
 * the contact (the very door the hand-over carries), which it reads `door.keys` through from the
 * version it holds — the same judge, over the network. Never a silent truncation.
 *
 * The shape is checked by the deposit's own reader (`readRosterHandshakeBody`, mirrored by the
 * Rust peek); the links are parsed here, after the outer open, and refused by name.
 */
import { canonicalBytes, parseCanonical } from "./canonical";
import type { SignedRoster } from "./roster";
import { parseRosterBlob, serializeRosterBlob } from "./rosterWire";
import { toBase64 } from "@/data/crypto/utils/encoding";

export const ROSTER_PROOF_LABEL = "anchat-roster-proof-v1";
/** More links than this is not a segment a deposit carries: the door form is used instead. */
export const ROSTER_PROOF_MAX_LINKS = 64;

const DOOR_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DOOR_TOKEN_MAX = 2048;
const SIG_BYTES = 64;

/** A proof's shape, as the deposit reader checks it: the links still bytes. */
export type RosterProofWire =
  | { form: "links"; links: Uint8Array[] }
  | { form: "door"; doorToken: string };

/** A proof that does not have the shape (the deposit's `DEPOSIT_HINT_MALFORMED`). */
export class RosterProofShapeError extends Error {
  constructor(detail: string) {
    super(`roster proof: ${detail}`);
    this.name = "RosterProofShapeError";
  }
}

/** A link of a `links` proof that is not a roster link (refused after the outer open). */
export class RosterProofMalformedError extends Error {
  readonly code = "ROSTER_PROOF_MALFORMED";
  constructor(detail: string) {
    super(`ROSTER_PROOF_MALFORMED: ${detail}`);
    this.name = "RosterProofMalformedError";
  }
}

const utf8 = (b: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return null;
  }
};

/** Whether `t` is a door token of the gateway's shape (`deposit.ts`'s rule). */
export function isDoorToken(t: string): boolean {
  return t.length <= DOOR_TOKEN_MAX && DOOR_TOKEN.test(t);
}

/** The shape of a proof, read exactly; throws `RosterProofShapeError` on anything else. */
export function readRosterProof(bytes: Uint8Array): RosterProofWire {
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(bytes);
  } catch (err) {
    throw new RosterProofShapeError((err as Error).message);
  }
  if (fields.length < 3) throw new RosterProofShapeError(`${fields.length} fields`);
  if (utf8(fields[0]) !== ROSTER_PROOF_LABEL) throw new RosterProofShapeError("not labelled");
  const form = utf8(fields[1]);
  const items = fields.slice(2);
  if (form === "links") {
    if (items.length > ROSTER_PROOF_MAX_LINKS) {
      throw new RosterProofShapeError(`${items.length} links, past ${ROSTER_PROOF_MAX_LINKS}`);
    }
    if (items.some(l => l.length === 0)) throw new RosterProofShapeError("an empty link");
    return { form, links: items };
  }
  if (form === "door") {
    if (items.length !== 1) throw new RosterProofShapeError(`a door form of ${items.length}`);
    const token = utf8(items[0]);
    if (token === null || !isDoorToken(token)) {
      throw new RosterProofShapeError("the door is not a door token");
    }
    return { form, doorToken: token };
  }
  throw new RosterProofShapeError("an unknown form");
}

/** The `links` proof of a chain segment, in version order. */
export function linksProof(links: readonly SignedRoster[]): Uint8Array {
  if (links.length === 0 || links.length > ROSTER_PROOF_MAX_LINKS) {
    throw new RosterProofShapeError(`a segment of ${links.length} links`);
  }
  const ordered = [...links].sort((a, b) => a.rosterVersion - b.rosterVersion);
  return canonicalBytes([
    ROSTER_PROOF_LABEL,
    "links",
    ...ordered.map(l => canonicalBytes([serializeRosterBlob(l), l.accountSig, l.cosig])),
  ]);
}

/** The `door` proof: a door of ours the contact holds, to read our roster through. */
export function doorProof(doorToken: string): Uint8Array {
  if (!isDoorToken(doorToken)) throw new RosterProofShapeError("the door is not a door token");
  return canonicalBytes([ROSTER_PROOF_LABEL, "door", doorToken]);
}

/**
 * The links of a `links` proof, parsed as roster links of `userId`; `RosterProofMalformedError`
 * names what is not one. Judging them is the chain rule's, never this function's.
 */
export function proofLinks(wire: { links: Uint8Array[] }, userId: string): SignedRoster[] {
  return wire.links.map((bytes, i) => {
    let f: Uint8Array[];
    try {
      f = parseCanonical(bytes);
    } catch (err) {
      throw new RosterProofMalformedError(`link ${i}: ${(err as Error).message}`);
    }
    const blob = f.length === 3 ? utf8(f[0]) : null;
    if (blob === null || f[1].length !== SIG_BYTES || f[2].length !== SIG_BYTES) {
      throw new RosterProofMalformedError(`link ${i} is not a blob and two signatures`);
    }
    let link: SignedRoster;
    try {
      link = parseRosterBlob(blob, toBase64(f[1]), toBase64(f[2]));
    } catch (err) {
      throw new RosterProofMalformedError(`link ${i}: ${(err as Error).message}`);
    }
    if (link.userId !== userId) {
      throw new RosterProofMalformedError(`link ${i} names another account`);
    }
    return link;
  });
}

/** A link as `roster.chain` serves it (the wire `parseRosterChainPage` reads). */
export function wireLinkOf(link: SignedRoster): {
  roster_version: number;
  roster_blob: string;
  account_sig: string;
  cosig: string;
} {
  return {
    roster_version: link.rosterVersion,
    roster_blob: serializeRosterBlob(link),
    account_sig: toBase64(link.accountSig),
    cosig: toBase64(link.cosig),
  };
}
