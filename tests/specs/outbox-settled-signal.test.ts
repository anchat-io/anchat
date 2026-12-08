/**
 * The header's waiting count and the signal it reads on.
 *
 * - A row settling (SYNCED, refused, parked, discarded) says `outbox_settled` AFTER its write
 *   commits: under a caller's transaction at that commit (a rollback says nothing), without
 *   one as its own transaction.
 * - It is never `outbox_changed`, and the flusher never listens to `outbox_settled`: the
 *   flusher kicks on `outbox_changed`, and a settle is no new work for it.
 * - The count is this account's own user-visible writes: pending, in flight or parked. The
 *   plumbing (hand-overs, uploads, deposit jobs, receipts, keys) never counts.
 * - Unknown is not zero: before the first read the hook answers null and the pill draws no
 *   number.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  OUTBOX_SETTLED_TOPIC,
  OutboxRepository,
  WAITING_TO_SEND_OPS,
} from "@/data/repositories/OutboxRepository";
import { showsWaitingCount } from "@/ui/GlassHeader/headerStatus";
import { waitingRowValue } from "@/features/chats/components/networkStatusRows";
import { useOutboxPendingCount } from "@/presentation/hooks/useOutboxPendingCount";
import { coalescedRead } from "@/presentation/hooks/coalescedRead";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);

const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

let f: LocalDbFixture;
let outbox: OutboxRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(async () => {
  await f.close();
});

let seq = 0;
function row(over: { op?: string; status?: string; terminal?: number; user?: string } = {}) {
  const id = `row-${++seq}`;
  f.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts,
                           enqueued_at, user_id, terminal)
       VALUES (?, ?, ?, '{}', ?, 0, ?, ?, ?)`,
    )
    .run(
      id,
      over.op ?? "message.create",
      id,
      over.status ?? "PENDING",
      new Date().toISOString(),
      over.user ?? "me",
      over.terminal ?? 0,
    );
  return id;
}

function listen(topic: string) {
  const heard: unknown[] = [];
  const off = f.emitter.on(topic, p => heard.push(p));
  return { heard, off };
}

describe("a settle says outbox_settled after its commit", () => {
  it("under the caller's transaction: nothing until the commit, once after it", async () => {
    const id = row();
    const settled = listen(OUTBOX_SETTLED_TOPIC);
    let insideCount = -1;
    await f.db.runInTransaction(async tx => {
      await outbox.markSynced(id, tx);
      insideCount = settled.heard.length;
    });
    // MUTATION: an emit straight from the write (not tx.emit) is heard inside.
    expect(insideCount).toBe(0);
    expect(settled.heard).toHaveLength(1);
  });

  it("a rolled-back settle says nothing", async () => {
    const id = row();
    const settled = listen(OUTBOX_SETTLED_TOPIC);
    await expect(
      f.db.runInTransaction(async tx => {
        await outbox.markFailed(id, "REFUSED", tx);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(settled.heard).toHaveLength(0);
  });

  it("without a transaction, each settling write says it once, after its write", async () => {
    const settled = listen(OUTBOX_SETTLED_TOPIC);
    const statusOf = (id: string) =>
      (
        f.raw.prepare(`SELECT status FROM outbox WHERE outbox_id = ?`).get(id) as
          { status: string } | undefined
      )?.status;
    const a = row();
    const b = row();
    const c = row();
    const d = row();
    const e = row();
    await outbox.markSynced(a);
    expect(statusOf(a)).toBe("SYNCED");
    await outbox.markFailed(b, "REFUSED");
    await outbox.markParked(c, "OUT_OF_ATTEMPTS");
    await outbox.discard(d);
    await outbox.discardTree(e);
    expect(statusOf(d)).toBeUndefined();
    expect(settled.heard).toHaveLength(5);
  });

  it("a settle of no row says nothing", async () => {
    const settled = listen(OUTBOX_SETTLED_TOPIC);
    await outbox.markSynced("no-such-row");
    await outbox.discard("no-such-row");
    expect(settled.heard).toHaveLength(0);
  });

  it("a settle never says outbox_changed (the flusher would kick on it)", async () => {
    const id = row();
    const changed = listen("outbox_changed");
    await outbox.markSynced(id);
    await outbox.markParked(row(), "OUT_OF_ATTEMPTS");
    expect(changed.heard).toHaveLength(0);
  });

  it("the flusher does not listen to outbox_settled", () => {
    const flusher = read("infrastructure/sync/OutboxFlusher.ts");
    // MUTATION: `emitter.on(OUTBOX_SETTLED_TOPIC, …)` (or the literal) in the flusher fails here.
    expect(flusher).not.toMatch(/outbox_settled|OUTBOX_SETTLED_TOPIC/);
    const subscriptions = [...flusher.matchAll(/emitter\.on\(\s*"([^"]+)"/g)].map(m => m[1]);
    // The kick and `onQueued` both listen to `outbox_changed`, and nothing else is heard.
    expect(new Set(subscriptions)).toEqual(new Set(["outbox_changed"]));
  });
});

describe("the waiting count", () => {
  it("counts this account's own writes: pending, in flight and parked", async () => {
    row({ op: "message.create" });
    row({ op: "dm.edit", status: "INFLIGHT" });
    row({ op: "reaction.add", status: "FAILED", terminal: 0 }); // parked
    row({ op: "profile.publish" });
    row({ op: "participant.add" });
    // Not waiting: settled, refused, another account's.
    row({ op: "message.create", status: "SYNCED" });
    row({ op: "message.create", status: "FAILED", terminal: 1 });
    row({ op: "message.create", user: "someone-else" });
    expect(await outbox.countWaitingToSend()).toBe(5);
  });

  it("never counts the plumbing", async () => {
    const plumbing = [
      "archivekey.distribute",
      "attachment.upload",
      "attachment.upload-meta",
      "attachment.claim",
      "avatar.upload",
      "dm.receipt",
      "grp.receipt",
      "dm.control",
      "grp.control",
      "receipt.cursor.update",
      "participant.seen-cursor",
      "door.revoke",
      "roster.publish",
      "prekeys.publish",
      "device-mail.send",
      "nft.reconcile",
    ];
    for (const op of plumbing) {
      expect(WAITING_TO_SEND_OPS).not.toContain(op);
      row({ op });
    }
    expect(await outbox.countWaitingToSend()).toBe(0);
  });
});

describe("unknown is not zero", () => {
  it("the pill and the drawer draw nothing for an unknown count, as for none", () => {
    expect(showsWaitingCount(null)).toBe(false);
    expect(showsWaitingCount(0)).toBe(false);
    expect(showsWaitingCount(2)).toBe(true);
    expect(waitingRowValue(null)).toBeNull();
    expect(waitingRowValue(0)).toBeNull();
    expect(waitingRowValue(3)).toBe("3 ITEMS");
  });

  it("before any read the hook answers null, never 0", () => {
    function Probe() {
      const count = useOutboxPendingCount();
      return React.createElement("span", null, count === null ? "unknown" : String(count));
    }
    // No infra: the render pass runs the hook for real and must say unknown.
    expect(renderToString(React.createElement(Probe))).toContain("unknown");
  });
});

describe("a settle is no catch-up", () => {
  const replaySignals = (emitter: ChangeEmitter) => {
    const heard: unknown[] = [];
    emitter.on("sync_replay_active", p => heard.push(p));
    return heard;
  };

  it("fifty settles in an open batch never raise Updating…", async () => {
    const emitter = new ChangeEmitter();
    const heard = replaySignals(emitter);
    await emitter.runCoalesced(async () => {
      // Both paths a batch buffers on: single emits and a commit's emitMany.
      for (let i = 0; i < 25; i++) emitter.emit(OUTBOX_SETTLED_TOPIC);
      emitter.emitMany(Array.from({ length: 25 }, () => ({ topic: OUTBOX_SETTLED_TOPIC })));
    });
    await new Promise(r => setImmediate(r));
    // MUTATION: counting outbox_settled in countBufferedChanges raises the label here.
    expect(heard).toEqual([]);
  });

  it("twenty changes the sync applied still do", async () => {
    const emitter = new ChangeEmitter();
    const heard = replaySignals(emitter);
    await emitter.runCoalesced(async () => {
      emitter.emitMany(Array.from({ length: 20 }, (_, i) => ({ topic: `messages_changed:${i}` })));
    });
    await new Promise(r => setImmediate(r));
    expect(heard).toEqual([{ active: true }, { active: false }]);
  });
});

describe("every path that deletes queued rows tells the count", () => {
  it("each deleteOutboxRows outside the repository is followed by the settled signal", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) files.push(p);
      }
    };
    walk(SRC);
    let sites = 0;
    for (const file of files) {
      if (file.endsWith(path.join("repositories", "OutboxRepository.ts"))) continue;
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/await deleteOutboxRows\([^;]*;/g)) {
        sites++;
        const after = text.slice(m.index! + m[0].length, m.index! + m[0].length + 300);
        // MUTATION: the wipe's emit removed — an erased chat's rows stay in the count.
        expect({
          file,
          next: /^\s*(\/\/[^\n]*\n\s*)*tx\.emit\(OUTBOX_SETTLED_TOPIC\)/.test(after),
        }).toEqual({
          file,
          next: true,
        });
      }
    }
    expect(sites).toBeGreaterThanOrEqual(2);
  });
});

describe("the count's reads are coalesced", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("a burst of fifty asks is a few reads, and the last begins after the last ask", async () => {
    let reads = 0;
    let lastReadAt = -1;
    const reader = coalescedRead(async () => {
      reads++;
      lastReadAt = Date.now();
    }, 250);
    let lastAskAt = 0;
    for (let i = 0; i < 50; i++) {
      reader.ask();
      lastAskAt = Date.now();
      await jest.advanceTimersByTimeAsync(10);
    }
    await jest.advanceTimersByTimeAsync(1_000);
    // 50 asks over 500 ms: at most one read per 250 ms, plus the first and the trailing one.
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(4);
    expect(lastReadAt).toBeGreaterThanOrEqual(lastAskAt);
    reader.stop();
  });

  it("asks while a read runs are one more read after it, and stop ends it", async () => {
    let release: () => void = () => {};
    let reads = 0;
    const reader = coalescedRead(
      () =>
        new Promise<void>(r => {
          reads++;
          release = r;
        }),
      0,
    );
    reader.ask();
    reader.ask();
    reader.ask();
    expect(reads).toBe(1);
    release();
    await jest.advanceTimersByTimeAsync(1);
    expect(reads).toBe(2);
    reader.stop();
    release();
    reader.ask();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(reads).toBe(2);
  });
});
