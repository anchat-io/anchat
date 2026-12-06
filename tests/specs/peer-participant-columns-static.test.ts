/**
 * A MEMBER'S OWN STATE IS READ ONLY WHERE IT IS MEANT TO BE (source scan of
 * serverless/, comments left out).
 *
 * A member's row served to anyone else is an explicit list
 * (oramahost.ParticipantJSON, ParticipantColumnsFor): the read side used to
 * serve the whole row minus a redaction, and every column nobody remembered —
 * the seen watermarks, the mute — went to every member. Two rules hold that:
 *   - no function reads `conversation_participants` as `*`;
 *   - the own-only columns (the own read cursor, the published one beside it,
 *     the seen watermarks) and the retired receipts switch are named only by
 *     the files below. A new reader is a decision about who sees them, made
 *     here, in review.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SERVERLESS = join(__dirname, "..", "..", "serverless");

function goSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      // The migrations staged for the migrate build are copies of db/migrations.
      if (name !== "node_modules" && name !== "migrations") out.push(...goSources(path));
    } else if (name.endsWith(".go") && !name.endsWith("_test.go") && !/testsupport/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

/** The source without its line comments: a comment that names a column reads nothing. */
const code = (path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .map(line => line.replace(/(^|\s)\/\/.*$/, ""))
    .join("\n");

const SOURCES = goSources(SERVERLESS).map(path => ({
  file: relative(SERVERLESS, path),
  text: code(path),
}));

const ALLOWED: { name: string; pattern: RegExp; files: string[] }[] = [
  {
    // The own cursor and the published one: written by a read, served by the
    // participant payloads and the backfill's members read.
    name: "read cursor",
    pattern: /\b(last_read_(message_id|seq|at)|published_read_(message_id|seq))\b/,
    files: ["oramahost/wakesql.go", "receipt-cursor-update/function.go"],
  },
  {
    // The seen watermarks: written by their own function, served on the
    // caller's own row only.
    name: "seen watermark",
    pattern: /\blast_seen_(reaction|mention)_at\b/,
    files: ["oramahost/wakesql.go", "participant-seen-cursor/function.go"],
  },
  {
    // The retired switch: dropped from a request, served derived from Ghost Trail.
    name: "retired receipts switch",
    pattern: /\bread_receipts_enabled\b/,
    files: [
      "sync-backfill/function.go",
      "user-settings-update/function.go",
      "user-settings-update/payload.go",
    ],
  },
];

test("the scan reads the functions", () => {
  expect(SOURCES.length).toBeGreaterThan(100);
  expect(SOURCES.some(s => s.file === "oramahost/wakesql.go")).toBe(true);
});

test("no function reads conversation_participants as *", () => {
  const star =
    /SELECT\s+(\*|(\w+)\.\*)[^;`]*?\bFROM\s+conversation_participants\b(\s+(AS\s+)?(\w+))?/gi;
  const found: string[] = [];
  for (const { file, text } of SOURCES) {
    for (const m of text.matchAll(star)) {
      // `p.*` over another table that happens to precede a join is not this.
      if (m[2] && m[5] && m[2] !== m[5]) continue;
      found.push(`${file}: ${m[0].slice(0, 80)}`);
    }
  }
  // MUTATION: `SELECT p.*` back in the backfill's members read.
  expect(found).toEqual([]);
});

for (const rule of ALLOWED) {
  test(`the ${rule.name} is named only where it is meant to be`, () => {
    const readers = SOURCES.filter(s => rule.pattern.test(s.text))
      .map(s => s.file)
      .sort();
    // MUTATION: a new reader of an own-only column (a payload or a read that
    // names it), or one removed without this list knowing.
    expect(readers).toEqual([...rule.files].sort());
  });
}
