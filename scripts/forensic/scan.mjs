#!/usr/bin/env node
/**
 * Forensic scan of a pulled app-data tree.
 *
 *   node scripts/forensic/scan.mjs <pulled-dir> --canary "<text>" [--canary "<text>" …]
 *        [--canary-file <file, one per line>] [--json <report.json>]
 *        [--ignore <regex on the relative path>] [--max-file-mb 512]
 *
 * <pulled-dir> is what `pull-android.sh` or `pull-ios-sim.sh` wrote. The scan
 * reports, by path:
 *
 *   - every CANARY found, in any file, as UTF-8, UTF-16LE/BE or base64, with where
 *     in the file it lies: a database page (in use or on the freelist), a WAL frame
 *     (current or stale), inside a gzip member, or a plain offset;
 *   - every SQLite file: plaintext (opened read-only on a temporary copy, its tables
 *     and the SHAPE of their text columns: prose, base64, hex, json, ids) or not (an
 *     SQLCipher file reads as random from byte 0);
 *   - every WAL file and its frames;
 *   - every file that is a picture, a sound or a PDF in the clear;
 *   - every JSON field whose NAME says it holds a secret (AsyncStorage, prefs).
 *
 * It never prints a value it did not bring itself: no bytes around a hit, no
 * column value, no field value. A canary is the test plan's own text. It never
 * writes into <pulled-dir> (a database is opened on a copy, so its -shm is not
 * touched).
 *
 * Exit: 0 nothing found, 1 findings, 2 usage or a read that failed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const lib = require("./scan-lib.cjs");

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function usage(message) {
  if (message) process.stderr.write(`scan: ${message}\n`);
  process.stderr.write(
    "usage: node scripts/forensic/scan.mjs <pulled-dir> --canary <text> [--canary <text> …] " +
      "[--canary-file <file>] [--json <out>] [--ignore <regex>] [--max-file-mb <n>]\n",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { roots: [], canaries: [], json: null, ignore: [], maxFileBytes: 512 * 1024 * 1024 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) usage(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--canary") out.canaries.push(next());
    else if (a === "--canary-file") {
      const lines = fs
        .readFileSync(next(), "utf8")
        .split(/\r?\n/)
        .map(l => l.trim());
      out.canaries.push(...lines.filter(l => l && !l.startsWith("#")));
    } else if (a === "--json") out.json = next();
    else if (a === "--ignore") out.ignore.push(new RegExp(next()));
    else if (a === "--max-file-mb") out.maxFileBytes = Number(next()) * 1024 * 1024;
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("--")) usage(`unknown option ${a}`);
    else out.roots.push(a);
  }
  if (out.roots.length === 0) usage("name the pulled directory");
  if (out.canaries.length === 0) {
    process.stderr.write("scan: no --canary given: only the structure of the tree is reported\n");
  }
  if (!Number.isFinite(out.maxFileBytes) || out.maxFileBytes <= 0)
    usage("--max-file-mb must be a positive number");
  return out;
}

// ---------------------------------------------------------------------------
// Reading SQLite on a copy
// ---------------------------------------------------------------------------

let nodeSqlite;
async function sqliteReader() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try {
    const silenced = process.emitWarning;
    process.emitWarning = () => {};
    try {
      nodeSqlite = await import("node:sqlite");
    } finally {
      process.emitWarning = silenced;
    }
  } catch {
    nodeSqlite = null;
  }
  return nodeSqlite;
}

const quoteIdent = name => `"${String(name).replace(/"/g, '""')}"`;

/** Run read-only queries against a COPY of a database and its -wal (the evidence is never opened). */
async function withDatabaseCopy(file, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forensic-db-"));
  try {
    const copy = path.join(dir, "db");
    fs.copyFileSync(file, copy);
    if (fs.existsSync(`${file}-wal`)) fs.copyFileSync(`${file}-wal`, `${copy}-wal`);
    const mod = await sqliteReader();
    if (mod) {
      const db = new mod.DatabaseSync(copy);
      try {
        return fn(sql => db.prepare(sql).all());
      } finally {
        db.close();
      }
    }
    const cli = spawnSync("sqlite3", ["-version"], { encoding: "utf8" });
    if (cli.status !== 0)
      throw new Error("no SQLite reader: Node without node:sqlite and no sqlite3 on PATH");
    return fn(sql => {
      const r = spawnSync("sqlite3", ["-readonly", "-json", copy, sql], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr.trim()}`);
      return r.stdout.trim() ? JSON.parse(r.stdout) : [];
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Tables, row counts and the shape of every text column, of a plaintext database. */
async function describeDatabase(file) {
  return withDatabaseCopy(file, query => {
    const tables = query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
      r => r.name,
    );
    const freelist = query("PRAGMA freelist_count")[0];
    const described = [];
    const secretFields = [];
    for (const table of tables) {
      const columns = query(`PRAGMA table_info(${quoteIdent(table)})`);
      const rows = query(`SELECT count(*) AS n FROM ${quoteIdent(table)}`)[0].n;
      const textColumns = [];
      for (const col of columns) {
        const values = query(
          `SELECT ${quoteIdent(col.name)} AS v FROM ${quoteIdent(table)} ` +
            `WHERE typeof(${quoteIdent(col.name)}) = 'text' LIMIT 500`,
        ).map(r => r.v);
        if (values.length === 0) continue;
        textColumns.push({
          column: col.name,
          sampled: values.length,
          shapes: lib.shapeCounts(values),
        });
        // A key/value store (AsyncStorage's catalystLocalStorage, a prefs table):
        // fields whose name says secret, by name and key, never the value.
        // AsyncStorage's own table is read below, by key.
        if (table === "catalystLocalStorage") continue;
        for (const v of values) {
          for (const p of lib.secretFieldPaths(v))
            secretFields.push(`${table}.${col.name}: ${lib.genericName(p)}`);
        }
      }
      if (table === "catalystLocalStorage") {
        const keys = query(`SELECT key FROM catalystLocalStorage`).map(r => r.key);
        for (const key of keys) {
          const row = query(
            `SELECT value AS v FROM catalystLocalStorage WHERE key = '${String(key).replace(/'/g, "''")}'`,
          )[0];
          for (const p of lib.secretFieldPaths(row ? row.v : "")) {
            secretFields.push(`AsyncStorage[${lib.genericName(key)}] ${lib.genericName(p)}`);
          }
        }
      }
      described.push({ table, rows, textColumns });
    }
    return {
      freelistCount: Object.values(freelist ?? {})[0] ?? null,
      tables: described,
      secretFields: [...new Set(secretFields)],
    };
  });
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

function* walk(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      yield { error: `${dir}: ${err.code ?? err.message}` };
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) yield { file: full };
    }
  }
}

const DB_NAME = /(\.(db|sqlite|sqlite3|sqlitedb|storedata)$)|(^RKStorage$)/i;
const CHUNK = 16 * 1024 * 1024;

/** Canary offsets of a file too large to hold whole: chunked, with an overlap of the longest pattern. */
function searchLargeFile(file, size, patterns) {
  const hits = [];
  const overlap = Math.max(...patterns.map(p => p.bytes.length)) - 1;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(CHUNK + overlap);
    let pos = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, CHUNK + overlap, pos);
      const view = buf.subarray(0, n);
      for (const p of patterns) {
        for (const off of lib.findAll(view, p.bytes)) {
          if (off < CHUNK || pos + n >= size)
            hits.push({ ...p.meta, offset: pos + off, where: "offset" });
        }
      }
      pos += CHUNK;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hits;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const patterns = [];
  for (const [i, canary] of args.canaries.entries()) {
    for (const p of lib.canaryPatterns(canary)) {
      patterns.push({
        bytes: p.bytes,
        meta: { canary: `#${i + 1}`, canaryText: canary, encoding: p.encoding },
      });
    }
  }

  const report = {
    scannedAt: new Date().toISOString(),
    roots: args.roots,
    canaries: args.canaries.map((c, i) => ({ id: `#${i + 1}`, text: c })),
    files: 0,
    bytes: 0,
    readErrors: [],
    canaryHits: [],
    plaintextDatabases: [],
    notPlaintextDatabases: [],
    walFiles: [],
    clearMedia: [],
    secretFields: [],
    byTopDir: {},
  };

  for (const root of args.roots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory())
      usage(`${root} is not a directory`);
    for (const entry of walk(root)) {
      if (entry.error) {
        report.readErrors.push(entry.error);
        continue;
      }
      const rel = path.relative(root, entry.file);
      const shown = args.roots.length > 1 ? path.join(path.basename(root), rel) : rel;
      if (args.ignore.some(re => re.test(rel))) continue;
      let stat;
      try {
        stat = fs.statSync(entry.file);
      } catch (err) {
        report.readErrors.push(`${shown}: ${err.code ?? err.message}`);
        continue;
      }
      report.files++;
      report.bytes += stat.size;
      const dirs = rel.split(path.sep).slice(0, -1);
      const top = dirs.length === 0 ? "." : dirs.slice(0, 2).join("/");
      const agg = (report.byTopDir[top] ??= { files: 0, bytes: 0 });
      agg.files++;
      agg.bytes += stat.size;
      if (stat.size === 0) continue;

      if (stat.size > args.maxFileBytes) {
        const hits = searchLargeFile(entry.file, stat.size, patterns);
        for (const h of hits) report.canaryHits.push({ path: shown, ...h });
        continue;
      }

      let buf;
      try {
        buf = fs.readFileSync(entry.file);
      } catch (err) {
        report.readErrors.push(`${shown}: ${err.code ?? err.message}`);
        continue;
      }

      const media = lib.sniffMedia(buf.subarray(0, 64));
      if (media) report.clearMedia.push({ path: shown, type: media, bytes: stat.size });

      const sqlite = lib.sqliteHeader(buf);
      const wal = sqlite ? null : lib.walHeader(buf);
      const free = sqlite ? lib.freelistPages(buf, sqlite) : null;

      for (const p of patterns) {
        for (const offset of lib.findAll(buf, p.bytes)) {
          const hit = { path: shown, ...p.meta, offset };
          if (sqlite) Object.assign(hit, lib.locateInDatabase(offset, sqlite, free));
          else if (wal) Object.assign(hit, lib.locateInWal(offset, buf, wal));
          else hit.region = "file";
          report.canaryHits.push(hit);
        }
      }

      if (buf[0] === 0x1f && buf[1] === 0x8b) {
        try {
          const inner = zlib.gunzipSync(buf);
          for (const p of patterns) {
            for (const offset of lib.findAll(inner, p.bytes)) {
              report.canaryHits.push({ path: shown, ...p.meta, offset, region: "inside gzip" });
            }
          }
        } catch {
          /* not a whole gzip member: its raw bytes were searched above */
        }
      }

      if (sqlite) {
        try {
          const described = await describeDatabase(entry.file);
          report.plaintextDatabases.push({
            path: shown,
            pageSize: sqlite.pageSize,
            pages: sqlite.pageCount,
            freelistPagesInFile: free.size,
            ...described,
          });
          for (const s of described.secretFields)
            report.secretFields.push({ path: shown, field: s });
        } catch (err) {
          report.plaintextDatabases.push({
            path: shown,
            pageSize: sqlite.pageSize,
            error: String(err.message ?? err),
          });
        }
      } else if (wal) {
        report.walFiles.push({
          path: shown,
          pageSize: wal.pageSize,
          frames: wal.frames,
          checkpointSeq: wal.checkpointSeq,
        });
      } else if (DB_NAME.test(path.basename(entry.file))) {
        report.notPlaintextDatabases.push({
          path: shown,
          bytes: stat.size,
          entropyFirst64k: Number(lib.entropy(buf.subarray(0, 65536)).toFixed(2)),
        });
      }

      const first = buf.subarray(0, 64).toString("utf8").trimStart()[0];
      if ((first === "{" || first === "[") && stat.size <= 8 * 1024 * 1024) {
        for (const p of lib.secretFieldPaths(buf.toString("utf8"))) {
          report.secretFields.push({ path: shown, field: lib.genericName(p) });
        }
      }
    }
  }

  printReport(report);
  if (args.json) {
    fs.writeFileSync(args.json, JSON.stringify(report, null, 2));
    process.stdout.write(`\nJSON report: ${args.json}\n`);
  }
  const proseColumns = report.plaintextDatabases.some(d =>
    (d.tables ?? []).some(t => t.textColumns.some(c => (c.shapes.prose ?? 0) > 0)),
  );
  const findings =
    report.canaryHits.length +
    report.clearMedia.length +
    report.secretFields.length +
    (proseColumns ? 1 : 0);
  process.exit(report.readErrors.length > 0 && report.files === 0 ? 2 : findings > 0 ? 1 : 0);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

function printReport(r) {
  const out = s => process.stdout.write(`${s}\n`);
  const mb = n => `${(n / 1024 / 1024).toFixed(1)} MB`;
  out(`Forensic scan — ${r.files} files, ${mb(r.bytes)} under ${r.roots.join(", ")}`);
  out("");

  out(`== Canaries (${r.canaryHits.length} hit${r.canaryHits.length === 1 ? "" : "s"})`);
  for (const c of r.canaries) {
    const hits = r.canaryHits.filter(h => h.canary === c.id);
    out(`  ${c.id} "${c.text}": ${hits.length === 0 ? "NOT FOUND" : `${hits.length} hit(s)`}`);
    for (const h of hits) {
      const where = [
        h.region,
        h.page !== undefined ? `page ${h.page}` : null,
        h.frame !== undefined ? `frame ${h.frame}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      out(`      ${h.path} @${h.offset} [${h.encoding}] ${where}`);
    }
  }
  out("");

  out(`== Plaintext SQLite files (${r.plaintextDatabases.length})`);
  for (const d of r.plaintextDatabases) {
    if (d.error) {
      out(`  ${d.path}: plaintext header, could not be read: ${d.error}`);
      continue;
    }
    out(
      `  ${d.path}: ${d.pages} pages of ${d.pageSize} B, freelist ${d.freelistCount} (${d.freelistPagesInFile} in file)`,
    );
    for (const t of d.tables) {
      const cols = t.textColumns
        .map(
          c =>
            `${c.column}{${Object.entries(c.shapes)
              .map(([k, v]) => `${k}:${v}`)
              .join(",")}}`,
        )
        .join(" ");
      const prose = t.textColumns.some(c => (c.shapes.prose ?? 0) > 0) ? "  <-- PROSE" : "";
      out(`    ${t.table} (${t.rows} rows) ${cols}${prose}`);
    }
  }
  out("");

  out(
    `== Database-named files that are NOT plaintext SQLite (${r.notPlaintextDatabases.length}) — SQLCipher reads as ~8 bits/byte`,
  );
  for (const d of r.notPlaintextDatabases)
    out(`  ${d.path}: ${d.bytes} B, entropy ${d.entropyFirst64k}`);
  out("");

  out(`== WAL files (${r.walFiles.length})`);
  for (const w of r.walFiles)
    out(`  ${w.path}: ${w.frames} frame(s) of ${w.pageSize} B, checkpoint seq ${w.checkpointSeq}`);
  out("");

  out(`== Media in the clear (${r.clearMedia.length})`);
  for (const m of r.clearMedia) out(`  ${m.path}: ${m.type}, ${m.bytes} B`);
  out("");

  out(`== Fields named like a secret, value present (${r.secretFields.length}) — names only`);
  for (const s of r.secretFields) out(`  ${s.path}: ${s.field}`);
  out("");

  out("== Where the bytes are");
  const tops = Object.entries(r.byTopDir).sort((a, b) => b[1].bytes - a[1].bytes);
  for (const [top, agg] of tops) out(`  ${top}: ${agg.files} files, ${mb(agg.bytes)}`);
  if (r.readErrors.length) {
    out("");
    out(`== Read errors (${r.readErrors.length})`);
    for (const e of r.readErrors) out(`  ${e}`);
  }
}

main().catch(err => {
  process.stderr.write(`scan: ${err.stack ?? err}\n`);
  process.exit(2);
});
