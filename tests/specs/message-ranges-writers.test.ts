/**
 * Every writer of message rows keeps the held ranges true.
 *
 * "A rule that lives in one writer is a rule the next writer
 * will break". The ranges say which positions this device holds contiguously,
 * and the chat renders one range at a time: a row written without its position
 * is in no range and no window shows it; a row deleted without its position
 * released leaves a range claiming a message that is gone; a page written
 * without its interval leaves its rows as islands under a boundary.
 *
 * A static scan of `src/`, comments stripped, so a new writer that forgets is a
 * failing test rather than a device test.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// A mutation check points the scan at a mutated copy of the tree.
const SRC = process.env.RANGES_WRITERS_SRC ?? resolve(__dirname, "../../src");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

/** The source without its comments: a writer is what the code does, not what it says. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

const sources = files(SRC).map(p => ({ path: relative(SRC, p), text: code(p) }));
const writing = (re: RegExp) =>
  sources
    .filter(s => re.test(s.text))
    .map(s => s.path)
    .sort();

/** The body of a method or function, from its declaration to the next one at its indent. */
function body(text: string, declaration: RegExp): string {
  const m = declaration.exec(text);
  if (!m) throw new Error(`no ${declaration}`);
  const rest = text.slice(m.index);
  const next = rest
    .slice(1)
    .search(/\n {2}(async |private |public |static )?[a-zA-Z]+\(|\nexport |\nasync function /);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const INSERT = /INSERT(\s+OR\s+\w+)?\s+INTO\s+messages\s*\(/;
const DELETE = /DELETE\s+FROM\s+messages\b(?!_)/;
const PLACES = /UPDATE\s+messages\s+SET[\s\S]{0,400}?created_seq\s*=/;
const RANGE_CALL = /releaseMessageSeqs|dropMessageRanges|DROP_MESSAGE_RANGES_SQL/;

describe("every writer of message rows updates the ranges", () => {
  it("rows are inserted in one repository, and the synced insert claims its position", () => {
    // MUTATION: a second file inserting message rows — a writer the ranges never hear of.
    expect(writing(INSERT)).toEqual(["data/repositories/MessageRepository.ts"]);
    const repo = sources.find(s => s.path === "data/repositories/MessageRepository.ts")!.text;
    expect(body(repo, /\n {2}async upsertFromSync\(/)).toMatch(/claimHeldPosition\(/);
    // The local insert writes an unsent message: no position, so nothing to claim.
    expect(body(repo, /\n {2}async insertLocal\(/)).not.toMatch(/created_seq/);
  });

  it("every statement that places a row claims the position in the same method", () => {
    const repo = sources.find(s => s.path === "data/repositories/MessageRepository.ts")!.text;
    expect(writing(PLACES)).toEqual(["data/repositories/MessageRepository.ts"]);
    for (const method of [/\n {2}async upsertFromSync\(/, /\n {2}async markSent\(/]) {
      const b = body(repo, method);
      expect(b).toMatch(PLACES);
      // MUTATION: the claim dropped from markSent — an acked send leaves the list.
      expect(b).toMatch(/claimHeldPosition\(/);
    }
  });

  it("a DM row placed on its author's clock is held from 0 to its position", () => {
    const repo = sources.find(s => s.path === "data/repositories/MessageRepository.ts")!.text;
    const place = body(repo, /\n {2}async placeAuthorPosition\(/);
    expect(place).toMatch(PLACES);
    // MUTATION: the plan places an own DM without its claim — the sent message leaves the list.
    expect(place).toMatch(/claimHeldPosition\(/);
    expect(place).toMatch(/claimMessageRange\(tx, row\.conversation_id, 0, row\.created_seq\)/);
    // The mailbox writer: a DM row from a deposit, in the deposit's transaction.
    const backfill = sources.find(s => s.path === "infrastructure/sync/backfillSnapshot.ts")!.text;
    const mailbox = body(backfill, /\nasync function writeAuthorMessage\(/);
    expect(mailbox).toMatch(/upsertFromSync\(/);
    // MUTATION: the mailbox writer without [0, p] — a DM shows a gap nothing can fill.
    expect(mailbox).toMatch(
      /claimMessageRange\(tx, row\.conversation_id, 0, row\.position(, standing)?\)/,
    );
    // The one road a DM row comes in by from a deposit.
    // A private group's row comes in by the same writer, from its own applier
    // (the group writer): `[0, p]` is claimed in `writeAuthorMessage`
    // for both, so a group row is never in no range.
    // MUTATION: a third file writing author-order rows — a writer the ranges never hear of.
    expect(writing(/seqDomain: "author",/)).toEqual([
      "infrastructure/delivery/dmEventApplier.ts",
      "infrastructure/delivery/groupEventApplier.ts",
    ]);
    const group = sources.find(
      s => s.path === "infrastructure/delivery/groupEventApplier.ts",
    )!.text;
    expect(group).toMatch(/writeSyncedMessage\(/);
    expect(group).not.toMatch(INSERT);
  });

  it("every file that deletes message rows releases their positions or drops the ranges", () => {
    const deleters = writing(DELETE);
    expect(deleters.length).toBeGreaterThan(0);
    for (const path of deleters) {
      const text = sources.find(s => s.path === path)!.text;
      // MUTATION: a deleter without its release — a range claiming a row that is gone.
      expect({ path, releases: RANGE_CALL.test(text) }).toEqual({ path, releases: true });
    }
  });

  it("a history page and the snapshot claim the interval the server stated", () => {
    const backfill = sources.find(s => s.path === "infrastructure/sync/backfillSnapshot.ts")!.text;
    expect(body(backfill, /\nexport async function applyMessageHistoryPage\(/)).toMatch(
      /claimMessageRange\(tx, conversationId, interval\.from, interval\.to\)/,
    );
    expect(body(backfill, /\nexport async function applyBackfillPage\(/)).toMatch(
      /page\.message_ranges\?\.\[cid\][\s\S]*claimMessageRange\(tx, cid,/,
    );
  });

  it("the live sync claims what each page proves, wherever it moves a cursor", () => {
    const engine = sources.find(s => s.path === "infrastructure/sync/SyncEngine.ts")!.text;
    const syncTopic = body(engine, /\n {2}async syncTopic\(/);
    const cursorMoves = syncTopic.match(/syncState\.setLastSeq\(topic/g) ?? [];
    const claims = syncTopic.match(/this\.deps\.onPageCovered\(topic, covered, tx\)/g) ?? [];
    // MUTATION: the empty-page branch moving the cursor without its claim.
    expect(cursorMoves.length).toBeGreaterThan(0);
    expect(claims.length).toBe(cursorMoves.length);
    const root = sources.find(s => s.path === "infrastructure/CompositionRoot.ts")!.text;
    expect(root).toMatch(
      /onPageCovered: async \(topic, covered, tx\) => \{[\s\S]{0,200}claimMessageRange\(tx,/,
    );
  });

  it("the one client of messages.history writes through the page writer", () => {
    // MUTATION: a second caller of the op writing rows of its own.
    expect(writing(/"messages\.history"/)).toEqual(["infrastructure/sync/messageHistory.ts"]);
    const client = sources.find(s => s.path === "infrastructure/sync/messageHistory.ts")!.text;
    expect(client).toMatch(/applyMessageHistoryPage\(infra, conversationId, page, settle\)/);
  });

  it("a feed notice writes no row, and a public group's owed fetch goes through the page writer", () => {
    // The notice handlers record where a body is; the rows land
    // through the owed queue's writer or a history page, never here.
    const notices = sources.find(
      s => s.path === "infrastructure/sync/applyHandlers/messageNotices.ts",
    )!.text;
    // MUTATION: a notice handler storing the row it announces.
    expect(notices).not.toMatch(/upsertFromSync|writeSyncedMessage|INSERT[\s\S]{0,20}messages\b/);
    const fetcher = sources.find(s => s.path === "infrastructure/sync/messageBodyFetcher.ts")!.text;
    // MUTATION: the fetcher reading the history on its own and writing its rows.
    expect(fetcher).toMatch(/fetchHistoryPage\(/);
    expect(fetcher).not.toMatch(/rpc\.invoke|upsertFromSync/);
  });
});
