/**
 * The group log's functions on the wire: every request field, every answer
 * field and every refusal the production transport (`rpcTransport.ts`) reads, in ONE
 * place, as the Go side defines them (`serverless/group-log-*`, `serverless/group-index-*`,
 * `serverless/oramahost/glog*.go`).
 *
 * THE ENCODINGS (oramahost/glog.go, "the JSON wire's values"):
 *  - a 32-byte value (log id, hash, public key, box id, index id) is 64 LOWERCASE hex
 *    characters;
 *  - a signature, a blob and the halves of an entry are standard base64 in their one
 *    spelling, never empty;
 *  - a VOPRF token is `{ d, t, y }` (`introvoprf.GlogTokenWire`): its key day, the
 *    32-byte nonce and the 64-byte POPRF output. `GlogSpendToken.value` is opaque to
 *    the interface; here it is `t ‖ y`, 96 bytes (`encodeGlogToken` in glogToken.ts
 *    writes the same three fields);
 *  - the entry's halves are glogWire.ts's bytes (the server reads that wire), the admin
 *    and owner signatures inside the stored clear.
 *
 * EVERY ANSWER IS READ STRICTLY. A field of the wrong type, length or spelling, a hash
 * that is not of the bytes beside it, an answer about another rev or blob than the one
 * asked, is `GlogAnswerMalformedError` naming the function and the field, never a default.
 */

import { sha256 } from "@/data/crypto/core";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  boxIdOf,
  bytesOfHex,
  entryHashFromHashes,
  hashOfPart,
  hexOf,
  type GlogEntryParts,
} from "@/data/crypto/v2/glogWire";
import { INTERRUPTED } from "@/infrastructure/sync/suspension";
import { glogRateLimitOf } from "./rateLimit";
import {
  GLOG_SLOT_GET_MAX,
  GlogBadAdminError,
  GlogBadOwnerError,
  GlogBadSetError,
  GlogBadSignatureError,
  GlogBudgetError,
  GlogClockError,
  GlogGoneError,
  GlogInternalError,
  GlogKeyDayError,
  GlogMalformedError,
  GlogNotInSetError,
  GlogReplayError,
  GlogSlotStaleError,
  GlogStaleError,
  GlogTooLargeError,
  GlogTransportError,
  GlogUnknownError,
  GroupIndexFullError,
  GroupIndexUnknownError,
  type GlogAppendAnswer,
  type GlogAppendRequest,
  type GlogBoxPutRequest,
  type GlogBoxRow,
  type GlogBudgetReason,
  type GlogCreateRequest,
  type GlogKeptClear,
  type GlogOwnerCall,
  type GlogReadAnswer,
  type GlogServedEntry,
  type GlogSlotIndexAnswer,
  type GlogSlotPutRequest,
  type GlogSlotRow,
  type GlogSpendToken,
  type GlogTokenSig,
  type GroupIndexGetRequest,
  type GroupIndexPutRequest,
  type GroupIndexPruneRequest,
} from "./transport";

// ── names ───────────────────────────────────────────────────────────────────

/** The public functions, called with no session (`authRpcInvoke(…, { withoutSession: true })`). */
export const GLOG_FN = {
  create: "group-log-create",
  append: "group-log-append",
  read: "group-log-read",
  slotIndex: "group-log-slot-index",
  slotGet: "group-log-slot-get",
  slotPut: "group-log-slot-put",
  boxPut: "group-log-box-put",
  boxIndex: "group-log-box-index",
  boxGet: "group-log-box-get",
  indexGet: "group-index-get",
  indexPrune: "group-index-prune",
} as const;

export type GlogPublicFunction = (typeof GLOG_FN)[keyof typeof GLOG_FN];

/**
 * `group-index-put` behind the router: a session-bound, finished-account op. The router
 * maps an op to its handler by replacing dots with hyphens (`opToHandlerName`), so this
 * op reaches `serverless/group-index-put` with no router change.
 */
export const GROUP_INDEX_PUT_OP = "group.index-put";

/** At most this many boxes per `boxGet` (`oramahost.GlogBoxGetMax`). */
export const GLOG_BOX_GET_MAX = 64;

// ── errors of this adapter ──────────────────────────────────────────────────

/** An answer (or a refusal's details) that is not the shape this build reads. */
export class GlogAnswerMalformedError extends Error {
  readonly code = "GLOG_ANSWER_MALFORMED";
  constructor(
    readonly fn: string,
    readonly field: string,
    readonly reason: string,
  ) {
    super(`GLOG_ANSWER_MALFORMED: ${fn} ${field}: ${reason}`);
    this.name = "GlogAnswerMalformedError";
  }
}

/**
 * An answer that continues on a further page with nothing given to pay for it (the
 * request's `morePages` / `moreReadTokens`): said by name, never a shortened list.
 */
export class GlogAnswerUnrepresentableError extends Error {
  readonly code = "GLOG_ANSWER_UNREPRESENTABLE";
  constructor(
    readonly fn: string,
    readonly what: string,
  ) {
    super(`GLOG_ANSWER_UNREPRESENTABLE: ${fn}: ${what}`);
    this.name = "GlogAnswerUnrepresentableError";
  }
}

/** A request this device cannot put on the wire (a caller's bug): nothing is sent. */
export class GlogRequestShapeError extends Error {
  readonly code = "GLOG_REQUEST_SHAPE";
  constructor(
    readonly field: string,
    readonly reason: string,
  ) {
    super(`GLOG_REQUEST_SHAPE: ${field}: ${reason}`);
    this.name = "GlogRequestShapeError";
  }
}

// ── request values ──────────────────────────────────────────────────────────

const HEX32 = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SIG_BYTES = 64;
const TOKEN_NONCE_BYTES = 32;
const TOKEN_OUTPUT_BYTES = 64;

function hex32(b: Uint8Array, field: string): string {
  if (b.length !== 32) throw new GlogRequestShapeError(field, `${b.length} bytes, not 32`);
  return hexOf(b);
}

function b64(b: Uint8Array, field: string): string {
  if (b.length === 0) throw new GlogRequestShapeError(field, "empty");
  return toBase64(b);
}

function sig(b: Uint8Array, field: string): string {
  if (b.length !== SIG_BYTES) throw new GlogRequestShapeError(field, `${b.length} bytes, not 64`);
  return toBase64(b);
}

function count(n: number, field: string): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new GlogRequestShapeError(field, `${n}`);
  return n;
}

/** `{ d, t, y }`: `value` is `t ‖ y` (32 + 64 bytes). */
function token(t: GlogSpendToken, field: string): { d: number; t: string; y: string } {
  if (t.value.length !== TOKEN_NONCE_BYTES + TOKEN_OUTPUT_BYTES) {
    throw new GlogRequestShapeError(field, `token value is ${t.value.length} bytes, not 96`);
  }
  return {
    d: count(t.keyDay, `${field}.d`),
    t: toBase64(t.value.subarray(0, TOKEN_NONCE_BYTES)),
    y: toBase64(t.value.subarray(TOKEN_NONCE_BYTES)),
  };
}

const tokens = (ts: GlogSpendToken[], field: string) =>
  ts.map((t, i) => token(t, `${field}[${i}]`));

function ownerCall(c: GlogOwnerCall): { minute: number; counter: number; sig: string } {
  return {
    minute: count(c.unixMinute, "owner_call.minute"),
    counter: count(c.counter, "owner_call.counter"),
    sig: sig(c.sig, "owner_call.sig"),
  };
}

function tokenSig(s: GlogTokenSig): { token_pub: string; sig_token: string } {
  return { token_pub: hex32(s.tokenPub, "token_pub"), sig_token: sig(s.sig, "sig_token") };
}

/** An entry's halves (`removal_sealed` left out when the entry carries none). */
function entryHalves(p: GlogEntryParts): Record<string, string> {
  return {
    clear: b64(p.clear, "clear"),
    sealed: b64(p.sealed, "sealed"),
    ...(p.removalSealed ? { removal_sealed: b64(p.removalSealed, "removal_sealed") } : {}),
  };
}

/** A read's credential: exactly one of a read token and an owner call. */
export type GlogReadCredential = { readToken: GlogSpendToken } | { ownerCall: GlogOwnerCall };

function readCredential(c: { readToken?: GlogSpendToken; ownerCall?: GlogOwnerCall }) {
  if ((c.readToken === undefined) === (c.ownerCall === undefined)) {
    throw new GlogRequestShapeError("credential", "exactly one of readToken and ownerCall");
  }
  return c.readToken
    ? { read_token: token(c.readToken, "read_token") }
    : { owner_call: ownerCall(c.ownerCall!) };
}

function distinctHex32(items: Uint8Array[], max: number, field: string): string[] {
  if (items.length < 1 || items.length > max) {
    throw new GlogRequestShapeError(field, `${items.length} items, not 1..${max}`);
  }
  const out = items.map((b, i) => hex32(b, `${field}[${i}]`));
  if (new Set(out).size !== out.length) throw new GlogRequestShapeError(field, "an item twice");
  return out;
}

// ── requests ────────────────────────────────────────────────────────────────

/** `group-log-create`: log_id, clear, sealed, token_pub, sig_token, write_tokens. Genesis carries no removal copy. */
export function encodeCreate(req: GlogCreateRequest): Record<string, unknown> {
  if (req.genesis.removalSealed !== null) {
    throw new GlogRequestShapeError("removal_sealed", "genesis removes nobody");
  }
  return {
    log_id: hex32(req.logId, "log_id"),
    ...entryHalves(req.genesis),
    ...tokenSig(req.tokenSig),
    write_tokens: tokens(req.writeTokens, "write_tokens"),
  };
}

/**
 * `group-log-append`: log_id, rev, prev_hash (the server holds them to the clear's own,
 * GLOG_MALFORMED `header`), clear, sealed, removal_sealed?, token_pub + sig_token OR
 * owner_call, write_tokens (empty for an owner call and an admin-key rekey).
 */
export function encodeAppend(req: GlogAppendRequest): Record<string, unknown> {
  if ((req.tokenSig === undefined) === (req.ownerCall === undefined)) {
    throw new GlogRequestShapeError("credential", "exactly one of tokenSig and ownerCall");
  }
  return {
    log_id: hex32(req.logId, "log_id"),
    rev: count(req.rev, "rev"),
    prev_hash: hex32(req.prevHash, "prev_hash"),
    ...entryHalves(req.entry),
    ...(req.tokenSig ? tokenSig(req.tokenSig) : {}),
    ...(req.ownerCall ? { owner_call: ownerCall(req.ownerCall) } : {}),
    write_tokens: tokens(req.writeTokens, "write_tokens"),
  };
}

/** One `group-log-read` call: log_id, since_rev, want_kept, kept_from_rev, read_token | owner_call. */
export function encodeReadPage(
  page: { logId: Uint8Array; sinceRev: number; wantKept: boolean; keptFromRev: number },
  credential: GlogReadCredential,
): Record<string, unknown> {
  return {
    log_id: hex32(page.logId, "log_id"),
    since_rev: count(page.sinceRev, "since_rev"),
    want_kept: page.wantKept,
    kept_from_rev: count(page.keptFromRev, "kept_from_rev"),
    ...readCredential(credential),
  };
}

/** `group-log-slot-index`: log_id, read_token. */
export function encodeSlotIndex(req: {
  logId: Uint8Array;
  readToken: GlogSpendToken;
}): Record<string, unknown> {
  return { log_id: hex32(req.logId, "log_id"), ...readCredential(req) };
}

/** `group-log-slot-get`: log_id, blob_hashes (1..16, distinct), read_token. */
export function encodeSlotGet(req: {
  logId: Uint8Array;
  readToken: GlogSpendToken;
  blobHashes: Uint8Array[];
}): Record<string, unknown> {
  const hashes = distinctHex32(req.blobHashes, GLOG_SLOT_GET_MAX, "blob_hashes");
  return { log_id: hex32(req.logId, "log_id"), blob_hashes: hashes, ...readCredential(req) };
}

/** `group-log-slot-put`: log_id, set_gen, expected_put_count, blob (exactly 16 KiB), token_pub, sig_token, write_tokens. */
export function encodeSlotPut(req: GlogSlotPutRequest): Record<string, unknown> {
  return {
    log_id: hex32(req.logId, "log_id"),
    set_gen: count(req.setGen, "set_gen"),
    expected_put_count: count(req.expectedPutCount, "expected_put_count"),
    blob: b64(req.blob, "blob"),
    ...tokenSig(req.tokenSig),
    write_tokens: tokens(req.writeTokens, "write_tokens"),
  };
}

/** `group-log-box-put`: log_id, set_gen, blob (at most 4 KiB), token_pub, sig_token, write_tokens. */
export function encodeBoxPut(req: GlogBoxPutRequest): Record<string, unknown> {
  return {
    log_id: hex32(req.logId, "log_id"),
    set_gen: count(req.setGen, "set_gen"),
    blob: b64(req.blob, "blob"),
    ...tokenSig(req.tokenSig),
    write_tokens: tokens(req.writeTokens, "write_tokens"),
  };
}

/** One `group-log-box-index` call: log_id, after_box_id (absent for the first page), read_token. */
export function encodeBoxIndexPage(
  logId: Uint8Array,
  readToken: GlogSpendToken,
  afterBoxId: string | null,
): Record<string, unknown> {
  return {
    log_id: hex32(logId, "log_id"),
    ...(afterBoxId !== null ? { after_box_id: afterBoxId } : {}),
    read_token: token(readToken, "read_token"),
  };
}

/** `group-log-box-get`: log_id, box_ids (1..64, distinct), read_token. */
export function encodeBoxGet(req: {
  logId: Uint8Array;
  readToken: GlogSpendToken;
  boxIds: Uint8Array[];
}): Record<string, unknown> {
  return {
    log_id: hex32(req.logId, "log_id"),
    box_ids: distinctHex32(req.boxIds, GLOG_BOX_GET_MAX, "box_ids"),
    read_token: token(req.readToken, "read_token"),
  };
}

/** `group-index-get`: index_id, page, minute, counter, sig. */
export function encodeIndexGet(req: GroupIndexGetRequest): Record<string, unknown> {
  return {
    index_id: hex32(req.indexId, "index_id"),
    page: count(req.page, "page"),
    minute: count(req.unixMinute, "minute"),
    counter: count(req.counter, "counter"),
    sig: sig(req.sig, "sig"),
  };
}

/** `group-index-prune`: index_id, entry_ids (1..256, hex), minute, counter, sig. */
export function encodeIndexPrune(req: GroupIndexPruneRequest): Record<string, unknown> {
  if (req.entryIds.length < 1 || req.entryIds.length > 256) {
    throw new GlogRequestShapeError("entry_ids", `${req.entryIds.length} ids, not 1..256`);
  }
  return {
    index_id: hex32(req.indexId, "index_id"),
    entry_ids: req.entryIds.map((id, i) => hex32(id, `entry_ids[${i}]`)),
    minute: count(req.unixMinute, "minute"),
    counter: count(req.counter, "counter"),
    sig: sig(req.sig, "sig"),
  };
}

/** `group-index-prune`: `{ deleted, count }`. */
export function decodeIndexPruneAnswer(
  fn: string,
  raw: unknown,
): { deleted: number; count: number } {
  const r = Reader.root(fn, raw);
  return { deleted: r.int("deleted"), count: r.int("count") };
}

/** `group.index-put`: index_id, entry (at most 4 KiB), and at the first put index_sign_pub + claim_sig. */
export function encodeIndexPut(req: GroupIndexPutRequest): Record<string, unknown> {
  return {
    index_id: hex32(req.indexId, "index_id"),
    ...(req.entry ? { entry: b64(req.entry, "entry") } : {}),
    ...(req.claim
      ? {
          index_sign_pub: hex32(req.claim.indexSignPub, "index_sign_pub"),
          claim_sig: sig(req.claim.sig, "claim_sig"),
        }
      : {}),
  };
}

// ── reading an answer ───────────────────────────────────────────────────────

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads one JSON object's fields, each by its one shape; every failure names `fn` and the path. */
class Reader {
  constructor(
    private readonly fn: string,
    private readonly obj: Obj,
    private readonly path: string,
  ) {}

  static root(fn: string, raw: unknown): Reader {
    if (!isObj(raw)) throw new GlogAnswerMalformedError(fn, "answer", "not an object");
    return new Reader(fn, raw, "");
  }

  private at(field: string): string {
    return this.path ? `${this.path}.${field}` : field;
  }

  fail(field: string, reason: string): never {
    throw new GlogAnswerMalformedError(this.fn, this.at(field), reason);
  }

  has(field: string): boolean {
    return this.obj[field] !== undefined;
  }

  int(field: string, min = 0): number {
    const v = this.obj[field];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) {
      this.fail(field, `not an integer >= ${min}`);
    }
    return v;
  }

  bool(field: string): boolean {
    const v = this.obj[field];
    if (typeof v !== "boolean") this.fail(field, "not a boolean");
    return v;
  }

  /** A flag Go writes only when true: absent is false, anything but `true` is malformed. */
  flagWhenTrue(field: string): boolean {
    const v = this.obj[field];
    if (v === undefined) return false;
    if (v !== true) this.fail(field, "present and not true");
    return true;
  }

  str(field: string): string {
    const v = this.obj[field];
    if (typeof v !== "string") this.fail(field, "not a string");
    return v;
  }

  hexText(field: string): string {
    const v = this.str(field);
    if (!HEX32.test(v)) this.fail(field, "not 64 lowercase hex characters");
    return v;
  }

  hex32(field: string): Uint8Array {
    return bytesOfHex(this.hexText(field));
  }

  /** `hex32` of a field an older server leaves out: absent is null, anything else malformed. */
  hex32OrNull(field: string): Uint8Array | null {
    return this.has(field) ? this.hex32(field) : null;
  }

  /** Standard base64 in its one spelling, non-empty; `len` pins the decoded length. */
  b64(field: string, len?: number): Uint8Array {
    const v = this.str(field);
    if (v === "" || v.length % 4 !== 0 || !B64.test(v)) this.fail(field, "not standard base64");
    const bytes = fromBase64(v);
    if (bytes.length === 0 || toBase64(bytes) !== v) this.fail(field, "not base64 in one spelling");
    if (len !== undefined && bytes.length !== len) {
      this.fail(field, `${bytes.length} bytes, not ${len}`);
    }
    return bytes;
  }

  sig(field: string): Uint8Array {
    return this.b64(field, SIG_BYTES);
  }

  objects(field: string): Reader[] {
    const v = this.obj[field];
    if (!Array.isArray(v)) this.fail(field, "not an array");
    return v.map((item, i) => {
      const path = `${this.at(field)}[${i}]`;
      if (!isObj(item)) throw new GlogAnswerMalformedError(this.fn, path, "not an object");
      return new Reader(this.fn, item, path);
    });
  }

  object(field: string): Reader {
    const v = this.obj[field];
    if (!isObj(v)) this.fail(field, "not an object");
    return new Reader(this.fn, v, this.at(field));
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && constantTimeEqual(a, b);

// ── answers ─────────────────────────────────────────────────────────────────

/**
 * create / append: `{ rev, entry_hash, receipt, tokens_spent, duplicate }`. The rev must
 * be the one asked for: an answer about another rev is not this request's.
 */
export function decodeAppendAnswer(fn: string, raw: unknown, askedRev: number): GlogAppendAnswer {
  const r = Reader.root(fn, raw);
  const rev = r.int("rev");
  if (rev !== askedRev) r.fail("rev", `${rev}, not the asked ${askedRev}`);
  r.int("tokens_spent");
  return {
    rev,
    entryHash: r.hex32("entry_hash"),
    receipt: r.sig("receipt"),
    duplicate: r.bool("duplicate"),
  };
}

/** `entry_hash` is the hash of the row's clear and the hashes of its other halves. */
function checkEntryHash(
  row: Reader,
  logId: Uint8Array,
  k: Pick<GlogKeptClear, "rev" | "prevHash" | "clear" | "sealedHash" | "removalHash">,
): void {
  const want = entryHashFromHashes(logId, k.rev, k.prevHash, k.clear, k.sealedHash, k.removalHash);
  if (!sameBytes(row.hex32("entry_hash"), want)) row.fail("entry_hash", "not the row's own hash");
}

/** A kept clear (`keptAnswer`): the clear and the HASHES of its (maybe pruned) halves. */
function keptClear(k: Reader, logId: Uint8Array): GlogKeptClear {
  const out: GlogKeptClear = {
    rev: k.int("rev"),
    prevHash: k.hex32("prev_hash"),
    clear: k.b64("clear"),
    sealedHash: k.hex32("sealed_hash"),
    removalHash: k.hex32("removal_hash"),
    receipt: k.sig("receipt"),
  };
  k.int("at_day");
  checkEntryHash(k, logId, out);
  return out;
}

/** A page entry (`answer`): whole (at or above oldest_rev), its halves those of its hashes. */
function servedEntry(e: Reader, logId: Uint8Array): GlogServedEntry {
  if (!e.bool("whole")) e.fail("whole", "a page entry whose halves are pruned");
  const hasRemoval = e.bool("has_removal");
  if (hasRemoval !== e.has("removal_sealed")) {
    e.fail("removal_sealed", `has_removal ${hasRemoval} disagrees with the field`);
  }
  const out: GlogServedEntry = {
    rev: e.int("rev"),
    prevHash: e.hex32("prev_hash"),
    clear: e.b64("clear"),
    sealed: e.b64("sealed"),
    removalSealed: hasRemoval ? e.b64("removal_sealed") : null,
    receipt: e.sig("receipt"),
  };
  const sealedHash = e.hex32("sealed_hash");
  const removalHash = e.hex32("removal_hash");
  if (!sameBytes(sealedHash, hashOfPart(out.sealed))) e.fail("sealed_hash", "not of sealed");
  if (!sameBytes(removalHash, hashOfPart(out.removalSealed))) {
    e.fail("removal_hash", "not of removal_sealed");
  }
  e.int("at_day");
  checkEntryHash(e, logId, { ...out, sealedHash, removalHash });
  return out;
}

/**
 * The final entry a `GLOG_GONE` read carries (`details.final`, the server's `answer()` of the
 * log's last row): always its clear and the hashes of its halves, checked against its own
 * `entry_hash`; the whole entry besides when its halves are kept (`whole`). And the owner-key
 * chain beside it (`details.owner_chain`, the server's `keptAnswer()` of each owner-change
 * entry after genesis and below the final): kept clears, each checked against its own
 * `entry_hash`, in strictly rising rev order, every one after genesis and below the final.
 * Every receipt and signature is the reader's to check, as any entry's.
 */
export function decodeGoneFinal(
  raw: Readonly<Record<string, unknown>>,
  ownerChain: ReadonlyArray<unknown>,
  logId: Uint8Array,
): { kept: GlogKeptClear; entry: GlogServedEntry | null; chain: GlogKeptClear[] } {
  const r = Reader.root("group-log-read", raw);
  const kept = keptClear(r, logId);
  const entry = r.bool("whole") ? servedEntry(r, logId) : null;
  const c = Reader.root("group-log-read", { owner_chain: ownerChain });
  let floor = 1;
  const chain = c.objects("owner_chain").map((k, i) => {
    const link = keptClear(k, logId);
    if (link.rev < floor) c.fail(`owner_chain[${i}].rev`, `${link.rev} below ${floor}`);
    if (link.rev >= kept.rev) c.fail(`owner_chain[${i}].rev`, `${link.rev} not below the final`);
    floor = link.rev + 1;
    return link;
  });
  return { kept, entry, chain };
}

const READ_STATES = ["live", "deleted", "moved"] as const;

/** One read page: the answer's own fields, and where its kept clears go on. */
export interface GlogReadPage extends Omit<GlogReadAnswer, "kept"> {
  setGen: number;
  kept: GlogKeptClear[] | null;
  keptNext: number | null;
  keptMore: boolean;
}

/**
 * One `group-log-read` answer: `{ state, genesis, tail_rev, tail_hash, oldest_rev, set_gen,
 * entries, more, kept?, kept_next?, kept_more? }`. Kept clears come from `keptFromRev` up,
 * in order, and a page that says more follow names where (`kept_next`, past its last row).
 */
export function decodeReadPage(
  fn: string,
  raw: unknown,
  logId: Uint8Array,
  wantKept: boolean,
  keptFromRev: number,
): GlogReadPage {
  const r = Reader.root(fn, raw);
  const state = r.str("state");
  if (!(READ_STATES as readonly string[]).includes(state)) r.fail("state", `"${state}"`);
  const genesis = keptClear(r.object("genesis"), logId);
  if (genesis.rev !== 0) r.fail("genesis.rev", "not 0");
  const tailRev = r.int("tail_rev");
  const entries = r.objects("entries").map(e => servedEntry(e, logId));
  let kept: GlogKeptClear[] | null = null;
  let keptNext: number | null = null;
  let keptMore = false;
  if (wantKept) {
    kept = r.objects("kept").map(k => keptClear(k, logId));
    let floor = keptFromRev;
    kept.forEach((k, i) => {
      if (k.rev < floor) r.fail(`kept[${i}].rev`, `${k.rev} below ${floor}`);
      floor = k.rev + 1;
    });
    keptNext = r.int("kept_next");
    keptMore = r.bool("kept_more");
    if (keptNext !== floor) r.fail("kept_next", `${keptNext}, not ${floor}`);
    if (keptMore && kept.length === 0) r.fail("kept_more", "more after an empty page");
  }
  return {
    genesis,
    entries,
    oldestRev: r.int("oldest_rev"),
    tailRev,
    tailHash: r.hex32("tail_hash"),
    setGen: r.int("set_gen"),
    more: r.bool("more"),
    // MUTATION: absent read as zero bytes — a server with no mark answers one mark for ever, and
    //   the reach of every group is skipped.
    changeMark: r.hex32OrNull("change_mark"),
    state: state as GlogReadAnswer["state"],
    kept,
    keptNext,
    keptMore,
  };
}

function slotRow(s: Reader): GlogSlotRow {
  return {
    setGen: s.int("set_gen"),
    tokenPub: s.hex32("token_pub"),
    putCount: s.int("put_count", 1),
    blobHash: s.hex32("blob_hash"),
    receipt: s.sig("receipt"),
  };
}

/** `group-log-slot-index`: `{ set_gen, slots, change_mark? }`, both generations in one list. */
export function decodeSlotIndexAnswer(fn: string, raw: unknown): GlogSlotIndexAnswer {
  const r = Reader.root(fn, raw);
  return {
    setGen: r.int("set_gen"),
    slots: r.objects("slots").map(slotRow),
    changeMark: r.hex32OrNull("change_mark"),
  };
}

/** `group-log-slot-get`: `{ blobs: [{ token_pub, set_gen, put_count, blob_hash, blob }] }`, each blob its hash's, each hash asked. */
export function decodeSlotGetAnswer(fn: string, raw: unknown, asked: Uint8Array[]): Uint8Array[] {
  return Reader.root(fn, raw)
    .objects("blobs")
    .map(b => {
      b.hex32("token_pub");
      b.int("set_gen");
      b.int("put_count", 1);
      const blobHash = b.hex32("blob_hash");
      const blob = b.b64("blob");
      if (!sameBytes(sha256(blob), blobHash)) b.fail("blob", "not the bytes of its blob_hash");
      if (!asked.some(h => sameBytes(h, blobHash))) b.fail("blob_hash", "not one asked for");
      return blob;
    });
}

/** `group-log-slot-put`: `{ token_pub, set_gen, put_count, blob_hash, receipt, tokens_spent, duplicate }`. */
export function decodeSlotPutAnswer(
  fn: string,
  raw: unknown,
  req: GlogSlotPutRequest,
): { putCount: number; receipt: Uint8Array } {
  const r = Reader.root(fn, raw);
  const putCount = r.int("put_count");
  if (putCount !== req.expectedPutCount + 1) {
    r.fail("put_count", `${putCount}, not ${req.expectedPutCount + 1}`);
  }
  if (r.int("set_gen") !== req.setGen) r.fail("set_gen", "not the asked generation");
  if (!sameBytes(r.hex32("token_pub"), req.tokenSig.tokenPub)) r.fail("token_pub", "not ours");
  if (!sameBytes(r.hex32("blob_hash"), sha256(req.blob))) r.fail("blob_hash", "not our blob's");
  r.int("tokens_spent");
  r.bool("duplicate");
  return { putCount, receipt: r.sig("receipt") };
}

/** `group-log-box-put`: `{ box_id, set_gen, tokens_spent, duplicate }`, the id `boxIdOf(blob)`. */
export function decodeBoxPutAnswer(
  fn: string,
  raw: unknown,
  req: GlogBoxPutRequest,
): { boxId: Uint8Array } {
  const r = Reader.root(fn, raw);
  const boxId = r.hex32("box_id");
  if (!sameBytes(boxId, boxIdOf(req.blob))) r.fail("box_id", "not our blob's id");
  if (r.int("set_gen") !== req.setGen) r.fail("set_gen", "not the asked generation");
  r.int("tokens_spent");
  r.bool("duplicate");
  return { boxId };
}

/**
 * One `group-log-box-index` page: `{ set_gen, boxes: [{ box_id, set_gen, bytes }], more,
 * change_mark? }`, in ascending id order after `afterBoxId`. `lastId` is where the next page
 * starts.
 */
export function decodeBoxIndexPage(
  fn: string,
  raw: unknown,
  afterBoxId: string | null,
): { rows: GlogBoxRow[]; more: boolean; lastId: string | null; changeMark: Uint8Array | null } {
  const r = Reader.root(fn, raw);
  r.int("set_gen");
  let last = afterBoxId;
  const rows = r.objects("boxes").map(b => {
    const id = b.hexText("box_id");
    if (last !== null && id <= last) b.fail("box_id", "not after the one before it");
    last = id;
    return { setGen: b.int("set_gen"), boxId: bytesOfHex(id), bytes: b.int("bytes", 1) };
  });
  const more = r.bool("more");
  if (more && rows.length === 0) r.fail("more", "more after an empty page");
  return { rows, more, lastId: last, changeMark: r.hex32OrNull("change_mark") };
}

/** `group-log-box-get`: `{ boxes: [{ box_id, set_gen, blob }] }`, each id asked and the hash of its blob. */
export function decodeBoxGetAnswer(fn: string, raw: unknown, asked: Uint8Array[]): Uint8Array[] {
  return Reader.root(fn, raw)
    .objects("boxes")
    .map(b => {
      const id = b.hex32("box_id");
      if (!asked.some(a => sameBytes(a, id))) b.fail("box_id", "not one asked for");
      b.int("set_gen");
      const blob = b.b64("blob");
      if (!sameBytes(boxIdOf(blob), id)) b.fail("blob", "not the bytes of its box_id");
      return blob;
    });
}

/** `group-index-get`: `{ entries: [{ entry_id, blob, at_day }], count, more }`, each id the hash of its blob. */
export function decodeIndexGetAnswer(
  fn: string,
  raw: unknown,
): { entries: Uint8Array[]; more: boolean } {
  const r = Reader.root(fn, raw);
  const entries = r.objects("entries").map(e => {
    const id = e.hex32("entry_id");
    const blob = e.b64("blob");
    if (!sameBytes(sha256(blob), id)) e.fail("entry_id", "not the hash of its blob");
    e.int("at_day");
    return blob;
  });
  r.int("count");
  return { entries, more: r.bool("more") };
}

/** `group.index-put`: `{ entry_id, duplicate? }` (written only when true), the id the hash of the entry sent. */
export function decodeIndexPutAnswer(fn: string, raw: unknown, entry: Uint8Array | null): void {
  const r = Reader.root(fn, raw);
  if (entry === null) {
    // The claim alone: the server says the index is pinned, and nothing else.
    if (!r.flagWhenTrue("pinned")) r.fail("pinned", "the claim alone answered without the pin");
    return;
  }
  if (!sameBytes(r.hex32("entry_id"), sha256(entry))) r.fail("entry_id", "not our entry's hash");
  r.flagWhenTrue("duplicate");
}

// ── refusals ────────────────────────────────────────────────────────────────

/**
 * The codes that say the request may or may not have landed (`GlogTransportError`, a
 * write retries the same bytes): the client's own timeout (a call the app's suspension
 * cut off included, `INTERRUPTED`) and lost connection, the
 * gateway that did not answer or did not run the function, and the function's own
 * retryable failures (`SERVER_ERROR`, `STORAGE_ERROR`: a store error at the commit may
 * have committed). `authRpcInvoke` reports a failed fetch and a non-JSON answer (a
 * gateway's HTML 502) as `SERVER_ERROR` too, so the two are one code here.
 */
const TRANSPORT_CODES: ReadonlySet<string> = new Set([
  "TIMEOUT",
  INTERRUPTED,
  "NOT_CONNECTED",
  "INVOKE_FAILED",
  "SERVER_ERROR",
  "STORAGE_ERROR",
  "SERVICE_UNAVAILABLE",
  "FUNCTION_UNAVAILABLE",
  "NAMESPACE_GATEWAY_UNAVAILABLE",
]);

const BUDGET_REASONS: readonly GlogBudgetReason[] = [
  "tokens",
  "owner_calls",
  "root_entries",
  "boxes",
  "full_checkpoints",
  "owner_bytes",
];

/**
 * What a call's failure means, by its code (`AuthRpcError` and `RpcError` both carry
 * `code`, `message` and `details`): a refusal of its own type, a `GlogTransportError`,
 * a `GlogRateLimitedError` (`RATE_LIMITED`, with the server's `retry_after`), or — anything
 * else, a code this build does not map (`VALIDATION_FAILED`: the request's JSON, a caller's
 * bug; `AUTH_FORBIDDEN`; `NAMESPACE_MISCONFIGURED`) or an
 * error with no code — the error itself, unchanged.
 */
export function glogErrorOf(fn: string, err: unknown): unknown {
  if (!isObj(err)) return err;
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  if (typeof e.code !== "string") return err;
  const code = e.code;
  const message = typeof e.message === "string" ? e.message : "";
  const d: Reader = new Reader(fn, isObj(e.details) ? e.details : {}, "error.details");
  switch (code) {
    case "GLOG_STALE":
      return new GlogStaleError(d.int("tail_rev"), d.hex32("tail_hash"));
    case "GLOG_NOT_IN_SET":
      return new GlogNotInSetError(message);
    case "GLOG_BAD_SIGNATURE":
      return new GlogBadSignatureError(message);
    case "GLOG_BAD_ADMIN":
      return new GlogBadAdminError(message);
    case "GLOG_BAD_OWNER":
      return new GlogBadOwnerError(message);
    case "GLOG_BAD_SET":
      return new GlogBadSetError(message);
    case "GLOG_SLOT_STALE":
      return new GlogSlotStaleError(d.int("put_count"));
    case "GLOG_TOO_LARGE":
      return new GlogTooLargeError(d.int("class", 1));
    case "GLOG_GONE": {
      const state = d.str("state");
      if (state !== "deleted" && state !== "moved") d.fail("state", `"${state}"`);
      const details = isObj(e.details) ? (e.details as Record<string, unknown>) : {};
      const raw = details.final;
      const chain = details.owner_chain;
      if (raw !== undefined && !isObj(raw)) d.fail("final", "not an object");
      // A read's gone answer carries the final AND the owner chain; a write's, neither.
      if ((raw === undefined) !== (chain === undefined)) {
        d.fail("owner_chain", raw === undefined ? "without a final" : "missing beside the final");
      }
      if (chain !== undefined && !Array.isArray(chain)) d.fail("owner_chain", "not an array");
      return new GlogGoneError(
        state,
        (raw as Record<string, unknown> | undefined) ?? null,
        (chain as unknown[] | undefined) ?? null,
      );
    }
    case "GLOG_INTERNAL":
      return new GlogInternalError(
        d.str("reason"),
        (err as { retryable?: unknown }).retryable === true,
      );
    case "GLOG_UNKNOWN":
      return new GlogUnknownError(message);
    case "GLOG_BUDGET": {
      const reason = d.str("reason");
      if (!(BUDGET_REASONS as readonly string[]).includes(reason)) d.fail("reason", `"${reason}"`);
      return new GlogBudgetError(`GLOG_BUDGET ${reason}`, reason as GlogBudgetReason);
    }
    case "GLOG_KEY_DAY":
      return new GlogKeyDayError(d.int("current"));
    case "GLOG_REPLAY":
      return new GlogReplayError(message);
    case "GLOG_CLOCK":
      return new GlogClockError(d.int("server_minute"));
    case "GLOG_MALFORMED":
      // `clear_wire`, `clear_body`, `sealed_len`, `header`, `rev`, `genesis`.
      return new GlogMalformedError(d.str("reason"));
    case "GROUP_INDEX_FULL":
      return new GroupIndexFullError(message);
    case "GROUP_INDEX_UNKNOWN":
      return new GroupIndexUnknownError(message);
    case "RATE_LIMITED":
      // The wait the server named, read once (`rateLimit.ts`): never a refusal of the log.
      return glogRateLimitOf(fn, err);
  }
  if (TRANSPORT_CODES.has(code)) {
    return new GlogTransportError(`${fn}: ${code}: ${message}`, code === INTERRUPTED);
  }
  return err;
}
