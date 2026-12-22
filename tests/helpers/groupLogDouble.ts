/**
 * A TS double of the group log's server, implementing `GroupLogTransport` in memory for the
 * specs and the fuzz.
 *
 * It does what the Go functions must do, from the clear half alone: parse it (`GLOG_MALFORMED`),
 * check the size class, verify the admin and owner signatures its ops need, check the VOPRF
 * tokens FIRST (a refusal after that check spends one), the token signature and its membership
 * in the current set, the CAS on `(rev, prev_hash)`, answer a byte-identical retry with the
 * receipt it holds, apply the clear ops (the set replaced whole, slots moved a generation, an
 * `ends_self` token dropped, the key chains, the final op), keep genesis and the clear halves of
 * root, admin and owner entries for the log's life, and sign receipts with a TEST key.
 *
 * Budgets are counters: VOPRF tokens are opaque values it issued (`issue`), each spendable once on
 * its key day; an admin-key rekey spends none, 64 a day per log, and a refusal of one
 * counts against those 64 instead of a token; owner calls and landed root entries have their caps;
 * at most four full checkpoints land a UTC day per log (an owner-signed one is neither refused nor
 * counted).
 *
 * Aligned with the Go functions: a token count that is not exactly `writeTokensFor` of the
 * bytes stored is VALIDATION_FAILED `write_tokens` (an append may send none and is then judged on
 * its budget); an owner call with tokens is VALIDATION_FAILED `owner_call_with_tokens`; a write to
 * a gone log is GLOG_GONE {state} charging one token, a read of one GLOG_GONE {state, final,
 * owner_chain} after spending its token (a final keeps the clear halves of the owner-key changes); a slot or box put judges unknown/gone, then the signature, then the
 * generation (an old one is GLOG_STALE {tail_rev, tail_hash}), then the membership, then the put
 * count, then the tokens; a slot is exactly 16,384 bytes and a box at most 4,096. The index
 * verifies its read and prune signatures (clock and replay as owner calls), checks the first put's
 * claim, answers a repeated entry `duplicate`, and takes 16 puts a day. `logIssue` is `log.issue`
 * (fixed batches of 64, GLOG_COUNT_MISMATCH {expected}, GLOG_KEY_DAY {current}).
 *
 * Faults for the fuzz: `loseNextAnswers(n)` applies a request and then throws
 * `GlogTransportError` (a lost answer), `dropNextRequests(n)` throws before applying.
 */

import { ed25519PublicKey, ed25519Sign, randomBytes, sha256 } from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import {
  indexClaimMessage,
  indexPruneMessage,
  indexReadMessage,
} from "@/data/crypto/v2/glogMember";
import {
  adminSigMessage,
  appendMessage,
  boxIdOf,
  boxPutMessage,
  clearAuthorityNeeded,
  decodeClearBody,
  decodeClearWire,
  entryBytes,
  entryHash,
  entryHashFromHashes,
  entrySizeAllowed,
  GLOG_MAX_CLASS_LIGHT_SET,
  GLOG_MAX_CLASS_NO_SET,
  GLOG_MAX_CLASS_SET,
  GLOG_MAX_SET,
  hashOfPart,
  hexOf,
  ownerCallMessage,
  ownerSigMessage,
  readRequestHash,
  receiptMessage,
  slotGetRequestHash,
  slotIndexRequestHash,
  slotMessage,
  slotReceiptMessage,
  writeTokensFor,
  ZERO_HASH,
  type GlogClear,
  type GlogEntryParts,
} from "@/data/crypto/v2/glogWire";
import {
  GlogBadAdminError,
  GlogBadOwnerError,
  GlogBadSetError,
  GlogBadSignatureError,
  GlogBudgetError,
  GlogClockError,
  GlogGoneError,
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
  type GlogBoxIndexAnswer,
  type GlogCreateRequest,
  type GlogKeptClear,
  type GlogOwnerCall,
  type GlogReadAnswer,
  type GlogReadRequest,
  type GlogServedEntry,
  type GlogSlotIndexAnswer,
  type GlogSlotPutRequest,
  type GlogSpendToken,
  type GroupIndexGetRequest,
  type GroupIndexPruneRequest,
  type GroupIndexPutRequest,
  type GroupLogTransport,
} from "@/infrastructure/grouplog/transport";

/** The receipt key of the double: a TEST seed, never a real one. */
export const TEST_ONLY_GLOG_RECEIPT_SEED = new Uint8Array(32).fill(0x5e);
export const TEST_GLOG_RECEIPT_PUB = ed25519PublicKey(TEST_ONLY_GLOG_RECEIPT_SEED);

const ADMIN_REKEYS_PER_DAY = 64;
const OWNER_CALLS_PER_MINUTE = 60;
const OWNER_CALLS_PER_DAY = 2000;
const ROOTS_PER_DAY = 20;
const READ_PAGE_BYTES = 512 * 1024;
const INDEX_MAX = 256;
const INDEX_PUTS_PER_DAY = 16;
const FULL_PER_DAY = 4;
/** One slot class; a box row at most 4 KiB (`oh.GlogBoxMaxBytes`). */
const SLOT_BYTES = 16 * 1024;
const BOX_MAX_BYTES = 4096;

/** A refusal the double answers outside the log family's names, as the RPC layer throws it. */
export function validationFailed(reason: string): Error {
  return Object.assign(new Error(`VALIDATION_FAILED: ${reason}`), {
    code: "VALIDATION_FAILED",
    retryable: false,
    details: { reason },
  });
}

interface StoredEntry extends GlogEntryParts {
  rev: number;
  prevHash: Uint8Array;
  hash: Uint8Array;
  receipt: Uint8Array;
  day: number;
  clearParsed: GlogClear;
}

interface Slot {
  blob: Uint8Array;
  putCount: number;
  blobHash: Uint8Array;
  receipt: Uint8Array;
}

interface Log {
  logId: Uint8Array;
  entries: Map<number, StoredEntry>;
  kept: Map<number, GlogKeptClear>;
  /** The revs whose clear changed the owner key (genesis included), with the day each landed: what a final keeps (0242). */
  ownerChanges: Map<number, number>;
  tailRev: number;
  tailHash: Uint8Array;
  oldestRev: number;
  setGen: number;
  tokens: Set<string>;
  adminPub: Uint8Array;
  ownerPub: Uint8Array;
  state: "live" | "deleted" | "moved";
  slots: Map<string, Slot>;
  slotsPrev: Map<string, Slot>;
  boxes: Map<string, { setGen: number; blob: Uint8Array }>;
  adminRekeys: { day: number; n: number };
  roots: { day: number; n: number };
  fulls: { day: number; n: number };
  ownerCalls: { day: number; n: number; minute: number; m: number };
  /** Set anew by every commit on the log (an entry, a slot, a box), as the row's `commit_mark`. */
  commitMark: Uint8Array;
}

const eq = (a: Uint8Array, b: Uint8Array): boolean => constantTimeEqual(a, b);
const sameBytes = (a: Uint8Array | null, b: Uint8Array | null): boolean =>
  a === null || b === null ? a === b : eq(a, b);

export class GroupLogDouble implements GroupLogTransport {
  private readonly logs = new Map<string, Log>();
  private readonly issued = new Map<string, number>();
  private readonly spent = new Set<string>();
  private readonly ownerReplay = new Map<string, number>();
  private readonly indexes = new Map<
    string,
    { signPub: Uint8Array | null; entries: Uint8Array[]; puts: { day: number; n: number } }
  >();
  /** The account a session-bound index put comes from (the router's caller); null: unchecked. */
  indexCaller: string | null = null;
  private lose = 0;
  private drop = 0;
  /** Every request that reached the double, by function: what a no-pair scan reads. */
  readonly calls: Array<{ fn: string }> = [];

  constructor(private readonly nowMs: () => number) {}

  /** Whether the three reads answer the log's change mark (a server before it answers none). */
  answersChangeMark = true;

  /** The change mark the reads answer for `l` (as the server's: a digest, never the raw mark). */
  private changeMarkOf(l: Log): Uint8Array | null {
    if (!this.answersChangeMark) return null;
    return sha256(new Uint8Array([...l.logId, ...l.commitMark]));
  }

  private today(): number {
    return Math.floor(this.nowMs() / 86_400_000);
  }

  /** VOPRF tokens of the log family, dated `day` (today by default), each spendable once. */
  issue(n: number, day = this.today()): GlogSpendToken[] {
    const out: GlogSpendToken[] = [];
    for (let i = 0; i < n; i++) {
      const value = randomBytes(32);
      this.issued.set(hexOf(value), day);
      out.push({ keyDay: day, value });
    }
    return out;
  }

  loseNextAnswers(n: number): void {
    this.lose += n;
  }

  dropNextRequests(n: number): void {
    this.drop += n;
  }

  clearFaults(): void {
    this.lose = 0;
    this.drop = 0;
  }

  private enter(fn: string): void {
    this.calls.push({ fn });
    if (this.drop > 0) {
      this.drop--;
      throw new GlogTransportError(`${fn}: request dropped`);
    }
  }

  private answer<T>(fn: string, value: T): T {
    if (this.lose > 0) {
      this.lose--;
      throw new GlogTransportError(`${fn}: answer lost`);
    }
    return value;
  }

  private log(logId: Uint8Array): Log {
    const l = this.logs.get(hexOf(logId));
    if (!l) throw new GlogUnknownError();
    return l;
  }

  private receipt(logId: Uint8Array, rev: number, hash: Uint8Array): Uint8Array {
    return ed25519Sign(TEST_ONLY_GLOG_RECEIPT_SEED, receiptMessage(logId, rev, hash));
  }

  /** The VOPRF check, first: key day, issued, unspent, enough. Returns the tokens to spend. */
  private checkTokens(tokens: GlogSpendToken[], need: number): GlogSpendToken[] {
    if (need === 0) return [];
    const day = this.today();
    for (const t of tokens) if (t.keyDay !== day) throw new GlogKeyDayError(day);
    const seen = new Set<string>();
    const good: GlogSpendToken[] = [];
    for (const t of tokens) {
      const h = hexOf(t.value);
      if (seen.has(h)) throw new GlogBudgetError("the same token twice");
      seen.add(h);
      if (this.issued.get(h) !== day || this.spent.has(h))
        throw new GlogBudgetError("unknown or spent");
      good.push(t);
    }
    if (good.length < need) throw new GlogBudgetError(`${good.length} of ${need}`);
    return good.slice(0, need);
  }

  private spend(tokens: GlogSpendToken[]): void {
    for (const t of tokens) this.spent.add(hexOf(t.value));
  }

  /** The tokens a write carries: none, or exactly what its bytes cost (`write_tokens`). */
  private exactTokens(tokens: GlogSpendToken[], need: number, allowNone: boolean): void {
    if (tokens.length === 0 && allowNone) return;
    if (tokens.length !== need) throw validationFailed("write_tokens");
  }

  /** A write to a log that is not live: GLOG_UNKNOWN / GLOG_GONE {state}, one token charged. */
  private liveForWrite(logId: Uint8Array, tokens: GlogSpendToken[]): Log {
    const l = this.logs.get(hexOf(logId));
    if (!l || l.state !== "live") {
      const spendable = tokens.filter(
        t => this.issued.get(hexOf(t.value)) === this.today() && !this.spent.has(hexOf(t.value)),
      );
      this.spend(spendable.slice(0, 1));
      if (!l) throw new GlogUnknownError();
      throw new GlogGoneError(l.state as "deleted" | "moved");
    }
    return l;
  }

  /** The final entry a read of a gone log answers, as the server stores it (hex and base64). */
  private finalOf(l: Log): Record<string, unknown> {
    const e = l.entries.get(l.tailRev)!;
    const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
    // The server's `glogEntryRow.answer()`: booleans for whole and has_removal, the halves kept.
    return {
      rev: e.rev,
      prev_hash: hexOf(e.prevHash),
      entry_hash: hexOf(e.hash),
      clear: b64(e.clear),
      sealed: b64(e.sealed),
      ...(e.removalSealed ? { removal_sealed: b64(e.removalSealed) } : {}),
      sealed_hash: hexOf(hashOfPart(e.sealed)),
      removal_hash: hexOf(hashOfPart(e.removalSealed)),
      receipt: b64(e.receipt),
      at_day: e.day,
      whole: true,
      has_removal: !!e.removalSealed,
    };
  }

  /**
   * The owner-key chain a read of a gone log answers beside its final (`glogOwnerChainSQL`):
   * the kept clears of the owner changes after genesis and below the final, in rev order, as
   * the server's `keptAnswer()` serves them.
   */
  private ownerChainOf(l: Log): Record<string, unknown>[] {
    const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
    return [...l.kept.values()]
      .filter(k => l.ownerChanges.has(k.rev) && k.rev > 0 && k.rev < l.tailRev)
      .sort((a, b) => a.rev - b.rev)
      .map(k => ({
        rev: k.rev,
        prev_hash: hexOf(k.prevHash),
        entry_hash: hexOf(
          entryHashFromHashes(l.logId, k.rev, k.prevHash, k.clear, k.sealedHash, k.removalHash),
        ),
        clear: b64(k.clear),
        sealed_hash: hexOf(k.sealedHash),
        removal_hash: hexOf(k.removalHash),
        receipt: b64(k.receipt),
        at_day: l.ownerChanges.get(k.rev)!,
      }));
  }

  /** After a read's credential: GLOG_UNKNOWN, or GLOG_GONE {state, final, owner_chain} of a log that ended. */
  private readable(l: Log): void {
    if (l.state !== "live") {
      throw new GlogGoneError(l.state, this.finalOf(l), this.ownerChainOf(l));
    }
  }

  private parse(clearWire: Uint8Array): {
    clear: GlogClear;
    body: Uint8Array;
    sigAdmin: Uint8Array | null;
    sigOwner: Uint8Array | null;
  } {
    try {
      const w = decodeClearWire(clearWire);
      return {
        clear: decodeClearBody(w.body),
        body: w.body,
        sigAdmin: w.sigAdmin,
        sigOwner: w.sigOwner,
      };
    } catch (e) {
      throw new GlogMalformedError((e as Error).message);
    }
  }

  private checkSet(clear: GlogClear): void {
    if (!clear.set) return;
    const seen = new Set<string>();
    if (clear.set.tokens.length > GLOG_MAX_SET) throw new GlogBadSetError("above 256");
    for (const t of clear.set.tokens) {
      const h = hexOf(t);
      // The Go side checks a canonical prime-order point; the double refuses the shapes the fuzz can make.
      if (t.length !== 32 || seen.has(h) || t.every(b => b === 0))
        throw new GlogBadSetError("token");
      seen.add(h);
    }
  }

  private ownerCallOk(l: Log, fn: string, requestHash: Uint8Array, call: GlogOwnerCall): void {
    const minute = Math.floor(this.nowMs() / 60_000);
    const key = hexOf(sha256(call.sig));
    if (this.ownerReplay.has(key)) throw new GlogReplayError();
    if (Math.abs(call.unixMinute - minute) > 1) throw new GlogClockError(minute);
    if (
      !verifyEd25519Strict(
        call.sig,
        ownerCallMessage(fn, l.logId, requestHash, call.unixMinute, call.counter),
        l.ownerPub,
      )
    ) {
      throw new GlogBadOwnerError("owner call");
    }
    const day = this.today();
    if (l.ownerCalls.day !== day) l.ownerCalls = { day, n: 0, minute, m: 0 };
    if (l.ownerCalls.minute !== minute) {
      l.ownerCalls.minute = minute;
      l.ownerCalls.m = 0;
    }
    if (l.ownerCalls.n >= OWNER_CALLS_PER_DAY || l.ownerCalls.m >= OWNER_CALLS_PER_MINUTE) {
      throw new GlogBudgetError("owner calls");
    }
    l.ownerCalls.n++;
    l.ownerCalls.m++;
    this.ownerReplay.set(key, minute);
    for (const [k, m] of this.ownerReplay) if (minute - m > 4) this.ownerReplay.delete(k);
  }

  private land(
    l: Log,
    rev: number,
    prevHash: Uint8Array,
    parts: GlogEntryParts,
    parsed: GlogClear,
    appendingToken: string | null,
  ): StoredEntry {
    const hash = entryHash(l.logId, rev, prevHash, parts);
    const e: StoredEntry = {
      ...parts,
      rev,
      prevHash,
      hash,
      receipt: this.receipt(l.logId, rev, hash),
      day: this.today(),
      clearParsed: parsed,
    };
    l.entries.set(rev, e);
    l.tailRev = rev;
    l.tailHash = hash;
    l.commitMark = randomBytes(16);
    const c = parsed;
    if (c.set) {
      l.setGen = c.set.setGen;
      l.tokens = new Set(c.set.tokens.map(hexOf));
      l.slotsPrev = l.slots;
      l.slots = new Map();
    }
    if (c.endsSelf && appendingToken) l.tokens.delete(appendingToken);
    if (c.admin) l.adminPub = c.admin.adminPubNext;
    if (c.owner) l.ownerPub = c.owner.ownerPubNext;
    if (c.owner) l.ownerChanges.set(rev, e.day);
    if (c.final === "delete") l.state = "deleted";
    if (c.final === "move") l.state = "moved";
    // As the server's final sweep (glogFinalEntriesSQL, glogFinalStripChainSQL): everything but
    // the final entry goes, apart from the clear half of every owner-key change.
    if (c.final) {
      for (const r of [...l.entries.keys()]) if (r !== rev) l.entries.delete(r);
      for (const r of [...l.kept.keys()]) if (!l.ownerChanges.has(r)) l.kept.delete(r);
    }
    if (rev === 0 || c.root || c.admin || c.owner) {
      l.kept.set(rev, {
        rev,
        prevHash,
        clear: parts.clear,
        sealedHash: hashOfPart(parts.sealed),
        removalHash: hashOfPart(parts.removalSealed),
        receipt: e.receipt,
      });
    }
    return e;
  }

  async create(req: GlogCreateRequest): Promise<GlogAppendAnswer> {
    this.enter("group-log-create");
    const existing = this.logs.get(hexOf(req.logId));
    if (existing) {
      const g = existing.entries.get(0);
      if (
        g &&
        sameBytes(g.clear, req.genesis.clear) &&
        sameBytes(g.sealed, req.genesis.sealed) &&
        sameBytes(g.removalSealed, req.genesis.removalSealed)
      ) {
        return this.answer("group-log-create", {
          rev: 0,
          entryHash: g.hash,
          receipt: g.receipt,
          duplicate: true,
        });
      }
      throw new GlogStaleError(existing.tailRev, existing.tailHash);
    }
    const p = this.parse(req.genesis.clear);
    const c = p.clear;
    if (!eq(c.logId, req.logId) || c.rev !== 0 || !eq(c.prevHash, ZERO_HASH))
      throw new GlogMalformedError("genesis header");
    if (!c.set || !c.admin || !c.owner || !c.root) throw new GlogMalformedError("genesis ops");
    if (!entrySizeAllowed(req.genesis, c)) throw new GlogTooLargeError(GLOG_MAX_CLASS_SET);
    if (
      !p.sigAdmin ||
      !verifyEd25519Strict(p.sigAdmin, adminSigMessage(p.body), c.admin.adminPubNext)
    )
      throw new GlogBadAdminError();
    if (
      !p.sigOwner ||
      !verifyEd25519Strict(p.sigOwner, ownerSigMessage(p.body), c.owner.ownerPubNext)
    )
      throw new GlogBadOwnerError();
    this.checkSet(c);
    if (req.writeTokens.length !== writeTokensFor(entryBytes(req.genesis)))
      throw validationFailed("write_tokens");
    const spend = this.checkTokens(req.writeTokens, writeTokensFor(entryBytes(req.genesis)));
    const tok = hexOf(req.tokenSig.tokenPub);
    if (!c.set.tokens.some(t => hexOf(t) === tok)) {
      this.spend(spend.slice(0, 1));
      throw new GlogNotInSetError();
    }
    if (
      !verifyEd25519Strict(
        req.tokenSig.sig,
        appendMessage(req.logId, 0, ZERO_HASH, req.genesis),
        req.tokenSig.tokenPub,
      )
    ) {
      this.spend(spend.slice(0, 1));
      throw new GlogBadSignatureError();
    }
    const l: Log = {
      logId: req.logId,
      entries: new Map(),
      kept: new Map(),
      ownerChanges: new Map(),
      tailRev: -1,
      tailHash: ZERO_HASH,
      oldestRev: 0,
      setGen: -1,
      tokens: new Set(),
      adminPub: c.admin.adminPubNext,
      ownerPub: c.owner.ownerPubNext,
      state: "live",
      slots: new Map(),
      slotsPrev: new Map(),
      boxes: new Map(),
      adminRekeys: { day: this.today(), n: 0 },
      roots: { day: this.today(), n: 1 },
      fulls: { day: this.today(), n: 0 },
      ownerCalls: { day: this.today(), n: 0, minute: 0, m: 0 },
      commitMark: randomBytes(16),
    };
    this.logs.set(hexOf(req.logId), l);
    const e = this.land(l, 0, ZERO_HASH, req.genesis, c, tok);
    this.spend(spend);
    return this.answer("group-log-create", {
      rev: 0,
      entryHash: e.hash,
      receipt: e.receipt,
      duplicate: false,
    });
  }

  async append(req: GlogAppendRequest): Promise<GlogAppendAnswer> {
    this.enter("group-log-append");
    const p = this.parse(req.entry.clear);
    const c = p.clear;
    if (!eq(c.logId, req.logId) || c.rev !== req.rev || !eq(c.prevHash, req.prevHash)) {
      throw new GlogMalformedError("clear header");
    }
    if (!entrySizeAllowed(req.entry, c))
      throw new GlogTooLargeError(
        c.set ? (c.full ? GLOG_MAX_CLASS_SET : GLOG_MAX_CLASS_LIGHT_SET) : GLOG_MAX_CLASS_NO_SET,
      );
    if ((req.tokenSig === undefined) === (req.ownerCall === undefined))
      throw new GlogMalformedError("one credential");
    // An owner-key append pays with its own bound; tokens beside it are a malformed request.
    if (req.ownerCall && req.writeTokens.length > 0)
      throw validationFailed("owner_call_with_tokens");
    const need = writeTokensFor(entryBytes(req.entry));
    this.exactTokens(req.writeTokens, need, true);
    const l = this.liveForWrite(req.logId, req.writeTokens);
    // A byte-identical retry is answered with the receipt held.
    const at = l.entries.get(req.rev);
    if (
      at &&
      eq(at.prevHash, req.prevHash) &&
      sameBytes(at.clear, req.entry.clear) &&
      sameBytes(at.sealed, req.entry.sealed) &&
      sameBytes(at.removalSealed, req.entry.removalSealed)
    ) {
      return this.answer("group-log-append", {
        rev: at.rev,
        entryHash: at.hash,
        receipt: at.receipt,
        duplicate: true,
      });
    }
    const adminOk =
      !!p.sigAdmin && verifyEd25519Strict(p.sigAdmin, adminSigMessage(p.body), l.adminPub);
    const ownerOk =
      !!p.sigOwner && verifyEd25519Strict(p.sigOwner, ownerSigMessage(p.body), l.ownerPub);
    const authority = clearAuthorityNeeded(c);
    const day = this.today();
    if (l.adminRekeys.day !== day) l.adminRekeys = { day, n: 0 };
    if (l.roots.day !== day) l.roots = { day, n: 0 };
    if (l.fulls.day !== day) l.fulls = { day, n: 0 };
    // An admin-key rekey inside the log's 64 a day spends no token, and a refusal of one counts
    // against those 64 instead (`underAdminCap`).
    const underAdminCap =
      !req.ownerCall && !!c.set && adminOk && l.adminRekeys.n < ADMIN_REKEYS_PER_DAY;
    const refuse = (err: Error): never => {
      if (req.ownerCall) throw err;
      if (underAdminCap) l.adminRekeys.n++;
      else this.chargeOne(req.writeTokens);
      throw err;
    };
    let appendingToken: string | null = null;
    if (req.ownerCall) {
      this.ownerCallOk(
        l,
        "group-log-append",
        sha256(appendMessage(req.logId, req.rev, req.prevHash, req.entry)),
        req.ownerCall,
      );
    } else {
      const tok = req.tokenSig!;
      appendingToken = hexOf(tok.tokenPub);
      if (
        !verifyEd25519Strict(
          tok.sig,
          appendMessage(req.logId, req.rev, req.prevHash, req.entry),
          tok.tokenPub,
        )
      )
        refuse(new GlogBadSignatureError());
      if (!l.tokens.has(appendingToken)) refuse(new GlogNotInSetError());
    }
    if (authority.ownerOnly && !ownerOk) refuse(new GlogBadOwnerError());
    if (authority.adminOrOwner && !(adminOk || ownerOk)) refuse(new GlogBadAdminError());
    if (c.set && c.set.setGen !== l.setGen + 1) refuse(new GlogBadSetError("set_gen"));
    if (req.rev !== l.tailRev + 1 || !eq(req.prevHash, l.tailHash))
      refuse(new GlogStaleError(l.tailRev, l.tailHash));
    this.checkSet(c);
    if (c.root && l.roots.n >= ROOTS_PER_DAY)
      refuse(new GlogBudgetError("the day's root entries are landed", "root_entries"));
    // Four full checkpoints a UTC day per log, counted when landed; the owner key's are exempt.
    const countFull = !!c.full && !ownerOk;
    if (countFull && l.fulls.n >= FULL_PER_DAY)
      refuse(new GlogBudgetError("the day's full checkpoints are landed", "full_checkpoints"));
    let spend: GlogSpendToken[] = [];
    if (!req.ownerCall && !underAdminCap) {
      if (req.writeTokens.length === 0) refuse(new GlogBudgetError("too few tokens", "tokens"));
      spend = this.checkTokens(req.writeTokens, need);
    }
    const e = this.land(l, req.rev, req.prevHash, req.entry, c, appendingToken);
    this.spend(spend);
    if (underAdminCap) l.adminRekeys.n++;
    if (c.root) l.roots.n++;
    if (countFull) l.fulls.n++;
    return this.answer("group-log-append", {
      rev: e.rev,
      entryHash: e.hash,
      receipt: e.receipt,
      duplicate: false,
    });
  }

  /**
   * A read's credential, then the log as it stands (`glogReadCredential`): the read token is
   * spent first, so an unknown or gone log costs it; an owner call is judged on the log.
   */
  private readLog(
    logId: Uint8Array,
    req: { readToken?: GlogSpendToken; ownerCall?: GlogOwnerCall },
    fn: string,
    requestHash: Uint8Array,
  ): Log {
    if (!req.ownerCall) {
      this.spendRead(req);
      const l = this.log(logId);
      this.readable(l);
      return l;
    }
    const l = this.log(logId);
    this.readable(l);
    this.readCredential(l, req, fn, requestHash);
    return l;
  }

  private spendRead(req: { readToken?: GlogSpendToken }): void {
    if (!req.readToken) throw new GlogBudgetError("no read token");
    const t = req.readToken;
    if (t.keyDay !== this.today()) throw new GlogKeyDayError(this.today());
    const h = hexOf(t.value);
    if (this.issued.get(h) !== t.keyDay || this.spent.has(h))
      throw new GlogBudgetError("read token");
    this.spent.add(h);
  }

  private readCredential(
    l: Log,
    req: { readToken?: GlogSpendToken; ownerCall?: GlogOwnerCall },
    fn: string,
    requestHash: Uint8Array,
  ): void {
    if (req.ownerCall) {
      this.ownerCallOk(l, fn, requestHash, req.ownerCall);
      return;
    }
    if (!req.readToken) throw new GlogBudgetError("no read token");
    const t = req.readToken;
    if (t.keyDay !== this.today()) throw new GlogKeyDayError(this.today());
    const h = hexOf(t.value);
    if (this.issued.get(h) !== t.keyDay || this.spent.has(h))
      throw new GlogBudgetError("read token");
    this.spent.add(h);
  }

  async read(req: GlogReadRequest): Promise<GlogReadAnswer> {
    this.enter("group-log-read");
    const l = this.readLog(
      req.logId,
      req,
      "group-log-read",
      readRequestHash(req.logId, req.sinceRev, req.wantKept === true, 0),
    );
    const out: GlogServedEntry[] = [];
    let bytes = 0;
    let rev = Math.max(req.sinceRev, l.oldestRev);
    for (; rev <= l.tailRev; rev++) {
      const e = l.entries.get(rev);
      if (!e) break;
      const n = entryBytes(e);
      if (out.length > 0 && bytes + n > READ_PAGE_BYTES) break;
      out.push({
        rev: e.rev,
        prevHash: e.prevHash,
        clear: e.clear,
        sealed: e.sealed,
        removalSealed: e.removalSealed,
        receipt: e.receipt,
      });
      bytes += n;
    }
    return this.answer("group-log-read", {
      genesis: l.kept.get(0)!,
      entries: out,
      oldestRev: l.oldestRev,
      tailRev: l.tailRev,
      tailHash: l.tailHash,
      more: rev <= l.tailRev,
      state: l.state,
      kept: req.wantKept ? [...l.kept.values()].sort((a, b) => a.rev - b.rev) : null,
      changeMark: this.changeMarkOf(l),
    });
  }

  async slotIndex(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
  }): Promise<GlogSlotIndexAnswer> {
    this.enter("group-log-slot-index");
    const l = this.readLog(req.logId, req, "group-log-slot-index", slotIndexRequestHash(req.logId));
    const rows = (gen: number, m: Map<string, Slot>) =>
      [...m.entries()].map(([tok, s]) => ({
        setGen: gen,
        tokenPub: hexToBytes(tok),
        putCount: s.putCount,
        blobHash: s.blobHash,
        receipt: s.receipt,
      }));
    return this.answer("group-log-slot-index", {
      setGen: l.setGen,
      slots: [...rows(l.setGen, l.slots), ...rows(l.setGen - 1, l.slotsPrev)],
      changeMark: this.changeMarkOf(l),
    });
  }

  async slotGet(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    blobHashes: Uint8Array[];
  }): Promise<Uint8Array[]> {
    this.enter("group-log-slot-get");
    const l = this.readLog(
      req.logId,
      req,
      "group-log-slot-get",
      slotGetRequestHash(req.logId, req.blobHashes),
    );
    const all = [...l.slots.values(), ...l.slotsPrev.values()];
    return this.answer(
      "group-log-slot-get",
      req.blobHashes.slice(0, 16).flatMap(h => all.filter(s => eq(s.blobHash, h)).map(s => s.blob)),
    );
  }

  async slotPut(req: GlogSlotPutRequest): Promise<{ putCount: number; receipt: Uint8Array }> {
    this.enter("group-log-slot-put");
    if (req.blob.length !== SLOT_BYTES) throw new GlogTooLargeError(SLOT_BYTES);
    this.exactTokens(req.writeTokens, writeTokensFor(req.blob.length), false);
    const l = this.liveForWrite(req.logId, req.writeTokens);
    const charge = () => this.chargeOne(req.writeTokens);
    const tok = hexOf(req.tokenSig.tokenPub);
    if (
      !verifyEd25519Strict(
        req.tokenSig.sig,
        slotMessage(req.logId, req.setGen, req.expectedPutCount, req.blob),
        req.tokenSig.tokenPub,
      )
    ) {
      charge();
      throw new GlogBadSignatureError();
    }
    // The generation before the membership: a put for a set that moved is GLOG_STALE.
    if (req.setGen !== l.setGen) {
      charge();
      throw new GlogStaleError(l.tailRev, l.tailHash);
    }
    if (!l.tokens.has(tok)) {
      charge();
      throw new GlogNotInSetError();
    }
    const cur = l.slots.get(tok);
    if ((cur?.putCount ?? 0) !== req.expectedPutCount) {
      charge();
      throw new GlogSlotStaleError(cur?.putCount ?? 0);
    }
    const spend = this.checkTokens(req.writeTokens, writeTokensFor(req.blob.length));
    const putCount = req.expectedPutCount + 1;
    const blobHash = sha256(req.blob);
    const receipt = ed25519Sign(
      TEST_ONLY_GLOG_RECEIPT_SEED,
      slotReceiptMessage(req.logId, req.tokenSig.tokenPub, req.setGen, putCount, blobHash),
    );
    l.slots.set(tok, { blob: req.blob, putCount, blobHash, receipt });
    l.commitMark = randomBytes(16);
    this.spend(spend);
    return this.answer("group-log-slot-put", { putCount, receipt });
  }

  async boxPut(req: GlogBoxPutRequest): Promise<{ boxId: Uint8Array }> {
    this.enter("group-log-box-put");
    if (req.blob.length > BOX_MAX_BYTES) throw new GlogTooLargeError(BOX_MAX_BYTES);
    this.exactTokens(req.writeTokens, writeTokensFor(req.blob.length), false);
    const l = this.liveForWrite(req.logId, req.writeTokens);
    const charge = () => this.chargeOne(req.writeTokens);
    if (
      !verifyEd25519Strict(
        req.tokenSig.sig,
        boxPutMessage(req.logId, req.setGen, req.blob),
        req.tokenSig.tokenPub,
      )
    ) {
      charge();
      throw new GlogBadSignatureError();
    }
    if (req.setGen !== l.setGen) {
      charge();
      throw new GlogStaleError(l.tailRev, l.tailHash);
    }
    if (!l.tokens.has(hexOf(req.tokenSig.tokenPub))) {
      charge();
      throw new GlogNotInSetError();
    }
    const spend = this.checkTokens(req.writeTokens, writeTokensFor(req.blob.length));
    const boxId = boxIdOf(req.blob);
    l.boxes.set(hexOf(boxId), { setGen: req.setGen, blob: req.blob });
    l.commitMark = randomBytes(16);
    this.spend(spend);
    return this.answer("group-log-box-put", { boxId });
  }

  /** A refusal past the token check spends one, if one is spendable. */
  private chargeOne(tokens: GlogSpendToken[]): void {
    const t = tokens.find(
      x => this.issued.get(hexOf(x.value)) === this.today() && !this.spent.has(hexOf(x.value)),
    );
    if (t) this.spend([t]);
  }

  async boxIndex(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
  }): Promise<GlogBoxIndexAnswer> {
    this.enter("group-log-box-index");
    const l = this.readLog(req.logId, req, "group-log-box-index", new Uint8Array(32));
    return this.answer("group-log-box-index", {
      rows: [...l.boxes.entries()].map(([id, b]) => ({
        setGen: b.setGen,
        boxId: hexToBytes(id),
        bytes: b.blob.length,
      })),
      changeMark: this.changeMarkOf(l),
    });
  }

  async boxGet(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    boxIds: Uint8Array[];
  }): Promise<Uint8Array[]> {
    this.enter("group-log-box-get");
    const l = this.readLog(req.logId, req, "group-log-box-get", new Uint8Array(32));
    return this.answer(
      "group-log-box-get",
      req.boxIds.flatMap(id => {
        const b = l.boxes.get(hexOf(id));
        return b ? [b.blob] : [];
      }),
    );
  }

  /** An index call's signature: within a minute of the clock, never taken twice (as owner calls). */
  private indexCallOk(
    signPub: Uint8Array,
    msg: Uint8Array,
    minuteOf: number,
    sig: Uint8Array,
  ): void {
    const minute = Math.floor(this.nowMs() / 60_000);
    if (Math.abs(minuteOf - minute) > 1) throw new GlogClockError(minute);
    if (!verifyEd25519Strict(sig, msg, signPub)) throw new GlogBadSignatureError("index key");
    const key = hexOf(sha256(sig));
    if (this.ownerReplay.has(key)) throw new GlogReplayError();
    this.ownerReplay.set(key, minute);
  }

  async indexGet(req: GroupIndexGetRequest): Promise<{ entries: Uint8Array[]; more: boolean }> {
    this.enter("group-index-get");
    const ix = this.indexes.get(hexOf(req.indexId));
    // Never put to (no pin): the server's GROUP_INDEX_UNKNOWN, a fact apart from an empty page.
    if (!ix || !ix.signPub) throw new GroupIndexUnknownError();
    this.indexCallOk(
      ix.signPub,
      indexReadMessage(req.indexId, req.page, req.unixMinute, req.counter),
      req.unixMinute,
      req.sig,
    );
    return this.answer("group-index-get", {
      entries: ix.entries.slice(req.page * 64, req.page * 64 + 64),
      more: ix.entries.length > (req.page + 1) * 64,
    });
  }

  async indexPut(req: GroupIndexPutRequest): Promise<void> {
    this.enter("group-index-put");
    const k = hexOf(req.indexId);
    const ix = this.indexes.get(k) ?? { signPub: null, entries: [], puts: { day: 0, n: 0 } };
    if (!ix.signPub) {
      // The first put pins the index to the caller: its key hashes to the id, and its claim names
      // the caller (`AUTH_FORBIDDEN index_claim` otherwise).
      if (!req.claim || !eq(sha256(req.claim.indexSignPub), req.indexId))
        throw validationFailed("index_sign_pub");
      if (
        this.indexCaller !== null &&
        !verifyEd25519Strict(
          req.claim.sig,
          indexClaimMessage(this.indexCaller),
          req.claim.indexSignPub,
        )
      ) {
        throw Object.assign(new Error("AUTH_FORBIDDEN: index_claim"), {
          code: "AUTH_FORBIDDEN",
          details: { reason: "index_claim" },
        });
      }
      ix.signPub = req.claim.indexSignPub;
    }
    const entry = req.entry;
    if (entry === null) {
      // The claim alone: the pin and nothing else, no put counted.
      this.indexes.set(k, ix);
      this.answer("group-index-put", undefined);
      return;
    }
    if (ix.entries.some(e => eq(e, entry))) {
      this.indexes.set(k, ix);
      // `{ entry_id, duplicate: true }`: the same entry again lands nothing.
      this.answer("group-index-put", undefined);
      return;
    }
    if (ix.entries.length >= INDEX_MAX) throw new GroupIndexFullError();
    const day = this.today();
    if (ix.puts.day !== day) ix.puts = { day, n: 0 };
    if (ix.puts.n >= INDEX_PUTS_PER_DAY) {
      throw Object.assign(new Error("RATE_LIMITED: index puts"), {
        code: "RATE_LIMITED",
        retryable: true,
        details: { reason: "index_puts" },
      });
    }
    ix.puts.n++;
    ix.entries.push(entry);
    this.indexes.set(k, ix);
    this.answer("group-index-put", undefined);
  }

  async indexPrune(req: GroupIndexPruneRequest): Promise<{ deleted: number; count: number }> {
    this.enter("group-index-prune");
    if (req.entryIds.length < 1 || req.entryIds.length > INDEX_MAX)
      throw validationFailed("entry_ids");
    const ix = this.indexes.get(hexOf(req.indexId));
    if (!ix || !ix.signPub) throw new GroupIndexUnknownError();
    this.indexCallOk(
      ix.signPub,
      indexPruneMessage(req.indexId, req.entryIds, req.unixMinute, req.counter),
      req.unixMinute,
      req.sig,
    );
    const drop = new Set(req.entryIds.map(hexOf));
    const before = ix.entries.length;
    ix.entries = ix.entries.filter(e => !drop.has(hexOf(sha256(e))));
    return this.answer("group-index-prune", {
      deleted: before - ix.entries.length,
      count: ix.entries.length,
    });
  }

  // ── log.issue (session-bound; the router's, not a log function) ───────────

  private readonly issuedPerDay = new Map<string, number>();
  private readonly issueAnswers = new Map<string, unknown>();

  /**
   * `log.issue` for ONE device: label and key day (today or tomorrow, GLOG_KEY_DAY {current}
   * otherwise), exactly the next batch (64 while the day's fixed amount allows, the rest last;
   * GLOG_COUNT_MISMATCH {expected}, reason `issued` with expected 0 once it is reached), the same
   * request answered again with its first answer. Evaluated under the label's root
   * (`helpers/poprfServer`), the key day as the info.
   */
  logIssue(
    req: { label: "write" | "read"; key_day: number; blinded: string[] },
    root: {
      evaluate: (
        blinded: Uint8Array[],
        info: Uint8Array,
      ) => { evaluated: Uint8Array[]; proof: Uint8Array };
      keyId: string;
    },
  ): unknown {
    const text = JSON.stringify(req);
    if (this.issueAnswers.has(text)) return this.issueAnswers.get(text);
    const today = this.today();
    if (req.key_day !== today && req.key_day !== today + 1) {
      throw Object.assign(new Error("GLOG_KEY_DAY"), {
        code: "GLOG_KEY_DAY",
        retryable: false,
        details: { current: today },
      });
    }
    const perDay = req.label === "write" ? 512 : 2048;
    const k = `${req.label}:${req.key_day}`;
    const already = this.issuedPerDay.get(k) ?? 0;
    const expected = Math.min(64, perDay - already);
    if (expected <= 0) {
      throw Object.assign(new Error("GLOG_COUNT_MISMATCH"), {
        code: "GLOG_COUNT_MISMATCH",
        retryable: false,
        details: { reason: "issued", expected: 0 },
      });
    }
    if (req.blinded.length !== expected) {
      throw Object.assign(new Error("GLOG_COUNT_MISMATCH"), {
        code: "GLOG_COUNT_MISMATCH",
        retryable: false,
        details: { reason: "count", expected },
      });
    }
    const info = new TextEncoder().encode(`anchat-glog-${req.label}-v1:${req.key_day}`);
    const out = root.evaluate(
      req.blinded.map(b => Uint8Array.from(Buffer.from(b, "base64"))),
      info,
    );
    const answer = {
      key_day: req.key_day,
      key_id: root.keyId,
      evaluated: out.evaluated.map(e => Buffer.from(e).toString("base64")),
      proof: Buffer.from(out.proof).toString("base64"),
    };
    this.issuedPerDay.set(k, already + expected);
    this.issueAnswers.set(text, answer);
    return answer;
  }

  // ── for the specs ─────────────────────────────────────────────────────────

  /** The log as the server holds it: what an oracle replays. */
  entriesOf(logId: Uint8Array): GlogServedEntry[] {
    const l = this.log(logId);
    return [...l.entries.values()]
      .sort((a, b) => a.rev - b.rev)
      .filter(e => e.rev >= l.oldestRev)
      .map(e => ({
        rev: e.rev,
        prevHash: e.prevHash,
        clear: e.clear,
        sealed: e.sealed,
        removalSealed: e.removalSealed,
        receipt: e.receipt,
      }));
  }

  keptOf(logId: Uint8Array): GlogKeptClear[] {
    return [...this.log(logId).kept.values()].sort((a, b) => a.rev - b.rev);
  }

  tailOf(logId: Uint8Array): number {
    return this.log(logId).tailRev;
  }

  /** The server's UTC day an entry landed on (`at_day`). */
  dayOf(logId: Uint8Array, rev: number): number {
    return this.log(logId).entries.get(rev)!.day;
  }

  /** End a log as a delete or a move would (its state), for a spec of the gone answers. */
  endLog(logId: Uint8Array, state: "deleted" | "moved"): void {
    this.log(logId).state = state;
  }

  tokensOf(logId: Uint8Array): Set<string> {
    return new Set(this.log(logId).tokens);
  }

  /** Every byte string the server tables hold (clear halves, sealed halves, slots, boxes, index): the no-ids scan. */
  storedBytes(): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const l of this.logs.values()) {
      out.push(l.logId);
      for (const e of l.entries.values())
        out.push(e.clear, e.sealed, ...(e.removalSealed ? [e.removalSealed] : []));
      for (const s of [...l.slots.values(), ...l.slotsPrev.values()]) out.push(s.blob);
      for (const b of l.boxes.values()) out.push(b.blob);
    }
    for (const ix of this.indexes.values()) out.push(...ix.entries);
    return out;
  }

  /** Prune below the newest rekey at or under `rev`, keeping genesis and the kept clears. */
  pruneBelow(logId: Uint8Array, rev: number): void {
    const l = this.log(logId);
    let cut = l.oldestRev;
    for (const e of l.entries.values())
      if (e.rev <= rev && e.clearParsed.set && e.rev > cut) cut = e.rev;
    for (const r of [...l.entries.keys()]) if (r < cut) l.entries.delete(r);
    l.oldestRev = cut;
  }
}

function hexToBytes(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}
