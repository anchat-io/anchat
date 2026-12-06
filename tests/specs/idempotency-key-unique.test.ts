/**
 * An outbox write's idempotency key (and the payload nonce the server dedupes
 * on) names THAT write, never the moment it was made.
 *
 * The outbox is `INSERT OR IGNORE` on (op, key). Keyed on a millisecond
 * timestamp, two admissions to one group in the same millisecond were one: the
 * second was dropped without a word and the admin who added people twice quickly
 * lost one of them. A key minted from the clock is the same
 * fault wherever it is written, so this scan holds the whole of `src/`: the
 * statement from the key to its end (wrapped or concatenated), and a `const` it
 * names whose value reads the clock (`helpers/idempotencyScan.ts`).
 *
 * The allowlist is frozen: it can only shrink. Each entry is the full statement
 * of a key that is deliberately a function of something other than "this attempt".
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { clockKeys } from "../helpers/idempotencyScan";

// IDEMPOTENCY_SCAN_ROOT points the scan at a mutated copy (tests/.mut-tmp).
const SRC = process.env.IDEMPOTENCY_SCAN_ROOT ?? join(__dirname, "..", "..", "src");

/** file (relative to src/) → the full statement it keeps on purpose, and why. */
const DELIBERATE: Array<{ file: string; statement: string; why: string }> = [
  {
    file: "infrastructure/sync/reconcileConversations.ts",
    statement: "idempotency_key: `${r.conversation_id}:${userId}:leave:${removedAt}`",
    why: "removedAt is the server's own time: a replay of the same leave must be the same key",
  },
  {
    file: "core/use-cases/deviceAdmission/dismissFailedUnlocks.ts",
    statement: "idempotency_key: `${input.userId}:recovery-unlock-ack:${through}`",
    why: "keyed on the acknowledged failure's seq; the clock is only an argument of the read that returns it",
  },
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const found = sources(SRC).flatMap(file =>
  clockKeys(readFileSync(file, "utf8")).map(f => ({ file: relative(SRC, file), ...f })),
);

describe("an idempotency key or nonce is never built from the clock", () => {
  it("finds only the deliberate keys, matched on their full statement", () => {
    const stray = found.filter(
      f => !DELIBERATE.some(d => d.file === f.file && d.statement === f.statement),
    );
    expect(stray.map(f => `${f.file}:${f.line}: ${f.statement}`)).toEqual([]);
  });

  it("still finds each deliberate key (an entry whose key moved is removed)", () => {
    for (const d of DELIBERATE) {
      expect(found.some(f => f.file === d.file && f.statement === d.statement)).toBe(true);
    }
  });
});

describe("the scan sees what it exists to catch", () => {
  const caught = (code: string) => clockKeys(code).length;

  it("a key wrapped over several lines", () => {
    expect(
      caught("enqueue(tx, {\n  idempotency_key:\n    `${id}:add:` +\n    `${input.ts}`,\n});"),
    ).toBe(1);
    expect(
      caught("x = {\n  idempotency_key: [\n    id,\n    String(Date.now()),\n  ].join(':'),\n};"),
    ).toBe(1);
  });

  it("a key built by concatenation", () => {
    expect(caught("x = { idempotency_key: id + ':add:' + ts };")).toBe(1);
    expect(caught("x = { idempotencyKey: id + new Date().toISOString() };")).toBe(1);
  });

  it("a key built in a const of the same function, and through a second const", () => {
    expect(
      caught(
        "function f() {\n  const key = `${id}:x:${updatedAt}`;\n  enqueue({ idempotency_key: key });\n}",
      ),
    ).toBe(1);
    expect(
      caught(
        "function f() {\n  const a = createdAt;\n  const k = `${id}${a}`;\n  go({ idempotency_key: k });\n}",
      ),
    ).toBe(1);
  });

  it("the shorthand and a payload nonce", () => {
    expect(caught("function f() {\n  const nonce = ts;\n  go({ nonce, changes });\n}")).toBe(1);
    expect(caught("go({ room_id, nonce: ts, changes });")).toBe(1);
    expect(caught("go({ nonce: `${t}` });")).toBe(1);
  });

  it("not a key made from a fresh id, nor a clock word inside a string or comment", () => {
    expect(caught("go({ idempotency_key: `${id}:add:${generateUUID()}` });")).toBe(0);
    expect(caught("go({ idempotency_key: `${id}:ts:now:updatedAt` });")).toBe(0);
    expect(caught("// idempotency_key: `${ts}`\ngo({ nonce: generateUUID() });")).toBe(0);
    expect(caught("function f() {\n  const ts = now();\n  go({ idempotency_key: id });\n}")).toBe(
      0,
    );
  });
});
