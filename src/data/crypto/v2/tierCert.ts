/**
 * The tier certificate: a fact the namespace
 * signed about an account's plan, carried in a group link so every member can
 * judge a Free-tier rule with nobody online.
 *
 * WHY IT EXISTS. On main the server knows the group and refuses a sixth member
 * of a Free owner's group, a Free admin, a Free account's screenshot block.
 * The server never sees a private group, so the same rules become
 * chain-validity rules every member checks (`groupRules.ts`). A rule about a
 * plan needs a witness the member cannot forge: this is it. The server learns
 * nothing new by issuing one: it already resolves the tier, and the tier is
 * already visible to the account's contacts.
 *
 *   TierCert = canonical("anchat-tier-cert-v1", suite, user_id, tier,
 *                        valid_from, valid_until) ‖ Ed25519(namespace tier key)
 *
 * The bytes are pinned: times are strict ISO
 * with milliseconds (`strictTime.ts`, the link's own `createdAt` form), tiers
 * the exact strings FREE / PREMIUM / VIP, the signature the last 64 bytes over
 * the canonical body directly (the label is inside it, no extra prefix), and
 * `valid_until` is `valid_from` + 7 days exactly, so a downgrade is visible
 * within a week and a certificate cannot be hoarded. Wherever the certificate
 * travels as text it is base64url without padding (`encodeTierCertB64`).
 *
 * THIS FILE ONLY VERIFIES. The issuer is the server's; the tests sign with
 * a test key. The public key is pinned per namespace by the caller
 * (the config overlay's `keys/tierKeys.json`, the intro-keys pattern): a per-user key is
 * refused by the pin, never by anything in here.
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { parseStrictTime } from "./strictTime";
import { fromBase64UrlExact, toBase64Url } from "@/data/crypto/utils/encoding";
import { requireKnownSuite } from "./cipherSuite";
import { verifyEd25519Strict } from "./ed25519Strict";

const LABEL_TIER_CERT = "anchat-tier-cert-v1";

export const TIER_CERT_SIGNATURE_BYTES = 64;
/** A certificate lives exactly a week: the server renews it for the account's primary device. */
export const TIER_CERT_LIFETIME_MS = 7 * 24 * 3600 * 1000;

export type CertTier = "FREE" | "PREMIUM" | "VIP";
const TIERS: ReadonlySet<string> = new Set(["FREE", "PREMIUM", "VIP"]);

export interface TierCert {
  suite: number;
  userId: string;
  tier: CertTier;
  /** Strict ISO time. */
  validFrom: string;
  /** Strict ISO time, exactly `TIER_CERT_LIFETIME_MS` after `validFrom`. */
  validUntil: string;
  /** Ed25519 over `tierCertBody`, by the namespace's tier key. */
  sig: Uint8Array;
}

/** What the namespace key signs. */
export function tierCertBody(c: Omit<TierCert, "sig">): Uint8Array {
  return canonicalBytes([
    LABEL_TIER_CERT,
    requireKnownSuite(c.suite, "tier certificate"),
    c.userId,
    c.tier,
    c.validFrom,
    c.validUntil,
  ]);
}

/** `canonical(body) ‖ sig`, the wire form the spec pins. */
export function encodeTierCert(c: TierCert): Uint8Array {
  if (c.sig.length !== TIER_CERT_SIGNATURE_BYTES) {
    throw new Error("encodeTierCert: signature must be 64 bytes");
  }
  const body = tierCertBody(c);
  const out = new Uint8Array(body.length + c.sig.length);
  out.set(body, 0);
  out.set(c.sig, body.length);
  return out;
}

/**
 * Read a certificate back, strictly: the exact frames, the exact label, a tier
 * of the three, strict times. A wrong shape throws; whether it is VALID is
 * `verifyTierCert`'s.
 */
export function decodeTierCert(bytes: Uint8Array): TierCert {
  if (bytes.length <= TIER_CERT_SIGNATURE_BYTES) throw new Error("tier cert: too short");
  const split = bytes.length - TIER_CERT_SIGNATURE_BYTES;
  const fields = parseCanonical(bytes.slice(0, split));
  if (fields.length !== 6) throw new Error("tier cert: wrong field count");
  const dec = new TextDecoder("utf-8", { fatal: true });
  if (dec.decode(fields[0]) !== LABEL_TIER_CERT) throw new Error("tier cert: wrong label");
  const suiteText = dec.decode(fields[1]);
  if (!/^[1-9][0-9]*$/.test(suiteText)) throw new Error("tier cert: suite is not an integer");
  const tier = dec.decode(fields[3]);
  if (!TIERS.has(tier)) throw new Error("tier cert: unknown tier");
  const cert: TierCert = {
    suite: Number(suiteText),
    userId: dec.decode(fields[2]),
    tier: tier as CertTier,
    validFrom: dec.decode(fields[4]),
    validUntil: dec.decode(fields[5]),
    sig: bytes.slice(split),
  };
  // Re-encoding must give the bytes read: one spelling per certificate, so two
  // encodings of one fact can never be two certificates.
  const again = encodeTierCert(cert);
  if (again.length !== bytes.length || again.some((v, i) => v !== bytes[i])) {
    throw new Error("tier cert: not in canonical form");
  }
  return cert;
}

export function encodeTierCertB64(c: TierCert): string {
  return toBase64Url(encodeTierCert(c));
}

export function decodeTierCertB64(text: string): TierCert {
  // The length is not known in advance, so ask for the decoded size the text implies.
  const len = Math.floor((text.length * 3) / 4);
  const bytes = fromBase64UrlExact(text, len);
  if (!bytes) throw new Error("tier cert: not base64url");
  return decodeTierCert(bytes);
}

export type TierCertVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: "bad-lifetime" | "not-yet-valid" | "expired" | "bad-signature" | "no-key";
    };

/**
 * Whether `cert` holds at `atMs`, under the namespace key: `valid_from ≤ at <
 * valid_until`. `atMs` is the time of the LINK carrying it (its `createdAt`),
 * never the reader's clock: a chain read in a year must judge each link as it
 * stood, or the one valid history would turn invalid by itself.
 */
export function verifyTierCert(
  cert: TierCert,
  namespaceKey: Uint8Array | null,
  atMs: number,
): TierCertVerdict {
  if (!namespaceKey) return { ok: false, reason: "no-key" };
  let from: number;
  let until: number;
  try {
    from = parseStrictTime(cert.validFrom, "valid_from");
    until = parseStrictTime(cert.validUntil, "valid_until");
  } catch {
    return { ok: false, reason: "bad-lifetime" };
  }
  if (until - from !== TIER_CERT_LIFETIME_MS) return { ok: false, reason: "bad-lifetime" };
  if (atMs < from) return { ok: false, reason: "not-yet-valid" };
  if (atMs >= until) return { ok: false, reason: "expired" };
  if (!verifyEd25519Strict(cert.sig, tierCertBody(cert), namespaceKey)) {
    return { ok: false, reason: "bad-signature" };
  }
  return { ok: true };
}

/** A paid tier: the only thing every T-* rule asks of a certificate. */
export function isPaidTier(tier: CertTier): boolean {
  return tier === "PREMIUM" || tier === "VIP";
}
