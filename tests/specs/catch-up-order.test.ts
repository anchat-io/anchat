/**
 * One catch-up for every trigger.
 *
 * A device approved into an account has seeded no cursor: its initial backfill
 * was refused while it was pending. `admitted()` and `sessionBound()` called
 * `fullSync()` at once, so `sync.deltas` replayed the whole 7-day events window
 * from 0 as if it were new, and the snapshot came later (a week-old call shown
 * as missed). The snapshot now comes first, from every trigger.
 */
import fs from "fs";
import path from "path";
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { makeCatchUp } from "@/infrastructure/sync/catchUp";
import { makeSyncState, makeDb, makeEmitter, makeRpc } from "../helpers/sync";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const root = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

/** A real engine whose catch-up is the real `makeCatchUp` over a scripted backfill. */
function build(opts: { backfillIncomplete: boolean; failBackfill?: boolean }) {
  const { emitter } = makeEmitter([]);
  const db = makeDb(emitter);
  const rpc = makeRpc(async () => ({ events: [], latest_seq: 0, has_more: false }));
  const order: string[] = [];
  let incomplete = opts.backfillIncomplete;
  let backfillRuns = 0;
  const engine: SyncEngine = new SyncEngine({
    rpc,
    db,
    syncState: makeSyncState({}),
    emitter,
    deviceId: async () => "ios-this",
    onCaughtUp: async () => undefined,
    catchUp: makeCatchUp({
      backfill: async () => {
        if (!incomplete) return "done" as const;
        backfillRuns += 1;
        order.push("backfill:start");
        await sleep(20);
        if (opts.failBackfill) throw new Error("refused");
        incomplete = false;
        order.push("backfill:end");
        return "done" as const;
      },
      fullSync: async () => {
        order.push("fullSync");
        await engine.fullSync();
      },
      closing: () => false,
    }),
  } as never);
  const deltasAt = () => {
    // The position of the first sync.deltas the engine sent, among the steps.
    return rpc.invoked.findIndex(i => i.op === "sync.deltas");
  };
  return { engine, rpc, order, deltasAt, backfillRuns: () => backfillRuns };
}

describe("a device that is admitted or bound with its backfill incomplete", () => {
  it("runs the backfill before any sync.deltas when admitted", async () => {
    const t = build({ backfillIncomplete: true });
    await t.engine.start();
    t.rpc.hold("DEVICE_PENDING");
    // The refused page that recorded the wait left no delta pass to count.
    const before = t.rpc.invoked.filter(i => i.op === "sync.deltas").length;
    t.engine.admitted();
    await sleep(80);
    await t.engine.stop();
    // MUTATION: admitted() calling this.fullSync() — "fullSync" with no backfill before it.
    expect(t.order.slice(0, 3)).toEqual(["backfill:start", "backfill:end", "fullSync"]);
    expect(t.rpc.invoked.filter(i => i.op === "sync.deltas").length).toBeGreaterThanOrEqual(before);
  });

  it("runs the backfill before the delta pass when the session is bound", async () => {
    const t = build({ backfillIncomplete: true });
    await t.engine.start();
    t.rpc.hold("DEVICE_UNBOUND");
    t.engine.sessionBound();
    await sleep(80);
    await t.engine.stop();
    expect(t.order.slice(0, 3)).toEqual(["backfill:start", "backfill:end", "fullSync"]);
  });

  it("goes straight to the delta pass when the backfill is complete", async () => {
    const t = build({ backfillIncomplete: false });
    await t.engine.start();
    t.rpc.hold("DEVICE_PENDING");
    t.engine.admitted();
    await sleep(40);
    await t.engine.stop();
    expect(t.order).toEqual(["fullSync"]);
  });

  it("names a backfill that failed, and the delta pass still follows", async () => {
    const warn = jest.spyOn(require("@/infrastructure/logger").logger, "warn");
    const catchUp = makeCatchUp({
      backfill: async () => {
        throw new Error("DEVICE_PENDING");
      },
      fullSync: async () => void order.push("fullSync"),
      closing: () => false,
    });
    const order: string[] = [];
    await catchUp();
    expect(order).toEqual(["fullSync"]);
    expect(warn).toHaveBeenCalledWith("sync.catch_up_backfill_failed", {
      error: "DEVICE_PENDING",
    });
  });

  it("names a backfill that ended incomplete", async () => {
    const info = jest.spyOn(require("@/infrastructure/logger").logger, "info");
    await makeCatchUp({
      backfill: async () => "incomplete" as const,
      fullSync: async () => undefined,
      closing: () => false,
    })();
    // MUTATION: the run's answer ignored — the line is never logged.
    expect(info).toHaveBeenCalledWith("sync.catch_up_backfill_incomplete");
  });

  it("reports a failure of a closing stack instead of syncing on", async () => {
    const order: string[] = [];
    await expect(
      makeCatchUp({
        backfill: async () => {
          throw new Error("closed");
        },
        fullSync: async () => void order.push("fullSync"),
        closing: () => true,
      })(),
    ).rejects.toThrow("closed");
    expect(order).toEqual([]);
  });
});

describe("two triggers at once", () => {
  it("run one backfill and each does its delta pass after it", async () => {
    const order: string[] = [];
    let running: Promise<"done" | "incomplete"> | null = null;
    let runs = 0;
    // The shape of runInitialBackfill: the second caller JOINS the run in flight.
    const backfill = () => {
      if (running) return running;
      runs += 1;
      running = (async () => {
        order.push("backfill:start");
        await sleep(20);
        order.push("backfill:end");
        return "done" as const;
      })().finally(() => (running = null));
      return running;
    };
    const catchUp = makeCatchUp({
      backfill,
      fullSync: async () => void order.push("fullSync"),
      closing: () => false,
    });
    await Promise.all([catchUp(), catchUp()]);
    expect(runs).toBe(1);
    expect(order).toEqual(["backfill:start", "backfill:end", "fullSync", "fullSync"]);
  });
});

describe("every trigger goes through the catch-up", () => {
  it("only the catch-up calls fullSync outside the engine", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (/\.(ts|tsx)$/.test(e.name) && /[eE]ngine\.fullSync\(/.test(read(rel)))
          hits.push(rel);
      }
    };
    walk("src");
    // MUTATION: any trigger calling fullSync directly adds a file to this list.
    expect(hits.sort()).toEqual(["src/infrastructure/CompositionRoot.ts"]);
    const composition = read("src/infrastructure/CompositionRoot.ts");
    expect(composition.match(/[eE]ngine\.fullSync\(/g)).toHaveLength(1);
    expect(composition).toMatch(/fullSync: \(\) => syncEngine\.fullSync\(\),\s*closing:/);
  });

  it("holds boot, reconnect, foreground, retry, prekey drain and admission to it", () => {
    const c = read("src/infrastructure/CompositionRoot.ts");
    expect(c).toMatch(/"sync\.reconnect_floor",\s*\(\) => catchUp\(\)/);
    expect(c).toMatch(/"sync\.foreground_full",\s*\(\) => catchUp\(\)/);
    expect(c).toMatch(/"retry\.catch_up",\s*\(\) => catchUp\(\)/);
    expect(c).toMatch(/fullSync: \(\) => catchUp\(\),\s*(?:\/\/[^\n]*\s*)*drainMailbox/);
    expect(c).toMatch(/await catchUp\(\);\s*\/\/ Enable the reconnect/);
    expect(c).toMatch(/onGap: recoverFromSyncGap,\s*catchUp,/);
    expect(read("src/presentation/hooks/useSummaries.ts")).toContain("infra.catchUp()");
    const e = read("src/infrastructure/sync/SyncEngine.ts");
    expect(e).not.toMatch(/this\.fullSync\(\)/);
    expect(e.match(/this\.deps\.catchUp\(\)/g)).toHaveLength(3);
  });

  it("answers a gap with the snapshot's run, so the engine reads the healed topic again", () => {
    const c = read("src/infrastructure/CompositionRoot.ts");
    const recover = c.slice(
      c.indexOf("const recoverFromSyncGap = "),
      c.indexOf("const syncEngine = "),
    );
    // MUTATION: the job not answered (`void lifetime.job(`) — the engine is told
    // of no recovery, and a topic healed by it is read again only at the next
    // reconnect.
    expect(recover).toMatch(/return lifetime\.job\(\s*"sync\.gap_recovery",/);
    expect(recover).toMatch(/await runBackfill\(ownInfra\(\), selfUserId\);/);
  });
  it("answers the records topic's gap with its listing, which moves the topic's cursor", () => {
    const c = read("src/infrastructure/CompositionRoot.ts");
    const recover = c.slice(
      c.indexOf("const recoverFromSyncGap = "),
      c.indexOf("const syncEngine = "),
    );
    // MUTATION: not returned — the engine never reads the records topic again after the heal.
    expect(recover).toMatch(/return accountRecords\.onTopicGap\(topic, prunedThroughSeq\);/);
  });
});
