/**
 * An account the operator suspended, as this device holds it.
 *
 *   - the client's mirror of the server's open list (`SUSPENSION_OPEN_FUNCTIONS`)
 *     is `oh.OpOpenToSuspended`, function for function, and so are the payload
 *     judgements and the report kinds;
 *   - the predicate is one: no server file but suspension.go spells it;
 *   - the outbox HOLDS a gated write while the local row holds, never an open
 *     one, never a delivery-plane one, never a leave; an open write is not held
 *     behind a gated one of the same key; the lift (or `until` passing) frees them;
 *   - `ACCOUNT_SUSPENDED` from the server is a WAIT (no attempt, nothing undone);
 *   - the row is laid by its seq, from the events and from the snapshot.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  AccountSuspensionRepository,
  clearSuspensionUpTo,
  layReinstated,
  laySuspension,
  reinstatedEventOf,
  snapshotSuspensionOf,
  suspendedEventOf,
} from "@/data/repositories/AccountSuspensionRepository";
import {
  NOT_ROUTER_OPS,
  SUSPENSION_OPEN_FUNCTIONS,
  SUSPENSION_PAYLOAD_FUNCTIONS,
  functionOf,
  isGatedWhileSuspended,
} from "@/shared/suspensionOps";
import { REPORT_KINDS } from "@/features/reports/reportKinds";
import { ACCOUNT_SUSPENDED_REASON, waitOf } from "@/infrastructure/sync/outboxWait";
import { OutboxWait, RpcError } from "@/infrastructure/sync/types";

const ROOT = join(__dirname, "..", "..");
const SERVERLESS = join(ROOT, "serverless");
const goSource = readFileSync(join(SERVERLESS, "oramahost", "suspension.go"), "utf8");

function goList(fn: string): string[] {
  const body = new RegExp(`func ${fn}\\([a-z]+ string\\) bool \\{([\\s\\S]*?)\\n\\}`).exec(
    goSource,
  );
  if (!body) throw new Error(`${fn} not found`);
  return [...body[1].matchAll(/"([a-z0-9-]+)"/g)].map(m => m[1]).sort();
}

describe("the client holds what the server refuses, and nothing else", () => {
  it("the open list is the server's, function for function", () => {
    // MUTATION: an op opened on the server and not here — the outbox holds a write that would land.
    expect([...SUSPENSION_OPEN_FUNCTIONS].sort()).toEqual(goList("OpOpenToSuspended"));
    expect([...SUSPENSION_PAYLOAD_FUNCTIONS].sort()).toEqual(
      goList("OpJudgedByPayloadWhenSuspended"),
    );
  });

  it("the kinds are the server's", () => {
    const kinds = /var ReportKinds = \[\]string\{([^}]*)\}/.exec(goSource)?.[1] ?? "";
    expect([...kinds.matchAll(/"([a-z_]+)"/g)].map(m => m[1])).toEqual([...REPORT_KINDS]);
  });

  it("the predicate is spelled once, in suspension.go", () => {
    const spelled = /lifted_at IS NULL AND \(s?\.?until IS NULL OR/;
    const copies: string[] = [];
    for (const dir of readdirSync(SERVERLESS, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const file of readdirSync(join(SERVERLESS, dir.name))) {
        if (!file.endsWith(".go") || file.endsWith("_test.go")) continue;
        if (dir.name === "oramahost" && file === "suspension.go") continue;
        if (spelled.test(readFileSync(join(SERVERLESS, dir.name, file), "utf8")))
          copies.push(`${dir.name}/${file}`);
      }
    }
    // MUTATION: a reader with its own copy — a lift one reader still reads as held.
    expect(copies).toEqual([]);
  });

  it("no op the outbox calls not the router's is a function behind it", () => {
    const fns = new Set(readdirSync(SERVERLESS));
    for (const op of Object.keys(NOT_ROUTER_OPS))
      expect([op, fns.has(functionOf(op))]).toEqual([op, false]);
    for (const why of Object.values(NOT_ROUTER_OPS)) expect(why.length).toBeGreaterThan(10);
  });

  it("judges the row as the server judges the call", () => {
    expect(isGatedWhileSuspended("message.create", {}, "me")).toBe(true);
    expect(isGatedWhileSuspended("receipt.cursor.update", {}, "me")).toBe(false);
    expect(isGatedWhileSuspended("dm.send", {}, "me")).toBe(false);
    expect(isGatedWhileSuspended("report.create", {}, "me")).toBe(false);
    expect(isGatedWhileSuspended("participant.remove", { target_user_id: "me" }, "me")).toBe(false);
    expect(isGatedWhileSuspended("participant.remove", { target_user_id: "x" }, "me")).toBe(true);
  });
});

describe("the outbox and the suspension", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, "me");
  });
  afterEach(async () => f.close());

  const queue = (op: string, payload: Record<string, unknown> = {}, key = op + Math.random()) =>
    f.db.runInTransaction(tx => outbox.enqueue(tx, { op, idempotency_key: key, payload }));
  const due = async () => (await outbox.peekDue(50)).map(r => r.op).sort();
  const suspend = (until: number | null = null, seq = 5) =>
    f.db.runInTransaction(tx =>
      laySuspension(tx, { user_id: "me", reason: "spam", until, lifted: false, seq }),
    );

  it("holds a gated write while the suspension holds, and frees it at the lift", async () => {
    await queue("message.create", { message_id: "m1" });
    await queue("user-settings.update", { user_id: "me", changes: { theme: "DARK" } });
    await queue("dm.send", { message_id: "d1" });
    await queue("participant.remove", { conversation_id: "g", target_user_id: "me" });
    await queue("participant.remove", { conversation_id: "g", target_user_id: "them" });
    await suspend();
    // MUTATION: the hold dropped — a suspended phone sends every gated write to be refused.
    expect(await due()).toEqual(["dm.send", "participant.remove", "user-settings.update"]);
    expect(await outbox.countDueOrInflight()).toBe(3);
    await f.db.runInTransaction(tx => layReinstated(tx, "me", 6));
    expect(await due()).toEqual(
      [
        "dm.send",
        "message.create",
        "participant.remove",
        "participant.remove",
        "user-settings.update",
      ].sort(),
    );
  });

  it("a suspension whose until has passed holds nothing", async () => {
    await queue("message.create", { message_id: "m1" });
    await suspend(Date.now() - 1000);
    expect(await due()).toEqual(["message.create"]);
  });

  it("an open write is not held behind a gated one of the same key", async () => {
    // The pair code's two writes share a key: a rotation (gated) and the clear (open).
    await queue("user-settings.rotate-stealth-code", { user_id: "me", invite_code_tag: "t" });
    await queue("user-settings.update", { user_id: "me", changes: { invite_code: null } });
    await suspend();
    // MUTATION: BEHIND_OLDER_OF_KEY unchanged — the clear waits for a lift behind a held rotation.
    expect(await due()).toEqual(["user-settings.update"]);
  });

  it("ACCOUNT_SUSPENDED is a wait, named, growing, never a refusal", () => {
    const w = waitOf(
      new RpcError({
        code: "ACCOUNT_SUSPENDED",
        message: "this account is suspended",
        retryable: false,
      }),
      {
        op: "message.create",
        sentCalls: 1,
      },
    );
    expect(w).toBeInstanceOf(OutboxWait);
    expect((w as OutboxWait).reason).toBe(ACCOUNT_SUSPENDED_REASON);
    expect((w as OutboxWait).growing).toBe(true);
  });
});

describe("the suspension's row, laid by its seq", () => {
  let f: LocalDbFixture;
  let repo: AccountSuspensionRepository;
  beforeEach(async () => {
    f = await makeLocalDb();
    repo = new AccountSuspensionRepository(f.db as never);
  });
  afterEach(async () => f.close());

  it("an older word never undoes a newer one", async () => {
    await f.db.runInTransaction(tx =>
      laySuspension(
        tx,
        suspendedEventOf({ user_id: "me", reason: "scam", until: null, server_seq: 5 }),
      ),
    );
    expect(await repo.held("me")).toEqual({ reason: "scam", until: null });
    // The lift at 6, then a snapshot read before it (seq 5, not lifted): stays lifted.
    await f.db.runInTransaction(tx => {
      const r = reinstatedEventOf({ user_id: "me", server_seq: 6 });
      return layReinstated(tx, r.user_id, r.seq);
    });
    await f.db.runInTransaction(tx =>
      laySuspension(
        tx,
        snapshotSuspensionOf({ reason: "scam", until: null, lifted: 0, seq: 5 }, "me"),
      ),
    );
    // MUTATION: a write that ignores the seq — the snapshot suspends a lifted account again.
    expect(await repo.held("me")).toBeNull();
  });

  it("a snapshot's null clears only what it saw", async () => {
    await f.db.runInTransaction(tx =>
      laySuspension(tx, { user_id: "me", reason: "spam", until: null, lifted: false, seq: 9 }),
    );
    await f.db.runInTransaction(tx => clearSuspensionUpTo(tx, "me", 8));
    expect(await repo.held("me")).not.toBeNull();
    await f.db.runInTransaction(tx => clearSuspensionUpTo(tx, "me", 9));
    expect(await repo.held("me")).toBeNull();
  });

  it("a payload that is not the contract's is said, never laid", () => {
    expect(() =>
      suspendedEventOf({ user_id: "me", reason: "rude", until: null, server_seq: 1 }),
    ).toThrow(/report kind/);
    expect(() => suspendedEventOf({ user_id: "me", reason: "spam", server_seq: 1 })).toThrow(
      /until/,
    );
    expect(() => snapshotSuspensionOf({ reason: "spam", until: null, lifted: 0 }, "me")).toThrow(
      /seq/,
    );
  });
});
