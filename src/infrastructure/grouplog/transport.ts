/**
 * The group log's server, as the client sees it.
 *
 * Every function here is `public: true` at the gateway and called with no session
 * (`authRpcInvoke(…, { withoutSession: true })`), except `indexPut`, which goes through
 * the router as a session-bound, finished-account op. The signature or the
 * VOPRF token is the credential; nothing here names an account, a device or a door.
 *
 * EVERY REFUSAL IS ITS OWN TYPE (the rule: "two facts"). A caller tells a lost
 * CAS from a token outside the set from an exhausted budget by `instanceof`, never by a
 * string, and a lost ANSWER (`GlogTransportError`: the request may or may not have
 * landed) is never confused with a refusal.
 *
 * The production transport is `rpcTransport.ts` (its wire, `rpcWireShapes.ts`); the TS
 * double `tests/helpers/groupLogDouble.ts` implements this interface for the specs and
 * the fuzz.
 */

import type { GlogEntryParts } from "@/data/crypto/v2/glogWire";

// ── credentials ─────────────────────────────────────────────────────────────

/** One redeemed VOPRF token of the log family: its key day in clear, its value opaque. */
export interface GlogSpendToken {
  keyDay: number;
  value: Uint8Array;
}

/** A signature by a token of the current set. */
export interface GlogTokenSig {
  tokenPub: Uint8Array;
  sig: Uint8Array;
}

/**
 * The owner key standing in for VOPRF tokens: a signature over
 * `ownerCallMessage(function, log_id, H(request), unix_minute, counter)`.
 * `H(request)` is the hash the call names: `appendRequestHash` for an append,
 * `readRequestHash` / `slotIndexRequestHash` / `slotGetRequestHash` for the three reads that
 * take one (glogWire.ts, the server's GlogReadReq / GlogSlotIndexReq / GlogSlotGetReq).
 */
export interface GlogOwnerCall {
  unixMinute: number;
  counter: number;
  sig: Uint8Array;
}

// ── entries ─────────────────────────────────────────────────────────────────

export interface GlogServedEntry extends GlogEntryParts {
  rev: number;
  prevHash: Uint8Array;
  /** `sig_ns(receiptMessage(log_id, rev, entry_hash))`. */
  receipt: Uint8Array;
}

/**
 * A kept clear half: genesis, every root entry's, and every entry's that carries
 * `clear.admin` or `clear.owner`. Its sealed halves may be pruned, so it carries their
 * HASHES: a reader recomputes `entry_hash` from them and the clear, and checks the
 * receipt, without the bytes (a choice made here: the log's rules say only that the clear is kept).
 */
export interface GlogKeptClear {
  rev: number;
  prevHash: Uint8Array;
  clear: Uint8Array;
  sealedHash: Uint8Array;
  removalHash: Uint8Array;
  receipt: Uint8Array;
}

// ── requests and answers ────────────────────────────────────────────────────

export interface GlogCreateRequest {
  logId: Uint8Array;
  /** Entry 0: rev 0 over the zero hash, carrying `set`, `admin`, `owner` and `root` (genesis is the first root entry). */
  genesis: GlogEntryParts;
  /** The creator's token in the genesis set signs `appendMessage(log_id, 0, zero, genesis)`. */
  tokenSig: GlogTokenSig;
  writeTokens: GlogSpendToken[];
}

export interface GlogAppendRequest {
  logId: Uint8Array;
  rev: number;
  prevHash: Uint8Array;
  entry: GlogEntryParts;
  /** Exactly one of `tokenSig` and `ownerCall` (an owner append needs no token). */
  tokenSig?: GlogTokenSig;
  ownerCall?: GlogOwnerCall;
  /** Empty for an owner call and for an admin-key rekey inside the log's daily 64. */
  writeTokens: GlogSpendToken[];
}

export interface GlogAppendAnswer {
  rev: number;
  entryHash: Uint8Array;
  receipt: Uint8Array;
  /** The bytes were already the entry at `rev` (a retry after a lost answer). */
  duplicate: boolean;
}

/**
 * What pays for a page past the first, when an answer continues: each page is a call of its
 * own, paid on its own. A read token per page, or, for an owner-key read, the owner call over
 * THAT page's request hash (`readRequestHash(log_id, since_rev, want_kept, kept_from_rev)`).
 */
export type GlogPageCredential =
  | { readToken: () => Promise<GlogSpendToken> }
  | { ownerCall: (requestHash: Uint8Array) => Promise<GlogOwnerCall> };

export interface GlogReadRequest {
  logId: Uint8Array;
  sinceRev: number;
  readToken?: GlogSpendToken;
  ownerCall?: GlogOwnerCall;
  /**
   * Also answer the kept clear halves (roots, admin and owner key changes). The server
   * serves them in pages; the transport reads them all, so `kept` is complete.
   */
  wantKept?: boolean;
  /**
   * Pays for each further page of kept clears. Without it, an answer whose kept clears
   * continue is refused by name (`GlogAnswerUnrepresentableError`), never shortened.
   */
  morePages?: GlogPageCredential;
}

export interface GlogReadAnswer {
  /** Entry 0's clear half, served with every read. */
  genesis: GlogKeptClear;
  /** From `max(sinceRev, oldestRev)`; at least one whole entry when any is due. */
  entries: GlogServedEntry[];
  oldestRev: number;
  tailRev: number;
  tailHash: Uint8Array;
  /** More entries follow this page. */
  more: boolean;
  state: "live" | "deleted" | "moved";
  kept: GlogKeptClear[] | null;
  /**
   * The log's change mark (`change_mark`): a value the server derives from the log row's commit
   * mark, which every write on the log (an entry, a slot, a box) sets anew. Read before the rows
   * it came with, so it is never newer than them. Null when the server named none (one older
   * than the mark), or when the pages of one answer named different ones.
   */
  changeMark: Uint8Array | null;
}

export interface GlogSlotRow {
  setGen: number;
  tokenPub: Uint8Array;
  putCount: number;
  blobHash: Uint8Array;
  /** `sig_ns(slotReceiptMessage(...))`. */
  receipt: Uint8Array;
}

export interface GlogSlotIndexAnswer {
  setGen: number;
  /** Both generations kept. */
  slots: GlogSlotRow[];
  /** The log's change mark with these rows (`GlogReadAnswer.changeMark`); null: none named. */
  changeMark: Uint8Array | null;
}

export interface GlogSlotPutRequest {
  logId: Uint8Array;
  setGen: number;
  expectedPutCount: number;
  blob: Uint8Array;
  /** The caller's token signs `slotMessage(...)`; the row key is the token. */
  tokenSig: GlogTokenSig;
  writeTokens: GlogSpendToken[];
}

export interface GlogBoxRow {
  setGen: number;
  boxId: Uint8Array;
  bytes: number;
}

/** The whole box index, and the log's change mark its pages named. */
export interface GlogBoxIndexAnswer {
  rows: GlogBoxRow[];
  /**
   * The change mark every page named (`GlogReadAnswer.changeMark`); null when a page named none
   * or two pages named different ones: a write landed between them.
   */
  changeMark: Uint8Array | null;
}

export interface GlogBoxPutRequest {
  logId: Uint8Array;
  setGen: number;
  blob: Uint8Array;
  /** A token of the set signs `boxPutMessage(...)`; the row names no token (unlabelled). */
  tokenSig: GlogTokenSig;
  writeTokens: GlogSpendToken[];
}

export interface GroupIndexGetRequest {
  indexId: Uint8Array;
  page: number;
  unixMinute: number;
  counter: number;
  /** `index_sign` over `"anchat-glog-index-read-v1" ‖ index_id ‖ page ‖ unix_minute ‖ counter`. */
  sig: Uint8Array;
}

export interface GroupIndexPutRequest {
  indexId: Uint8Array;
  /**
   * `sealToKey("anchat-glog-index-v1", index_id, index_kem_pub, { log_id })`; null: the claim
   * alone, the pin an account puts when its words first derive the index.
   */
  entry: Uint8Array | null;
  /** The first put to an index pins it to the account: `index_sign_pub` and its claim signature. */
  claim?: { indexSignPub: Uint8Array; sig: Uint8Array };
}

export interface GroupIndexPruneRequest {
  indexId: Uint8Array;
  /** 1 to 256 distinct entry ids, each `SHA-256(entry)`, in the order signed. */
  entryIds: Uint8Array[];
  unixMinute: number;
  counter: number;
  /** `index_sign` over `indexPruneMessage(index_id, entry_ids, unix_minute, counter)`. */
  sig: Uint8Array;
}

// ── the interface ───────────────────────────────────────────────────────────

export interface GroupLogTransport {
  create(req: GlogCreateRequest): Promise<GlogAppendAnswer>;
  append(req: GlogAppendRequest): Promise<GlogAppendAnswer>;
  read(req: GlogReadRequest): Promise<GlogReadAnswer>;
  slotIndex(req: { logId: Uint8Array; readToken: GlogSpendToken }): Promise<GlogSlotIndexAnswer>;
  slotGet(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    blobHashes: Uint8Array[];
  }): Promise<Uint8Array[]>;
  slotPut(req: GlogSlotPutRequest): Promise<{ putCount: number; receipt: Uint8Array }>;
  boxPut(req: GlogBoxPutRequest): Promise<{ boxId: Uint8Array }>;
  /**
   * The whole box index. The server answers 1,024 rows a page, each page a call paid with its
   * own read token: the first with `readToken`, every further one from `moreReadTokens`
   * (without it, an index that continues is refused by name, never shortened).
   */
  boxIndex(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    moreReadTokens?: () => Promise<GlogSpendToken>;
  }): Promise<GlogBoxIndexAnswer>;
  boxGet(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    boxIds: Uint8Array[];
  }): Promise<Uint8Array[]>;
  indexGet(req: GroupIndexGetRequest): Promise<{ entries: Uint8Array[]; more: boolean }>;
  indexPut(req: GroupIndexPutRequest): Promise<void>;
  /** Delete named entries, to a signature by `index_sign` (only `R` prunes, at a recovery). */
  indexPrune(req: GroupIndexPruneRequest): Promise<{ deleted: number; count: number }>;
}

/** At most this many slot blobs per `slotGet`. */
export const GLOG_SLOT_GET_MAX = 16;

// ── refusals, one type each ──────────────────────────────────────────

export type GlogRefusalCode =
  | "GLOG_STALE"
  | "GLOG_NOT_IN_SET"
  | "GLOG_BAD_SIGNATURE"
  | "GLOG_BAD_ADMIN"
  | "GLOG_BAD_OWNER"
  | "GLOG_BAD_SET"
  | "GLOG_SLOT_STALE"
  | "GLOG_TOO_LARGE"
  | "GLOG_GONE"
  | "GLOG_UNKNOWN"
  | "GLOG_BUDGET"
  | "GLOG_KEY_DAY"
  | "GLOG_REPLAY"
  | "GLOG_CLOCK"
  | "GLOG_MALFORMED"
  | "GLOG_INTERNAL"
  | "GROUP_INDEX_FULL"
  | "GROUP_INDEX_UNKNOWN";

/** A refusal by name: the server answered, and this is what it said. */
export abstract class GlogRefusal extends Error {
  abstract readonly code: GlogRefusalCode;
  constructor(detail?: string) {
    super(detail);
    this.name = "GlogRefusal";
  }
}

/** The CAS lost: read, then re-judge. */
export class GlogStaleError extends GlogRefusal {
  readonly code = "GLOG_STALE" as const;
  constructor(
    readonly tailRev: number,
    readonly tailHash: Uint8Array,
  ) {
    super(`GLOG_STALE at ${tailRev}`);
  }
}
/** The signing token is not in the current set: read the log and resolve. */
export class GlogNotInSetError extends GlogRefusal {
  readonly code = "GLOG_NOT_IN_SET" as const;
}
export class GlogBadSignatureError extends GlogRefusal {
  readonly code = "GLOG_BAD_SIGNATURE" as const;
}
export class GlogBadAdminError extends GlogRefusal {
  readonly code = "GLOG_BAD_ADMIN" as const;
}
export class GlogBadOwnerError extends GlogRefusal {
  readonly code = "GLOG_BAD_OWNER" as const;
}
/** A set key that is not a canonical prime-order point, or a set above 256. */
export class GlogBadSetError extends GlogRefusal {
  readonly code = "GLOG_BAD_SET" as const;
}
export class GlogSlotStaleError extends GlogRefusal {
  readonly code = "GLOG_SLOT_STALE" as const;
  constructor(readonly putCount: number) {
    super(`GLOG_SLOT_STALE at ${putCount}`);
  }
}
export class GlogTooLargeError extends GlogRefusal {
  readonly code = "GLOG_TOO_LARGE" as const;
  constructor(readonly maxClass: number) {
    super(`GLOG_TOO_LARGE over ${maxClass}`);
  }
}
export class GlogGoneError extends GlogRefusal {
  readonly code = "GLOG_GONE" as const;
  /**
   * A read of a gone log carries the log's final entry (`details.final`: its kept clear,
   * hashes and receipt, as the server stores it), so the reader learns the move or the delete
   * it paid a token for, and the log's owner-key chain (`details.owner_chain`: the kept clears
   * of every entry after genesis and below the final that changed the owner key, in rev order),
   * so a reader whose tail is before a transfer walks from the owner key it holds to the one
   * that signed the final. Both kept as served, unverified: whoever applies
   * them checks every receipt and signature. Both null for a write, which the server answers
   * with the state alone; a read's answer carries both (the decoder refuses one without the other).
   */
  constructor(
    readonly reason: "deleted" | "moved",
    readonly final: Readonly<Record<string, unknown>> | null = null,
    readonly ownerChain: ReadonlyArray<unknown> | null = null,
  ) {
    super(`GLOG_GONE ${reason}`);
  }
}
/** No such log: never created, or dropped after its 30 days. */
export class GlogUnknownError extends GlogRefusal {
  readonly code = "GLOG_UNKNOWN" as const;
}
/** Which budget a `GLOG_BUDGET` was (`oramahost` GlogBudgetTokens, …). */
export type GlogBudgetReason =
  | "tokens"
  | "owner_calls"
  | "root_entries"
  | "boxes"
  /** The log's full checkpoints of the server's day are landed (four, `oh.GlogFullCheckpointsPerDay`). */
  | "full_checkpoints"
  /**
   * The owner key's landed bytes of the server's day for the log (`oh.GlogOwnerBytesPerDay`,
   * 8 MiB): an owner-key append past them waits for the next day.
   */
  | "owner_bytes";

/**
 * A budget is spent: too few, unknown, expired or spent VOPRF tokens (`tokens`), the log's
 * owner calls (`owner_calls`), the day's root entries (`root_entries`), a generation's boxes
 * (`boxes`), the day's full checkpoints (`full_checkpoints`), the owner key's bytes of the day
 * (`owner_bytes`). `reason` is null where nothing named the budget (the TS double's own refusals).
 */
export class GlogBudgetError extends GlogRefusal {
  readonly code = "GLOG_BUDGET" as const;
  constructor(
    detail?: string,
    readonly reason: GlogBudgetReason | null = null,
  ) {
    super(detail);
  }
}
/** A key day that is not the server's today: re-select at once, charged nothing. */
export class GlogKeyDayError extends GlogRefusal {
  readonly code = "GLOG_KEY_DAY" as const;
  constructor(readonly current: number) {
    super(`GLOG_KEY_DAY ${current}`);
  }
}
/** The same owner-call bytes twice: sign a new counter. */
export class GlogReplayError extends GlogRefusal {
  readonly code = "GLOG_REPLAY" as const;
}
export class GlogClockError extends GlogRefusal {
  readonly code = "GLOG_CLOCK" as const;
  constructor(readonly serverMinute: number) {
    super(`GLOG_CLOCK ${serverMinute}`);
  }
}
/**
 * The function's OWN failure, said where its code can tell (`oh.GlogInternal`): `reason`
 * names it (`randomness`, `redeem`, `raced`, `genesis_missing`, `final_missing`,
 * `index_facts`). NOT a lost answer: the server says nothing landed, so a write is built and
 * sent afresh, never "the same bytes"; `retryable` is the server's word on asking again.
 */
export class GlogInternalError extends GlogRefusal {
  readonly code = "GLOG_INTERNAL" as const;
  constructor(
    readonly reason: string,
    readonly retryable: boolean,
  ) {
    super(`GLOG_INTERNAL ${reason}`);
  }
}

/** A clear half the server cannot parse, or a length that is no class. The design names none: decided here. */
export class GlogMalformedError extends GlogRefusal {
  readonly code = "GLOG_MALFORMED" as const;
}
export class GroupIndexFullError extends GlogRefusal {
  readonly code = "GROUP_INDEX_FULL" as const;
}
/** Nothing was ever put to this index (no pin): a fact apart from an index whose page is empty. */
export class GroupIndexUnknownError extends GlogRefusal {
  readonly code = "GROUP_INDEX_UNKNOWN" as const;
}

/**
 * The request may or may not have landed: the connection dropped, the gateway timed
 * out, the answer was lost. NOT a refusal: a write retries THE SAME BYTES.
 */
export class GlogTransportError extends Error {
  constructor(
    detail: string,
    /** The call was cut off by the app being suspended (`INTERRUPTED`), not by the server. */
    readonly interrupted: boolean = false,
  ) {
    super(`GLOG_TRANSPORT: ${detail}`);
    this.name = "GlogTransportError";
  }
}

/**
 * `RATE_LIMITED`: the gateway's limiter (`scope=per_ip` when phones share one address) or a function's own day budget (`group.index-put`) refused the call
 * BEFORE anything landed, and named when to ask again (`retry_after`, seconds). Neither a
 * refusal of the log nor a lost answer: the same request is sent again once the wait is
 * over (`rateLimit.ts`), and a wait too long to sit through is handed to the caller here,
 * with `retryAfterMs` (null when the server named none).
 */
export class GlogRateLimitedError extends Error {
  readonly code = "RATE_LIMITED" as const;
  constructor(
    readonly fn: string,
    readonly retryAfterMs: number | null,
    /** The limiter's scope (`per_ip`, …) or the function's budget reason, when it named one. */
    readonly limit: string | null,
    detail: string,
  ) {
    super(`GLOG_RATE_LIMITED ${fn}: ${detail}`);
    this.name = "GlogRateLimitedError";
  }
}

// ── where the write loop gets its tokens ────────────────────────────────────

/** The log family's tokens, from the token wallet (the wallet is not this module's). */
export interface GlogTokenSource {
  /** `n` write tokens of the server's today, or `GlogBudgetError` when the wallet holds too few. */
  writeTokens(n: number): Promise<GlogSpendToken[]>;
  readToken(): Promise<GlogSpendToken>;
}
