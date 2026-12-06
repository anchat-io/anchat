/**
 * What an Android key attestation chain says, read on the phone.
 *
 * The gateway refuses a chain with ATTESTATION_INVALID and keeps WHICH check
 * refused it to its own log (Orama core/pkg/gateway/handlers/attest/errors.go:
 * naming the check to a forger is a guide), so the app's log held one code for
 * fifteen different facts: a root Google does not sign, a revoked serial, a
 * security level, a boot state, a tag out of order. A phone that could not
 * attest (the Solana Seeker) could not say why. This reads the same facts the
 * verifier reads (Orama core/pkg/attest/android: chain.go, keydescription.go,
 * verify.go) and judges NONE of them: the verifier's verdict stays the
 * gateway's, and a second copy of its rules here would drift from it.
 *
 * Pure: the chain in, the facts out. A chain that is not DER throws; a refusal
 * is logged with its facts, never with a guess about them.
 */

import { Buffer } from "buffer";
import { sha256 } from "@/data/crypto/core";

/** The key attestation extension of a leaf certificate. */
const OID_KEY_DESCRIPTION = "1.3.6.1.4.1.11129.2.1.17";

const RDN_NAMES: Record<string, string> = {
  "2.5.4.3": "CN",
  "2.5.4.5": "serialNumber",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "2.5.4.6": "C",
};

/** AuthorizationList tags the verifier reads (KeyMint Tag.aidl, type bits masked off). */
const TAG_ROOT_OF_TRUST = 704;
const TAG_OS_VERSION = 705;
const TAG_OS_PATCH_LEVEL = 706;
const TAG_APPLICATION_ID = 709;
const TAG_VENDOR_PATCH_LEVEL = 718;
const TAG_BOOT_PATCH_LEVEL = 719;

type SecurityLevelName = "software" | "tee" | "strongbox";
type BootStateName = "verified" | "self_signed" | "unverified" | "failed";

interface CertFacts {
  subject: string;
  issuer: string;
  not_before: string;
  not_after: string;
  /** Lowercase hex, no leading zeros: how Google's revocation list keys a certificate. */
  serial: string;
  /** SHA-256 of the DER SubjectPublicKeyInfo: how the verifier pins its roots. */
  spki_sha256: string;
  /** Whether this certificate carries the key attestation extension (only the leaf may). */
  key_description: boolean;
}

interface KeyDescriptionFacts {
  attestation_version: number;
  attestation_security_level: SecurityLevelName;
  key_mint_version: number;
  key_mint_security_level: SecurityLevelName;
  /** The chain's challenge equals the binding the key was asked to attest. */
  challenge_matches: boolean;
  software_tags: number[];
  hardware_tags: number[];
  /** Both lists in strictly ascending tag order, as the verifier requires. */
  tags_ascending: boolean;
  packages: string[];
  /** Lowercase hex SHA-256 digests of the signing certificates. */
  signing_digests: string[];
  device_locked: boolean | null;
  boot_state: BootStateName | null;
  boot_key_sha256: string | null;
  os_version: number | null;
  os_patch_level: number | null;
  vendor_patch_level: number | null;
  boot_patch_level: number | null;
}

interface ChainFacts {
  length: number;
  certs: CertFacts[];
  /** The leaf's key description, null when the leaf carries none. */
  leaf: KeyDescriptionFacts | null;
}

interface Tlv {
  /** Context-specific tag number, or the universal tag of a universal element. */
  tag: number;
  cls: number;
  constructed: boolean;
  /** Offsets of the element's whole encoding and of its content. */
  from: number;
  start: number;
  end: number;
}

function fail(what: string): never {
  throw new Error(`attestation chain: ${what}`);
}

function readTlv(b: Uint8Array, at: number, limit: number): Tlv {
  if (at >= limit) fail("truncated element");
  const id = b[at];
  let p = at + 1;
  let tag = id & 0x1f;
  if (tag === 0x1f) {
    tag = 0;
    for (let i = 0; ; i++) {
      if (i === 5 || p >= limit) fail("bad high-tag-number identifier");
      const d = b[p++];
      tag = tag * 128 + (d & 0x7f);
      if ((d & 0x80) === 0) break;
    }
  }
  if (p >= limit) fail("truncated length");
  let len = b[p++];
  if (len & 0x80) {
    const octets = len & 0x7f;
    if (octets === 0 || octets > 3 || p + octets > limit) fail("unsupported length");
    len = 0;
    for (let i = 0; i < octets; i++) len = len * 256 + b[p++];
  }
  if (p + len > limit) fail("element runs past its parent");
  return { tag, cls: id >> 6, constructed: (id & 0x20) !== 0, from: at, start: p, end: p + len };
}

/** The elements directly inside `parent`. */
function children(b: Uint8Array, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let p = parent.start; p < parent.end;) {
    const t = readTlv(b, p, parent.end);
    out.push(t);
    p = t.end;
  }
  return out;
}

function content(b: Uint8Array, t: Tlv): Uint8Array {
  return b.subarray(t.start, t.end);
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

function oid(b: Uint8Array, t: Tlv): string {
  const c = content(b, t);
  if (c.length === 0) fail("empty OID");
  const parts: number[] = [Math.floor(c[0] / 40), c[0] % 40];
  let v = 0;
  for (let i = 1; i < c.length; i++) {
    v = v * 128 + (c[i] & 0x7f);
    if ((c[i] & 0x80) === 0) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join(".");
}

function integer(b: Uint8Array, t: Tlv): number {
  const c = content(b, t);
  if (c.length === 0 || c.length > 6) fail("INTEGER does not fit");
  let v = 0;
  for (const byte of c) v = v * 256 + byte;
  return v;
}

function text(b: Uint8Array, t: Tlv): string {
  return Buffer.from(content(b, t)).toString("utf8");
}

function time(b: Uint8Array, t: Tlv): string {
  const s = text(b, t);
  const m = /^(\d{2}|\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) fail(`time ${s} is not UTCTime or GeneralizedTime`);
  let year = m[1];
  if (year.length === 2) year = `${Number(year) >= 50 ? "19" : "20"}${year}`;
  return `${year}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

function name(b: Uint8Array, t: Tlv): string {
  const parts: string[] = [];
  for (const rdn of children(b, t)) {
    for (const atv of children(b, rdn)) {
      const [type, value] = children(b, atv);
      if (!type || !value) fail("malformed name");
      const o = oid(b, type);
      parts.push(`${RDN_NAMES[o] ?? o}=${text(b, value)}`);
    }
  }
  return parts.join(",");
}

function securityLevel(n: number): SecurityLevelName {
  if (n === 0) return "software";
  if (n === 1) return "tee";
  if (n === 2) return "strongbox";
  return fail(`unknown security level ${n}`);
}

function bootState(n: number): BootStateName {
  if (n === 0) return "verified";
  if (n === 1) return "self_signed";
  if (n === 2) return "unverified";
  if (n === 3) return "failed";
  return fail(`unknown verified boot state ${n}`);
}

interface AuthList {
  tags: number[];
  ascending: boolean;
  fields: Map<number, Tlv>;
}

function authorizationList(b: Uint8Array, t: Tlv): AuthList {
  const list: AuthList = { tags: [], ascending: true, fields: new Map() };
  for (const e of children(b, t)) {
    if (e.cls !== 2 || !e.constructed) fail("an authorization list holds a non-[n] element");
    if (list.tags.length > 0 && e.tag <= list.tags[list.tags.length - 1]) list.ascending = false;
    list.tags.push(e.tag);
    const [inner] = children(b, e);
    if (inner) list.fields.set(e.tag, inner);
  }
  return list;
}

function optionalInt(b: Uint8Array, list: AuthList, tag: number): number | null {
  const t = list.fields.get(tag);
  return t ? integer(b, t) : null;
}

function keyDescription(b: Uint8Array, ext: Tlv, binding: Uint8Array): KeyDescriptionFacts {
  const seq = children(b, ext);
  if (seq.length !== 8) fail(`the key description has ${seq.length} fields, not 8`);
  const [version, attLevel, kmVersion, kmLevel, challenge, , software, hardware] = seq;
  const sw = authorizationList(b, software);
  const hw = authorizationList(b, hardware);

  const rootTlv = hw.fields.get(TAG_ROOT_OF_TRUST);
  let locked: boolean | null = null;
  let state: BootStateName | null = null;
  let bootKey: string | null = null;
  if (rootTlv) {
    const [key, lock, st] = children(b, rootTlv);
    if (!key || !lock || !st) fail("the root of trust lacks its first three fields");
    bootKey = hex(sha256(content(b, key)));
    locked = content(b, lock)[0] !== 0;
    state = bootState(integer(b, st));
  }

  const packages: string[] = [];
  const digests: string[] = [];
  const appId = sw.fields.get(TAG_APPLICATION_ID);
  if (appId) {
    const [inner] = children(b, appId);
    const [pkgs, sigs] = children(b, inner);
    for (const p of children(b, pkgs)) {
      const [pkgName] = children(b, p);
      packages.push(text(b, pkgName));
    }
    for (const d of children(b, sigs)) digests.push(hex(content(b, d)));
  }

  return {
    attestation_version: integer(b, version),
    attestation_security_level: securityLevel(integer(b, attLevel)),
    key_mint_version: integer(b, kmVersion),
    key_mint_security_level: securityLevel(integer(b, kmLevel)),
    challenge_matches: Buffer.from(content(b, challenge)).equals(Buffer.from(binding)),
    software_tags: sw.tags,
    hardware_tags: hw.tags,
    tags_ascending: sw.ascending && hw.ascending,
    packages,
    signing_digests: digests,
    device_locked: locked,
    boot_state: state,
    boot_key_sha256: bootKey,
    os_version: optionalInt(b, hw, TAG_OS_VERSION),
    os_patch_level: optionalInt(b, hw, TAG_OS_PATCH_LEVEL),
    vendor_patch_level: optionalInt(b, hw, TAG_VENDOR_PATCH_LEVEL),
    boot_patch_level: optionalInt(b, hw, TAG_BOOT_PATCH_LEVEL),
  };
}

function certificate(
  der: Uint8Array,
  binding: Uint8Array,
): { cert: CertFacts; description: KeyDescriptionFacts | null } {
  const root = readTlv(der, 0, der.length);
  if (root.end !== der.length) fail("a certificate has trailing bytes");
  const [tbsTlv] = children(der, root);
  if (!tbsTlv) fail("a certificate has no TBSCertificate");
  const tbs = children(der, tbsTlv);
  // [0] version is optional in X.509 v1, always present in an attestation chain.
  const o = tbs[0].cls === 2 ? 1 : 0;
  const [serial, , issuer, validity, subject, spki] = tbs.slice(o);
  if (!serial || !issuer || !validity || !subject || !spki) fail("a TBSCertificate is incomplete");
  const [notBefore, notAfter] = children(der, validity);

  let ext: Tlv | null = null;
  const extensions = tbs.slice(o + 6).find(t => t.cls === 2 && t.tag === 3);
  if (extensions) {
    const [list] = children(der, extensions);
    for (const e of children(der, list)) {
      const [id, ...rest] = children(der, e);
      if (oid(der, id) !== OID_KEY_DESCRIPTION) continue;
      // extnValue is the last element, an OCTET STRING holding the DER.
      const value = rest[rest.length - 1];
      ext = readTlv(der, value.start, value.end);
    }
  }

  const cert: CertFacts = {
    subject: name(der, subject),
    issuer: name(der, issuer),
    not_before: time(der, notBefore),
    not_after: time(der, notAfter),
    serial: hex(content(der, serial)).replace(/^0+(?=.)/, ""),
    spki_sha256: hex(sha256(der.subarray(spki.from, spki.end))),
    key_description: ext !== null,
  };
  return { cert, description: ext ? keyDescription(der, ext, binding) : null };
}

/**
 * The facts of `chain` (each certificate DER in standard base64, leaf first,
 * as `attestAndroidKey` returns it) against the `binding` (base64) the key was
 * asked to attest.
 */
export function attestationChainFacts(chain: readonly string[], binding: string): ChainFacts {
  const expected = new Uint8Array(Buffer.from(binding, "base64"));
  const parsed = chain.map(c => certificate(new Uint8Array(Buffer.from(c, "base64")), expected));
  return {
    length: parsed.length,
    certs: parsed.map(p => p.cert),
    leaf: parsed.length > 0 ? parsed[0].description : null,
  };
}
