/**
 * The SQLCipher the app ships, driven from a spec.
 *
 * node:sqlite is plain SQLite, where `PRAGMA key` does nothing — so a wrong key,
 * a missing key and a plaintext file all look like a database that opens. The
 * keyed-open specs therefore run the REAL LocalDb over a child process built from
 * expo-sqlite's own vendored SQLCipher amalgamation (tests/helpers/sqlcipher-probe.c — not tests/native/, which is gitignored),
 * with the defines expo-sqlite builds it with.
 *
 * Built on first use into the OS temp directory, keyed by a digest of the source
 * and the amalgamation, with `cc` (Xcode's on a Mac, gcc with OpenSSL's headers
 * on Linux). A machine that cannot build it FAILS the specs, by name: a keyed
 * open that was not run is not a keyed open that passed.
 *
 * `openProbe` returns the slice of the expo-sqlite surface LocalDb uses, so it
 * goes where `openFn` / `SQLite.openDatabaseAsync` go.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type ProbeKind = "cipher" | "plain";

const APP = resolve(__dirname, "..", "..");
const SOURCE = resolve(APP, "tests", "helpers", "sqlcipher-probe.c");
const VENDOR = resolve(APP, "node_modules", "expo-sqlite", "vendor");

const COMMON = [
  // The SQLCipher amalgamation uses uint64_t, and includes <stdint.h> only under
  // its own HAVE_STDINT_H (as a configure build sets it): on a Mac another header
  // brings it in, on Linux's gcc nothing does (in CI: "unknown type name
  // 'uint64_t'"). Not `-include stdint.h`: that reads glibc's <features.h> before
  // the amalgamation defines _GNU_SOURCE, which hides mremap from <sys/mman.h>
  // while HAVE_MREMAP is still on (in CI: "'mremap' undeclared").
  "-DHAVE_STDINT_H=1",
  "-DHAVE_INTTYPES_H=1",
  "-O2",
  "-DSQLITE_TEMP_STORE=2",
  "-DSQLITE_ENABLE_FTS5=1",
  "-DNDEBUG",
  "-DSQLITE_THREADSAFE=1",
];

function buildArguments(kind: ProbeKind, out: string): string[] {
  const dir = join(VENDOR, kind === "cipher" ? "sqlcipher" : "sqlite3");
  const cipher =
    kind === "cipher"
      ? [
          "-DSQLITE_HAS_CODEC=1",
          "-DSQLITE_EXTRA_INIT=sqlcipher_extra_init",
          "-DSQLITE_EXTRA_SHUTDOWN=sqlcipher_extra_shutdown",
          ...(process.platform === "darwin"
            ? ["-DSQLCIPHER_CRYPTO_CC"]
            : ["-DSQLCIPHER_CRYPTO_OPENSSL"]),
        ]
      : [];
  const link =
    kind === "cipher"
      ? process.platform === "darwin"
        ? ["-framework", "Security", "-framework", "CoreFoundation"]
        : ["-lcrypto", "-lpthread", "-ldl", "-lm"]
      : ["-lpthread", "-ldl", "-lm"];
  return [...COMMON, ...cipher, `-I${dir}`, SOURCE, join(dir, "sqlite3.c"), ...link, "-o", out];
}

/** The first compiler errors, not the last: the first is the cause, the rest follow from it. */
function firstErrors(stderr: string): string {
  return stderr
    .split("\n")
    .filter(line => /error:/.test(line))
    .slice(0, 6)
    .join(" | ")
    .slice(0, 1200);
}

const built = new Map<ProbeKind, string>();

/** The path of the probe binary, building it if this machine has not yet. */
export function probeBinary(kind: ProbeKind): string {
  const known = built.get(kind);
  if (known) return known;
  const digest = createHash("sha256")
    .update(readFileSync(SOURCE))
    .update(readFileSync(join(VENDOR, kind === "cipher" ? "sqlcipher" : "sqlite3", "sqlite3.c")))
    .update(process.platform)
    // The flags too: a binary built without a flag added since must not be reused.
    .update(buildArguments(kind, "").join(" "))
    .digest("hex")
    .slice(0, 16);
  const dir = join(tmpdir(), "anchat-sqlcipher-probe");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${kind}-${digest}`);
  if (!existsSync(out)) {
    const partial = `${out}.${process.pid}`;
    const result = spawnSync("cc", buildArguments(kind, partial), { encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(
        `the ${kind} SQLite probe could not be built (cc exited ${result.status}); first errors: ${firstErrors(result.stderr ?? "")}`,
      );
    }
    // Atomic: a second worker never executes a half-linked file.
    spawnSync("mv", [partial, out]);
  }
  built.set(kind, out);
  return out;
}

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
const unhex = (h: string) => Buffer.from(h, "hex").toString("utf8");

/** Fill the `?` placeholders (outside quotes) with SQL literals. */
function bind(sql: string, params: readonly unknown[]): string {
  let i = 0;
  let quote: string | null = null;
  let out = "";
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "?") {
      out += literal(params[i++]);
    } else out += ch;
  }
  if (i !== params.length) throw new Error(`probe: ${i} placeholders, ${params.length} values`);
  return out;
}

function literal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v instanceof Uint8Array) return `X'${Buffer.from(v).toString("hex")}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

type Cell = number | string | Uint8Array | null;
interface Reply {
  rows: Array<Record<string, Cell>>;
  changes: number;
}

/** A SQLite error as the native driver words it: the code is in the message. */
export class ProbeError extends Error {
  constructor(code: number, message: string) {
    super(`Error code ${code}: ${message}`);
    this.name = "ProbeError";
  }
}

function parseCell(raw: string): Cell {
  switch (raw[0]) {
    case "n":
      return null;
    case "i":
      return Number(raw.slice(1));
    case "f":
      return Number(raw.slice(1));
    case "b":
      return new Uint8Array(Buffer.from(raw.slice(1), "hex"));
    default:
      return unhex(raw.slice(1));
  }
}

/** One connection: one child process holding one sqlite3*. */
class ProbeConnection {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private buffer = "";
  private lines: string[] = [];
  private waiting: (() => void) | null = null;
  private turn: Promise<unknown> = Promise.resolve();
  closed = false;

  constructor(binary: string) {
    this.child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let at: number;
      while ((at = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, at));
        this.buffer = this.buffer.slice(at + 1);
      }
      this.waiting?.();
    });
  }

  private async line(): Promise<string> {
    while (this.lines.length === 0) await new Promise<void>(r => (this.waiting = r));
    return this.lines.shift() as string;
  }

  command(text: string): Promise<Reply> {
    const run = this.turn.then(async () => {
      this.child.stdin.write(`${text}\n`);
      const rows: Array<Record<string, Cell>> = [];
      let names: string[] = [];
      for (;;) {
        const fields = (await this.line()).split("\t");
        if (fields[0] === "cols") names = fields.slice(1).map(unhex);
        else if (fields[0] === "row") {
          const row: Record<string, Cell> = {};
          fields.slice(1).forEach((c, i) => (row[names[i]] = parseCell(c)));
          rows.push(row);
        } else if (fields[0] === "ok") return { rows, changes: Number(fields[1]) };
        else throw new ProbeError(Number(fields[1]), unhex(fields[2] ?? ""));
      }
    });
    this.turn = run.catch(() => undefined);
    return run;
  }

  async end(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    live.delete(this);
    this.child.stdin.end();
    await new Promise<void>(r => this.child.once("exit", () => r()));
  }
}

/** Every connection not yet closed: a case that fails half-way must not leave a process behind. */
const live = new Set<ProbeConnection>();

/** End every open connection. Call from `afterEach`: Jest cannot exit with a child alive. */
export async function closeAllProbes(): Promise<void> {
  await Promise.all([...live].map(c => c.end()));
}

const flatten = (args: unknown[]): readonly unknown[] =>
  (Array.isArray(args[0]) ? args[0] : args) as readonly unknown[];

/** An open file as expo-sqlite's `SQLiteDatabase` presents it, to the extent LocalDb uses it. */
export async function openProbe(path: string, kind: ProbeKind = "cipher") {
  const conn = new ProbeConnection(probeBinary(kind));
  live.add(conn);
  await conn.command(`open\t0\t${hex(path)}`);
  const exec = (sql: string, params: readonly unknown[] = []) =>
    conn.command(`exec\t0\t${hex(bind(sql, params))}`);
  return {
    runAsync: async (sql: string, ...args: unknown[]) => ({
      changes: (await exec(sql, flatten(args))).changes,
      lastInsertRowId: 0,
    }),
    getFirstAsync: async <T = Record<string, Cell>>(sql: string, ...args: unknown[]) =>
      ((await exec(sql, flatten(args))).rows[0] ?? null) as T | null,
    getAllAsync: async <T = Record<string, Cell>>(sql: string, ...args: unknown[]) =>
      (await exec(sql, flatten(args))).rows as T[],
    execAsync: async (sql: string) => void (await exec(sql)),
    isInTransactionAsync: async () => {
      try {
        await exec("BEGIN");
      } catch {
        return true;
      }
      await exec("ROLLBACK");
      return false;
    },
    closeAsync: async () => {
      await conn.command(`close\t0`).catch(() => undefined);
      await conn.end();
    },
  };
}
