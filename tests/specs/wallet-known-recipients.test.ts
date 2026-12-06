/**
 * The known-recipients set and the send sheet's lookalike check.
 *
 * The set could be poisoned. `markLookalikes` took the counterparty of EVERY
 * "out" row as an address the user sent to, and an "out" row is any transfer whose
 * event names this wallet as the sender. A counterfeit ERC-20 emits
 * `Transfer(victim → lookalike, 5)` without the victim's key: its lookalike
 * became "known", and the symmetric rule then marked the REAL friend's rows
 * suspicious. Only a row whose transaction this account signed TO that recipient
 * feeds the set.
 *
 * A pasted recipient was never compared with anything. Now the confirm step
 * names a recipient that imitates a known one, from what the device holds.
 *
 * What review found:
 * - The set was a window of recent activity an attacker empties with ten
 *   fake transfers. It is now a kept table (migration 0280), written at the send
 *   and from proven rows, never trimmed.
 * - "could not check" is a verdict of its own, never drawn as clean.
 * - Bitcoin has the rule, fed by this device's sends only.
 * - Friends' and the own address are compared too.
 * - A forged outgoing row is said as such.
 * - The EVM proof is "signed THIS recipient" (calldata), not only "signed".
 * - Only rows not held are asked, bounded in parallel; one failure fails one row.
 * - "no such transaction" is `signer-unknown`, never "not signed".
 */
const mockEvmRpc = jest.fn();
jest.mock("@/features/wallet/rpc/walletRpc", () => ({
  evmRpc: (...a: unknown[]) => mockEvmRpc(...a),
  evmChainName: (id: number) => (id === 1 ? "ethereum" : id === 8453 ? "base" : null),
  solanaRpc: jest.fn(),
  solanaParse: jest.fn(),
  btcEsplora: jest.fn(),
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => {}),
    removeItem: jest.fn(async () => {}),
    getAllKeys: jest.fn(async () => []),
    multiRemove: jest.fn(async () => {}),
  },
}));
jest.mock("react-native", () => ({ DeviceEventEmitter: { addListener: jest.fn() } }));
let mockApp: { state: string; userId?: string; infra?: unknown } = { state: "none" };
jest.mock("@/infrastructure/infraLifecycle", () => ({ appInfraState: () => mockApp }));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({ useInfra: () => null }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import {
  oneRowPerTransaction,
  parseTransfer,
  transactionFacts,
  type AlchemyTransfer,
} from "@/features/wallet/hooks/useEvmActivity";
import { parseHeliusTx, type ActivityItem } from "@/features/wallet/hooks/useSolanaActivity";
import { btcRowOfHistory } from "@/features/wallet/btcHistory";
import {
  activityVerb,
  counterpartyView,
  markLookalikes,
} from "@/features/wallet/activityLookalike";
import {
  chainsOfKind,
  evmSendProof,
  knownRecipientChain,
  knownRecipients,
  ownSendEntry,
  proveOwnSends,
  provenSendEntries,
  recipientVerdictText,
  recipientSendHeld,
  addressKindOfSendChain,
  sendRecipientVerdict,
  type ComparedAddresses,
  type EvmTxFacts,
} from "@/features/wallet/knownRecipients";
import { recordOwnSend, recordProvenSends } from "@/features/wallet/knownRecipientStore";
import {
  WALLET_KNOWN_RECIPIENTS_CHANGED,
  WalletKnownRecipientRepository,
} from "@/data/repositories/WalletKnownRecipientRepository";
import {
  readKnownRecipients,
  recordKnownRecipients,
} from "@/core/use-cases/wallets/knownRecipients";
import {
  pendingTxStore,
  trackTransaction,
  usePendingTxsForChain,
} from "@/features/wallet/state/pendingTxStore";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const ME = "0x31f8334155ef7d834d61d3c7e6fdf6d095653df1";
const FRIEND = "0x6a3561CCE134e88a455E4E0789DA0B20EC8DFb23";
const BAIT = "0x6a35233401491064dc382b100210331cfb7efb23";
const BOT = "0xd6434d157f254276d69ede3bd9fc805482206908";
const TOKEN = "0x0000000000000000000000000000000000000abc";
const FAKE_TOKEN = "0x00000000000000000000000000000000000fa4e0";
const ROUTER = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d";

const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const transferCall = (to: string, amount = "4563918244f40000") =>
  "0xa9059cbb" + word(to) + word(amount);
const transferFromCall = (from: string, to: string) =>
  "0x23b872dd" + word(from) + word(to) + word("5");

function erc20(over: Partial<AlchemyTransfer>): AlchemyTransfer {
  return {
    blockNum: "0x18fe0cf",
    hash: "0x" + "ab".repeat(32),
    from: ME,
    to: FRIEND,
    value: 5,
    asset: "ANYONE",
    category: "erc20",
    rawContract: { address: TOKEN, decimal: "0x12", value: "0x4563918244f40000" },
    metadata: { blockTimestamp: "2026-10-19T10:00:00.000Z" },
    ...over,
  };
}

/** The chain's answer for each transaction. */
const facts: Record<string, EvmTxFacts> = {
  "0xreal": { from: ME, to: TOKEN, input: transferCall(FRIEND) },
  // The attacker called the counterfeit contract.
  "0xforged": { from: BOT, to: FAKE_TOKEN, input: "0x" },
  // The victim signed a call to a scam contract that emitted a transfer to BAIT.
  "0xscam": { from: ME, to: FAKE_TOKEN, input: "0xdeadbeef" + word(ME) },
  // The victim swapped through a router.
  "0xswap": { from: ME, to: ROUTER, input: "0x38ed1739" + word("1") },
};
const txOf = jest.fn(async (hash: string) => facts[hash] ?? null);
const prove = (rows: ActivityItem[], held: Map<string, ActivityItem> = new Map()) =>
  proveOwnSends(rows, ME, txOf, { held, concurrency: 3 });

beforeEach(() => {
  txOf.mockClear();
  mockEvmRpc.mockReset();
  mockApp = { state: "none" };
});

describe("what an EVM row proves about its sender and its recipient", () => {
  it("an external transfer is the transaction: signed when it is out, not when it is in", () => {
    const out = parseTransfer(
      erc20({ category: "external", asset: "ETH", rawContract: {} }),
      ME,
      1,
    );
    const inn = parseTransfer(
      erc20({ category: "external", asset: "ETH", from: FRIEND, to: ME, rawContract: {} }),
      ME,
      1,
    );
    expect(out?.signedByAccount).toBe(true);
    expect(inn?.signedByAccount).toBe(false);
  });

  it("a token row's `from` is only what a contract's event says: not settled by the parse", () => {
    // MUTATION: `signedByAccount: isOut` for every category — a forged event proves itself.
    expect(parseTransfer(erc20({}), ME, 1)?.signedByAccount).toBeUndefined();
  });

  it("the calldata must name the row's recipient on the row's token contract", () => {
    const row = { counterparty: FRIEND, tokenMint: TOKEN };
    expect(evmSendProof(row, facts["0xreal"], ME)).toEqual({ signed: true, recipient: true });
    expect(
      evmSendProof(row, { from: ME, to: TOKEN, input: transferFromCall(ME, FRIEND) }, ME),
    ).toEqual({ signed: true, recipient: true });
    // MUTATION: drop the calldata check — a victim-signed scam call proves any recipient.
    expect(
      evmSendProof({ counterparty: BAIT, tokenMint: FAKE_TOKEN }, facts["0xscam"], ME),
    ).toEqual({ signed: true, recipient: false });
    // Another recipient in the calldata, another contract, another sender.
    expect(evmSendProof(row, { ...facts["0xreal"], input: transferCall(BAIT) }, ME).recipient).toBe(
      false,
    );
    expect(evmSendProof(row, { ...facts["0xreal"], to: FAKE_TOKEN }, ME).recipient).toBe(false);
    expect(evmSendProof(row, facts["0xforged"], ME)).toEqual({ signed: false, recipient: false });
    // transferFrom out of someone else's account is not this account's send to it.
    expect(
      evmSendProof(row, { from: ME, to: TOKEN, input: transferFromCall(BOT, FRIEND) }, ME)
        .recipient,
    ).toBe(false);
  });

  it("proveOwnSends settles signer and recipient, once per transaction", async () => {
    const rows = [
      parseTransfer(erc20({ hash: "0xreal" }), ME, 1)!,
      parseTransfer(erc20({ hash: "0xreal", to: FRIEND }), ME, 1)!,
      parseTransfer(
        erc20({ hash: "0xforged", to: BAIT, rawContract: { address: FAKE_TOKEN, value: "0x5" } }),
        ME,
        1,
      )!,
      parseTransfer(
        erc20({ hash: "0xscam", to: BAIT, rawContract: { address: FAKE_TOKEN, value: "0x5" } }),
        ME,
        1,
      )!,
      parseTransfer(erc20({ hash: "0xin", from: BOT, to: ME }), ME, 1)!,
    ];
    const proved = await prove(rows);
    expect(proved.map(r => [r.signedByAccount, r.recipientUnproven])).toEqual([
      [true, undefined],
      [true, undefined],
      [false, undefined],
      [true, true],
      [undefined, undefined],
    ]);
    // An incoming row is never asked about; a transaction is asked once.
    expect(txOf.mock.calls.map(c => c[0])).toEqual(["0xreal", "0xforged", "0xscam"]);
    // A signed row whose calldata names nobody is the account's send and feeds nothing.
    expect([...knownRecipients(proved)]).toEqual([FRIEND]);
  });

  it("transactionFacts reads from, to and input from eth_getTransactionByHash", async () => {
    mockEvmRpc.mockResolvedValueOnce({ result: facts["0xreal"] });
    await expect(transactionFacts(1, "0xreal")).resolves.toEqual(facts["0xreal"]);
    expect(mockEvmRpc).toHaveBeenCalledWith(
      "ethereum",
      expect.objectContaining({ method: "eth_getTransactionByHash", params: ["0xreal"] }),
    );
    mockEvmRpc.mockResolvedValueOnce({ result: null });
    await expect(transactionFacts(8453, "0xgone")).resolves.toBeNull();
    mockEvmRpc.mockResolvedValueOnce({ error: { message: "limit" } });
    await expect(transactionFacts(1, "0x1")).rejects.toThrow("limit");
    // An answer with no sender, or no call, is not "no transaction".
    mockEvmRpc.mockResolvedValueOnce({ result: {} });
    await expect(transactionFacts(1, "0x1")).rejects.toThrow("no sender");
    mockEvmRpc.mockResolvedValueOnce({ result: { from: ME, to: TOKEN } });
    await expect(transactionFacts(1, "0x1")).rejects.toThrow("no call");
  });
});

describe("three answers, held rows not asked, one failure fails one row", () => {
  it("'no such transaction' is signer-unknown, never 'not signed'", async () => {
    const row = parseTransfer(erc20({ hash: "0xgone" }), ME, 1)!;
    // MUTATION: `signedByAccount: from !== null && …` — a node behind proves "not signed".
    const [proved] = await prove([row]);
    expect(proved.signedByAccount).toBeUndefined();
    expect(proved.unproven).toBe("signer-unknown");
  });

  it("a failed question marks only its row; the page is proven around it", async () => {
    const failing = jest.fn(async (hash: string) => {
      if (hash === "0xbad") throw new Error("rpc down");
      return facts[hash] ?? null;
    });
    const onLookupFailed = jest.fn();
    const proved = await proveOwnSends(
      [
        parseTransfer(erc20({ hash: "0xbad" }), ME, 1)!,
        parseTransfer(erc20({ hash: "0xreal" }), ME, 1)!,
      ],
      ME,
      failing,
      { held: new Map(), concurrency: 3, onLookupFailed },
    );
    // MUTATION: rethrow the failure — one hash blocks every new row.
    expect(proved[0]).toMatchObject({ unproven: "lookup-failed" });
    expect(proved[0].signedByAccount).toBeUndefined();
    expect(proved[1]).toMatchObject({ signedByAccount: true });
    expect(onLookupFailed).toHaveBeenCalledWith("0xbad", expect.any(Error));
  });

  it("a row held with its verdict carries it: its transaction is not asked again", async () => {
    const fresh = parseTransfer(erc20({ hash: "0xreal" }), ME, 1)!;
    const held = new Map([["0xreal", { ...fresh, signedByAccount: true }]]);
    // MUTATION: prove before consulting what is held (one RPC per send per refresh).
    const [proved] = await prove([fresh], held);
    expect(proved.signedByAccount).toBe(true);
    expect(txOf).not.toHaveBeenCalled();
  });

  it("a held row still unproven is asked again, and the verdict replaces the reason", async () => {
    const stale = {
      ...parseTransfer(erc20({ hash: "0xreal" }), ME, 1)!,
      unproven: "lookup-failed" as const,
    };
    const [proved] = await prove([stale], new Map([["0xreal", stale]]));
    expect(proved.signedByAccount).toBe(true);
    expect(proved.unproven).toBeUndefined();
  });

  it("questions run in parallel, never more than the bound at once", async () => {
    let inFlight = 0;
    let most = 0;
    const slow = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise(r => setTimeout(r, 1));
      inFlight--;
      return facts["0xreal"];
    };
    const rows = Array.from({ length: 10 }, (_, i) =>
      parseTransfer(erc20({ hash: `0x${i}` }), ME, 1)!,
    );
    await proveOwnSends(rows, ME, slow, { held: new Map(), concurrency: 3 });
    // MUTATION: concurrency 1 (serial) or unbounded.
    expect(most).toBe(3);
  });
});

describe("the page keeps every row it paged past", () => {
  it("both queries' rows of one transaction are one row, the outgoing one", () => {
    const inRow = erc20({ hash: "0xboth", from: BOT, to: ME });
    const outRow = erc20({ hash: "0xboth", from: ME, to: FRIEND });
    // MUTATION: first one wins — the in row hides the send that proves a recipient.
    expect(oneRowPerTransaction([inRow, outRow], ME)).toEqual([outRow]);
    expect(oneRowPerTransaction([outRow, inRow], ME)).toEqual([outRow]);
  });

  it("the batch is not cut to a page after both page keys moved past it", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useEvmActivity.ts"),
      "utf8",
    );
    // MUTATION: `parsed.slice(0, PAGE_SIZE)` again.
    expect(hook).not.toMatch(/parsed\.slice\(/);
    expect(hook).toContain("return { items: parsed, done }");
  });
});

describe("the kept set (migration 0280)", () => {
  let db: TestDb;
  let repo: WalletKnownRecipientRepository;
  const deps = () => ({ db, walletKnownRecipientRepo: repo });
  beforeEach(() => {
    db = makeTestDb();
    repo = new WalletKnownRecipientRepository();
  });
  afterEach(() => db.close());

  const sent = ownSendEntry("ethereum", ME, FRIEND, "0xreal")!;

  it("holds a recipient once per account, chain and own address; the first proof stays", async () => {
    expect(await recordKnownRecipients({ userId: "u1", entries: [sent], nowMs: 1 }, deps())).toBe(
      1,
    );
    expect(db.emitted).toEqual([{ topic: WALLET_KNOWN_RECIPIENTS_CHANGED, payload: undefined }]);
    // The same address proven later adds nothing and emits nothing.
    const again = { ...sent, source: "proven" as const, txHash: "0xlater" };
    expect(await recordKnownRecipients({ userId: "u1", entries: [again], nowMs: 2 }, deps())).toBe(
      0,
    );
    expect(db.emitted).toHaveLength(1);
    const row = db.raw
      .prepare(`SELECT source, tx_hash, recorded_at_ms FROM wallet_known_recipients`)
      .get();
    expect(row).toEqual({ source: "sent", tx_hash: "0xreal", recorded_at_ms: 1 });
  });

  it("reads per account and own address; EVM reads Ethereum and Base together", async () => {
    await recordKnownRecipients(
      {
        userId: "u1",
        entries: [
          sent,
          ownSendEntry("base", ME, BOT, "0xb")!,
          ownSendEntry("solana", SOL_ME, SOL_FRIEND, "s")!,
        ],
        nowMs: 1,
      },
      deps(),
    );
    await recordKnownRecipients(
      { userId: "u2", entries: [ownSendEntry("ethereum", ME, BAIT, "0xc")!], nowMs: 1 },
      deps(),
    );
    const read = (userId: string, own: string, kind: "evm" | "solana") =>
      readKnownRecipients({ userId, chains: chainsOfKind(kind), ownAddress: own }, deps()).then(r =>
        r.sort(),
      );
    expect(await read("u1", ME, "evm")).toEqual([FRIEND.toLowerCase(), BOT].sort());
    expect(await read("u1", SOL_ME, "solana")).toEqual([SOL_FRIEND]);
    expect(await read("u2", ME, "evm")).toEqual([BAIT]);
    expect(await read("u1", BOT, "evm")).toEqual([]);
  });

  it("a send the window lost is still compared: 300 fake transfers do not push it out", async () => {
    await recordKnownRecipients({ userId: "u1", entries: [sent], nowMs: 1 }, deps());
    const kept = await readKnownRecipients(
      { userId: "u1", chains: chainsOfKind("evm"), ownAddress: ME },
      deps(),
    );
    // The window holds only the attacker's newer rows; the real send is gone from it.
    const window: ActivityItem[] = Array.from({ length: 300 }, (_, i) => ({
      hash: `0xfake${i}`,
      timestamp: 1000 + i,
      direction: "in",
      counterparty: BAIT,
      tokenSymbol: "FAKE",
      amount: "1",
      status: "confirmed",
      explorerUrl: "",
    }));
    // MUTATION: mark from the window alone (the kept set unread) — nothing is marked.
    const marked = markLookalikes(window, "evm", kept);
    expect(marked.every(r => r.lookalikeOf === FRIEND.toLowerCase())).toBe(true);
    expect(markLookalikes(window, "evm").every(r => r.lookalikeOf === undefined)).toBe(true);
  });

  it("the store writes only into the live stack of the account that sent", async () => {
    // No live stack, or another account's: nothing is written into it.
    mockApp = { state: "live", userId: "u2", infra: { db, walletKnownRecipientRepo: repo } };
    await recordOwnSend({
      userId: "u1",
      chain: 1,
      ownAddress: ME,
      recipient: FRIEND,
      txHash: "0x1",
    });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM wallet_known_recipients`).get()).toEqual({
      n: 0,
    });
    mockApp = { state: "live", userId: "u1", infra: { db, walletKnownRecipientRepo: repo } };
    await recordOwnSend({
      userId: "u1",
      chain: 1,
      ownAddress: ME,
      recipient: FRIEND,
      txHash: "0x1",
    });
    await recordProvenSends("u1", "bitcoin", BTC_ME, [
      { ...btcOut(), signedByAccount: true, recipientUnproven: undefined },
    ]);
    expect(
      db.raw.prepare(`SELECT chain, recipient, source FROM wallet_known_recipients`).all(),
    ).toEqual([{ chain: "ethereum", recipient: FRIEND.toLowerCase(), source: "sent" }]);
  });
});

describe("what feeds the kept set", () => {
  const row = (over: Partial<ActivityItem>): ActivityItem => ({
    hash: "h",
    timestamp: 1,
    direction: "out",
    counterparty: FRIEND,
    tokenSymbol: "ANYONE",
    amount: "5",
    status: "confirmed",
    explorerUrl: "",
    signedByAccount: true,
    ...over,
  });

  it("only signed sends to a proven recipient; never an incoming row, a forged one, an unproven one", () => {
    const entries = provenSendEntries("ethereum", ME, [
      row({ hash: "a" }),
      row({ hash: "b", direction: "in", counterparty: BOT }),
      row({ hash: "c", signedByAccount: false, counterparty: BAIT }),
      row({
        hash: "d",
        signedByAccount: undefined,
        counterparty: BAIT,
        unproven: "signer-unknown",
      }),
      row({ hash: "e", recipientUnproven: true, counterparty: ROUTER }),
    ]);
    expect(entries).toEqual([
      {
        chain: "ethereum",
        ownAddress: ME,
        recipient: FRIEND.toLowerCase(),
        source: "proven",
        txHash: "a",
      },
    ]);
  });

  it("Bitcoin's history never feeds it (its counterparty may be the change address)", () => {
    // MUTATION: feed Bitcoin rows like the others.
    expect(provenSendEntries("bitcoin", BTC_ME, [row({ counterparty: BTC_FRIEND })])).toEqual([]);
  });

  it("this device's own send is recorded canonical; a non-address is not", () => {
    expect(ownSendEntry("base", ME.toUpperCase().replace("0X", "0x"), FRIEND, "0x1")).toEqual({
      chain: "base",
      ownAddress: ME,
      recipient: FRIEND.toLowerCase(),
      source: "sent",
      txHash: "0x1",
    });
    expect(ownSendEntry("bitcoin", BTC_ME, BTC_FRIEND, "t")?.recipient).toBe(BTC_FRIEND);
    expect(ownSendEntry("solana", SOL_ME, "not an address", "s")).toBeNull();
    expect(knownRecipientChain(8453)).toBe("base");
    expect(knownRecipientChain("ethereum")).toBe("ethereum");
    expect(knownRecipientChain(137)).toBeNull();
  });
});

const SOL_ME = "GraUjrFEA5J4n25cX3pxZ2QNdZGjKkB2wyCWpVCGLdXP";
const SOL_FRIEND = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOL_BAIT = "9xQe" + "Z".repeat(36) + "VFin";
const SOL_DELEGATE = "Hx6LbkMHe69DYawhPyVNs8Apa6tyfogfzQV6a7XkwBUU";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("G1 on Solana: the fee payer is a signer", () => {
  const tx = (feePayer: string, to: string) =>
    ({
      signature: "s-" + to.slice(0, 4) + feePayer.slice(0, 4),
      timestamp: 1_760_000_000,
      fee: 5000,
      feePayer,
      type: "TRANSFER",
      tokenTransfers: [{ fromUserAccount: SOL_ME, toUserAccount: to, tokenAmount: 5, mint: MINT }],
      nativeTransfers: [],
    }) as never;

  it("this account's own send is signed; a permanent delegate's move out of it is not", () => {
    const own = parseHeliusTx(tx(SOL_ME, SOL_FRIEND), SOL_ME)!;
    const forged = parseHeliusTx(tx(SOL_DELEGATE, SOL_BAIT), SOL_ME)!;
    expect(own).toMatchObject({ direction: "out", signedByAccount: true });
    // MUTATION: `signedByAccount` true for every out row.
    expect(forged).toMatchObject({ direction: "out", signedByAccount: false });
    expect([...knownRecipients([own, forged])]).toEqual([SOL_FRIEND]);
    expect(markLookalikes([own, forged], "solana")[1].lookalikeOf).toBe(SOL_FRIEND);
  });
});

const BTC_ME = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const BTC_FRIEND = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
function btcOut(): ActivityItem {
  // The SDK's ledger-wide row: the change is the account's own, so `to` is the
  // recipient and `value` what reached it.
  return btcRowOfHistory({
    hash: "t1",
    type: "send",
    status: "confirmed",
    from: BTC_ME,
    to: BTC_FRIEND,
    value: "40000",
    fee: "200",
    timestamp: 1_760_000_000,
  })!;
}

describe("Bitcoin", () => {
  it("a spend of the address is signed by it; its recipient is not proven", () => {
    const out = btcOut();
    expect(out).toMatchObject({ direction: "out", signedByAccount: true, recipientUnproven: true });
    // The ledger knows its change: the counterparty is the recipient.
    expect(out.counterparty).toBe(BTC_FRIEND);
    // MUTATION: drop `recipientUnproven` — the change address becomes "known".
    expect(knownRecipients([out]).size).toBe(0);
  });

  it("a lookalike of an address this device sent to is marked", () => {
    const bait = "bc1qxy2k" + "q".repeat(30) + "0wlh";
    const marked = markLookalikes(
      [btcOut(), { ...btcOut(), hash: "t2", direction: "in", counterparty: bait }],
      "bitcoin",
      [BTC_FRIEND],
    );
    expect(marked[1].lookalikeOf).toBe(BTC_FRIEND);
  });
});

describe("an outgoing row says what it proves about its sender", () => {
  const out = (signedByAccount: boolean | undefined) => ({
    direction: "out" as const,
    signedByAccount,
  });

  it("a forged send is said as not sent by you, with nothing to copy", () => {
    // MUTATION: draw every out row as "Sent to <address>".
    expect(activityVerb(out(false))).toBe("Not sent by you");
    expect(counterpartyView(out(false), "0x6a35…fb23")).toEqual({
      text: "Suspicious: a transfer event this wallet did not sign",
      suspicious: true,
    });
  });

  it("a signed send and a receive read as before; an unchecked one says so", () => {
    expect(activityVerb(out(true))).toBe("Sent");
    expect(activityVerb({ direction: "in", signedByAccount: undefined })).toBe("Received");
    expect(counterpartyView(out(true), "@maria")).toEqual({ text: "@maria", suspicious: false });
    expect(counterpartyView(out(undefined), "@maria")).toEqual({
      text: "@maria (sender not checked yet)",
      suspicious: false,
    });
  });
});

describe("this device's own sends are signed sends", () => {
  it("a tracked send is drawn with signedByAccount", async () => {
    await pendingTxStore.setAccount("root-1");
    trackTransaction({
      rootId: "root-1",
      hash: "0xmine",
      chain: 1,
      kind: "send",
      amount: "5",
      tokenSymbol: "ANYONE",
      recipientAddress: FRIEND,
    });
    let rows: ActivityItem[] = [];
    const Probe = () => {
      rows = usePendingTxsForChain(1);
      return null;
    };
    renderToString(React.createElement(Probe));
    // MUTATION: drop `signedByAccount: true` from the pending mapping.
    expect(rows).toEqual([
      expect.objectContaining({ counterparty: FRIEND, signedByAccount: true }),
    ]);
    expect([...knownRecipients(rows)]).toEqual([FRIEND]);
    await pendingTxStore.setAccount(null);
  });
});

describe("the confirm step's verdict on the recipient", () => {
  const read = (addresses: string[]): ComparedAddresses["known"] => ({ state: "read", addresses });
  const compared = (over: Partial<ComparedAddresses> = {}): ComparedAddresses => ({
    known: read([FRIEND]),
    friends: [],
    own: [ME],
    ...over,
  });
  const nameOf = (address: string) => (address === FRIEND ? "@maria" : null);

  it("a pasted lookalike of an address sent to is named, with the address it imitates", () => {
    const verdict = sendRecipientVerdict("evm", BAIT, compared(), nameOf);
    expect(verdict).toEqual({
      state: "lookalike",
      imitated: FRIEND,
      whose: { kind: "sent", name: "@maria" },
    });
    expect(recipientVerdictText(verdict)).toContain("@maria's address 0x6a35…Fb23");
    expect(recipientVerdictText(verdict)).toContain("different address");
  });

  it("the very address sent to is clean, in any case", () => {
    expect(sendRecipientVerdict("evm", FRIEND, compared(), nameOf)).toEqual({ state: "clean" });
    expect(sendRecipientVerdict("evm", FRIEND.toLowerCase(), compared(), nameOf)).toEqual({
      state: "clean",
    });
    expect(recipientVerdictText({ state: "clean" })).toBeNull();
  });

  it("an unread or unreadable set is 'could not check', never clean", () => {
    // MUTATION: return clean (or null) while the set is unread.
    const reading = sendRecipientVerdict(
      "evm",
      BOT,
      compared({ known: { state: "reading" } }),
      nameOf,
    );
    expect(reading).toEqual({ state: "unchecked", reason: "reading" });
    const failed = sendRecipientVerdict(
      "evm",
      BOT,
      compared({ known: { state: "read-failed" } }),
      nameOf,
    );
    expect(failed).toEqual({ state: "unchecked", reason: "read-failed" });
    expect(recipientVerdictText(failed)).toContain("could not be compared");
    expect(sendRecipientVerdict(null, BOT, compared(), nameOf)).toEqual({
      state: "unchecked",
      reason: "no-rule",
    });
  });

  it("a lookalike of a friend's address or of the own address is named, even unread", () => {
    const friend = sendRecipientVerdict(
      "evm",
      BAIT,
      compared({ known: { state: "reading" }, friends: [{ address: FRIEND, name: "@maria" }] }),
      nameOf,
    );
    expect(friend).toMatchObject({ state: "lookalike", whose: { kind: "friend", name: "@maria" } });
    const ownBait = ME.slice(0, 6) + "9".repeat(32) + ME.slice(-4);
    const own = sendRecipientVerdict("evm", ownBait, compared({ known: read([]) }), nameOf);
    expect(own).toMatchObject({ state: "lookalike", imitated: ME, whose: { kind: "own" } });
    expect(recipientVerdictText(own)).toContain("your own address");
  });

  it("on Solana and Bitcoin too", () => {
    expect(
      sendRecipientVerdict(
        "solana",
        SOL_BAIT,
        compared({ known: read([SOL_FRIEND]), own: [] }),
        () => null,
      ),
    ).toMatchObject({ state: "lookalike", imitated: SOL_FRIEND });
    const btcBait = "bc1qxy2k" + "q".repeat(30) + "0wlh";
    expect(
      sendRecipientVerdict(
        "bitcoin",
        btcBait,
        compared({ known: read([BTC_FRIEND]), own: [] }),
        () => null,
      ),
    ).toMatchObject({ state: "lookalike", imitated: BTC_FRIEND });
  });

  it("an empty kept set is 'could not check' by its own name, never clean", () => {
    // MUTATION: answer clean for a set read with no rows — nothing backfills it
    // (a restore, a first send from this phone), so empty is not "no lookalike".
    const empty = sendRecipientVerdict("evm", BOT, compared({ known: read([]) }), nameOf);
    expect(empty).toEqual({ state: "unchecked", reason: "none-kept" });
    expect(recipientVerdictText(empty)).toContain("could not be compared");
    expect(recipientVerdictText(empty)).toContain("Check every character");
    // A lookalike of a friend is still named over an empty set.
    expect(
      sendRecipientVerdict(
        "evm",
        BAIT,
        compared({ known: read([]), friends: [{ address: FRIEND, name: "@maria" }] }),
        nameOf,
      ),
    ).toMatchObject({ state: "lookalike", whose: { kind: "friend" } });
  });

  it("one hold rule for both sheets: a lookalike until checked, a set being read", () => {
    const lookalike = sendRecipientVerdict("evm", BAIT, compared(), nameOf);
    // MUTATION: a lookalike sent with one tap.
    expect(recipientSendHeld(lookalike, false)).toBe(true);
    expect(recipientSendHeld(lookalike, true)).toBe(false);
    expect(recipientSendHeld({ state: "unchecked", reason: "reading" }, true)).toBe(true);
    expect(recipientSendHeld({ state: "unchecked", reason: "none-kept" }, false)).toBe(false);
    expect(recipientSendHeld({ state: "clean" }, false)).toBe(false);
    expect(recipientSendHeld(null, false)).toBe(false);
  });

  it("the account's own address is refused by name, with no override", () => {
    // MUTATION: the `own` exact-match line removed in sendRecipientVerdict — sending to yourself reads as clean.
    const own = sendRecipientVerdict("evm", ME, compared(), nameOf);
    expect(own).toEqual({ state: "own" });
    // The same address in another case is still the own one (canonical compare).
    expect(
      sendRecipientVerdict("evm", ME.toUpperCase().replace("0X", "0x"), compared(), nameOf),
    ).toEqual({ state: "own" });
    expect(
      sendRecipientVerdict("solana", SOL_ME, compared({ own: [SOL_ME], known: read([]) }), nameOf),
    ).toEqual({ state: "own" });
    expect(recipientVerdictText(own)).toBe("This is your own address.");
    // MUTATION: `return !checked` for own in recipientSendHeld — "I checked" releases the send.
    expect(recipientSendHeld(own, false)).toBe(true);
    expect(recipientSendHeld(own, true)).toBe(true);
    // A lookalike of the own address stays a lookalike, not "own".
    const ownBait = ME.slice(0, 6) + "9".repeat(32) + ME.slice(-4);
    expect(sendRecipientVerdict("evm", ownBait, compared(), nameOf)).toMatchObject({
      state: "lookalike",
      whose: { kind: "own" },
    });
  });

  it("a lookalike and the own address are drawn in the theme's error red, the notes stay muted", () => {
    const notice = readFileSync(
      join(__dirname, "../../src/features/wallet/components/RecipientVerdictNotice.tsx"),
      "utf8",
    );
    // MUTATION: DANGER back to "#f59e0b" — the lookalike reads as a mild note.
    expect(notice).toContain("const DANGER = darkTheme.colors.error;");
    expect(notice).not.toContain("#f59e0b");
    expect(notice).toContain('const danger = lookalike || verdict?.state === "own";');
    expect(notice).toContain("danger ? local.warned : local.said");
    expect(notice).toContain("checkText: { color: DANGER");
    // The "I checked" box is a lookalike's only: the own address has none.
    expect(notice).toContain("{lookalike && (");
  });

  it("an NFT's chain is judged under its address rule, every numeric chain an EVM one", () => {
    expect(addressKindOfSendChain("solana")).toBe("solana");
    expect(addressKindOfSendChain("bitcoin")).toBe("bitcoin");
    expect(addressKindOfSendChain("base")).toBe("evm");
    expect(addressKindOfSendChain(1)).toBe("evm");
    expect(addressKindOfSendChain(137)).toBe("evm");
    expect(addressKindOfSendChain("nowhere")).toBeNull();
    expect(addressKindOfSendChain(null)).toBeNull();
  });

  it("both send sheets judge the recipient through one gate, hold the send, and record their own send", () => {
    const src = (f: string) =>
      readFileSync(join(__dirname, "../../src/features/wallet/components", f), "utf8");
    const sheet = src("SendSheet.tsx");
    const nftSheet = src("SendNFTSheet.tsx");
    const gate = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useRecipientVerdict.ts"),
      "utf8",
    );
    expect(gate).toContain("useKnownRecipients(kind, ownAddress, active)");
    expect(gate).toContain("sendRecipientVerdict(");
    expect(gate).toContain("held: recipientSendHeld(verdict, checked)");
    // MUTATION: the NFT sheet without the gate — a pasted
    // lookalike is sent with no word on it.
    for (const s of [sheet, nftSheet]) {
      expect(s).toContain("useRecipientVerdict({");
      expect(s).toContain("<RecipientVerdictNotice");
      expect(s).toMatch(/registerPending = \(hash: string\) => \{[\s\S]*?recordOwnSend\(\{/);
    }
    // The send is held by the gate and by the cost not yet quoted.
    expect(sheet).toContain(
      'const sendBlocked = sending || sendHeld || quoteState.status !== "ready";',
    );
    expect(sheet).toContain("disabled={sendBlocked}");
    expect(nftSheet).toContain("disabled={sending || recipientGate.held}");
    expect(nftSheet).toContain("if (!nft || !targetAddress || recipientGate.held) return;");
    const notice = src("RecipientVerdictNotice.tsx");
    expect(notice).toContain("I checked every character of this address");
  });
});
