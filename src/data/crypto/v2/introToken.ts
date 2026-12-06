/**
 * Intro tokens: what a stranger spends on a first deposit
 * through an intro door, issued blindly so the server cannot tie the spend to
 * the account it issued to.
 *
 * RFC 9497 POPRF mode (0x02), ristretto255-SHA512, in the native core
 * (`poprf.rs`); nothing here computes a group operation.
 * The server holds ONE ROOT key per purpose and the month is the POPRF's public
 * info: `"anchat-intro-key-v1:" ‖ decimal(YYYYMM)` (`"anchat-lookup-key-v1:"` for
 * lookup tokens). The client blinds a batch of fresh inputs under the info it
 * chose, the server (`intro-issue`, `serverless/introvoprf`) evaluates them
 * under its root tweaked by that info and proves in one DLEQ proof that it did,
 * and the client checks that proof against the tweaked key it computes itself
 * from the root PINNED in this build (the config overlay's `keys/introKeys.json`,
 * imported as `@deployment/introKeys`) and the info,
 * before any token exists. An answer under another root, or under the right root
 * and another month, does not verify.
 *
 * PURPOSES, roots and budgets: an INTRO token pays for a
 * first deposit through an intro door; a LOOKUP token pays for one private
 * directory lookup (`directory.evaluate` + `directory.find`); a LINK token opens
 * a device link's relay. Same construction, a separate root per purpose (all
 * from `INTRO_OPRF_SEED`), a separate info and input label, and
 * `intro.issue { purpose }` issues each from its own daily batch, so looking
 * someone up never spends what the first deposit to them needs. A token of one
 * root is never accepted for another. A VERIFY token (a background
 * @handle check) has its own budget and wallet rows but the LOOKUP root: its
 * label, info and pin are the lookup ones (`tokenRootPurpose`, the one map).
 *
 * The pin is one root per purpose per namespace, named by its key id (the first
 * 8 bytes of SHA-256 of the public key, hex); an answer names the root it was
 * evaluated under, and one this build does not pin is refused by name. The
 * month is chosen from the server clock; a month the server says is not its
 * current one is taken from its refusal ONCE, and only when it is the device's
 * own server-clock month or one next to it (`correctedIntroKeyEpoch`): with no
 * per-month pin left to bound it, that check is what stops a server from
 * steering one device onto a month nobody else uses.
 *
 * What the server learns at issuance: the account, its tier, the count, the day,
 * and the blinded elements, which are uniform whatever the inputs, even to an
 * unbounded server (RFC 9497 §7.1, "Unconditional input secrecy"). At redemption
 * it sees `e`, `t`, `y` and the door: it can count spends per intro door, never
 * link a spend to an issuance. The proof stops a per-user key; the pinned root,
 * the same in every copy of the app, makes a split view detectable.
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../../../config/deploymentPins.d.ts" />
import introKeys from "@deployment/introKeys";
import { NAMESPACE_ID } from "@/shared/oramaNetwork";

import {
  CryptoCoreError,
  CryptoProofError,
  introTokenInput,
  lookupTokenInput,
  poprfBlind,
  poprfFinalizeBatch,
  randomBytes,
  sha256,
} from "../core";
import { fromBase64, toBase64, toHex } from "../utils/encoding";

export const INTRO_TOKEN_NONCE_BYTES = 32;
export const VOPRF_ELEMENT_BYTES = 32;
export const VOPRF_OUTPUT_BYTES = 64;
export const VOPRF_PROOF_BYTES = 64;
/** The core's bound on one issuance (the largest day's budget is 60). */
export const INTRO_MAX_BATCH = 64;

/**
 * A ROOT the server issues under, and a pin file names: a first deposit's, a
 * private lookup's, or a device link's relay's (`link.relay open`, so
 * the rendezvous names no account). Each has its own input label, info and pin.
 */
export type TokenRootPurpose = "intro" | "lookup" | "link";
export const TOKEN_ROOT_PURPOSES: readonly TokenRootPurpose[] = ["intro", "lookup", "link"];

/**
 * What a token in the WALLET pays for: a root purpose, or `verify` —
 * a background @handle confirmation (`verifyHandle`). A verify token is issued
 * from its own day's budget (`intro.issue { purpose: "verify" }`) under the
 * LOOKUP root, so it is a lookup token when it is spent (`directory.evaluate`
 * cannot tell a check from a search); the wallet keeps it apart so the checks a
 * screen runs never spend the person's searches. Never a pin-file purpose.
 */
export type TokenPurpose = TokenRootPurpose | "verify";
export const TOKEN_PURPOSES: readonly TokenPurpose[] = ["intro", "lookup", "verify", "link"];

/** The ONE map from a wallet purpose to the root it is issued under: its input label, info and pin. */
const ROOT_OF: Record<TokenPurpose, TokenRootPurpose> = {
  intro: "intro",
  lookup: "lookup",
  verify: "lookup",
  link: "link",
};

/** The root a wallet purpose is issued under (`verify` → `lookup`; the others themselves). */
export function tokenRootPurpose(purpose: TokenPurpose): TokenRootPurpose {
  return ROOT_OF[purpose];
}

/** The POPRF info prefix of each root; the month follows in decimal. Protocol labels. */
export const TOKEN_INFO_PREFIX: Record<TokenRootPurpose, string> = {
  intro: "anchat-intro-key-v1:",
  lookup: "anchat-lookup-key-v1:",
  link: "anchat-link-key-v1:",
};

/**
 * The link token's input label (`introvoprf.LinkTokenLabel`). The
 * intro and lookup inputs are built by the native core; the link input is the
 * same construction, `label ‖ u32be(key_epoch) ‖ t`, built here (no native
 * change), and its length (56) is held to the server's by the vectors.
 */
export const LINK_TOKEN_LABEL = "anchat-link-token-v1";

/** A key id is the first 8 bytes of SHA-256(public key), as 16 lowercase hex characters. */
export const KEY_ID_BYTES = 8;

export type IntroTokenRefusal =
  /** This build pins no intro root for the namespace: no request is sent. */
  | "INTRO_KEY_NOT_PINNED"
  /** This build pins no LOOKUP root for the namespace: no request is sent. */
  | "LOOKUP_KEY_NOT_PINNED"
  /** The answer names an intro root (`key_id`) this build does not pin. */
  | "INTRO_KEY_ID_UNKNOWN"
  /** The answer names a lookup root this build does not pin. */
  | "LOOKUP_KEY_ID_UNKNOWN"
  /** This build pins no LINK root for the namespace: no request is sent. */
  | "LINK_KEY_NOT_PINNED"
  /** The answer names a link root this build does not pin. */
  | "LINK_KEY_ID_UNKNOWN"
  /** A link issuance's answer whose proof does not verify under the pinned link root. */
  | "LINK_PROOF_INVALID"
  /** The answer decoded and its proof does not verify under the pinned root and the month's info. */
  | "INTRO_PROOF_INVALID"
  /** A lookup issuance's answer whose proof does not verify under the pinned lookup root. */
  | "LOOKUP_PROOF_INVALID"
  /** The answer does not have the shape of an answer to this request. */
  | "INTRO_ANSWER_MALFORMED"
  /** `introKeys.json` itself is not a pin list: a defect of the build. */
  | "INTRO_KEY_LIST_MALFORMED"
  /**
   * The server's `INTRO_EPOCH_MISMATCH` named a month that is not this device's
   * server-clock month or one next to it: not taken, so a server cannot steer
   * one device onto a month nobody else uses.
   */
  | "INTRO_EPOCH_IMPLAUSIBLE";

const NOT_PINNED: Record<TokenRootPurpose, IntroTokenRefusal> = {
  intro: "INTRO_KEY_NOT_PINNED",
  lookup: "LOOKUP_KEY_NOT_PINNED",
  link: "LINK_KEY_NOT_PINNED",
};
const KEY_ID_UNKNOWN: Record<TokenRootPurpose, IntroTokenRefusal> = {
  intro: "INTRO_KEY_ID_UNKNOWN",
  lookup: "LOOKUP_KEY_ID_UNKNOWN",
  link: "LINK_KEY_ID_UNKNOWN",
};
const PROOF_INVALID: Record<TokenRootPurpose, IntroTokenRefusal> = {
  intro: "INTRO_PROOF_INVALID",
  lookup: "LOOKUP_PROOF_INVALID",
  link: "LINK_PROOF_INVALID",
};

export class IntroTokenError extends Error {
  readonly code: IntroTokenRefusal;
  readonly reason?: string;
  constructor(code: IntroTokenRefusal, reason?: string) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "IntroTokenError";
    this.code = code;
    this.reason = reason;
  }
}

export interface IntroToken {
  /** Which key it was issued under, and so what it pays for. */
  purpose: TokenPurpose;
  /** The key month, `YYYYMM`. */
  keyEpoch: number;
  /** `t`, 32 random bytes. */
  nonce: Uint8Array;
  /** `y`, the 64-byte POPRF output. */
  output: Uint8Array;
  /** hex SHA-256 of the input (which holds the month): the server's spend key. */
  tokenHash: string;
}

interface PendingItem {
  nonce: Uint8Array;
  input: Uint8Array;
  blind: Uint8Array;
  blindedElement: Uint8Array;
}

/** A request in flight. Holds the blinds: kept in memory, never stored or logged. */
export interface PendingIntroIssue {
  readonly purpose: TokenPurpose;
  readonly keyEpoch: number;
  readonly namespace: string;
  readonly items: readonly PendingItem[];
}

/** What `intro.issue` answers. */
export interface IntroIssueAnswer {
  key_epoch: number;
  /** The root the batch was evaluated under (`introvoprf.KeyID`). */
  key_id: string;
  evaluated: string[];
  proof: string;
}

/** The UTC month of a server time, `YYYYMM`: the epoch whose key the server issues under. */
export function currentIntroKeyEpoch(serverNowMs: number): number {
  if (!Number.isFinite(serverNowMs)) {
    throw new RangeError(`currentIntroKeyEpoch: ${serverNowMs} is not a time`);
  }
  const d = new Date(serverNowMs);
  return d.getUTCFullYear() * 100 + (d.getUTCMonth() + 1);
}

/** A month spelt `YYYYMM`, with the core's and the server's bounds. */
export function isIntroKeyEpoch(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  const year = Math.floor(value / 100);
  const month = value % 100;
  return year >= 2024 && year <= 9999 && month >= 1 && month <= 12;
}

/**
 * Standard base64 of exactly `length` bytes in its one spelling, or null. The
 * lenient decoder would take a text with junk or a different padding as the same
 * bytes; an answer is held to the one encoding the server writes.
 */
function fromBase64Exact(text: unknown, length: number): Uint8Array | null {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const bytes = fromBase64(text);
  return bytes.length === length && toBase64(bytes) === text ? bytes : null;
}

/** A pinned root: its key id and its public key (32 bytes). */
export interface PinnedRoot {
  keyId: string;
  publicKey: Uint8Array;
}

/** The key id of a root public key: hex(SHA-256(publicKey)[:8]). */
export function tokenKeyId(publicKey: Uint8Array): string {
  return toHex(sha256(publicKey).slice(0, KEY_ID_BYTES));
}

/**
 * Read one pinned root, `{ "key_id": "<16 hex>", "public_key": "<b64 32>" }`, or
 * throw `bad(reason)`. The key id must be the public key's own: a pin whose two
 * fields disagree is a script that ran wrong. Shared with `glogToken.ts`.
 */
export function readPinnedRoot<E extends Error>(
  where: string,
  entry: unknown,
  bad: (reason: string) => E,
): PinnedRoot {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw bad(`${where}: not a pinned key`);
  }
  const keys = Object.keys(entry).sort().join(",");
  if (keys !== "key_id,public_key") throw bad(`${where}: fields ${keys}`);
  const { key_id: keyId, public_key: pk } = entry as Record<string, unknown>;
  const publicKey = fromBase64Exact(pk, VOPRF_ELEMENT_BYTES);
  if (!publicKey) throw bad(`${where}: public_key`);
  if (typeof keyId !== "string" || !/^[0-9a-f]{16}$/.test(keyId)) {
    throw bad(`${where}: key_id`);
  }
  if (keyId !== tokenKeyId(publicKey)) throw bad(`${where}: key_id is not the public key's`);
  return { keyId, publicKey };
}

/**
 * Read a pin file: `{ "<network>/<namespace>": { "intro": { "key_id", "public_key" },
 * "lookup": { … } } }`, one root per purpose (`scripts/token-keys.mjs`). A
 * namespace names at least one purpose; a purpose a namespace does not name is
 * not pinned there, and a request for it is refused before it is sent. The empty
 * object pins nothing. A pin names ROOT purposes only: `verify` is the lookup
 * root's, never a pin of its own. Exported for its spec; the app reads the
 * build's own file through `pinnedTokenRoot`.
 */
export function readIntroKeyPins(
  raw: unknown,
): Map<string, Partial<Record<TokenRootPurpose, PinnedRoot>>> {
  const bad = (reason: string) => new IntroTokenError("INTRO_KEY_LIST_MALFORMED", reason);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const pins = new Map<string, Partial<Record<TokenRootPurpose, PinnedRoot>>>();
  for (const [namespace, roots] of Object.entries(raw as Record<string, unknown>)) {
    if (!NAMESPACE_ID.test(namespace)) {
      throw bad(`key ${JSON.stringify(namespace)} is not <network>/<namespace>`);
    }
    if (typeof roots !== "object" || roots === null || Array.isArray(roots)) {
      throw bad(`${namespace}: not an object of purposes`);
    }
    const purposes = Object.keys(roots);
    if (purposes.length === 0) throw bad(`${namespace}: no purpose`);
    const byPurpose: Partial<Record<TokenRootPurpose, PinnedRoot>> = {};
    for (const purpose of purposes) {
      if (!(TOKEN_ROOT_PURPOSES as readonly string[]).includes(purpose)) {
        throw bad(`${namespace}: purpose ${JSON.stringify(purpose)}`);
      }
      byPurpose[purpose as TokenRootPurpose] = readPinnedRoot(
        `${namespace} ${purpose}`,
        (roots as Record<string, unknown>)[purpose],
        bad,
      );
    }
    pins.set(namespace, byPurpose);
  }
  return pins;
}

let buildPins: Map<string, Partial<Record<TokenRootPurpose, PinnedRoot>>> | null = null;

/** The root this build pins for (purpose's root, namespace: `ENV.NAMESPACE_ID`, `<network>/<namespace>`), or that root's NOT_PINNED. */
export function pinnedTokenRoot(purpose: TokenPurpose, namespace: string): PinnedRoot {
  buildPins ??= readIntroKeyPins(introKeys as unknown);
  const rootPurpose = tokenRootPurpose(purpose);
  const root = buildPins.get(namespace)?.[rootPurpose];
  if (!root) throw new IntroTokenError(NOT_PINNED[rootPurpose], namespace);
  return root;
}

/** The POPRF info of a purpose's root and month: prefix ‖ decimal(YYYYMM). */
export function tokenInfo(purpose: TokenPurpose, keyEpoch: number): Uint8Array {
  if (!isIntroKeyEpoch(keyEpoch)) {
    throw new RangeError(`tokenInfo: ${keyEpoch} is not a month spelt YYYYMM`);
  }
  return new TextEncoder().encode(`${TOKEN_INFO_PREFIX[tokenRootPurpose(purpose)]}${keyEpoch}`);
}

function monthIndex(keyEpoch: number): number {
  return Math.floor(keyEpoch / 100) * 12 + (keyEpoch % 100) - 1;
}

/**
 * The month to ask again with after `INTRO_EPOCH_MISMATCH { current }` (`code`
 * and `details`, as the RPC layer throws it): the server's month, taken only
 * when it is this device's server-clock month or one next to it, else
 * `INTRO_EPOCH_IMPLAUSIBLE`. A `current` that is not a month is
 * `INTRO_ANSWER_MALFORMED`. Null when `err` is not an `INTRO_EPOCH_MISMATCH`.
 */
export function correctedIntroKeyEpoch(err: unknown, serverNowMs: number): number | null {
  if (typeof err !== "object" || err === null) return null;
  if ((err as { code?: unknown }).code !== "INTRO_EPOCH_MISMATCH") return null;
  const details = (err as { details?: unknown }).details;
  const current =
    typeof details === "object" && details !== null
      ? (details as Record<string, unknown>).current
      : undefined;
  if (!isIntroKeyEpoch(current)) {
    throw new IntroTokenError(
      "INTRO_ANSWER_MALFORMED",
      "INTRO_EPOCH_MISMATCH without a current month",
    );
  }
  const mine = currentIntroKeyEpoch(serverNowMs);
  if (Math.abs(monthIndex(current) - monthIndex(mine)) > 1) {
    throw new IntroTokenError(
      "INTRO_EPOCH_IMPLAUSIBLE",
      `the server says month ${current}, this device's server clock ${mine}`,
    );
  }
  return current;
}

/**
 * `"anchat-link-token-v1" ‖ u32be(keyEpoch) ‖ nonce` (56 bytes), with the core's
 * checks on the month and the nonce (`token_input`, voprf.rs).
 */
export function linkTokenInput(keyEpoch: number, nonce: Uint8Array): Uint8Array {
  if (!isIntroKeyEpoch(keyEpoch)) {
    throw new RangeError(`linkTokenInput: ${keyEpoch} is not a month spelt YYYYMM`);
  }
  if (nonce.length !== INTRO_TOKEN_NONCE_BYTES) {
    throw new RangeError(`linkTokenInput: the nonce must be ${INTRO_TOKEN_NONCE_BYTES} bytes`);
  }
  const label = new TextEncoder().encode(LINK_TOKEN_LABEL);
  const out = new Uint8Array(label.length + 4 + nonce.length);
  out.set(label, 0);
  new DataView(out.buffer).setUint32(label.length, keyEpoch);
  out.set(nonce, label.length + 4);
  return out;
}

/** The token input of a purpose: its root's label (a verify token's is the lookup one). */
export function tokenInput(purpose: TokenPurpose, keyEpoch: number, nonce: Uint8Array): Uint8Array {
  const root = tokenRootPurpose(purpose);
  if (root === "intro") return introTokenInput(keyEpoch, nonce);
  if (root === "lookup") return lookupTokenInput(keyEpoch, nonce);
  return linkTokenInput(keyEpoch, nonce);
}

/**
 * Blind `count` fresh token inputs of `purpose` for (namespace, keyEpoch), under
 * the purpose's pinned root and the month's info. Refused before any request
 * exists when this build pins no root for them: a day's budget would be spent on
 * tokens the app could never accept. `count` is the server's `budget −
 * issued_today` for that purpose.
 */
export function prepareTokenIssue(
  purpose: TokenPurpose,
  keyEpoch: number,
  count: number,
  namespace: string,
): {
  request: { purpose: TokenPurpose; key_epoch: number; blinded: string[] };
  pending: PendingIntroIssue;
} {
  if (!Number.isInteger(count) || count < 1 || count > INTRO_MAX_BATCH) {
    throw new RangeError(`prepareTokenIssue: count ${count} is not 1..${INTRO_MAX_BATCH}`);
  }
  const root = pinnedTokenRoot(purpose, namespace);
  const info = tokenInfo(purpose, keyEpoch);
  const items: PendingItem[] = [];
  for (let i = 0; i < count; i++) {
    const nonce = randomBytes(INTRO_TOKEN_NONCE_BYTES);
    const input = tokenInput(purpose, keyEpoch, nonce);
    const { blind, blindedElement } = poprfBlind(input, info, root.publicKey);
    items.push({ nonce, input, blind, blindedElement });
  }
  return {
    request: {
      purpose,
      key_epoch: keyEpoch,
      blinded: items.map(it => toBase64(it.blindedElement)),
    },
    pending: { purpose, keyEpoch, namespace, items },
  };
}

/** `prepareTokenIssue("intro", …)`: the original call, unchanged for its callers. */
export function prepareIntroIssue(
  keyEpoch: number,
  count: number,
  namespace: string,
): ReturnType<typeof prepareTokenIssue> {
  return prepareTokenIssue("intro", keyEpoch, count, namespace);
}

/**
 * Check the answer against the tweaked key of the purpose's pinned root under
 * the request's month and unblind it. Every refusal is by name:
 * `INTRO_ANSWER_MALFORMED` (not an answer to this request),
 * `INTRO_KEY_ID_UNKNOWN` / `LOOKUP_KEY_ID_UNKNOWN` (an answer under a root this
 * build does not pin), `INTRO_PROOF_INVALID` / `LOOKUP_PROOF_INVALID` (an answer
 * proved under another key or month, or altered), `INTRO_KEY_NOT_PINNED` /
 * `LOOKUP_KEY_NOT_PINNED`. No token exists unless the whole batch's proof holds.
 */
export function finishIntroIssue(
  pending: PendingIntroIssue,
  answer: IntroIssueAnswer,
  namespace: string,
): IntroToken[] {
  if (namespace !== pending.namespace) {
    throw new Error(
      `finishIntroIssue: a request prepared for ${pending.namespace} finished for ${namespace}`,
    );
  }
  const root = pinnedTokenRoot(pending.purpose, namespace);
  const malformed = (reason: string) => new IntroTokenError("INTRO_ANSWER_MALFORMED", reason);
  const a = answer as unknown as Record<string, unknown>;
  if (typeof a !== "object" || a === null) throw malformed("not an object");
  if (a.key_epoch !== pending.keyEpoch) throw malformed("key_epoch");
  if (typeof a.key_id !== "string" || !/^[0-9a-f]{16}$/.test(a.key_id)) throw malformed("key_id");
  if (a.key_id !== root.keyId) {
    throw new IntroTokenError(KEY_ID_UNKNOWN[tokenRootPurpose(pending.purpose)], a.key_id);
  }
  if (!Array.isArray(a.evaluated) || a.evaluated.length !== pending.items.length) {
    throw malformed("evaluated count");
  }
  const evaluated = a.evaluated.map((e, i) => {
    const bytes = fromBase64Exact(e, VOPRF_ELEMENT_BYTES);
    if (!bytes) throw malformed(`evaluated ${i}`);
    return bytes;
  });
  const proof = fromBase64Exact(a.proof, VOPRF_PROOF_BYTES);
  if (!proof) throw malformed("proof");

  let outputs: Uint8Array[];
  try {
    outputs = poprfFinalizeBatch(
      root.publicKey,
      tokenInfo(pending.purpose, pending.keyEpoch),
      pending.items.map(it => it.input),
      pending.items.map(it => it.blind),
      pending.items.map(it => it.blindedElement),
      evaluated,
      proof,
    );
  } catch (e) {
    if (e instanceof CryptoProofError) {
      throw new IntroTokenError(PROOF_INVALID[tokenRootPurpose(pending.purpose)]);
    }
    if (e instanceof CryptoCoreError && e.kind === "AnswerMalformed") throw malformed(e.message);
    throw e;
  }
  return pending.items.map((it, i) => ({
    purpose: pending.purpose,
    keyEpoch: pending.keyEpoch,
    nonce: it.nonce,
    output: outputs[i],
    tokenHash: toHex(sha256(it.input)),
  }));
}

/** The token as `mailbox.deposit` and the directory calls carry it (standard base64). */
export function encodeIntroToken(t: IntroToken): { e: number; t: string; y: string } {
  return { e: t.keyEpoch, t: toBase64(t.nonce), y: toBase64(t.output) };
}
