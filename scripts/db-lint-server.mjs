#!/usr/bin/env node
/**
 * db-lint-server — every serverless SQL statement, prepared against the
 * server schema.
 *
 * The client has `db:lint`. The server had nothing: the Go function tests
 * script the host's answers, so their SQL never meets a schema. A read of
 * `type` from `conversations` — the column is `conversation_type` — passed
 * every test and would have failed every signed admission on the real
 * database.
 *
 * THE SCHEMA is what a namespace's database holds, built into an in-memory
 * SQLite (rqlite is SQLite): `_meta` plus every migration whose `@target`
 * names `server`, in order; the tables the Orama gateway owns
 * (`db-lint-server.platform.sql`). Nothing else: a function that changes the
 * schema at run time (`CREATE TABLE IF NOT EXISTS` on first use) is a finding,
 * because the schema lives in db/migrations, whole — the migrate runner is the
 * one function that may.
 *
 * THE SITES come from the Go type checker (`scripts/serversql`), not from
 * reading the source as text: every call that hands SQL to the host, in every
 * module, wherever its SQL came from, each evaluated from the code to every
 * spelling it can take (its header lists the rules).
 *
 * THE RULE is the one compile-time SQL checkers (sqlc, sqlx) enforce: a
 * statement is checked when it is KNOWN from the code, and only then.
 *   - KNOWN — each spelling is prepared against the schema. A list of bound
 *     values is rendered as `?`, or as a row of `?` as wide as the column list
 *     it fills.
 *   - NOT KNOWN — reported by file and line. It passes only with
 *     `// sql-lint: unchecked — <reason>` on it or the line above: an
 *     explicit exception, in the diff, for a reviewer. A marker cannot excuse
 *     SQL that comes from a parameter (it would speak for callers nobody
 *     listed), and a marker on nothing dynamic is itself a finding. The answer
 *     is almost always to make the statement known: a fixed list of columns
 *     (oramahost.SparseSet), a fixed set of variants.
 *   A test that RAN a statement is not a check of the statements it did not
 *   build — an earlier version counted it as one, and let branches, callers
 *   and fields through. The function tests still
 *   run with the host fake recording every statement and the stack it came
 *   from (`oramahost/sqlcapture_host.go`): every one is prepared too, a second
 *   net, and one handed over at no listed site fails the lint, since it means
 *   the site list is incomplete.
 *
 * Exit 0 = clean, 1 = a finding, a test that failed, or code that does not
 * type-check.
 *
 * Run: `pnpm db:lint:server`.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const MIGRATIONS_DIR = join(REPO_ROOT, "db", "migrations");
const META_DIR = join(MIGRATIONS_DIR, "_meta");
const SERVERLESS_DIR = join(REPO_ROOT, "serverless");
const PLATFORM_SCHEMA = join(__dirname, "db-lint-server.platform.sql");
const SITES_TOOL = join(__dirname, "serversql");

/** Frames of test code and of the host fake's test support, not of a function. */
const TEST_SCAFFOLD = /(_test\.go|\/oramahost\/(testsupport|raw_host|sqlcapture_host)\.go):\d+$/;

/** What the type checker emits for a list of bound values. */
const VALUES = "\u0000VALUES\u0000";

// -----------------------------------------------------------------------------
// Schema
// -----------------------------------------------------------------------------

const FILE_VERSION_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/i;
const TARGET_RE = /--\s*@target:\s*([^\n\r]+)/i;
const DDL =
  /^\s*(CREATE|ALTER|DROP)\s+(TEMP\s+|TEMPORARY\s+)?(UNIQUE\s+)?(TABLE|INDEX|TRIGGER|VIEW)\b/i;
/** The one function whose work is changing the schema. */
const SCHEMA_RUNNER = /^serverless\/migrate\//;

// Same splitter and target rule as db-lint and db-codegen.
function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map(s =>
      s
        .split("\n")
        .filter(line => !/^\s*--/.test(line))
        .join("\n")
        .trim(),
    )
    .filter(s => s.length > 0);
}

function targetsOf(sql) {
  const match = TARGET_RE.exec(sql);
  if (!match) return new Set(["server", "local"]);
  return new Set(
    match[1]
      .split(",")
      .map(t => t.trim().toLowerCase())
      .filter(Boolean),
  );
}

function serverSchema() {
  const db = new DatabaseSync(":memory:");
  for (const stmt of splitStatements(
    readFileSync(join(META_DIR, "schema_migrations.sql"), "utf8"),
  )) {
    db.exec(stmt);
  }
  // The gateway's own tables first, as a namespace holds them before its first
  // migration: a migration may write their rows (0316 empties push_devices).
  for (const stmt of splitStatements(readFileSync(PLATFORM_SCHEMA, "utf8"))) db.exec(stmt);
  const files = readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith(".sql"))
    .sort();
  for (const filename of files) {
    if (!FILE_VERSION_RE.test(filename)) {
      throw new Error(`Migration filename does not match NNNN_name.sql: ${filename}`);
    }
    const sql = readFileSync(join(MIGRATIONS_DIR, filename), "utf8");
    if (!targetsOf(sql).has("server")) continue;
    for (const stmt of splitStatements(sql)) {
      try {
        db.exec(stmt);
      } catch (err) {
        throw new Error(`Migration ${filename} failed on stmt:\n${stmt}\n\n${err.message}`);
      }
    }
  }
  return db;
}

// -----------------------------------------------------------------------------
// Sites, from the type checker
// -----------------------------------------------------------------------------

function sites() {
  return new Promise((done, fail) => {
    execFile(
      "go",
      ["run", ".", SERVERLESS_DIR],
      { cwd: SITES_TOOL, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          fail(new Error(`scripts/serversql failed:\n${stderr || err.message}`));
          return;
        }
        done(JSON.parse(stdout));
      },
    );
  });
}

// -----------------------------------------------------------------------------
// Statements the function tests produced, with where they came from
// -----------------------------------------------------------------------------

function testedModules() {
  return readdirSync(SERVERLESS_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => join(SERVERLESS_DIR, e.name))
    .filter(d => existsSync(join(d, "go.mod")) && readdirSync(d).some(f => f.endsWith("_test.go")));
}

function runTests(dir, captureDir) {
  return new Promise(done => {
    execFile(
      "go",
      ["test", "-count=1", "./..."],
      {
        cwd: dir,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, ORAMA_SQL_CAPTURE_DIR: captureDir },
      },
      (err, stdout, stderr) => done({ dir, ok: !err, output: `${stdout}${stderr}`.trim() }),
    );
  });
}

/** Every captured statement, with the serverless frames it was handed from. */
async function captured() {
  const captureDir = mkdtempSync(join(tmpdir(), "orama-sql-"));
  try {
    const modules = testedModules();
    const concurrency = Math.max(2, Math.min(8, cpus().length - 1));
    const failed = [];
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, modules.length) }, async () => {
        while (cursor < modules.length) {
          const r = await runTests(modules[cursor++], captureDir);
          if (!r.ok) failed.push(r);
        }
      }),
    );
    // A failing test may not have reached the statements after its failure;
    // what it captured would read as coverage it is not.
    if (failed.length > 0) {
      for (const r of failed) console.log(`  ${relative(REPO_ROOT, r.dir)}\n${r.output}\n`);
      console.log(`[db-lint:server] FAIL — ${failed.length} module(s) failed their tests.`);
      return null; // not exited here, so the finally below removes the capture
    }
    const records = [];
    for (const name of readdirSync(captureDir)) {
      for (const line of readFileSync(join(captureDir, name), "utf8").split("\n")) {
        if (line) records.push(JSON.parse(line));
      }
    }
    return { records, modules: modules.length };
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// Checking
// -----------------------------------------------------------------------------

const squash = sql => sql.replace(/\s+/g, " ").trim();

function prepareError(db, sql) {
  try {
    db.prepare(sql);
    return null;
  } catch (err) {
    return err.message;
  }
}

/**
 * The ways a statement with lists of bound values can be spelled: each list as
 * one `?`, or — filling a VALUES row — as many `?` as the column list has left.
 * A list names nothing, so any spelling that parses proves the names around it.
 */
function spellings(sql) {
  if (!sql.includes(VALUES)) return [sql];
  let out = [""];
  const parts = sql.split(VALUES);
  for (let i = 0; i < parts.length; i++) {
    out = out.map(t => t + parts[i]);
    if (i === parts.length - 1) break;
    out = out.flatMap(t => {
      const fills = [" ? "];
      const row = /\(([^()]*)\)\s*VALUES\s*(\()?([^()]*)$/i.exec(t);
      if (row) {
        const columns = row[1].split(",").length;
        const filled = (row[3].match(/\?/g) ?? []).length;
        if (row[2]) {
          fills.push(
            ` ${Array(Math.max(1, columns - filled))
              .fill("?")
              .join(", ")} `,
          );
        } else {
          fills.push(` (${Array(columns).fill("?").join(", ")}) `);
        }
      }
      return fills.map(f => t + f);
    });
  }
  return out;
}

async function main() {
  const found = await sites();
  const db = serverSchema();
  const tables = db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .get().n;

  const capture = await captured();
  if (!capture) {
    process.exitCode = 1;
    return;
  }
  const findings = [];
  const unchecked = [];
  const siteKey = s => `${s.file}:${s.line}`;

  // Where each captured statement came from: the sites whose lines one of its
  // frames falls on.
  const sitesByFile = new Map();
  for (const s of found.sites) {
    const list = sitesByFile.get(s.file) ?? [];
    list.push(s);
    sitesByFile.set(s.file, list);
  }
  let fixtures = 0;
  const seen = new Set();
  for (const r of capture.records) {
    // The outermost frame that is not a test file says whose statement this
    // is: a function's (its code ran it) or oramahost's own unit tests', which
    // hand made-up SQL straight to a helper — a fixture.
    const code = (r.frames ?? []).filter(f => !TEST_SCAFFOLD.test(f));
    if (code.length === 0 || code[code.length - 1].startsWith("serverless/oramahost/")) {
      fixtures++;
      continue;
    }
    const from = [];
    for (const f of code) {
      const at = f.lastIndexOf(":");
      const line = Number(f.slice(at + 1));
      for (const s of sitesByFile.get(f.slice(0, at)) ?? []) {
        if (line >= s.line && line <= s.endLine) from.push(s);
      }
    }
    // A statement a function's code handed over at no listed site means the
    // site list is incomplete: said, never skipped. (A batch payload recorded
    // again at the host is exempt: each of its statements was recorded where
    // it was built.)
    if (from.length === 0 && !r.batch) {
      findings.push({
        where: `${code[0]} (go test)`,
        sql: r.sql,
        error: "handed to the host at no SQL site the type checker listed",
      });
    }
    const key = squash(r.sql);
    if (seen.has(key)) continue;
    seen.add(key);
    const error = prepareError(db, r.sql);
    if (error) {
      const where = from[0] ? `${from[0].file}:${from[0].line}` : code[0];
      findings.push({ where: `${where} (go test)`, sql: r.sql, error });
    }
  }
  let staticCount = 0;
  let marked = 0;
  for (const s of found.sites) {
    if (s.static) {
      staticCount++;
      for (const sql of s.sql ?? []) {
        if (DDL.test(sql) && !SCHEMA_RUNNER.test(s.file)) {
          findings.push({
            where: `${s.file}:${s.line}`,
            sql,
            error: "changes the schema at run time — the schema lives in db/migrations",
          });
          continue;
        }
        const tried = spellings(sql).map(text => ({ text, error: prepareError(db, text) }));
        if (tried.some(t => !t.error)) continue;
        const named = tried.find(t => /no such (table|column)/i.test(t.error)) ?? tried[0];
        findings.push({ where: `${s.file}:${s.line}`, sql: named.text, error: named.error });
      }
      continue;
    }
    if (s.unchecked && s.fromParam) {
      findings.push({
        where: siteKey(s),
        sql: "",
        error:
          `a marker cannot excuse SQL that comes from a parameter (\`${s.dynamic}\`): ` +
          "it would speak for every caller — make it known instead",
      });
      continue;
    }
    if (s.unchecked) {
      marked++;
      continue;
    }
    unchecked.push(s);
  }
  // A marker on nothing dynamic excuses nothing — and, left in place, would
  // excuse what is written there next.
  for (const m of found.markers ?? []) {
    if (!m.used) {
      findings.push({
        where: `${m.file}:${m.line}`,
        sql: "",
        error: "`sql-lint: unchecked` marker on no statement that is built at run time — remove it",
      });
    }
  }

  const summary =
    `${found.sites.length} SQL site(s): ${staticCount} known from the code, ${marked} marked ` +
    `unchecked; ${capture.records.length} ` +
    `statement(s) captured from ${capture.modules} tested module(s) (${fixtures} of them tests' own fixtures); ` +
    `against ${tables} table(s)`;

  if (findings.length === 0 && unchecked.length === 0) {
    console.log(`[db-lint:server] OK — ${summary}.`);
    return;
  }
  for (const f of findings) {
    console.log(`  [SQL] ${f.where} — ${f.error}`);
    if (f.sql) console.log(`        stmt: ${squash(f.sql.replaceAll(VALUES, "…")).slice(0, 160)}`);
  }
  for (const u of unchecked) {
    console.log(`  [UNCHECKED] ${u.file}:${u.line} — not known from the code (\`${u.dynamic}\`)`);
  }
  console.log(
    `\n[db-lint:server] FAIL — ${findings.length} finding(s), ` +
      `${unchecked.length} statement(s) not known from the code. (${summary}.)`,
  );
  console.log(
    "A statement the code does not make known passes only with " +
      "`// sql-lint: unchecked — <reason>` on it or the line above; make it known instead where you can.",
  );
  process.exitCode = 1;
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
