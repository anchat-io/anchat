/**
 * AnChat — CALL HISTORY IS LOCAL TO THE DEVICE THE CALL WAS ON.
 *
 * No server table, no sync, no outbox op, no apply handler and no account record
 * carries a call's history; a new or recovered device starts empty. That holds only
 * while nothing brings a carrier back, so this reads the repo:
 *
 *   1. the local schema (migration 0248): the sync's marks are gone, and the row
 *      has no server version;
 *   2. no outbox op of the history (`call.start`, `call.end`, `call.delete`,
 *      `call.delete-all`) is queued anywhere in the app, and the calls use cases
 *      queue nothing;
 *   3. no apply handler writes a call's row (the 1:1 handlers are gone; a Space's
 *      end only closes the row this device's own join wrote) and no snapshot does;
 *   4. no account record kind is a history;
 *   5. no server function writes or reads `call_history` but the group-call
 *      functions whose rewrite drops the read;
 *   6. the Calls screen says so.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { RECORD_KINDS } from "@/data/crypto/v2/accountRecord";
import {
  CALL_HISTORY_DELETE_ALL_NOTE,
  CALL_HISTORY_NOTE_LEAD,
  CALL_HISTORY_NOTE_REST,
} from "@/features/calls/callHistoryNote";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

const SRC = walk(join(ROOT, "src"), p => /\.(ts|tsx)$/.test(p));

describe("the local schema keeps no trace of a synced history (migration 0248)", () => {
  const schema = read("db/schema.local.sql");

  it("drops the sync's marks", () => {
    for (const table of [
      "call_history_hidden",
      "call_history_cleared",
      "call_ends_awaiting_start",
    ]) {
      expect(schema).not.toMatch(new RegExp(`CREATE TABLE "?${table}"?\\s*\\(`));
    }
  });

  it("keeps the row without a server version", () => {
    const table = /CREATE TABLE "?call_history"?\s*\(([\s\S]*?)\);/.exec(schema);
    expect(table).not.toBeNull();
    expect(table![1]).not.toMatch(/\bserver_seq\b/);
    expect(table![1]).not.toMatch(/\bserver_timestamp\b/);
    expect(table![1]).toMatch(/\bseen_at\b/);
  });
});

describe("no outbox op carries a call's history", () => {
  const HISTORY_OPS = /op:\s*["'`]call\.(start|end|delete|delete-all)["'`]/;

  it("is queued nowhere in the app", () => {
    const offenders = SRC.filter(p => HISTORY_OPS.test(readFileSync(p, "utf8"))).map(p =>
      relative(ROOT, p),
    );
    expect(offenders).toEqual([]);
  });

  it("the calls use cases queue nothing", () => {
    const dir = join(ROOT, "src/core/use-cases/calls");
    for (const file of walk(dir, p => p.endsWith(".ts"))) {
      expect(readFileSync(file, "utf8")).not.toMatch(
        /\.enqueue\s*\(|\boutbox\s*[:.]|OutboxRepository/,
      );
    }
    for (const gone of ["recordCall.ts", "hideCall.ts", "deleteCallHistory.ts"]) {
      expect(existsSync(join(dir, gone))).toBe(false);
    }
  });
});

describe("no synced event or snapshot writes a call's row", () => {
  const dir = join(ROOT, "src/infrastructure/sync/applyHandlers");
  const handlers = walk(dir, p => p.endsWith(".ts"));

  it("has no 1:1 call handlers", () => {
    expect(existsSync(join(dir, "calls.ts"))).toBe(false);
    const all = handlers.map(p => readFileSync(p, "utf8")).join("\n");
    for (const type of [
      "call.started",
      "call.ended",
      "call.answered",
      "call.deleted-all",
      "call.hidden",
    ]) {
      expect(all).not.toContain(`registerHandler("${type}"`);
    }
  });

  it("only closes the row a Space's own join wrote, never makes one", () => {
    for (const path of handlers) {
      const text = readFileSync(path, "utf8");
      // A delete is allowed (a vanished person's calls go, `account.purged`); a
      // write that makes or changes a row is not.
      expect(text).not.toMatch(/(INSERT[\s\S]{0,40}|UPDATE\s+)call_history\b/);
      const uses = Array.from(text.matchAll(/callHistoryRepo\.(\w+)/g)).map(m => m[1]);
      expect(uses.filter(u => u !== "closeActiveLocal")).toEqual([]);
    }
  });

  it("the snapshot carries no history", () => {
    const text = read("src/infrastructure/sync/backfillSnapshot.ts");
    expect(text).not.toMatch(/call_history\b|callHistoryRepo/);
  });
});

describe("no account record kind is a call history", () => {
  it("has none", () => {
    expect(RECORD_KINDS.filter(k => /history/.test(k))).toEqual([]);
  });
});

describe("no server function keeps a call's history", () => {
  // Deleted (call-*) or edited (no call_history left). The group-call
  // functions wait for their rewrite, which drops the read.
  const PENDING_REWRITE = new Set(["group-call-escalate", "group-call-addable"]);

  it("names call_history only in the group-call functions whose rewrite takes it away", () => {
    const dir = join(ROOT, "serverless");
    const offenders = readdirSync(dir)
      .filter(name => existsSync(join(dir, name, "function.go")))
      .filter(name => /\bcall_history/.test(read(`serverless/${name}/function.go`)))
      .filter(name => !PENDING_REWRITE.has(name));
    expect(offenders).toEqual([]);
  });

  it("the deleted 1:1 history functions are gone", () => {
    for (const name of [
      "call-start",
      "call-answer",
      "call-end",
      "call-delete",
      "call-delete-all",
      "call-sweep",
    ]) {
      expect(existsSync(join(ROOT, "serverless", name, "function.go"))).toBe(false);
    }
  });
});

describe("the Calls screen says where the history is kept", () => {
  const screen = read("src/features/calls/screens/CallsScreen.tsx");

  it("in the words of the spec", () => {
    expect(CALL_HISTORY_NOTE_LEAD).toBe("Call history stays on this device.");
    expect(CALL_HISTORY_NOTE_REST).toBe("It is not sent to your other devices or to AnChat.");
    expect(CALL_HISTORY_DELETE_ALL_NOTE).toBe(
      "This removes the history from this device only; there is no other copy.",
    );
  });

  it("in the empty state only, the first sentence bold, style callMetaText", () => {
    expect(screen).toMatch(
      /<Text style=\{\[styles\.callMetaText, styles\.localNote\]\}>\s*<Text style=\{styles\.localNoteLead\}>\{CALL_HISTORY_NOTE_LEAD\}<\/Text> \{CALL_HISTORY_NOTE_REST\}/,
    );
    expect(screen).not.toContain("{hasCalls && localNote}");
    expect(screen.match(/\{localNote\}/g)).toHaveLength(1);
    expect(screen).toMatch(/Call history will appear here<\/Text>\s*\{localNote\}/);
    expect(read("src/features/calls/screens/CallsScreen.styles.ts")).toMatch(
      /localNoteLead:\s*\{\s*fontWeight: "600"/,
    );
  });

  it("in the delete-all confirmation", () => {
    expect(screen).toMatch(/showAlert\(\s*"Delete All Calls",[^)]*CALL_HISTORY_DELETE_ALL_NOTE/);
  });
});
