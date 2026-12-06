/**
 * A private group's writes travel on the delivery plane's one road: one
 * scheduler, one pipeline, one pool, and no write of a private group calls the
 * RPC client. A static scan of `src/`, comments stripped, so a second road is a
 * failing test rather than a device test.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { GRP_OPS, DELIVERY_OPS, DM_OPS, isDeliveryOp } from "@/infrastructure/delivery/interfaces";
import { DM_UNORDERED, ORDERED_OPS } from "@/infrastructure/sync/outboxOrder";
import { UNVERSIONED } from "@/infrastructure/sync/outboxVersion";

const SRC = resolve(__dirname, "../../src");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}
const code = (p: string) =>
  readFileSync(p, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const sources = files(SRC).map(p => ({ path: relative(SRC, p), text: code(p) }));
const text = (path: string) => sources.find(s => s.path === path)!.text;

describe("one road for a private group's writes", () => {
  it("the delivery ops are the DM ops and the group ops, and nothing else is routed to the scheduler", () => {
    expect([...DELIVERY_OPS]).toEqual([...DM_OPS, ...GRP_OPS]);
    for (const op of GRP_OPS) expect(isDeliveryOp(op)).toBe(true);
    expect(isDeliveryOp("message.create")).toBe(false);
    // MUTATION: the flusher routing by the DM list — a grp.* row is sent as an RPC.
    expect(text("infrastructure/sync/OutboxFlusher.ts")).toMatch(/isDeliveryOp\(row\.op\)/);
    expect(text("infrastructure/sync/OutboxFlusher.ts")).not.toMatch(/isDmOp\(/);
  });

  it("every grp.* op is in FAMILIES or says why it needs no order, and says why no server judges it", () => {
    for (const op of GRP_OPS) {
      // MUTATION: a grp.* op added with neither a family nor a reason.
      expect(ORDERED_OPS.has(op) !== op in DM_UNORDERED).toBe(true);
      expect(typeof UNVERSIONED[op]).toBe("string");
    }
  });

  it("the awaiting-door rule and the retention prune read the delivery ops, not the DM list", () => {
    const repo = text("data/repositories/OutboxRepository.ts");
    expect(repo).toMatch(/DELIVERY_OPS\.map/);
    // A SYNCED group row whose jobs still wait is not pruned from under them.
    expect(repo).toMatch(/outbox_id NOT IN \(SELECT outbox_id FROM deposit_jobs\)/);
  });

  it("only the scheduler and the pool put a deposit on a door", () => {
    const deposits = sources
      .filter(s => /"mailbox\.deposit"/.test(s.text))
      .map(s => s.path)
      .sort();
    // MUTATION: a second sender of `mailbox.deposit` — a road that skips the jitter, the lane and the settle rules.
    expect(deposits).toEqual([
      // A 1:1 call's ring and its end: stored at once, no jitter, no outbox row.
      "calling/delivery/CallOverDoors.ts",
      "infrastructure/delivery/DepositScheduler.ts",
      // The type of the ops a door socket answers.
      "infrastructure/delivery/interfaces.ts",
    ]);
    expect(deposits).toContain("infrastructure/delivery/DepositScheduler.ts");
  });

  it("no planner, applier or wrap of a private group calls the RPC client or a socket of its own", () => {
    for (const path of [
      "core/use-cases/groups/grpPlanners.ts",
      "infrastructure/delivery/groupEventApplier.ts",
      "infrastructure/delivery/groupDeposit.ts",
    ]) {
      // MUTATION: `rpc.invoke("message.create", ...)` in a group planner.
      expect({
        path,
        rpc: /\brpc(Client)?\s*\??\.invoke\(|authRpcInvoke|new WebSocket/.test(text(path)),
      }).toEqual({
        path,
        rpc: false,
      });
    }
  });

  it("the group pipeline and the DM pipeline are one class", () => {
    const pipeline = text("infrastructure/delivery/depositPipeline.ts");
    expect(pipeline).toMatch(/groupOpener/);
    expect(pipeline).toMatch(/applyGroup/);
    expect(sources.filter(s => /class DepositPipeline\b/.test(s.text)).map(s => s.path)).toEqual([
      "infrastructure/delivery/depositPipeline.ts",
    ]);
    expect(sources.filter(s => /class DepositScheduler\b/.test(s.text)).map(s => s.path)).toEqual([
      "infrastructure/delivery/DepositScheduler.ts",
    ]);
  });
});
