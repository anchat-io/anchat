/**
 * In-chat search scans the conversation's whole local history.
 *
 * It filtered the 50 messages the chat had loaded, so anything older was never
 * found. Real local SQLite (migrations and all), the real `MessageRepository`
 * page read, rows sealed as this device seals its own copies and opened through
 * the chat's own decrypt (`EncryptionService` over the real
 * `DirectMessageCryptoAdapter`). Order, streaming, cancellation, the
 * one-scan-per-conversation lane, rows that do not open counted, and the four
 * facts the screen keeps apart.
 */
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { sealMessageContent } from "@/data/crypto/v2/secretStore";
import { encodeMessageBody } from "@/data/crypto/v2/messageBody";
import { isGroupV2Payload } from "@/data/crypto/v2/groupEnvelope";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { EncryptionService } from "@/infrastructure/crypto/EncryptionService";
import {
  scanConversation,
  startConversationSearch,
  type SearchDeps,
  type SearchProgress,
} from "@/features/chats/search/conversationSearch";
import { olderHistoryOnDevice } from "@/features/chats/search/olderHistory";
import { searchStatusLines } from "@/features/chats/search/searchStatusText";
import { foldQuery } from "@/shared/searchFold";
import { openHistoryVault } from "../helpers/historyVault";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const CONV = "conv-1";
const OTHER = "conv-2";
const WRAP_KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(8);
/**
 * A stored group row whose sender key has not arrived is the payload as it came
 * (`isGroupV2Payload` reads `type` and `v`); `groupEnvelope` keeps its version
 * private, and the assertion below fails if it moves.
 */
const GROUP_PAYLOAD_V = 6;

let f: LocalDbFixture;
let repo: MessageRepository;
let encryption: EncryptionService;

beforeAll(() => runRngHealthCheck());

beforeEach(async () => {
  f = await makeLocalDb();
  repo = new MessageRepository(f.db as never);
  encryption = new EncryptionService(
    new DirectMessageCryptoAdapter(
      async () => ({ wrapKey: WRAP_KEY, history: await openHistoryVault(WRAP_KEY) }) as never,
    ),
  );
});

afterEach(async () => {
  await f.close();
});

const own = (text: string, key = WRAP_KEY) => sealMessageContent(encodeMessageBody({ text }), key);

/** `sent_at` for the n-th message: later n, newer message. */
const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();

interface Seed {
  id: string;
  content: string;
  n: number;
  conversation?: string;
  deleted?: boolean;
  type?: string;
  /** This device's own message the server has not placed: no position. */
  unplaced?: boolean;
  /** The position, when it is not the message's order (n + 1). */
  seq?: number;
}

function insert(rows: Seed[]): void {
  const stmt = f.raw.prepare(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
       content_type, sent_at, deleted_at, version_id, created_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  f.raw.exec("BEGIN");
  for (const r of rows) {
    stmt.run(
      r.id,
      r.conversation ?? CONV,
      r.n % 2 === 0 ? "alice" : "bob",
      r.content,
      r.type ?? "TEXT",
      at(r.n),
      r.deleted ? at(r.n + 1) : null,
      `v-${r.id}`,
      r.unplaced ? null : (r.seq ?? r.n + 1),
    );
  }
  f.raw.exec("COMMIT");
}

function deps(over: Partial<SearchDeps> = {}): SearchDeps {
  return {
    listPage: (c, before, limit) => repo.listSearchPage(c, before, limit),
    cached: () => undefined,
    open: row =>
      encryption.decryptMessage(row.encrypted_content, {
        conversationId: CONV,
        conversationType: "DIRECT",
        senderUserId: row.sender_id,
        viewerUserId: "alice",
      }),
    ...over,
  };
}

async function scan(query: string, d: SearchDeps = deps(), pageSize = 3) {
  const pages: SearchProgress[] = [];
  const outcome = await scanConversation({
    conversationId: CONV,
    foldedQuery: foldQuery(query)!,
    deps: d,
    isCancelled: () => false,
    onProgress: p => pages.push(p),
    pageSize,
  });
  return { pages, outcome, ids: pages.flatMap(p => p.hits.map(h => h.messageId)) };
}

describe("the scan reads the whole local history", () => {
  it("finds every match, newest first, across pages and far past a 50-message window", async () => {
    const rows: Seed[] = [];
    for (let n = 0; n < 120; n++) {
      rows.push({ id: `m${n}`, n, content: own(n % 40 === 0 ? `Ο ΓΙΑΝΝΗΣ #${n}` : `filler ${n}`) });
    }
    insert(rows);
    const { pages, outcome, ids } = await scan("γιάννης", deps(), 25);
    expect(ids).toEqual(["m80", "m40", "m0"]);
    expect(outcome).toMatchObject({ kind: "complete", scanned: 120, hitCount: 3, unsearchable: 0 });
    expect(pages).toHaveLength(5);
    expect(pages.map(p => p.scanned)).toEqual([25, 50, 75, 100, 120]);
    const hit = pages.flatMap(p => p.hits).find(h => h.messageId === "m0")!;
    expect(hit.snippet).toEqual({ before: "Ο ", match: "ΓΙΑΝΝΗΣ", after: " #0" });
    expect(hit).toMatchObject({ senderId: "alice", sentAt: at(0) });
  });

  it("orders by position, as the chat draws them, not by the sender's clock", async () => {
    // Written offline yesterday, placed today: the newest position, an old time.
    insert([
      { id: "a", n: 5, content: own("x hello") },
      { id: "b", n: 6, content: own("y hello") },
      { id: "late", n: 1, seq: 50, content: own("z hello") },
      // Placed early, with a clock ahead of everyone's.
      { id: "early", n: 9, seq: 3, content: own("w hello") },
    ]);
    // A page of one: every page after the first reads the placed rows alone.
    const { ids } = await scan("hello", deps(), 1);
    // MUTATION: the old (sent_at, message_id) order — "late" last; or the
    // placed pages by time — "early" second.
    expect(ids).toEqual(["late", "b", "a", "early"]);
  });

  it("puts this device's unsent messages first, then the placed ones, across page boundaries", async () => {
    insert([
      { id: "p1", n: 1, content: own("hello 1") },
      { id: "p2", n: 2, content: own("hello 2") },
      { id: "p3", n: 3, content: own("hello 3") },
      { id: "u1", n: 10, unplaced: true, content: own("hello u1") },
      { id: "u2", n: 11, unplaced: true, content: own("hello u2") },
      { id: "u3", n: 12, unplaced: true, content: own("hello u3") },
    ]);
    // Pages of 2: [u3 u2] [u1 p3] [p2 p1] — the second spans the boundary.
    const { ids, outcome } = await scan("hello", deps(), 2);
    // MUTATION: the unplaced rows left out of a page that starts among them, or
    // placed by time — at the bottom of the list, where the chat never draws them.
    expect(ids).toEqual(["u3", "u2", "u1", "p3", "p2", "p1"]);
    expect(outcome).toMatchObject({ kind: "complete", scanned: 6 });
  });

  it("reads a message placed while the scan runs once", async () => {
    insert([
      { id: "u1", n: 10, unplaced: true, content: own("hello u1") },
      { id: "p1", n: 1, content: own("hello 1") },
      { id: "p2", n: 2, content: own("hello 2") },
    ]);
    const d = deps();
    const list = d.listPage;
    let pagesRead = 0;
    d.listPage = async (...a) => {
      const page = await list(...a);
      // After the first page, the server places u1 — at the newest position.
      if (pagesRead++ === 0)
        f.raw.exec(`UPDATE messages SET created_seq = 99 WHERE message_id = 'u1'`);
      return page;
    };
    const { ids, outcome } = await scan("hello", d, 1);
    // MUTATION: no de-duplication — u1 found twice.
    expect(ids).toEqual(["u1", "p2", "p1"]);
    expect(outcome).toMatchObject({ kind: "complete", scanned: 3 });
  });

  it("seeks on the indexes, never a walk of the conversation", async () => {
    // The statements the repository actually issues, for each kind of page.
    const issued: Array<[string, unknown[]]> = [];
    const capture = new MessageRepository({
      getAll: async (sql: string, args: unknown[]) => {
        issued.push([sql, args]);
        return [];
      },
    } as never);
    await capture.listSearchPage(CONV, null, 10);
    await capture.listSearchPage(CONV, { placed: false, sentAt: at(3), messageId: "m3" }, 10);
    await capture.listSearchPage(CONV, { placed: true, createdSeq: 40 }, 10);
    const plans = issued.map(([sql, args]) =>
      f.raw
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(args as never[]))
        .map(r => (r as { detail: string }).detail),
    );
    expect(plans).toHaveLength(3);
    for (const plan of plans) {
      // MUTATION: the partial index dropped from 0176 — the unplaced head found
      // by walking every row of the conversation.
      expect(plan.filter(line => /^SCAN messages\b/.test(line) && !/USING/.test(line))).toEqual([]);
      expect(plan.join(" | ")).toMatch(/idx_messages_conversation_created_seq/);
    }
    expect(plans[0].join(" | ")).toMatch(/idx_messages_conv_unplaced_sent/);
    expect(plans[1].join(" | ")).toMatch(/idx_messages_conv_unplaced_sent/);
  });

  it("refuses a page that does not move older instead of reading it for ever", async () => {
    insert(Array.from({ length: 3 }, (_, n) => ({ id: `m${n}`, n, content: own(`hello ${n}`) })));
    const d = deps();
    const list = d.listPage;
    let reads = 0;
    d.listPage = (c, _before, limit) => {
      // A scan that accepts the same page again would never end: say so.
      if (++reads > 10) throw new Error("the scan spun on one page");
      return list(c, null, limit);
    };
    await expect(scan("hello", d, 2)).rejects.toThrow(/did not move older/);
  });

  it("leaves out deleted messages, SYSTEM notices and other conversations", async () => {
    insert([
      { id: "kept", n: 1, content: own("hello there") },
      { id: "gone", n: 2, content: own("hello deleted"), deleted: true },
      { id: "notice", n: 3, content: "", type: "SYSTEM" },
      { id: "elsewhere", n: 4, content: own("hello elsewhere"), conversation: OTHER },
    ]);
    const { ids, outcome } = await scan("hello");
    expect(ids).toEqual(["kept"]);
    expect(outcome).toMatchObject({ kind: "complete", scanned: 1 });
  });

  it("reads the chat's decrypt cache first and opens only what it does not hold", async () => {
    insert([
      { id: "warm", n: 2, content: "not a sealed row" },
      { id: "cold", n: 1, content: own("hello cold") },
    ]);
    const opened: string[] = [];
    const d = deps({
      cached: (id, version) => (id === "warm" && version === "v-warm" ? "hello warm" : undefined),
    });
    const open = d.open;
    d.open = row => {
      opened.push(row.message_id);
      return open(row);
    };
    const { ids, outcome } = await scan("hello", d);
    expect(ids).toEqual(["warm", "cold"]);
    expect(opened).toEqual(["cold"]);
    expect(outcome).toMatchObject({ unsearchable: 0 });
  });
});

describe("a row that does not open is counted, never read as no match", () => {
  it("counts a group row waiting for its sender key, a v1 row and a copy sealed under another key", async () => {
    insert([
      { id: "ok", n: 5, content: own("hello") },
      { id: "v1", n: 4, content: "eyJ2MSI6dHJ1ZX0=" },
      { id: "foreign", n: 3, content: own("hello", OTHER_KEY) },
      { id: "waiting", n: 2, content: JSON.stringify({ type: "group", v: GROUP_PAYLOAD_V }) },
      { id: "ok2", n: 1, content: own("hello again") },
    ]);
    const { ids, pages, outcome } = await scan("hello", deps(), 2);
    expect(ids).toEqual(["ok", "ok2"]);
    expect(pages.map(p => p.unsearchable)).toEqual([1, 3, 3]);
    expect(outcome).toMatchObject({ kind: "complete", scanned: 5, unsearchable: 3, hitCount: 2 });
    if (outcome.kind !== "complete") throw new Error("unreachable");
    expect(outcome.firstUnopenedReason).toMatch(/v1 stack/);
    expect(isGroupV2Payload(JSON.stringify({ type: "group", v: GROUP_PAYLOAD_V }))).toBe(true);
  });
});

describe("streaming and cancellation", () => {
  it("hands each page's hits over before the next page is read", async () => {
    insert(Array.from({ length: 7 }, (_, n) => ({ id: `m${n}`, n, content: own(`hello ${n}`) })));
    const events: string[] = [];
    const d = deps();
    const list = d.listPage;
    d.listPage = async (...a) => {
      events.push("read");
      return list(...a);
    };
    await scanConversation({
      conversationId: CONV,
      foldedQuery: "hello",
      deps: d,
      isCancelled: () => false,
      onProgress: p => events.push(`hits:${p.hits.map(h => h.messageId).join(",")}`),
      pageSize: 3,
    });
    expect(events).toEqual(["read", "hits:m6,m5,m4", "read", "hits:m3,m2,m1", "read", "hits:m0"]);
  });

  it("stops between pages once cancelled and reports nothing more", async () => {
    insert(Array.from({ length: 9 }, (_, n) => ({ id: `m${n}`, n, content: own(`hello ${n}`) })));
    let reads = 0;
    let cancelled = false;
    const pages: SearchProgress[] = [];
    const d = deps();
    const list = d.listPage;
    d.listPage = async (...a) => {
      reads++;
      return list(...a);
    };
    const outcome = await scanConversation({
      conversationId: CONV,
      foldedQuery: "hello",
      deps: d,
      isCancelled: () => cancelled,
      onProgress: p => {
        pages.push(p);
        cancelled = true;
      },
      pageSize: 3,
    });
    expect(outcome).toEqual({ kind: "cancelled" });
    expect(reads).toBe(1);
    expect(pages).toHaveLength(1);
  });

  it("a cancel that lands while a page is being opened hands that page over to no one", async () => {
    insert(Array.from({ length: 6 }, (_, n) => ({ id: `m${n}`, n, content: own(`hello ${n}`) })));
    let cancelled = false;
    const pages: SearchProgress[] = [];
    const d = deps();
    const open = d.open;
    d.open = async row => {
      cancelled = true;
      return open(row);
    };
    const outcome = await scanConversation({
      conversationId: CONV,
      foldedQuery: "hello",
      deps: d,
      isCancelled: () => cancelled,
      onProgress: p => pages.push(p),
      pageSize: 3,
    });
    expect(outcome).toEqual({ kind: "cancelled" });
    expect(pages).toHaveLength(0);
  });

  it("never runs two scans of one conversation at once: a new one cancels the old and waits for it", async () => {
    insert(Array.from({ length: 6 }, (_, n) => ({ id: `m${n}`, n, content: own(`hello ${n}`) })));
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(r => (releaseFirst = r));
    const first = deps();
    const firstList = first.listPage;
    first.listPage = async (...a) => {
      events.push("first:read");
      await gate;
      return firstList(...a);
    };
    const second = deps();
    const secondList = second.listPage;
    second.listPage = async (...a) => {
      events.push("second:read");
      return secondList(...a);
    };
    const firstPages: SearchProgress[] = [];
    const a = startConversationSearch({
      conversationId: CONV,
      foldedQuery: "hello",
      deps: first,
      onProgress: p => firstPages.push(p),
      pageSize: 3,
    });
    void a.done.then(() => events.push("first:end"));
    await new Promise(r => setImmediate(r));
    const b = startConversationSearch({
      conversationId: CONV,
      foldedQuery: "hello 2",
      deps: second,
      onProgress: () => events.push("second:hits"),
      pageSize: 3,
    });
    await new Promise(r => setImmediate(r));
    expect(events).toEqual(["first:read"]);
    releaseFirst();
    expect(await a.done).toEqual({ kind: "cancelled" });
    expect(await b.done).toMatchObject({ kind: "complete", hitCount: 1 });
    expect(firstPages).toHaveLength(0);
    expect(events.indexOf("second:read")).toBeGreaterThan(events.indexOf("first:end"));
  });

  it("does not hold a scan of another conversation back", async () => {
    insert([
      { id: "x", n: 1, content: own("hello") },
      { id: "y", n: 1, content: own("hello"), conversation: OTHER },
    ]);
    let releaseFirst!: () => void;
    const gate = new Promise<void>(r => (releaseFirst = r));
    const first = deps();
    const firstList = first.listPage;
    first.listPage = async (...a) => {
      await gate;
      return firstList(...a);
    };
    const a = startConversationSearch({
      conversationId: CONV,
      foldedQuery: "hello",
      deps: first,
      onProgress: () => {},
    });
    const b = startConversationSearch({
      conversationId: OTHER,
      foldedQuery: "hello",
      deps: deps(),
      onProgress: () => {},
    });
    expect(await b.done).toMatchObject({ kind: "complete", hitCount: 1 });
    releaseFirst();
    expect(await a.done).toMatchObject({ kind: "complete", hitCount: 1 });
  });
});

describe("what the screen says, one line per fact", () => {
  const found = { hits: [], scanned: 120, unsearchable: 0, senders: {} };

  it("names older history it does not hold apart from a search of everything held", () => {
    // From the ranges this device holds. MUTATION: `not-known` kept
    // for a range that does not reach the start — older history the device
    // knows it lacks, said as "may exist".
    expect(olderHistoryOnDevice([{ from: 0, to: 90 }])).toBe("all-held");
    expect(olderHistoryOnDevice([{ from: 31, to: 90 }])).toBe("older-not-held");
    // A gap between ranges is older history off the device too, even when the
    // oldest range reaches the start. MUTATION: judging the oldest range only.
    expect(
      olderHistoryOnDevice([
        { from: 0, to: 20 },
        { from: 40, to: 90 },
      ]),
    ).toBe("older-not-held");
    // Only "no range at all yet" is not known.
    expect(olderHistoryOnDevice([])).toBe("not-known");
    expect(olderHistoryOnDevice(null)).toBe("not-known");
    const all = searchStatusLines({ phase: "complete", olderHistory: "all-held", ...found });
    const notKnown = searchStatusLines({ phase: "complete", olderHistory: "not-known", ...found });
    const notHeld = searchStatusLines({
      phase: "complete",
      olderHistory: "older-not-held",
      ...found,
    });
    expect(all[0]).toBe("Searched all 120 messages on this device: 0 results");
    expect(notKnown[0]).toBe(all[0]);
    expect(notHeld[0]).toBe(all[0]);
    expect(new Set([all[1], notKnown[1], notHeld[1]]).size).toBe(3);
    expect(all[1]).toMatch(/whole conversation/);
    expect(notHeld[1]).toMatch(/not on this device/);
    expect(notKnown[1]).toMatch(/may exist/);
  });

  it("says a scan in flight is still searching, and never that it searched everything", () => {
    const lines = searchStatusLines({ phase: "searching", ...found });
    expect(lines).toEqual(["Searching… 120 messages so far, 0 results"]);
  });

  it("says how many messages could not be searched, in both phases, only when there are some", () => {
    const k = { ...found, unsearchable: 3 };
    expect(searchStatusLines({ phase: "searching", ...k })).toContain(
      "3 messages could not be searched: not opened on this device.",
    );
    expect(searchStatusLines({ phase: "complete", olderHistory: "all-held", ...k })).toContain(
      "3 messages could not be searched: not opened on this device.",
    );
    expect(
      searchStatusLines({ phase: "complete", olderHistory: "all-held", ...found }).join(" "),
    ).not.toMatch(/could not be searched/);
  });
});

describe("cost over sealed own copies (cold: nothing in the decrypt cache)", () => {
  async function measure(count: number): Promise<number> {
    const rows: Seed[] = [];
    for (let n = 0; n < count; n++) {
      const text =
        n % 100 === 0
          ? `Ο Γιάννης είπε ότι θα έρθει αύριο στο καφέ, κράτα μου μια θέση ${n}`
          : `Message number ${n}: let's meet near the station after work, bring the documents`;
      rows.push({ id: `m${String(n).padStart(6, "0")}`, n, content: own(text) });
    }
    insert(rows);
    const t0 = performance.now();
    const { outcome } = await scan("ΓΙΑΝΝΗΣ", deps(), 250);
    const ms = performance.now() - t0;
    expect(outcome).toMatchObject({ kind: "complete", scanned: count, hitCount: count / 100 });
    // The figure the report quotes. Node's V8; Hermes on a phone is slower.
    console.log(`[chat search] search over ${count} sealed rows: ${ms.toFixed(0)} ms`);
    return ms;
  }

  it("scans 1 000 rows", async () => {
    await measure(1_000);
  });

  it("scans 10 000 rows", async () => {
    await measure(10_000);
  }, 60_000);
});
