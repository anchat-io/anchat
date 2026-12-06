/**
 * Group-log tokens: what a device pays a private group's
 * log with. The log functions take no session, so a WRITE token pays for a
 * write (an entry, a slot) and a READ token for a read, both issued blind
 * through the router so a log call cannot be tied to the account that was
 * issued them.
 *
 * The construction is the intro family's (RFC 9497 POPRF, ristretto255-SHA512,
 * the native core's `poprfBlind` / `poprfFinalizeBatch`; nothing here computes a
 * group operation). What differs is the calendar:
 *
 * - one ROOT key per label, `DeriveKeyPair(GLOG_OPRF_SEED,
 *   "anchat-glog-write-root-v1")` and `-read-root-` (`serverless/introvoprf`
 *   glog.go), and the server's UTC DAY (days since the Unix epoch) is the POPRF
 *   info: `"anchat-glog-write-v1:" ‖ decimal(day)`, and `-read-`;
 * - the hidden input is label ‖ nonce, no day: the day is bound by the info that
 *   evaluated it, and a token names its key day in clear when it is spent;
 * - the server issues under today's or tomorrow's key and redeems under today's
 *   only. The day is chosen from `ServerClock.nowMs()`; a server that disagrees
 *   answers `GLOG_KEY_DAY { current }`, and the device re-selects from it ONCE
 *   (`issueGlogTokens`, `correctedGlogKeyDay`).
 *
 * The two roots' public keys are PINNED in this build (the config overlay's
 * `keys/glogKeys.json`, imported as `@deployment/glogKeys`,
 * written by `scripts/token-keys.mjs --family glog`): a namespace with no root
 * for a label is `GLOG_KEY_NOT_PINNED` and no request is sent; an answer names
 * its root by key id, and one this build does not pin is `GLOG_KEY_ID_UNKNOWN`;
 * every answer's DLEQ proof is checked against the tweaked key of the pinned
 * root under the day's info before a token exists. Without the pin a server
 * could answer each account under a key of its own, pass the proof, and
 * recognise every write that account later pays for.
 *
 * Not wired into anything yet: the wallet for these tokens, the `log.issue` op
 * and the log functions come with the rest of the group log.
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../../../config/deploymentPins.d.ts" />
import glogKeys from "@deployment/glogKeys";
import { NAMESPACE_ID } from "@/shared/oramaNetwork";
import type { ServerTime } from "@/infrastructure/time/ServerClock";

import {
  CryptoCoreError,
  CryptoProofError,
  poprfBlind,
  poprfFinalizeBatch,
  randomBytes,
  sha256,
} from "../core";
import { fromBase64, toBase64, toHex } from "../utils/encoding";
import { type PinnedRoot, readPinnedRoot } from "./introToken";

/** Which family a token belongs to, and so what it pays for. */
export type GlogLabel = "write" | "read";
export const GLOG_LABELS: readonly GlogLabel[] = ["write", "read"];

/** The label at the head of a token's input. Protocol labels: a change is a new version. */
export const GLOG_TOKEN_LABEL: Record<GlogLabel, string> = {
  write: "anchat-glog-write-v1",
  read: "anchat-glog-read-v1",
};

/** The POPRF info prefix of each label; the UTC day follows in decimal. */
export const GLOG_INFO_PREFIX: Record<GlogLabel, string> = {
  write: "anchat-glog-write-v1:",
  read: "anchat-glog-read-v1:",
};

export const GLOG_NONCE_BYTES = 32;
export const GLOG_ELEMENT_BYTES = 32;
export const GLOG_PROOF_BYTES = 64;
/** One issuance: the core's and the server's bound (`introvoprf.MaxBatch`). */
export const GLOG_MAX_BATCH = 64;
/** The fixed amounts a device is issued per key day, used or not. */
export const GLOG_TOKENS_PER_DAY: Record<GlogLabel, number> = { write: 512, read: 2048 };
/** The bounds of a key day, the server's: 2024-01-01 .. 9999-12-31 UTC. */
export const GLOG_MIN_DAY = 19_723;
export const GLOG_MAX_DAY = 2_932_896;

const DAY_MS = 86_400_000;

export type GlogTokenRefusal =
  /** This build pins no root for the namespace and label asked: no request is sent. */
  | "GLOG_KEY_NOT_PINNED"
  /** The answer names a root (`key_id`) this build does not pin. */
  | "GLOG_KEY_ID_UNKNOWN"
  /** The answer decoded and its proof does not verify under the pinned root and the day's info. */
  | "GLOG_PROOF_INVALID"
  /** The answer does not have the shape of an answer to this request. */
  | "GLOG_ANSWER_MALFORMED"
  /** `glogKeys.json` itself is not a pin list: a defect of the build. */
  | "GLOG_KEY_LIST_MALFORMED"
  /**
   * The server's `GLOG_KEY_DAY` named a day more than one away from this device's
   * server-clock day: not taken, so a server cannot steer one device onto a key
   * day nobody else uses.
   */
  | "GLOG_KEY_DAY_IMPLAUSIBLE";

export class GlogTokenError extends Error {
  readonly code: GlogTokenRefusal;
  readonly reason?: string;
  constructor(code: GlogTokenRefusal, reason?: string) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "GlogTokenError";
    this.code = code;
    this.reason = reason;
  }
}

export interface GlogToken {
  label: GlogLabel;
  /** The UTC day whose info evaluated it: the only day it is redeemed on. */
  keyDay: number;
  /** `t`, 32 random bytes. */
  nonce: Uint8Array;
  /** `y`, the 64-byte POPRF output. */
  output: Uint8Array;
  /** hex SHA-256(u32be(keyDay) ‖ input): the server's spent key (`introvoprf.GlogSpentHash`). */
  tokenHash: string;
}

interface PendingItem {
  nonce: Uint8Array;
  input: Uint8Array;
  blind: Uint8Array;
  blindedElement: Uint8Array;
}

/** A request in flight. Holds the blinds: kept in memory, never logged. */
export interface PendingGlogIssue {
  readonly label: GlogLabel;
  readonly keyDay: number;
  readonly namespace: string;
  readonly items: readonly PendingItem[];
}

/** What `log.issue` is sent. */
export interface GlogIssueRequest {
  label: GlogLabel;
  key_day: number;
  blinded: string[];
}

/** What `log.issue` answers. */
export interface GlogIssueAnswer {
  key_day: number;
  /** The root the batch was evaluated under (`introvoprf.KeyID`). */
  key_id: string;
  evaluated: string[];
  proof: string;
}

/** A key day within the server's bounds. */
export function isGlogDay(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= GLOG_MIN_DAY &&
    value <= GLOG_MAX_DAY
  );
}

/** The UTC day of a server time: floor(ms / 86 400 000). */
export function glogDayOf(serverNowMs: number): number {
  if (!Number.isFinite(serverNowMs)) {
    throw new RangeError(`glogDayOf: ${serverNowMs} is not a time`);
  }
  return Math.floor(serverNowMs / DAY_MS);
}

/**
 * The key day to ask for, from the server clock: today's (a device that holds
 * none for today, "on demand"), or tomorrow's (the prefetch).
 */
export function glogKeyDayFor(
  clock: Pick<ServerTime, "nowMs">,
  which: "today" | "tomorrow",
): number {
  const today = glogDayOf(clock.nowMs());
  return which === "today" ? today : today + 1;
}

/** Standard base64 of exactly `length` bytes in its one spelling, or null. */
function fromBase64Exact(text: unknown, length: number): Uint8Array | null {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const bytes = fromBase64(text);
  return bytes.length === length && toBase64(bytes) === text ? bytes : null;
}

/**
 * Read a pin file: `{ "<network>/<namespace>": { "write": { "key_id", "public_key" },
 * "read": { … } } }`, one root per label (`scripts/token-keys.mjs --family
 * glog`). The empty object pins nothing (the committed file, until the owner
 * runs the script with the namespace's seed). A namespace names at least one
 * label. Exported for its spec; the app reads the build's own file through
 * `pinnedGlogRoot`.
 */
export function readGlogKeyPins(raw: unknown): Map<string, Partial<Record<GlogLabel, PinnedRoot>>> {
  const bad = (reason: string) => new GlogTokenError("GLOG_KEY_LIST_MALFORMED", reason);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const pins = new Map<string, Partial<Record<GlogLabel, PinnedRoot>>>();
  for (const [namespace, roots] of Object.entries(raw as Record<string, unknown>)) {
    if (!NAMESPACE_ID.test(namespace)) {
      throw bad(`key ${JSON.stringify(namespace)} is not <network>/<namespace>`);
    }
    if (typeof roots !== "object" || roots === null || Array.isArray(roots)) {
      throw bad(`${namespace}: not an object of labels`);
    }
    const labels = Object.keys(roots);
    if (labels.length === 0) throw bad(`${namespace}: no label`);
    const byLabel: Partial<Record<GlogLabel, PinnedRoot>> = {};
    for (const label of labels) {
      if (!(GLOG_LABELS as readonly string[]).includes(label)) {
        throw bad(`${namespace}: label ${JSON.stringify(label)}`);
      }
      byLabel[label as GlogLabel] = readPinnedRoot(
        `${namespace} ${label}`,
        (roots as Record<string, unknown>)[label],
        bad,
      );
    }
    pins.set(namespace, byLabel);
  }
  return pins;
}

let buildPins: Map<string, Partial<Record<GlogLabel, PinnedRoot>>> | null = null;

/** The root this build pins for (label, namespace: `ENV.NAMESPACE_ID`, `<network>/<namespace>`), or `GLOG_KEY_NOT_PINNED`. */
export function pinnedGlogRoot(label: GlogLabel, namespace: string): PinnedRoot {
  buildPins ??= readGlogKeyPins(glogKeys as unknown);
  const root = buildPins.get(namespace)?.[label];
  if (!root) throw new GlogTokenError("GLOG_KEY_NOT_PINNED", `${namespace} ${label}`);
  return root;
}

/** The POPRF info of a label's day: prefix ‖ decimal(day). */
export function glogInfo(label: GlogLabel, keyDay: number): Uint8Array {
  if (!isGlogDay(keyDay)) throw new RangeError(`glogInfo: ${keyDay} is not a key day`);
  return new TextEncoder().encode(`${GLOG_INFO_PREFIX[label]}${keyDay}`);
}

/** x = label ‖ nonce (no day: the key day's info binds it). */
export function glogTokenInput(label: GlogLabel, nonce: Uint8Array): Uint8Array {
  if (nonce.length !== GLOG_NONCE_BYTES) {
    throw new RangeError(`glogTokenInput: the nonce is ${nonce.length} bytes, not 32`);
  }
  const head = new TextEncoder().encode(GLOG_TOKEN_LABEL[label]);
  const x = new Uint8Array(head.length + GLOG_NONCE_BYTES);
  x.set(head, 0);
  x.set(nonce, head.length);
  return x;
}

/** hex SHA-256(u32be(keyDay) ‖ input): the server's spent key for the token. */
export function glogTokenHash(keyDay: number, input: Uint8Array): string {
  if (!isGlogDay(keyDay)) throw new RangeError(`glogTokenHash: ${keyDay} is not a key day`);
  const b = new Uint8Array(4 + input.length);
  new DataView(b.buffer).setUint32(0, keyDay, false);
  b.set(input, 4);
  return toHex(sha256(b));
}

/**
 * Blind `count` fresh inputs of `label` for (namespace, keyDay), under the
 * label's pinned root and the day's info. Refused before any request exists when
 * this build pins no root for them: the day's fixed amount would be spent on
 * tokens the app could never accept.
 */
export function prepareGlogIssue(
  label: GlogLabel,
  keyDay: number,
  count: number,
  namespace: string,
): { request: GlogIssueRequest; pending: PendingGlogIssue } {
  if (!Number.isInteger(count) || count < 1 || count > GLOG_MAX_BATCH) {
    throw new RangeError(`prepareGlogIssue: count ${count} is not 1..${GLOG_MAX_BATCH}`);
  }
  const root = pinnedGlogRoot(label, namespace);
  const info = glogInfo(label, keyDay);
  const items: PendingItem[] = [];
  for (let i = 0; i < count; i++) {
    const nonce = randomBytes(GLOG_NONCE_BYTES);
    const input = glogTokenInput(label, nonce);
    const { blind, blindedElement } = poprfBlind(input, info, root.publicKey);
    items.push({ nonce, input, blind, blindedElement });
  }
  return {
    request: { label, key_day: keyDay, blinded: items.map(it => toBase64(it.blindedElement)) },
    pending: { label, keyDay, namespace, items },
  };
}

/**
 * Check the answer against the tweaked key of the label's pinned root under the
 * request's day, and unblind it. Every refusal is by name:
 * `GLOG_ANSWER_MALFORMED` (not an answer to this request), `GLOG_KEY_ID_UNKNOWN`
 * (an answer under a root this build does not pin), `GLOG_PROOF_INVALID` (an
 * answer proved under another key or day, or altered), `GLOG_KEY_NOT_PINNED`. No
 * token exists unless the whole batch's proof holds.
 */
export function finishGlogIssue(
  pending: PendingGlogIssue,
  answer: GlogIssueAnswer,
  namespace: string,
): GlogToken[] {
  if (namespace !== pending.namespace) {
    throw new Error(
      `finishGlogIssue: a request prepared for ${pending.namespace} finished for ${namespace}`,
    );
  }
  const root = pinnedGlogRoot(pending.label, namespace);
  const malformed = (reason: string) => new GlogTokenError("GLOG_ANSWER_MALFORMED", reason);
  const a = answer as unknown as Record<string, unknown>;
  if (typeof a !== "object" || a === null) throw malformed("not an object");
  if (a.key_day !== pending.keyDay) throw malformed("key_day");
  if (typeof a.key_id !== "string" || !/^[0-9a-f]{16}$/.test(a.key_id)) throw malformed("key_id");
  if (a.key_id !== root.keyId) throw new GlogTokenError("GLOG_KEY_ID_UNKNOWN", a.key_id);
  if (!Array.isArray(a.evaluated) || a.evaluated.length !== pending.items.length) {
    throw malformed("evaluated count");
  }
  const evaluated = a.evaluated.map((e, i) => {
    const bytes = fromBase64Exact(e, GLOG_ELEMENT_BYTES);
    if (!bytes) throw malformed(`evaluated ${i}`);
    return bytes;
  });
  const proof = fromBase64Exact(a.proof, GLOG_PROOF_BYTES);
  if (!proof) throw malformed("proof");

  let outputs: Uint8Array[];
  try {
    outputs = poprfFinalizeBatch(
      root.publicKey,
      glogInfo(pending.label, pending.keyDay),
      pending.items.map(it => it.input),
      pending.items.map(it => it.blind),
      pending.items.map(it => it.blindedElement),
      evaluated,
      proof,
    );
  } catch (e) {
    if (e instanceof CryptoProofError) throw new GlogTokenError("GLOG_PROOF_INVALID");
    if (e instanceof CryptoCoreError && e.kind === "AnswerMalformed") throw malformed(e.message);
    throw e;
  }
  return pending.items.map((it, i) => ({
    label: pending.label,
    keyDay: pending.keyDay,
    nonce: it.nonce,
    output: outputs[i],
    tokenHash: glogTokenHash(pending.keyDay, it.input),
  }));
}

/** The token as a log call carries it: its key day in clear, t and y in standard base64. */
export function encodeGlogToken(t: GlogToken): { d: number; t: string; y: string } {
  return { d: t.keyDay, t: toBase64(t.nonce), y: toBase64(t.output) };
}

/**
 * The server's day from a `GLOG_KEY_DAY { current }` refusal (`code` and
 * `details`, as the RPC layer throws it), or null when `err` is not one. A
 * `GLOG_KEY_DAY` whose `current` is not a key day is a malformed answer.
 */
export function glogKeyDayRefusal(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  if ((err as { code?: unknown }).code !== "GLOG_KEY_DAY") return null;
  const details = (err as { details?: unknown }).details;
  const current =
    typeof details === "object" && details !== null
      ? (details as Record<string, unknown>).current
      : undefined;
  if (!isGlogDay(current)) {
    throw new GlogTokenError("GLOG_ANSWER_MALFORMED", "GLOG_KEY_DAY without a current day");
  }
  return current;
}

/**
 * The key day to ask again with after `GLOG_KEY_DAY { current }`: the server's
 * today, or its tomorrow for a prefetch. A `current` more than one day from this
 * device's server-clock day is `GLOG_KEY_DAY_IMPLAUSIBLE`. Null when `err` is not
 * a `GLOG_KEY_DAY`.
 */
export function correctedGlogKeyDay(
  err: unknown,
  which: "today" | "tomorrow",
  clock: Pick<ServerTime, "nowMs">,
): number | null {
  const current = glogKeyDayRefusal(err);
  if (current === null) return null;
  const mine = glogDayOf(clock.nowMs());
  if (Math.abs(current - mine) > 1) {
    throw new GlogTokenError(
      "GLOG_KEY_DAY_IMPLAUSIBLE",
      `the server says day ${current}, this device's server clock ${mine}`,
    );
  }
  return which === "today" ? current : current + 1;
}

export interface GlogIssueDeps {
  /** Sends `log.issue` and answers what the server answered, or throws its refusal. */
  issue(request: GlogIssueRequest): Promise<unknown>;
  clock: Pick<ServerTime, "nowMs">;
  namespace: string;
}

/**
 * One batch of `label` for today's or tomorrow's key day, chosen from the
 * server clock. On `GLOG_KEY_DAY { current }` the day is re-selected from the
 * server's answer and the batch asked again, ONCE (fresh blinds: the first
 * request was refused, nothing of it was evaluated); a second refusal of any
 * kind is thrown as it came. A label this build pins no root for is refused
 * here before any request.
 */
export async function issueGlogTokens(
  deps: GlogIssueDeps,
  label: GlogLabel,
  which: "today" | "tomorrow",
  count: number,
): Promise<GlogToken[]> {
  let current = prepareGlogIssue(label, glogKeyDayFor(deps.clock, which), count, deps.namespace);
  let answer: unknown;
  try {
    answer = await deps.issue(current.request);
  } catch (err) {
    const day = correctedGlogKeyDay(err, which, deps.clock);
    if (day === null || day === current.pending.keyDay) throw err;
    current = prepareGlogIssue(label, day, count, deps.namespace);
    answer = await deps.issue(current.request);
  }
  return finishGlogIssue(current.pending, answer as GlogIssueAnswer, deps.namespace);
}
