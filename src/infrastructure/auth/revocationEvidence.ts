/**
 * The evidence an AnChat device attaches when it ends, at the gateway, the
 * session of a device its account removed — and the check the removed device
 * makes of it before it erases itself.
 *
 * WHY. A gateway that says "this device was revoked" is saying it of a phone
 * that holds the account's seed. On the gateway's word alone, a misbehaving
 * gateway could make a healthy phone erase itself. Orama therefore attaches to
 * every `DEVICE_REVOKED` refusal who revoked the device and what proves it
 * (`revocation`): a signature of the revoking DEVICE, which this phone can check
 * only for a device it knows by its Orama id — and the installs of one account
 * do not know each other's — plus whatever the revoker attached for the
 * application, verbatim, up to 16 KiB (`evidence`). This is that attachment.
 *
 * WHAT. A statement signed by the ACCOUNT's key `I_acct` — the one the seed
 * derives, which a phone signing in with that seed derives for itself — that
 * names the removed install by BOTH its ids: the gateway's `did` (the thumbprint
 * of the per-account hardware key the app holds for this account on this
 * install) and the AnChat device id the roster lists as revoked. The gateway
 * cannot make one: it does not hold the seed.
 *
 * WHY NOT THE ROSTER LINK. The first form of this evidence was the roster link
 * that lists the device as revoked. It names the AnChat device id, which lives
 * in the account's database — and a phone removed while it was signed out, or
 * reinstalled, signing in with the seed has no such database: it could not tell
 * the link was about itself, erased nothing, and told the person to remove the
 * account and add it again. The `did` it CAN name on its own: its Keychain/Keystore
 * key gives it. So the check below needs the seed and the hardware key and
 * nothing else; the account's user id and AnChat device id are checked too when
 * the phone knows them, and not otherwise (a null is "not asked", never a match).
 *
 * WHAT IT CANNOT BE USED FOR (the replay story). The signed bytes carry a fixed
 * label and version (`LABEL_DEVICE_REMOVAL`, length-framed like every `I_acct`
 * object, so no roster, credential or other signed structure reads as it), the
 * namespace (one seed signs in to several; a removal in one is nothing in
 * another), the account's user id, the `did`, the AnChat device id, the version
 * of the signer's verified roster (one the chain reached after removing the
 * device: its revoked set lists it, or it was cleared from "Removed" since)
 * and the server time it was signed at.
 *   - onto another account: it verifies under that account's key only;
 *   - onto another namespace NAME, install or AnChat device: each is in the bytes.
 *     The namespace is in the bytes by NAME only, and the same name exists on two
 *     networks (one network's namespace for the development app, another's for the
 *     production app), so the network is NOT in the bytes. What keeps a statement
 *     of one network from meaning anything on the other is the rest of the bytes
 *     and the variant binding: each network's namespace holds its own accounts
 *     (another user id), the two apps are two installs with their own hardware
 *     keys (another `did`), and a build talks to its variant's network alone
 *     (`assertVariantNetwork` in src/config/env.ts, refused in app.config.js and
 *     env-pull too);
 *   - onto the same phone after it was re-admitted: a removed gateway device is
 *     a permanent tombstone (its key never signs in again) and a removed AnChat
 *     id never comes back, so a phone that joins again has a NEW key,
 *     a NEW `did` and a NEW device id, which no old statement names. The
 *     statement states a fact that is true for good, so it has no expiry — an
 *     offline phone must still be able to read it months later.
 * The gateway adds nothing here but custody: it keeps the string with the
 * device's tombstone and serves it verbatim, and it never reads it. The revoke
 * is the namespace's function's (`device.session-ended` → `revoke_device`), run for an active device of the account whose own signature
 * covers the revoked session and not the evidence — so who may attach evidence
 * is "a device of the account", and what makes it believable is the signature
 * inside it, not the channel.
 */

import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import {
  signWithAccountIdentity,
  verifyAccountIdentitySignature,
  type AccountIdentityKeyPair,
} from "@/data/crypto/v2/accountIdentity";
import { requireKnownSuite, suiteRefusalVerdict } from "@/data/crypto/v2/cipherSuite";
import { canonicalDeviceRemoval, type DeviceRemovalFields } from "@/data/crypto/v2/canonical";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { isStrictTime } from "@/data/crypto/v2/strictTime";

/** What the gateway keeps beside a revoked device, at most (Orama: 16 KiB of UTF-8). */
export const MAX_EVIDENCE_BYTES = 16 * 1024;

/** v2: the statement names its cipher suite, and signs it. */
const KIND = "anchat-device-removal-v2";

/** A roster link as the server serves it (the columns the recorded head holds). */
interface WireRosterLink {
  roster_blob: string;
  account_sig: string;
  cosig: string;
}

/** The wire form: exactly these keys, every one signed except `kind` and `sig`. */
interface EvidenceBody {
  kind: typeof KIND;
  /** Signed: the second field of `canonicalDeviceRemoval`. */
  suite: number;
  namespace: string;
  user_id: string;
  /** The gateway's id of the removed install's device. */
  did: string;
  /** The AnChat device id the roster lists as revoked. */
  device_id: string;
  roster_version: number;
  signed_at: string;
  /** `I_acct`'s Ed25519 signature over `canonicalDeviceRemoval`, standard base64. */
  sig: string;
}

const BODY_KEYS = [
  "kind",
  "suite",
  "namespace",
  "user_id",
  "did",
  "device_id",
  "roster_version",
  "signed_at",
  "sig",
] as const;

interface RemovalStatementInput {
  namespace: string;
  userId: string;
  /** The removed install's gateway device id (`did`). */
  gatewayDeviceId: string;
  /** The AnChat device id the install ran under. */
  deviceId: string;
  /** The recorded head of the roster chain, which does not list `deviceId` as a device that stands. */
  head: WireRosterLink;
  /**
   * Where this device's verified state records the removal: the head's own
   * revoked set (`in-head`), or — once "clear revoked entry" took it off the
   * head's list — the account's cumulative revoked set, which only grows and
   * only from links the chain rule accepted (`cleared`, `roster_revoked_ids`).
   * The removal stays a fact of the chain either way; a cleared one cannot be
   * read off the head, so the caller says which record it rests on.
   */
  removal: "in-head" | "cleared";
  /** Server time, in the one spelling (`formatStrictTime`). */
  signedAt: string;
}

/**
 * The evidence for the removal of `deviceId`, run under `gatewayDeviceId`:
 * signed by the account. Throws when the recorded roster head lists the device
 * as one that stands, says `in-head` and does not list it as revoked, or is not
 * this account's — this device never signs a removal its own verified roster
 * does not record — or when the result does not fit what the gateway keeps.
 * Never an evidence that proves nothing or is cut short. The statement's
 * `roster_version` is the head's: a version the chain reached after removing
 * the device, whether its revoked set still lists it or it was cleared since.
 */
export function encodeRemovalEvidence(
  input: RemovalStatementInput,
  accountIdentity: AccountIdentityKeyPair,
): string {
  const link = parseRosterBlob(input.head.roster_blob, input.head.account_sig, input.head.cosig);
  if (link.userId !== input.userId) {
    throw new Error("revocation evidence: the recorded roster is of another account");
  }
  // A device id in any revoked set of the chain is never active again: a head that lists it as standing is a contradiction of the
  // record the caller rests on, never a removal to vouch for.
  if (link.devices.some(d => d.deviceId === input.deviceId)) {
    throw new Error(
      `revocation evidence: the roster v${link.rosterVersion} lists ${input.deviceId} as a device that stands`,
    );
  }
  if (input.removal === "in-head" && !link.revoked.some(r => r.deviceId === input.deviceId)) {
    throw new Error(
      `revocation evidence: the roster v${link.rosterVersion} does not list ${input.deviceId} as revoked`,
    );
  }
  if (!input.gatewayDeviceId) {
    throw new Error("revocation evidence: no gateway device id to name");
  }
  const fields: DeviceRemovalFields = {
    // The suite of the chain whose head records the removal.
    suite: link.suite,
    namespace: input.namespace,
    userId: input.userId,
    gatewayDeviceId: input.gatewayDeviceId,
    deviceId: input.deviceId,
    rosterVersion: link.rosterVersion,
    signedAt: input.signedAt,
  };
  if (!isStrictTime(fields.signedAt)) {
    throw new Error(`revocation evidence: ${fields.signedAt} is not a strict time`);
  }
  const sig = signWithAccountIdentity(canonicalDeviceRemoval(fields), accountIdentity);
  const body: EvidenceBody = {
    kind: KIND,
    suite: fields.suite,
    namespace: fields.namespace,
    user_id: fields.userId,
    did: fields.gatewayDeviceId,
    device_id: fields.deviceId,
    roster_version: fields.rosterVersion,
    signed_at: fields.signedAt,
    sig: toBase64(sig),
  };
  const text = JSON.stringify(body);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_EVIDENCE_BYTES) {
    throw new Error(
      `revocation evidence: ${bytes} bytes is over the ${MAX_EVIDENCE_BYTES} the gateway keeps`,
    );
  }
  return text;
}

/**
 * Why a statement did not hold. `absent`: the revoker attached nothing for the
 * application (an operator's or a function's revoke, or an older one) — no
 * claim was made. `invalid`: something WAS attached, claiming to be the
 * account's statement, and it is not — the one case that is a fault of the
 * party that served it.
 */
export type EvidenceVerdict =
  | {
      ok: true;
      /** What the statement says, for the log. */
      statement: { deviceId: string; rosterVersion: number; signedAt: string };
      /** Whether the statement's user id / AnChat device id were compared with this phone's own. */
      checked: { userId: boolean; deviceId: boolean };
    }
  | { ok: false; kind: "absent" | "invalid"; reason: string }
  /**
   * The statement names a cipher suite this build does not know. A fact about
   * the READER, not a fault of whoever served it: it is not `invalid` (which
   * accuses the gateway), and it is never acted on.
   */
  | { ok: false; kind: "unsupported-suite"; reason: string };

/** What this phone knows of itself, with no database. */
export interface OwnIdentityForRemoval {
  namespace: string;
  /** The gateway id of this install's device key, from the Keychain/Keystore key. */
  gatewayDeviceId: string;
  /** `I_acct` derived from the seed this phone signs in with. */
  accountPublicKey: Uint8Array;
  /**
   * The account's user id when this phone knows it without a database (the
   * signed-in store, the device registry); null when it does not. A null is
   * not compared, and the verdict says so (`checked.userId`).
   */
  userId: string | null;
  /** This install's AnChat device id when the account's database is open; null otherwise (not compared). */
  deviceId: string | null;
}

const invalid = (reason: string): EvidenceVerdict => ({ ok: false, kind: "invalid", reason });

/**
 * Does `evidence` prove that THIS install was removed by its account? Never
 * throws: a malformed, truncated or oversized evidence is a verdict.
 */
export function verifyRemovalEvidence(
  evidence: string | null,
  own: OwnIdentityForRemoval,
): EvidenceVerdict {
  if (evidence === null || evidence === "") {
    return { ok: false, kind: "absent", reason: "no evidence attached" };
  }
  // The gateway keeps at most 16 KiB; more than that was never kept. Checked
  // before the parse, so a hostile gateway cannot make the phone read megabytes.
  if (evidence.length > MAX_EVIDENCE_BYTES) {
    return invalid(`the evidence is over the ${MAX_EVIDENCE_BYTES} bytes the gateway keeps`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(evidence);
  } catch {
    return invalid("the evidence is not JSON (cut short, or not ours)");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid("the evidence is not a removal statement");
  }
  const body = parsed as Record<string, unknown>;
  if (body.kind !== KIND) return invalid("the evidence is not a removal statement");
  // The suite first, so it is named whatever else is wrong with the statement.
  try {
    requireKnownSuite(body.suite, "removal statement");
  } catch (err) {
    const refusal = suiteRefusalVerdict(err);
    if (refusal === null) throw err;
    // Only a suite this build does not know is the reader's fact; every other refusal of the
    // registry is a statement no build makes.
    return refusal.kind === "unsupported"
      ? { ok: false, kind: "unsupported-suite", reason: refusal.error.message }
      : invalid(refusal.error.message);
  }
  // Exactly the signed fields: a key the signature does not cover is a key
  // someone could hang a meaning on.
  const keys = Object.keys(body);
  if (keys.length !== BODY_KEYS.length || !BODY_KEYS.every(k => k in body)) {
    return invalid("the removal statement has missing or unsigned fields");
  }
  if (
    typeof body.namespace !== "string" ||
    typeof body.user_id !== "string" ||
    typeof body.did !== "string" ||
    typeof body.device_id !== "string" ||
    typeof body.signed_at !== "string" ||
    typeof body.sig !== "string" ||
    typeof body.roster_version !== "number" ||
    !Number.isSafeInteger(body.roster_version) ||
    body.roster_version < 1 ||
    body.device_id === "" ||
    !isStrictTime(body.signed_at)
  ) {
    return invalid("a field of the removal statement is malformed");
  }
  if (body.namespace !== own.namespace) {
    return invalid("the statement is for another namespace");
  }
  if (body.did !== own.gatewayDeviceId) {
    return invalid("the statement names another gateway device than this install's");
  }
  if (own.userId !== null && body.user_id !== own.userId) {
    return invalid("the statement is of another account");
  }
  if (own.deviceId !== null && body.device_id !== own.deviceId) {
    return invalid("the statement names another AnChat device than this install's");
  }
  // `fromBase64` forgives what is not base64; the round trip does not, so one
  // signature has one spelling.
  const signature = fromBase64(body.sig);
  if (signature.length !== 64 || toBase64(signature) !== body.sig) {
    return invalid("the statement's signature is not 64 bytes of canonical base64");
  }
  let bytes: Uint8Array;
  try {
    bytes = canonicalDeviceRemoval({
      suite: body.suite as number,
      namespace: body.namespace,
      userId: body.user_id,
      gatewayDeviceId: body.did,
      deviceId: body.device_id,
      rosterVersion: body.roster_version,
      signedAt: body.signed_at,
    });
  } catch (err) {
    return invalid(err instanceof Error ? err.message : String(err));
  }
  if (!verifyAccountIdentitySignature(bytes, signature, own.accountPublicKey)) {
    return invalid("the statement's signature does not verify under this account's key");
  }
  return {
    ok: true,
    statement: {
      deviceId: body.device_id,
      rosterVersion: body.roster_version,
      signedAt: body.signed_at,
    },
    checked: { userId: own.userId !== null, deviceId: own.deviceId !== null },
  };
}
