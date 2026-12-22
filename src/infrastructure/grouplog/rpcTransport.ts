/**
 * The group log's server over the gateway: the production `GroupLogTransport`.
 *
 *
 * Every function but one is public and called with NO session
 * (`authRpcInvoke(…, { withoutSession: true })`, as `directory.evaluate` and
 * `device.revoke-self` are): no token is looked for, attached or renewed, so a call
 * names no account and no device. `indexPut` is the exception: `group.index-put` goes
 * through the router on the account's own socket, a session-bound, finished-account op.
 *
 * What is on the wire — every field name, every encoding, every refusal and what it
 * maps to — is `rpcWireShapes.ts`, and only there. This file sends, and turns a failure
 * into its type: a refusal by name (`GlogStaleError`, …), `GlogTransportError` when the
 * request may or may not have landed, anything else unchanged. A `RATE_LIMITED` is waited
 * out by the server's own `retry_after` and the same body sent again (`rateLimit.ts`); a
 * wait too long to sit through reaches the caller as `GlogRateLimitedError`.
 *
 * Not wired into the composition root here: the caller builds it with
 * `makeRpcGroupLogTransport(infra.rpc)`.
 */

import type { PlaneCountSink } from "@/infrastructure/delivery/planeCount";
import { authRpcInvoke } from "@/auth/authRpc";
import { readRequestHash } from "@/data/crypto/v2/glogWire";
import type { RpcClient } from "@/infrastructure/sync/types";
import {
  decodeAppendAnswer,
  decodeBoxGetAnswer,
  decodeBoxIndexPage,
  decodeBoxPutAnswer,
  decodeIndexGetAnswer,
  decodeIndexPruneAnswer,
  decodeIndexPutAnswer,
  decodeReadPage,
  decodeSlotGetAnswer,
  decodeSlotIndexAnswer,
  decodeSlotPutAnswer,
  encodeAppend,
  encodeBoxGet,
  encodeBoxIndexPage,
  encodeBoxPut,
  encodeCreate,
  encodeIndexGet,
  encodeIndexPrune,
  encodeIndexPut,
  encodeReadPage,
  encodeSlotGet,
  encodeSlotIndex,
  encodeSlotPut,
  GLOG_FN,
  GlogAnswerUnrepresentableError,
  glogErrorOf,
  GlogRequestShapeError,
  GROUP_INDEX_PUT_OP,
  type GlogPublicFunction,
  type GlogReadCredential,
} from "./rpcWireShapes";
import { honouringRetryAfter } from "./rateLimit";
import type {
  GlogAppendAnswer,
  GlogAppendRequest,
  GlogBoxPutRequest,
  GlogBoxIndexAnswer,
  GlogBoxRow,
  GlogCreateRequest,
  GlogReadAnswer,
  GlogReadRequest,
  GlogSlotIndexAnswer,
  GlogSlotPutRequest,
  GlogSpendToken,
  GroupIndexGetRequest,
  GroupIndexPruneRequest,
  GroupIndexPutRequest,
  GroupLogTransport,
} from "./transport";

export interface RpcGroupLogDeps {
  /** A public function with no session; resolves to the answer's `result`, rejects with the error as it came. */
  invokePublic(fn: GlogPublicFunction, body: Record<string, unknown>): Promise<unknown>;
  /** A router op on the account's session; resolves to the result, rejects with the error as it came. */
  invokeRouter(op: typeof GROUP_INDEX_PUT_OP, body: Record<string, unknown>): Promise<unknown>;
  /** Waits out a `retry_after` the server named (`rateLimit.ts`). */
  sleep(ms: number): Promise<void>;
  /** What this phone asks of its address, counted (`planeCount.ts`); measurement only. */
  count?: PlaneCountSink;
}

export class RpcGroupLogTransport implements GroupLogTransport {
  constructor(private readonly deps: RpcGroupLogDeps) {}

  /** One call, its failure read by type; a rate limit's own wait honoured, the same body sent again. */
  private call(fn: GlogPublicFunction, body: Record<string, unknown>): Promise<unknown> {
    return honouringRetryAfter(
      fn,
      async () => {
        this.deps.count?.glog(fn);
        try {
          return await this.deps.invokePublic(fn, body);
        } catch (err) {
          this.deps.count?.failed(err);
          throw glogErrorOf(fn, err);
        }
      },
      this.deps.sleep,
    );
  }

  async create(req: GlogCreateRequest): Promise<GlogAppendAnswer> {
    const raw = await this.call(GLOG_FN.create, encodeCreate(req));
    return decodeAppendAnswer(GLOG_FN.create, raw, 0);
  }

  async append(req: GlogAppendRequest): Promise<GlogAppendAnswer> {
    const raw = await this.call(GLOG_FN.append, encodeAppend(req));
    return decodeAppendAnswer(GLOG_FN.append, raw, req.rev);
  }

  /**
   * The entries page the caller asked for, and — with `wantKept` — EVERY kept clear: the
   * server pages them (`kept_next` / `kept_more`), and each further page is a read of its
   * own, paid by `morePages`, asked past the tail (`since_rev` = the first page's tail + 1)
   * so it carries no entries again.
   */
  async read(req: GlogReadRequest): Promise<GlogReadAnswer> {
    const wantKept = req.wantKept === true;
    if ((req.readToken === undefined) === (req.ownerCall === undefined)) {
      throw new GlogRequestShapeError("credential", "exactly one of readToken and ownerCall");
    }
    const first: GlogReadCredential = req.readToken
      ? { readToken: req.readToken }
      : { ownerCall: req.ownerCall! };
    const page = await this.readPage(req.logId, req.sinceRev, wantKept, 0, first);
    const { keptNext, keptMore, setGen: _setGen, ...answer } = page;
    if (!wantKept) return { ...answer, kept: null };
    const kept = [...page.kept!];
    let next = keptNext!;
    let more = keptMore;
    let changeMark = answer.changeMark;
    const pastTail = page.tailRev + 1;
    while (more) {
      if (!req.morePages) {
        throw new GlogAnswerUnrepresentableError(
          GLOG_FN.read,
          "the kept clears continue and no credential pays for the next page",
        );
      }
      const credential: GlogReadCredential =
        "readToken" in req.morePages
          ? { readToken: await req.morePages.readToken() }
          : {
              ownerCall: await req.morePages.ownerCall(
                readRequestHash(req.logId, pastTail, true, next),
              ),
            };
      const p = await this.readPage(req.logId, pastTail, true, next, credential);
      kept.push(...p.kept!);
      next = p.keptNext!;
      more = p.keptMore;
      changeMark = sameMark(changeMark, p.changeMark);
    }
    return { ...answer, kept, changeMark };
  }

  private async readPage(
    logId: Uint8Array,
    sinceRev: number,
    wantKept: boolean,
    keptFromRev: number,
    credential: GlogReadCredential,
  ) {
    const body = encodeReadPage({ logId, sinceRev, wantKept, keptFromRev }, credential);
    const raw = await this.call(GLOG_FN.read, body);
    return decodeReadPage(GLOG_FN.read, raw, logId, wantKept, keptFromRev);
  }

  async slotIndex(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
  }): Promise<GlogSlotIndexAnswer> {
    const raw = await this.call(GLOG_FN.slotIndex, encodeSlotIndex(req));
    return decodeSlotIndexAnswer(GLOG_FN.slotIndex, raw);
  }

  async slotGet(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    blobHashes: Uint8Array[];
  }): Promise<Uint8Array[]> {
    const raw = await this.call(GLOG_FN.slotGet, encodeSlotGet(req));
    return decodeSlotGetAnswer(GLOG_FN.slotGet, raw, req.blobHashes);
  }

  async slotPut(req: GlogSlotPutRequest): Promise<{ putCount: number; receipt: Uint8Array }> {
    const raw = await this.call(GLOG_FN.slotPut, encodeSlotPut(req));
    return decodeSlotPutAnswer(GLOG_FN.slotPut, raw, req);
  }

  async boxPut(req: GlogBoxPutRequest): Promise<{ boxId: Uint8Array }> {
    const raw = await this.call(GLOG_FN.boxPut, encodeBoxPut(req));
    return decodeBoxPutAnswer(GLOG_FN.boxPut, raw, req);
  }

  /** Every page of the box index (1,024 rows each), the first paid by `readToken`, each further one by `moreReadTokens`. */
  async boxIndex(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    moreReadTokens?: () => Promise<GlogSpendToken>;
  }): Promise<GlogBoxIndexAnswer> {
    const rows: GlogBoxRow[] = [];
    let after: string | null = null;
    let readToken = req.readToken;
    let changeMark: Uint8Array | null | undefined;
    for (;;) {
      const raw = await this.call(
        GLOG_FN.boxIndex,
        encodeBoxIndexPage(req.logId, readToken, after),
      );
      const page = decodeBoxIndexPage(GLOG_FN.boxIndex, raw, after);
      rows.push(...page.rows);
      changeMark =
        changeMark === undefined ? page.changeMark : sameMark(changeMark, page.changeMark);
      if (!page.more) return { rows, changeMark };
      if (!req.moreReadTokens) {
        throw new GlogAnswerUnrepresentableError(
          GLOG_FN.boxIndex,
          "the box index continues and no read token pays for the next page",
        );
      }
      after = page.lastId;
      readToken = await req.moreReadTokens();
    }
  }

  async boxGet(req: {
    logId: Uint8Array;
    readToken: GlogSpendToken;
    boxIds: Uint8Array[];
  }): Promise<Uint8Array[]> {
    const raw = await this.call(GLOG_FN.boxGet, encodeBoxGet(req));
    return decodeBoxGetAnswer(GLOG_FN.boxGet, raw, req.boxIds);
  }

  async indexGet(req: GroupIndexGetRequest): Promise<{ entries: Uint8Array[]; more: boolean }> {
    const raw = await this.call(GLOG_FN.indexGet, encodeIndexGet(req));
    return decodeIndexGetAnswer(GLOG_FN.indexGet, raw);
  }

  async indexPrune(req: GroupIndexPruneRequest): Promise<{ deleted: number; count: number }> {
    const raw = await this.call(GLOG_FN.indexPrune, encodeIndexPrune(req));
    return decodeIndexPruneAnswer(GLOG_FN.indexPrune, raw);
  }

  async indexPut(req: GroupIndexPutRequest): Promise<void> {
    const body = encodeIndexPut(req);
    const raw = await honouringRetryAfter(
      GROUP_INDEX_PUT_OP,
      async () => {
        try {
          return await this.deps.invokeRouter(GROUP_INDEX_PUT_OP, body);
        } catch (err) {
          throw glogErrorOf(GROUP_INDEX_PUT_OP, err);
        }
      },
      this.deps.sleep,
    );
    decodeIndexPutAnswer(GROUP_INDEX_PUT_OP, raw, req.entry);
  }
}

/**
 * How long a public call may take, end to end: past the functions' own 30 s
 * (`function.yaml` timeout), so the server's answer arrives before our abort does.
 */
export const GLOG_CALL_MS = 35_000;

/**
 * The production transport: the public functions over `authRpcInvoke` with no session,
 * `group.index-put` over the account's own router client (`infra.rpc`, handed in by the
 * caller so the put rides the session of the account that owns the index, never
 * whichever account happens to be active when it is sent).
 */
export function makeRpcGroupLogTransport(
  rpc: Pick<RpcClient, "invoke">,
  count?: PlaneCountSink,
): RpcGroupLogTransport {
  return new RpcGroupLogTransport({
    count,
    invokePublic: (fn, body) =>
      authRpcInvoke<Record<string, unknown>, unknown>(fn, body, {
        withoutSession: true,
        timeoutMs: GLOG_CALL_MS,
      }),
    invokeRouter: (op, body) => rpc.invoke<Record<string, unknown>, unknown>(op, body),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  });
}

/**
 * One answer read in pages names one change mark only when every page named the same: a write
 * that landed between two pages leaves none, and the caller looks again.
 */
function sameMark(a: Uint8Array | null, b: Uint8Array | null): Uint8Array | null {
  if (a === null || b === null || a.length !== b.length) return null;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return null;
  return a;
}
