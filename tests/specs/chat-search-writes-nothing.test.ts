/**
 * In-chat search writes no plaintext anywhere, and the dormant
 * `message_search_index` stays gone.
 *
 * Search opens every message of a conversation in memory. The design holds
 * only if what it opens goes nowhere but the results on screen: not a table,
 * not a file, not a store that survives the screen, not the decrypt cache, not
 * the log. A scan of the search code for every way out, and of the schema and
 * the code for the table the old design left behind.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Everything search consists of. A new file of it belongs here. */
const SEARCH_FILES = [
  "src/shared/searchFold.ts",
  "src/features/chats/search/conversationSearch.ts",
  "src/features/chats/search/olderHistory.ts",
  "src/features/chats/search/searchStatusText.ts",
  "src/features/chats/hooks/useConversationSearch.ts",
  "src/features/chats/components/ChatSearchResults.tsx",
];

/** Every way text leaves memory that search could reach for. */
const WAYS_OUT: Array<[RegExp, string]> = [
  [/\bexecute\s*\(/, "a database write"],
  [/\brunInTransaction\b/, "a database transaction"],
  [/\b(INSERT|UPDATE|REPLACE|CREATE|DELETE)\b/, "SQL that writes"],
  [/expo-file-system|writeAsString|\bFileSystem\b|\bFile\s*\(/, "a file"],
  [/async-storage|AsyncStorage|SecureStore|\bMMKV\b|localStorage/, "a persistent store"],
  [/persistentCache|attachmentCache|avatarCache/, "a persistent cache"],
  [/\brememberDecrypted\b/, "the decrypt cache (a write)"],
  [/\bconsole\./, "the console"],
  [/@\/state\/|zustand/, "an app-wide store that outlives the screen"],
];

/** Identifiers that hold message text in search code; none reaches a log line. */
const TEXT_NAMES = /\b(query|folded|foldedQuery|text|snippet|hits|plaintext|match|before|after)\b/;

function loggerCalls(source: string): string[] {
  const calls: string[] = [];
  const re = /logger\.(debug|info|warn|error)\(/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (depth > 0 && i < source.length) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")") depth--;
      i++;
    }
    calls.push(source.slice(m.index, i));
  }
  return calls;
}

/** Strip comments: a sentence explaining why nothing is written is not a write. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("search writes nothing", () => {
  it.each(SEARCH_FILES)("%s has no way for text to leave memory", file => {
    const source = code(read(file));
    for (const [pattern, what] of WAYS_OUT) {
      expect({ file, what, found: pattern.test(source) }).toEqual({ file, what, found: false });
    }
  });

  it.each(SEARCH_FILES)("%s logs counts and ids, never text", file => {
    for (const call of loggerCalls(code(read(file)))) {
      const fields = call.replace(/^logger\.\w+\("[^"]*"/, "");
      expect({ file, call, leaks: TEXT_NAMES.test(fields) }).toEqual({ file, call, leaks: false });
    }
  });

  it("reads its page through one SELECT on the read connection", () => {
    const source = code(read("src/data/repositories/MessageRepository.ts"));
    const body = source.slice(
      source.indexOf("async listSearchPage("),
      source.indexOf("async listByConversationEnriched("),
    );
    expect(body.length).toBeGreaterThan(0);
    expect(body).toMatch(/this\.db\.getAll</);
    expect(body).not.toMatch(/getAllFresh|getFresh|execute|tx\b/);
    const statements = body.match(/`[\s\S]*?`/g) ?? [];
    expect(statements.length).toBeGreaterThan(0);
    for (const sql of statements) expect(sql.trim().slice(1).trimStart()).toMatch(/^SELECT\b/);
  });
});

describe("message_search_index stays gone", () => {
  const NAME = /message_search_index/;

  it("is in neither schema snapshot", () => {
    const statements = (file: string) => read(file).replace(/^\s*--.*$/gm, "");
    expect(statements("db/schema.local.sql")).not.toMatch(NAME);
    expect(statements("db/schema.server.sql")).not.toMatch(NAME);
  });

  it("is created, written or read by no migration's SQL", () => {
    const dir = path.join(ROOT, "db/migrations");
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".sql"))) {
      // Older baselines named it in their header as a table they left out; the
      // phones that held it dropped it in 0175, retired by the baseline squash.
      const statements = read(`db/migrations/${file}`).replace(/^\s*--.*$/gm, "");
      expect({ file, found: NAME.test(statements) }).toEqual({ file, found: false });
    }
  });

  it("is named nowhere in the app or the functions", () => {
    const found: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
        const child = path.join(rel, entry.name);
        if (entry.isDirectory()) {
          // `_generated/` holds copies of db/migrations, read by the test above.
          if (entry.name !== "node_modules" && entry.name !== "_generated") walk(child);
        } else if (/\.(ts|tsx|js|go)$/.test(entry.name) && NAME.test(read(child))) {
          found.push(child);
        }
      }
    };
    walk("src");
    walk("serverless");
    expect(found).toEqual([]);
  });
});
