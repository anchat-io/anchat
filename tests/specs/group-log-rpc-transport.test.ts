/**
 * The production group-log transport (`src/infrastructure/grouplog/rpcTransport.ts`) over a
 * fake gateway, against the server's final API (`serverless/oramahost/glog*.go`): what each
 * method puts on the wire (the names and encodings of `rpcWireShapes.ts`, bytes surviving
 * base64 and hex), what each answer is read as, the kept clears and the box index read to
 * their last page, each server refusal as its own type, an answer of the wrong shape refused
 * by name, and a lost request as `GlogTransportError`. Last, the messages an owner call and a
 * box put sign, held to `tests/vectors/glog-wire.json` and to the server's request bytes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519PublicKey, sha256 } from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import {
  appendMessage,
  appendRequestHash,
  boxIdOf,
  boxPutMessage,
  bytesOfHex,
  entryHash,
  entryHashFromHashes,
  hashOfPart,
  hexOf,
  ownerCallMessage,
  readRequestHash,
  readRequestMessage,
  receiptMessage,
  slotGetRequestMessage,
  slotIndexRequestMessage,
  slotMessage,
  slotReceiptMessage,
} from "@/data/crypto/v2/glogWire";
import { AuthRpcError } from "@/auth/authRpc";
import { RequestNeverSentError, RpcError, type RpcErrorCode } from "@/infrastructure/sync/types";
import { RpcGroupLogTransport } from "@/infrastructure/grouplog/rpcTransport";
import { GLOG_RATE_LIMIT_MAX_WAITS } from "@/infrastructure/grouplog/rateLimit";
import {
  GlogAnswerMalformedError,
  GlogAnswerUnrepresentableError,
  GlogRequestShapeError,
  GROUP_INDEX_PUT_OP,
} from "@/infrastructure/grouplog/rpcWireShapes";
import {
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
  GlogRateLimitedError,
  GlogReplayError,
  GlogSlotStaleError,
  GlogStaleError,
  GlogTooLargeError,
  GlogTransportError,
  GlogUnknownError,
  GroupIndexFullError,
  GroupIndexUnknownError,
  type GlogSpendToken,
} from "@/infrastructure/grouplog/transport";

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
const LOG_ID = bytes(32, 0x11);
const PREV = bytes(32, 0x22);
const TOKEN_PUB = bytes(32, 0x33);
const SIG = bytes(64, 0x44);
const RECEIPT = bytes(64, 0x55);
const HASH = bytes(32, 0x66);
const CLEAR = new Uint8Array([1, 2, 3, 250, 251]);
const SEALED = bytes(4000, 0x77);
const REMOVAL = bytes(4096, 0x78);
const tokenOf = (fill: number, keyDay = 20_500): GlogSpendToken => ({
  keyDay,
  value: new Uint8Array([...bytes(32, fill), ...bytes(64, fill + 1)]),
});
const wireToken = (fill: number, keyDay = 20_500) => ({
  d: keyDay,
  t: toBase64(bytes(32, fill)),
  y: toBase64(bytes(64, fill + 1)),
});
const WRITE = [tokenOf(1), tokenOf(3)];
const READ = tokenOf(9);

type Call = { fn: string; body: Record<string, unknown> };

function harness(answer: (fn: string, body: Record<string, unknown>, n: number) => unknown) {
  const calls: Call[] = [];
  const run = async (fn: string, body: Record<string, unknown>) => {
    calls.push({ fn, body });
    return answer(fn, body, calls.length - 1);
  };
  const slept: number[] = [];
  const sleep = async (ms: number) => {
    slept.push(ms);
  };
  const t = new RpcGroupLogTransport({ invokePublic: run, invokeRouter: run, sleep });
  return { t, calls, slept };
}

const answering = (value: unknown) => harness(() => value);
const answeringInTurn = (...values: unknown[]) => harness((_fn, _b, n) => values[n]);
const failing = (err: unknown) =>
  harness(() => {
    throw err;
  });

const appendAnswer = (rev: number, extra: Record<string, unknown> = {}) => ({
  rev,
  entry_hash: hexOf(HASH),
  receipt: toBase64(RECEIPT),
  tokens_spent: 2,
  duplicate: false,
  ...extra,
});

const appendReq = {
  logId: LOG_ID,
  rev: 5,
  prevHash: PREV,
  entry: { clear: CLEAR, sealed: SEALED, removalSealed: REMOVAL },
  tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
  writeTokens: WRITE,
};

/** A page entry as `glogEntryRow.answer` writes it, its hashes those of its halves. */
function entryRow(rev: number, removal: Uint8Array | null) {
  const parts = { clear: CLEAR, sealed: SEALED, removalSealed: removal };
  return {
    rev,
    prev_hash: hexOf(PREV),
    entry_hash: hexOf(entryHash(LOG_ID, rev, PREV, parts)),
    clear: toBase64(CLEAR),
    sealed_hash: hexOf(hashOfPart(SEALED)),
    removal_hash: hexOf(hashOfPart(removal)),
    receipt: toBase64(RECEIPT),
    at_day: 20_500,
    whole: true,
    has_removal: removal !== null,
    sealed: toBase64(SEALED),
    ...(removal ? { removal_sealed: toBase64(removal) } : {}),
    token_pub: hexOf(TOKEN_PUB),
    sig_token: toBase64(SIG),
  };
}

/** A kept clear as `keptAnswer` writes it. */
function keptRow(rev: number) {
  const prev = rev === 0 ? bytes(32, 0) : PREV;
  return {
    rev,
    prev_hash: hexOf(prev),
    entry_hash: hexOf(entryHashFromHashes(LOG_ID, rev, prev, CLEAR, HASH, PREV)),
    clear: toBase64(CLEAR),
    sealed_hash: hexOf(HASH),
    removal_hash: hexOf(PREV),
    receipt: toBase64(RECEIPT),
    at_day: 20_500,
  };
}

function readAnswer(extra: Record<string, unknown> = {}) {
  return {
    state: "live",
    genesis: keptRow(0),
    tail_rev: 4,
    tail_hash: hexOf(HASH),
    oldest_rev: 0,
    set_gen: 1,
    entries: [],
    more: false,
    ...extra,
  };
}

describe("requests and answers, method by method", () => {
  it("create sends the log id, genesis halves, the creator's token signature and the tokens", async () => {
    const { t, calls } = answering(appendAnswer(0));
    const a = await t.create({
      logId: LOG_ID,
      genesis: { clear: CLEAR, sealed: SEALED, removalSealed: null },
      tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
      writeTokens: WRITE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].fn).toBe("group-log-create");
    const body = calls[0].body;
    expect(Object.keys(body).sort()).toEqual([
      "clear",
      "log_id",
      "sealed",
      "sig_token",
      "token_pub",
      "write_tokens",
    ]);
    expect(body.log_id).toBe(hexOf(LOG_ID));
    expect(fromBase64(body.clear as string)).toEqual(CLEAR);
    expect(fromBase64(body.sealed as string)).toEqual(SEALED);
    expect(body.token_pub).toBe(hexOf(TOKEN_PUB));
    expect(fromBase64(body.sig_token as string)).toEqual(SIG);
    expect(body.write_tokens).toEqual([wireToken(1), wireToken(3)]);
    expect(a).toEqual({ rev: 0, entryHash: HASH, receipt: RECEIPT, duplicate: false });
  });

  it("append with a token sends the header and its signature, and reads a duplicate", async () => {
    const { t, calls } = answering(appendAnswer(5, { duplicate: true, tokens_spent: 0 }));
    const a = await t.append(appendReq);
    const body = calls[0].body;
    expect(calls[0].fn).toBe("group-log-append");
    expect(body).toMatchObject({
      log_id: hexOf(LOG_ID),
      rev: 5,
      prev_hash: hexOf(PREV),
      token_pub: hexOf(TOKEN_PUB),
      sig_token: toBase64(SIG),
    });
    expect(fromBase64(body.removal_sealed as string)).toEqual(REMOVAL);
    expect(body.owner_call).toBeUndefined();
    expect(a.duplicate).toBe(true);
    expect(a.rev).toBe(5);
  });

  it("append by the owner key sends the signed minute and no token", async () => {
    const { t, calls } = answering(appendAnswer(5));
    await t.append({
      ...appendReq,
      entry: { clear: CLEAR, sealed: SEALED, removalSealed: null },
      tokenSig: undefined,
      ownerCall: { unixMinute: 29_000_000, counter: 7, sig: SIG },
      writeTokens: [],
    });
    const body = calls[0].body;
    expect(body.owner_call).toEqual({ minute: 29_000_000, counter: 7, sig: toBase64(SIG) });
    expect(body.token_pub).toBeUndefined();
    expect(body.removal_sealed).toBeUndefined();
    expect(body.write_tokens).toEqual([]);
  });

  it("read sends the cursor and token, and reads entries, genesis and kept clears", async () => {
    const { t, calls } = answering(
      readAnswer({
        entries: [entryRow(3, REMOVAL), entryRow(4, null)],
        kept: [keptRow(0), keptRow(2)],
        kept_next: 3,
        kept_more: false,
      }),
    );
    const a = await t.read({ logId: LOG_ID, sinceRev: 3, readToken: READ, wantKept: true });
    expect(calls[0]).toEqual({
      fn: "group-log-read",
      body: {
        log_id: hexOf(LOG_ID),
        since_rev: 3,
        want_kept: true,
        kept_from_rev: 0,
        read_token: wireToken(9),
      },
    });
    expect(a.entries[0]).toEqual({
      rev: 3,
      prevHash: PREV,
      clear: CLEAR,
      sealed: SEALED,
      removalSealed: REMOVAL,
      receipt: RECEIPT,
    });
    expect(a.entries[1].removalSealed).toBeNull();
    expect(a.genesis).toEqual({
      rev: 0,
      prevHash: bytes(32, 0),
      clear: CLEAR,
      sealedHash: HASH,
      removalHash: PREV,
      receipt: RECEIPT,
    });
    expect(a.kept!.map(k => k.rev)).toEqual([0, 2]);
    expect(a).toMatchObject({
      oldestRev: 0,
      tailRev: 4,
      tailHash: HASH,
      more: false,
      state: "live",
    });
    expect(a).not.toHaveProperty("keptNext");
  });

  it("read without kept answers kept null and sends the owner call when it is one", async () => {
    const { t, calls } = answering(readAnswer());
    const a = await t.read({
      logId: LOG_ID,
      sinceRev: 1,
      ownerCall: { unixMinute: 1, counter: 2, sig: SIG },
    });
    expect(calls[0].body.want_kept).toBe(false);
    expect(calls[0].body.owner_call).toEqual({ minute: 1, counter: 2, sig: toBase64(SIG) });
    expect(calls[0].body.read_token).toBeUndefined();
    expect(a.kept).toBeNull();
  });

  it("reads the kept clears to their last page, each page paid with its own read token", async () => {
    const { t, calls } = answeringInTurn(
      readAnswer({
        entries: [entryRow(3, null)],
        kept: [keptRow(0)],
        kept_next: 1,
        kept_more: true,
      }),
      readAnswer({ kept: [keptRow(2)], kept_next: 3, kept_more: true }),
      readAnswer({ kept: [keptRow(3)], kept_next: 4, kept_more: false }),
    );
    let fill = 20;
    const a = await t.read({
      logId: LOG_ID,
      sinceRev: 3,
      readToken: READ,
      wantKept: true,
      morePages: { readToken: async () => tokenOf((fill += 2)) },
    });
    expect(a.kept!.map(k => k.rev)).toEqual([0, 2, 3]);
    expect(a.entries.map(e => e.rev)).toEqual([3]);
    // Further pages ask past the first page's tail (no entries again) from kept_next.
    expect(calls.slice(1).map(c => [c.body.since_rev, c.body.kept_from_rev])).toEqual([
      [5, 1],
      [5, 3],
    ]);
    expect(calls[1].body.read_token).toEqual(wireToken(22));
    expect(calls[2].body.read_token).toEqual(wireToken(24));
  });

  it("an owner-key read signs each further page over that page's request hash", async () => {
    const { t, calls } = answeringInTurn(
      readAnswer({ kept: [keptRow(0)], kept_next: 1, kept_more: true }),
      readAnswer({ kept: [], kept_next: 1, kept_more: false }),
    );
    const asked: Uint8Array[] = [];
    await t.read({
      logId: LOG_ID,
      sinceRev: 0,
      ownerCall: { unixMinute: 1, counter: 1, sig: SIG },
      wantKept: true,
      morePages: {
        ownerCall: async h => {
          asked.push(h);
          return { unixMinute: 1, counter: 2, sig: SIG };
        },
      },
    });
    expect(asked).toEqual([readRequestHash(LOG_ID, 5, true, 1)]);
    expect(calls[1].body.owner_call).toEqual({ minute: 1, counter: 2, sig: toBase64(SIG) });
  });

  it("slotIndex reads both generations from the one list", async () => {
    const row = (gen: number, fill: number) => ({
      token_pub: hexOf(bytes(32, fill)),
      set_gen: gen,
      put_count: 2,
      blob_hash: hexOf(HASH),
      receipt: toBase64(RECEIPT),
    });
    const { t, calls } = answering({ set_gen: 4, slots: [row(4, 1), row(3, 2)] });
    const a = await t.slotIndex({ logId: LOG_ID, readToken: READ });
    expect(calls[0]).toEqual({
      fn: "group-log-slot-index",
      body: { log_id: hexOf(LOG_ID), read_token: wireToken(9) },
    });
    expect(a.setGen).toBe(4);
    expect(a.slots[1]).toEqual({
      setGen: 3,
      tokenPub: bytes(32, 2),
      putCount: 2,
      blobHash: HASH,
      receipt: RECEIPT,
    });
  });

  it("slotGet sends the hashes in hex and returns the blobs", async () => {
    const blob = bytes(16 * 1024, 0x9a);
    const h = sha256(blob);
    const { t, calls } = answering({
      blobs: [
        {
          token_pub: hexOf(TOKEN_PUB),
          set_gen: 1,
          put_count: 1,
          blob_hash: hexOf(h),
          blob: toBase64(blob),
        },
      ],
    });
    const out = await t.slotGet({ logId: LOG_ID, readToken: READ, blobHashes: [h] });
    expect(calls[0].body.blob_hashes).toEqual([hexOf(h)]);
    expect(out).toEqual([blob]);
  });

  it("slotPut reads the next put count and its receipt", async () => {
    const blob = bytes(16 * 1024, 0x5b);
    const { t, calls } = answering({
      token_pub: hexOf(TOKEN_PUB),
      set_gen: 2,
      put_count: 4,
      blob_hash: hexOf(sha256(blob)),
      receipt: toBase64(RECEIPT),
      tokens_spent: 1,
      duplicate: false,
    });
    const out = await t.slotPut({
      logId: LOG_ID,
      setGen: 2,
      expectedPutCount: 3,
      blob,
      tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
      writeTokens: [WRITE[0]],
    });
    expect(calls[0].body).toEqual({
      log_id: hexOf(LOG_ID),
      set_gen: 2,
      expected_put_count: 3,
      blob: toBase64(blob),
      token_pub: hexOf(TOKEN_PUB),
      sig_token: toBase64(SIG),
      write_tokens: [wireToken(1)],
    });
    expect(out).toEqual({ putCount: 4, receipt: RECEIPT });
  });

  it("boxPut sends the one blob and reads its id, the hash of the blob", async () => {
    const blob = bytes(561, 0x0b);
    const { t, calls } = answering({
      box_id: hexOf(sha256(blob)),
      set_gen: 1,
      tokens_spent: 1,
      duplicate: false,
    });
    const out = await t.boxPut({
      logId: LOG_ID,
      setGen: 1,
      blob,
      tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
      writeTokens: [WRITE[0]],
    });
    expect(calls[0].body.blob).toBe(toBase64(blob));
    expect(calls[0].body.blobs).toBeUndefined();
    expect(out.boxId).toEqual(sha256(blob));
  });

  it("boxIndex reads every page, each paid with its own read token", async () => {
    const id = (fill: number) => hexOf(bytes(32, fill));
    const { t, calls } = answeringInTurn(
      { set_gen: 1, boxes: [{ box_id: id(0x10), set_gen: 1, bytes: 561 }], more: true },
      { set_gen: 1, boxes: [{ box_id: id(0x20), set_gen: 0, bytes: 1700 }], more: false },
    );
    const { rows } = await t.boxIndex({
      logId: LOG_ID,
      readToken: READ,
      moreReadTokens: async () => tokenOf(40),
    });
    expect(rows).toEqual([
      { setGen: 1, boxId: bytes(32, 0x10), bytes: 561 },
      { setGen: 0, boxId: bytes(32, 0x20), bytes: 1700 },
    ]);
    expect(calls[0].body).toEqual({ log_id: hexOf(LOG_ID), read_token: wireToken(9) });
    expect(calls[1].body).toEqual({
      log_id: hexOf(LOG_ID),
      after_box_id: id(0x10),
      read_token: wireToken(40),
    });
  });

  it("the three reads carry the log's change mark, and an older server's answer none", async () => {
    const MARK = bytes(32, 0x5c);
    const mark = { change_mark: hexOf(MARK) };
    // MUTATION: absent read as zero bytes — a server with no mark answers one mark for ever.
    expect(
      (await answering(readAnswer(mark)).t.read({ logId: LOG_ID, sinceRev: 0, readToken: READ }))
        .changeMark,
    ).toEqual(MARK);
    expect(
      (await answering(readAnswer()).t.read({ logId: LOG_ID, sinceRev: 0, readToken: READ }))
        .changeMark,
    ).toBeNull();
    expect(
      (
        await answering({ set_gen: 4, slots: [], ...mark }).t.slotIndex({
          logId: LOG_ID,
          readToken: READ,
        })
      ).changeMark,
    ).toEqual(MARK);
    expect(
      (await answering({ set_gen: 4, slots: [] }).t.slotIndex({ logId: LOG_ID, readToken: READ }))
        .changeMark,
    ).toBeNull();
    expect(
      (
        await answering({ set_gen: 1, boxes: [], more: false, ...mark }).t.boxIndex({
          logId: LOG_ID,
          readToken: READ,
        })
      ).changeMark,
    ).toEqual(MARK);
    expect(
      (
        await answering({ set_gen: 1, boxes: [], more: false }).t.boxIndex({
          logId: LOG_ID,
          readToken: READ,
        })
      ).changeMark,
    ).toBeNull();
  });

  it("an answer read in pages names a mark only when every page named the same one", async () => {
    const id = (fill: number) => hexOf(bytes(32, fill));
    const page = (fill: number, more: boolean, markFill: number | null) => ({
      set_gen: 1,
      boxes: [{ box_id: id(fill), set_gen: 1, bytes: 9 }],
      more,
      ...(markFill === null ? {} : { change_mark: hexOf(bytes(32, markFill)) }),
    });
    const read = (a: unknown, b: unknown) =>
      answeringInTurn(a, b).t.boxIndex({
        logId: LOG_ID,
        readToken: READ,
        moreReadTokens: async () => tokenOf(40),
      });
    expect((await read(page(0x10, true, 7), page(0x20, false, 7))).changeMark).toEqual(
      bytes(32, 7),
    );
    // MUTATION: the first page's mark kept — a box put between the pages is judged as seen.
    expect((await read(page(0x10, true, 7), page(0x20, false, 8))).changeMark).toBeNull();
    expect((await read(page(0x10, true, 7), page(0x20, false, null))).changeMark).toBeNull();
  });

  it("a change mark that is not 64 lowercase hex characters is refused by name", async () => {
    const err = (await answering(readAnswer({ change_mark: "nope" }))
      .t.read({ logId: LOG_ID, sinceRev: 0, readToken: READ })
      .catch((e: unknown) => e)) as GlogAnswerMalformedError;
    expect(err).toBeInstanceOf(GlogAnswerMalformedError);
    expect(err.field).toBe("change_mark");
  });

  it("boxGet reads the blobs, each the bytes of its id", async () => {
    const blob = bytes(561, 3);
    const id = sha256(blob);
    const { t, calls } = answering({
      boxes: [{ box_id: hexOf(id), set_gen: 1, blob: toBase64(blob) }],
    });
    expect(await t.boxGet({ logId: LOG_ID, readToken: READ, boxIds: [id] })).toEqual([blob]);
    expect(calls[0].body).toEqual({
      log_id: hexOf(LOG_ID),
      box_ids: [hexOf(id)],
      read_token: wireToken(9),
    });
  });

  it("indexGet sends the signed page and reads the entries", async () => {
    const entry = bytes(900, 0xe1);
    const { t, calls } = answering({
      entries: [{ entry_id: hexOf(sha256(entry)), blob: toBase64(entry), at_day: 20_500 }],
      count: 1,
      more: false,
    });
    const out = await t.indexGet({ indexId: HASH, page: 0, unixMinute: 5, counter: 6, sig: SIG });
    expect(calls[0]).toEqual({
      fn: "group-index-get",
      body: { index_id: hexOf(HASH), page: 0, minute: 5, counter: 6, sig: toBase64(SIG) },
    });
    expect(out).toEqual({ entries: [entry], more: false });
  });

  it("indexPrune sends the signed ids and reads what went and what is left", async () => {
    const { t, calls } = answering({ deleted: 1, count: 4 });
    const out = await t.indexPrune({
      indexId: HASH,
      entryIds: [PREV],
      unixMinute: 5,
      counter: 6,
      sig: SIG,
    });
    expect(calls[0]).toEqual({
      fn: "group-index-prune",
      body: {
        index_id: hexOf(HASH),
        entry_ids: [hexOf(PREV)],
        minute: 5,
        counter: 6,
        sig: toBase64(SIG),
      },
    });
    expect(out).toEqual({ deleted: 1, count: 4 });
  });

  it("indexPut goes through the router op with its claim, and takes a duplicate", async () => {
    const entry = bytes(900, 0xe2);
    const { t, calls } = answering({ entry_id: hexOf(sha256(entry)), duplicate: true });
    await t.indexPut({ indexId: HASH, entry, claim: { indexSignPub: TOKEN_PUB, sig: SIG } });
    expect(calls[0]).toEqual({
      fn: GROUP_INDEX_PUT_OP,
      body: {
        index_id: hexOf(HASH),
        entry: toBase64(entry),
        index_sign_pub: hexOf(TOKEN_PUB),
        claim_sig: toBase64(SIG),
      },
    });
    expect(GROUP_INDEX_PUT_OP).toBe("group.index-put");
  });
});

describe("a server refusal is its own type", () => {
  const refusal = (code: string, details?: Record<string, unknown>) =>
    new AuthRpcError(code, `${code} said`, false, details);
  const appendWith = (err: unknown) => failing(err).t.append(appendReq);

  it.each([
    ["GLOG_NOT_IN_SET", GlogNotInSetError],
    ["GLOG_BAD_SIGNATURE", GlogBadSignatureError],
    ["GLOG_BAD_ADMIN", GlogBadAdminError],
    ["GLOG_BAD_OWNER", GlogBadOwnerError],
    ["GLOG_BAD_SET", GlogBadSetError],
    ["GLOG_UNKNOWN", GlogUnknownError],
    ["GLOG_REPLAY", GlogReplayError],
    ["GROUP_INDEX_FULL", GroupIndexFullError],
    ["GROUP_INDEX_UNKNOWN", GroupIndexUnknownError],
  ])("%s", async (code, cls) => {
    await expect(appendWith(refusal(code))).rejects.toBeInstanceOf(cls);
  });

  it("carries the details each refusal names", async () => {
    const stale = await appendWith(
      refusal("GLOG_STALE", { tail_rev: 9, tail_hash: hexOf(HASH) }),
    ).catch(e => e);
    expect(stale).toBeInstanceOf(GlogStaleError);
    expect(stale.tailRev).toBe(9);
    expect(stale.tailHash).toEqual(HASH);

    const slot = await appendWith(refusal("GLOG_SLOT_STALE", { put_count: 4 })).catch(e => e);
    expect(slot).toBeInstanceOf(GlogSlotStaleError);
    expect(slot.putCount).toBe(4);

    const large = await appendWith(refusal("GLOG_TOO_LARGE", { class: 262_144 })).catch(e => e);
    expect(large).toBeInstanceOf(GlogTooLargeError);
    expect(large.maxClass).toBe(262_144);

    const gone = await appendWith(refusal("GLOG_GONE", { state: "moved" })).catch(e => e);
    expect(gone).toBeInstanceOf(GlogGoneError);
    expect(gone.reason).toBe("moved");
    expect(gone.final).toBeNull();
    expect(gone.ownerChain).toBeNull();
    // A read of a gone log carries its final entry and its owner-key chain, kept as served
    // (P3a).
    const final = { rev: 9, entry_hash: "e9", receipt: "r9" };
    const ownerChain = [{ rev: 4, entry_hash: "e4", receipt: "r4" }];
    const read = await appendWith(
      refusal("GLOG_GONE", { state: "deleted", final, owner_chain: ownerChain }),
    ).catch(e => e);
    expect(read.final).toEqual(final);
    expect(read.ownerChain).toEqual(ownerChain);

    // The server's own failure: not a lost answer, its `retryable` kept (P3a).
    const internal = await failing(
      new AuthRpcError("GLOG_INTERNAL", "raced", true, { reason: "raced" }),
    )
      .t.append(appendReq)
      .catch(e => e);
    expect(internal).toBeInstanceOf(GlogInternalError);
    expect(internal.reason).toBe("raced");
    expect(internal.retryable).toBe(true);

    const day = await appendWith(refusal("GLOG_KEY_DAY", { current: 20_501 })).catch(e => e);
    expect(day).toBeInstanceOf(GlogKeyDayError);
    expect(day.current).toBe(20_501);

    const clock = await appendWith(refusal("GLOG_CLOCK", { server_minute: 77 })).catch(e => e);
    expect(clock).toBeInstanceOf(GlogClockError);
    expect(clock.serverMinute).toBe(77);

    // MUTATION: `owner_bytes` unlisted — the owner key's refusal past
    // its day's bytes is read as a malformed answer.
    for (const reason of [
      "tokens",
      "owner_calls",
      "root_entries",
      "boxes",
      "full_checkpoints",
      "owner_bytes",
    ]) {
      const budget = await appendWith(refusal("GLOG_BUDGET", { reason })).catch(e => e);
      expect(budget).toBeInstanceOf(GlogBudgetError);
      expect(budget.reason).toBe(reason);
    }

    const bad = await appendWith(refusal("GLOG_MALFORMED", { reason: "clear_body" })).catch(e => e);
    expect(bad).toBeInstanceOf(GlogMalformedError);
    expect(bad.message).toBe("clear_body");
  });

  it("reads a refusal from the router the same way", async () => {
    const { t } = failing(
      new RpcError({ code: "GROUP_INDEX_FULL" as RpcErrorCode, message: "full" }),
    );
    await expect(t.indexPut({ indexId: HASH, entry: bytes(10, 1) })).rejects.toBeInstanceOf(
      GroupIndexFullError,
    );
  });

  it("refuses by name a refusal whose details are not their shape", async () => {
    for (const [code, details] of [
      ["GLOG_STALE", { tail_rev: 9 }],
      ["GLOG_STALE", { tail_rev: "9", tail_hash: hexOf(HASH) }],
      ["GLOG_SLOT_STALE", {}],
      ["GLOG_GONE", { state: "live" }],
      // MUTATION: a gone answer's final read without its owner chain (or the other way round) —
      // a member behind a transfer is handed a final it can never verify.
      ["GLOG_GONE", { state: "deleted", final: { rev: 9 } }],
      ["GLOG_GONE", { state: "deleted", owner_chain: [] }],
      ["GLOG_GONE", { state: "deleted", final: { rev: 9 }, owner_chain: {} }],
      ["GLOG_KEY_DAY", { current: 1.5 }],
      ["GLOG_TOO_LARGE", { class: 0 }],
      ["GLOG_BUDGET", { reason: "patience" }],
      ["GLOG_MALFORMED", {}],
    ] as const) {
      await expect(appendWith(refusal(code, details))).rejects.toBeInstanceOf(
        GlogAnswerMalformedError,
      );
    }
  });

  it("rethrows a code it does not map, unchanged", async () => {
    for (const err of [
      refusal("VALIDATION_FAILED", { reason: "write_tokens" }),
      refusal("AUTH_FORBIDDEN", { reason: "index_pinned" }),
      refusal("NAMESPACE_MISCONFIGURED", { reason: "glog_receipt_key_missing" }),
      new TypeError("a bug"),
    ]) {
      await expect(appendWith(err)).rejects.toBe(err);
    }
  });
});

describe("a rate limit is waited out by the server's own retry_after", () => {
  // The gateway's limiter: `{code: RATE_LIMITED, retryable: true, retry_after: <float s>}`
  // (Orama `WriteRPCError` + `WithRetryAfter`), the message naming the scope.
  const limited = (seconds?: number) =>
    new AuthRpcError(
      "RATE_LIMITED",
      "rate limit exceeded (scope=per_ip, retry_after=500ms)",
      true,
      seconds === undefined ? {} : { retry_after: seconds },
    );

  it("sends the same body again after the named wait, and reads the answer", async () => {
    const { t, calls, slept } = harness((_fn, _b, n) => {
      if (n < 2) throw limited(0.5);
      return appendAnswer(5);
    });
    const ans = await t.append(appendReq);
    expect(ans.rev).toBe(5);
    // MUTATION: asked again at once (no wait) → the limit is hit again by every phone.
    expect(slept).toEqual([500, 500]);
    expect(calls).toHaveLength(3);
    // MUTATION: a new body on the retry → a different request than the one refused.
    expect(calls[2].body).toEqual(calls[0].body);
  });

  it("honours it on reads and on the router's index put alike", async () => {
    const read = harness((_fn, _b, n) => {
      if (n === 0) throw limited(2);
      return [];
    });
    await read.t
      .indexGet({ indexId: HASH, page: 0, unixMinute: 1, counter: 1, sig: SIG })
      .catch(() => undefined);
    expect(read.slept).toEqual([2000]);
    const put = harness((_fn, _b, n) => {
      if (n === 0)
        throw new RpcError({ code: "RATE_LIMITED", message: "x", details: { retry_after: 1 } });
      return { duplicate: false };
    });
    await put.t.indexPut({ indexId: HASH, entry: bytes(10, 1) }).catch(() => undefined);
    expect(put.slept).toEqual([1000]);
  });

  it("hands back by name a wait it will not sit through: too long, none named, or the bounds spent", async () => {
    // A function's day budget (group.index-put, up to a day): the caller schedules it.
    const day = await failing(
      new RpcError({
        code: "RATE_LIMITED",
        message: "the day's index puts are spent",
        details: { reason: "index_put_budget", retry_after: 40_000 },
      }),
    )
      .t.indexPut({ indexId: HASH, entry: bytes(10, 1) })
      .catch(e => e);
    expect(day).toBeInstanceOf(GlogRateLimitedError);
    expect(day.retryAfterMs).toBe(40_000_000);
    expect(day.limit).toBe("index_put_budget");

    const none = harness(() => {
      throw limited();
    });
    const noWait = await none.t.append(appendReq).catch(e => e);
    expect(noWait).toBeInstanceOf(GlogRateLimitedError);
    expect(noWait.retryAfterMs).toBeNull();
    expect(noWait.limit).toBe("per_ip");
    expect(none.slept).toEqual([]);

    // MUTATION: no bound on the waits → a limiter that never lets go holds the caller for ever.
    const always = harness(() => {
      throw limited(1);
    });
    const spent = await always.t.append(appendReq).catch(e => e);
    expect(spent).toBeInstanceOf(GlogRateLimitedError);
    expect(always.slept).toHaveLength(GLOG_RATE_LIMIT_MAX_WAITS);
    expect(always.calls).toHaveLength(GLOG_RATE_LIMIT_MAX_WAITS + 1);
  });
});

describe("a request that may or may not have landed", () => {
  it.each([
    ["the client's timeout", new AuthRpcError("TIMEOUT", "timed out", true)],
    ["a failed fetch", new AuthRpcError("SERVER_ERROR", "network error invoking x", true)],
    ["a gateway that did not run it", new AuthRpcError("FUNCTION_UNAVAILABLE", "cold", true)],
    ["a store error", new AuthRpcError("STORAGE_ERROR", "raced", true)],
    ["a lost socket", new RpcError({ code: "NOT_CONNECTED", message: "closed" })],
    ["a router that could not invoke", new RpcError({ code: "INVOKE_FAILED", message: "nil" })],
    ["a request never sent", new RequestNeverSentError("offline", true, "offline")],
  ])("%s is GlogTransportError", async (_what, err) => {
    await expect(failing(err).t.append(appendReq)).rejects.toBeInstanceOf(GlogTransportError);
    const { t } = failing(err);
    await expect(t.indexPut({ indexId: HASH, entry: bytes(10, 1) })).rejects.toBeInstanceOf(
      GlogTransportError,
    );
  });
});

describe("an answer of the wrong shape is refused by name", () => {
  const malformed = async (p: Promise<unknown>, field: string) => {
    const err = (await p.catch((e: unknown) => e)) as GlogAnswerMalformedError;
    expect(err).toBeInstanceOf(GlogAnswerMalformedError);
    expect(err.field).toBe(field);
  };

  it("names the field", async () => {
    await malformed(answering(null).t.append(appendReq), "answer");
    await malformed(answering(appendAnswer(6)).t.append(appendReq), "rev");
    await malformed(
      answering({ ...appendAnswer(5), entry_hash: hexOf(bytes(32, 0xab)).toUpperCase() }).t.append(
        appendReq,
      ),
      "entry_hash",
    );
    await malformed(
      answering({ ...appendAnswer(5), receipt: toBase64(bytes(63, 1)) }).t.append(appendReq),
      "receipt",
    );
    await malformed(
      answering({ ...appendAnswer(5), receipt: toBase64(RECEIPT).replace(/=*$/, "") }).t.append(
        appendReq,
      ),
      "receipt",
    );
    await malformed(
      answering({ ...appendAnswer(5), duplicate: undefined }).t.append(appendReq),
      "duplicate",
    );
    await malformed(
      answering({ ...appendAnswer(5), tokens_spent: undefined }).t.append(appendReq),
      "tokens_spent",
    );
  });

  it("refuses a page entry or a kept clear whose hashes are not its own", async () => {
    const read = (answer: unknown, wantKept = false) =>
      answering(answer).t.read({ logId: LOG_ID, sinceRev: 1, readToken: READ, wantKept });
    const e = entryRow(1, null);
    await malformed(read(readAnswer({ entries: [{ ...e, whole: false }] })), "entries[0].whole");
    await malformed(
      read(readAnswer({ entries: [{ ...e, removal_sealed: toBase64(REMOVAL) }] })),
      "entries[0].removal_sealed",
    );
    await malformed(
      read(readAnswer({ entries: [{ ...e, sealed_hash: hexOf(HASH) }] })),
      "entries[0].sealed_hash",
    );
    await malformed(
      read(readAnswer({ entries: [{ ...e, entry_hash: hexOf(HASH) }] })),
      "entries[0].entry_hash",
    );
    await malformed(
      read(readAnswer({ genesis: { ...keptRow(0), entry_hash: hexOf(HASH) } })),
      "genesis.entry_hash",
    );
    await malformed(read(readAnswer({ state: "frozen" })), "state");
    await malformed(read(readAnswer(), true), "kept");
    await malformed(
      read(readAnswer({ kept: [keptRow(2), keptRow(0)], kept_next: 1, kept_more: false }), true),
      "kept[1].rev",
    );
    await malformed(
      read(readAnswer({ kept: [keptRow(2)], kept_next: 9, kept_more: false }), true),
      "kept_next",
    );
    await malformed(
      read(readAnswer({ kept: [], kept_next: 0, kept_more: true }), true),
      "kept_more",
    );
  });

  it("refuses blobs that are not the ones asked for", async () => {
    const blob = bytes(100, 1);
    await malformed(
      answering({
        blobs: [
          {
            token_pub: hexOf(TOKEN_PUB),
            set_gen: 1,
            put_count: 1,
            blob_hash: hexOf(HASH),
            blob: toBase64(blob),
          },
        ],
      }).t.slotGet({ logId: LOG_ID, readToken: READ, blobHashes: [HASH] }),
      "blobs[0].blob",
    );
    await malformed(
      answering({ boxes: [{ box_id: hexOf(PREV), set_gen: 1, blob: toBase64(blob) }] }).t.boxGet({
        logId: LOG_ID,
        readToken: READ,
        boxIds: [HASH],
      }),
      "boxes[0].box_id",
    );
    await malformed(
      answering({ boxes: [{ box_id: hexOf(HASH), set_gen: 1, blob: toBase64(blob) }] }).t.boxGet({
        logId: LOG_ID,
        readToken: READ,
        boxIds: [HASH],
      }),
      "boxes[0].blob",
    );
    await malformed(
      answering({
        entries: [{ entry_id: hexOf(HASH), blob: toBase64(blob), at_day: 1 }],
        count: 1,
        more: false,
      }).t.indexGet({ indexId: HASH, page: 0, unixMinute: 1, counter: 1, sig: SIG }),
      "entries[0].entry_id",
    );
    await malformed(
      answering({ entry_id: hexOf(HASH) }).t.indexPut({ indexId: HASH, entry: blob }),
      "entry_id",
    );
    await malformed(
      answering({ box_id: hexOf(HASH), set_gen: 1, tokens_spent: 1, duplicate: false }).t.boxPut({
        logId: LOG_ID,
        setGen: 1,
        blob,
        tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
        writeTokens: [WRITE[0]],
      }),
      "box_id",
    );
  });

  it("refuses a slot put answered for another count", async () => {
    const blob = bytes(16 * 1024, 2);
    await malformed(
      answering({
        token_pub: hexOf(TOKEN_PUB),
        set_gen: 2,
        put_count: 9,
        blob_hash: hexOf(sha256(blob)),
        receipt: toBase64(RECEIPT),
        tokens_spent: 1,
        duplicate: false,
      }).t.slotPut({
        logId: LOG_ID,
        setGen: 2,
        expectedPutCount: 3,
        blob,
        tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
        writeTokens: [WRITE[0]],
      }),
      "put_count",
    );
  });

  it("refuses a box index page out of order", async () => {
    const id = (fill: number) => hexOf(bytes(32, fill));
    await malformed(
      answeringInTurn(
        { set_gen: 1, boxes: [{ box_id: id(0x20), set_gen: 1, bytes: 9 }], more: true },
        { set_gen: 1, boxes: [{ box_id: id(0x10), set_gen: 1, bytes: 9 }], more: false },
      ).t.boxIndex({ logId: LOG_ID, readToken: READ, moreReadTokens: async () => tokenOf(40) }),
      "boxes[0].box_id",
    );
  });

  it("says a further page nothing pays for, never shortens the list", async () => {
    await expect(
      answering({
        set_gen: 1,
        boxes: [{ box_id: hexOf(HASH), set_gen: 1, bytes: 9 }],
        more: true,
      }).t.boxIndex({ logId: LOG_ID, readToken: READ }),
    ).rejects.toBeInstanceOf(GlogAnswerUnrepresentableError);
    await expect(
      answering(readAnswer({ kept: [keptRow(0)], kept_next: 1, kept_more: true })).t.read({
        logId: LOG_ID,
        sinceRev: 0,
        readToken: READ,
        wantKept: true,
      }),
    ).rejects.toBeInstanceOf(GlogAnswerUnrepresentableError);
  });
});

describe("a request this device cannot encode is never sent", () => {
  it("refuses a token value that is not t ‖ y, a credential twice, a bad length", async () => {
    const { t, calls } = answering(appendAnswer(5));
    await expect(
      t.append({ ...appendReq, writeTokens: [{ keyDay: 1, value: bytes(32, 1) }] }),
    ).rejects.toBeInstanceOf(GlogRequestShapeError);
    await expect(
      t.append({ ...appendReq, ownerCall: { unixMinute: 1, counter: 1, sig: SIG } }),
    ).rejects.toBeInstanceOf(GlogRequestShapeError);
    await expect(t.append({ ...appendReq, logId: bytes(31, 1) })).rejects.toBeInstanceOf(
      GlogRequestShapeError,
    );
    await expect(
      t.create({
        logId: LOG_ID,
        genesis: { clear: CLEAR, sealed: SEALED, removalSealed: REMOVAL },
        tokenSig: { tokenPub: TOKEN_PUB, sig: SIG },
        writeTokens: WRITE,
      }),
    ).rejects.toBeInstanceOf(GlogRequestShapeError);
    await expect(
      t.slotGet({
        logId: LOG_ID,
        readToken: READ,
        blobHashes: Array.from({ length: 17 }, (_, i) => bytes(32, i)),
      }),
    ).rejects.toBeInstanceOf(GlogRequestShapeError);
    await expect(t.read({ logId: LOG_ID, sinceRev: 0 })).rejects.toBeInstanceOf(
      GlogRequestShapeError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("the signed messages, against the vectors and the server's bytes", () => {
  type WireVectors = {
    entries: Array<{
      log_id: string;
      rev: number;
      prev_hash: string;
      clear: string;
      sealed: string;
      removal_sealed: string;
      append_msg: string;
      entry_hash: string;
      receipt: string;
      owner_call_msg: string;
    }>;
    messages: Record<string, string>;
  };
  const V = JSON.parse(
    readFileSync(join(__dirname, "..", "vectors", "glog-wire.json"), "utf8"),
  ) as WireVectors;
  const VLOG = bytes(32, 0x07);
  const u64 = (n: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    return new Uint8Array(b);
  };
  const cat = (...parts: Array<Uint8Array | string>) =>
    new Uint8Array(
      Buffer.concat(parts.map(p => (typeof p === "string" ? Buffer.from(p, "utf8") : p))),
    );

  it("box put, box id, slot and receipt messages are the vectors'", () => {
    const blob = bytes(16384, 5);
    const box = bytes(561, 6);
    const m = V.messages;
    expect(hexOf(boxPutMessage(VLOG, 2, box))).toBe(m.box_put_msg);
    expect(hexOf(boxIdOf(box))).toBe(m.box_id);
    expect(hexOf(slotMessage(VLOG, 2, 7, blob))).toBe(m.slot_msg);
    expect(
      hexOf(slotReceiptMessage(VLOG, ed25519PublicKey(bytes(32, 1)), 2, 8, sha256(blob))),
    ).toBe(m.slot_receipt_msg);
    expect(hexOf(ownerCallMessage("group-log-read", VLOG, bytes(32, 0xee), 29912400, 9))).toBe(
      m.owner_call_msg,
    );
  });

  it("every entry's append message, entry hash, receipt and owner call are the vectors'", () => {
    const receiptPub = bytesOfHex(V.messages.receipt_pub);
    expect(V.entries.length).toBeGreaterThan(0);
    for (const v of V.entries) {
      const logId = bytesOfHex(v.log_id);
      const prev = bytesOfHex(v.prev_hash);
      const parts = {
        clear: fromBase64(v.clear),
        sealed: fromBase64(v.sealed),
        removalSealed: v.removal_sealed ? fromBase64(v.removal_sealed) : null,
      };
      expect(hexOf(appendMessage(logId, v.rev, prev, parts))).toBe(v.append_msg);
      const h = entryHash(logId, v.rev, prev, parts);
      expect(hexOf(h)).toBe(v.entry_hash);
      expect(
        verifyEd25519Strict(fromBase64(v.receipt), receiptMessage(logId, v.rev, h), receiptPub),
      ).toBe(true);
      expect(
        hexOf(
          ownerCallMessage(
            "group-log-append",
            logId,
            appendRequestHash(logId, v.rev, prev, parts),
            29912400,
            3,
          ),
        ),
      ).toBe(v.owner_call_msg);
    }
  });

  it("the read requests are the server's bytes (GlogReadReq, GlogSlotIndexReq, GlogSlotGetReq)", () => {
    expect(readRequestMessage(VLOG, 7, true, 3)).toEqual(
      cat("anchat-glog-read-req-v1", VLOG, u64(7), new Uint8Array([1]), u64(3)),
    );
    expect(readRequestMessage(VLOG, 0, false, 0)).toEqual(
      cat("anchat-glog-read-req-v1", VLOG, u64(0), new Uint8Array([0]), u64(0)),
    );
    expect(slotIndexRequestMessage(VLOG)).toEqual(cat("anchat-glog-slot-index-req-v1", VLOG));
    expect(slotGetRequestMessage(VLOG, [HASH, PREV])).toEqual(
      cat("anchat-glog-slot-get-req-v1", VLOG, HASH, PREV),
    );
    // GlogOwnerCallMsg: label ‖ u32be(len) ‖ function ‖ log_id ‖ request_hash ‖ minute ‖ counter.
    const fn = "group-log-read";
    const len = new Uint8Array([0, 0, 0, fn.length]);
    expect(ownerCallMessage(fn, VLOG, readRequestHash(VLOG, 7, true, 3), 29912400, 9)).toEqual(
      cat(
        "anchat-glog-owner-call-v1",
        len,
        fn,
        VLOG,
        sha256(readRequestMessage(VLOG, 7, true, 3)),
        u64(29912400),
        u64(9),
      ),
    );
  });
});
