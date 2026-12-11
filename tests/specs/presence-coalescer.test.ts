/**
 * One `presence.update` per actual change.
 *
 * After an app unlock about twelve calls left within a few seconds: AppState
 * edges, the effect that owns them re-keying as the account went live, a
 * reconnect, the heartbeat — each sent on its own. Presence is one fact per
 * device, so every trigger now only REQUESTS a status from a coalescer: last
 * value wins, one delivery at a time, nothing sent that peers already hold
 * (except by a trigger that exists to say it again).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PresenceCoalescer, type PresenceStatus } from "@/shared/presenceCoalescer";
import { UserRepository } from "@/data/repositories/UserRepositories";
import { updatePresence } from "@/core/use-cases/settings";
import { makeTestDb } from "../helpers/sqlite";

const SETTLE_MS = 1500;

/** Timers the spec advances by hand: no real waiting, no flakiness. */
class ManualTimers {
  private now = 0;
  private next = 1;
  private pending = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (handle: unknown) => {
    this.pending.delete(handle as number);
  };
  advance(ms: number) {
    this.now += ms;
    for (const [id, t] of [...this.pending]) {
      if (t.at <= this.now) {
        this.pending.delete(id);
        t.fn();
      }
    }
  }
}

/** A deliverer the spec holds open, so "during a flight" is a real state. */
function harness(options: { holdFirst?: boolean; ok?: () => boolean } = {}) {
  const timers = new ManualTimers();
  const sent: PresenceStatus[] = [];
  let live = 0;
  let maxLive = 0;
  const releases: Array<() => void> = [];
  let held = !!options.holdFirst;
  const deliver = async (status: PresenceStatus) => {
    sent.push(status);
    live++;
    maxLive = Math.max(maxLive, live);
    if (held) {
      held = false;
      await new Promise<void>(resolve => releases.push(resolve));
    }
    live--;
    return options.ok ? options.ok() : true;
  };
  const coalescer = new PresenceCoalescer(deliver, SETTLE_MS, timers);
  return {
    coalescer,
    timers,
    sent,
    maxLive: () => maxLive,
    release: () => releases.shift()?.(),
    /** Let the settle window pass and everything it started finish. */
    async settle() {
      timers.advance(SETTLE_MS);
      await coalescer.idle();
    },
  };
}

describe("a burst of the same state is one update", () => {
  it("twelve ONLINE requests inside one window send one update", async () => {
    const h = harness();
    for (let i = 0; i < 12; i++) h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE"]);
  });

  it("nothing is sent before the window passes", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    h.timers.advance(SETTLE_MS - 1);
    await h.coalescer.idle();
    expect(h.sent).toEqual([]);
  });

  it("the same state asked again after it was delivered is not sent again", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    for (let i = 0; i < 5; i++) {
      h.coalescer.request("ONLINE");
      await h.settle();
    }
    expect(h.sent).toEqual(["ONLINE"]);
  });

  it("a reassert (heartbeat, reconnect) sends the state again", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    h.coalescer.request("ONLINE", { reassert: true });
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "ONLINE"]);
  });

  it("a plain request in the same window does not cancel a reassert", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    h.coalescer.request("ONLINE", { reassert: true });
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "ONLINE"]);
  });
});

describe("last value wins, one delivery at a time", () => {
  it("inside one window only the last status asked for is sent", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    h.coalescer.request("OFFLINE");
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE"]);
  });

  it("a change during a flight sends the LAST value once, after it", async () => {
    const h = harness({ holdFirst: true });
    h.coalescer.request("ONLINE");
    h.timers.advance(SETTLE_MS); // the ONLINE is now in the air
    expect(h.sent).toEqual(["ONLINE"]);

    h.coalescer.request("OFFLINE");
    h.coalescer.request("ONLINE");
    h.coalescer.request("OFFLINE");
    h.coalescer.request("OFFLINE");
    h.timers.advance(SETTLE_MS);
    expect(h.sent).toEqual(["ONLINE"]); // nothing overtakes the flight

    h.release();
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE"]);
    expect(h.maxLive()).toBe(1);
  });

  it("a change that is undone during a flight sends nothing more", async () => {
    const h = harness({ holdFirst: true });
    h.coalescer.request("ONLINE");
    h.timers.advance(SETTLE_MS);
    h.coalescer.request("OFFLINE");
    h.coalescer.request("ONLINE");
    h.timers.advance(SETTLE_MS);
    h.release();
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE"]);
  });

  it("never two deliveries at once, however the requests interleave", async () => {
    const h = harness({ holdFirst: true });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.request("OFFLINE");
    h.coalescer.request("ONLINE", { reassert: true });
    h.timers.advance(SETTLE_MS);
    h.release();
    await h.coalescer.idle();
    expect(h.maxLive()).toBe(1);
    expect(h.sent[h.sent.length - 1]).toBe("ONLINE");
  });
});

describe("OFFLINE is never held back", () => {
  it("an urgent OFFLINE (background) leaves without waiting for the window", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    h.coalescer.request("OFFLINE", { urgent: true });
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE"]);
  });

  it("a background peek (OFFLINE then ONLINE) is OFFLINE, then one ONLINE", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    h.coalescer.request("OFFLINE", { urgent: true });
    await h.coalescer.idle();
    h.coalescer.request("ONLINE");
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE", "ONLINE"]);
  });
});

describe("what peers hold is what was DELIVERED", () => {
  it("a withheld or failed update is not remembered as delivered", async () => {
    let ok = false;
    const h = harness({ ok: () => ok });
    h.coalescer.request("ONLINE");
    await h.settle();
    ok = true;
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "ONLINE"]);
  });

  it("forget() makes the next request send even if the state was delivered before", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    h.coalescer.forget();
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "ONLINE"]);
  });

  it("cancelPending() drops a request still waiting out its window", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    h.coalescer.cancelPending();
    await h.settle();
    expect(h.sent).toEqual([]);
  });
});

describe("the triggers only request, they never send", () => {
  const src = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");
  const hook = src("src/shared/hooks/usePresenceManager.ts");
  // The triggers' rules moved out of the hook into the lifecycle, so
  // the hook can be thin and the rule runnable without a renderer.
  const lifecycle = src("src/shared/presenceLifecycle.ts");

  it("no trigger calls updatePresence itself — only the sender's deliverer does", () => {
    // MUTATION: a trigger (AppState, heartbeat, reconnect, initial, the Ghost
    // Trail toggle) that calls updatePresence itself is a second sender again,
    // outside the coalescing, and `delivered` stops being true.
    expect(hook).not.toContain("updatePresence");
    expect(lifecycle).not.toContain("updatePresence");
    expect(src("src/features/settings/hooks/useSettingsFlow.ts")).not.toMatch(/updatePresence\(/);
    expect(src("src/shared/presenceSender.ts").match(/await updatePresence\(/g)).toHaveLength(1);
  });

  it("the effect reads where the app IS before it asks for the initial status", () => {
    // Read at each ask, never a copy kept by a listener (`appStanding`, the app's standing).
    const readsNow = hook.indexOf('foreground: () => appStanding() === "front"');
    const asksInitial = hook.indexOf("lifecycle.start()");
    expect(readsNow).toBeGreaterThan(-1);
    expect(asksInitial).toBeGreaterThan(readsNow);
  });

  it("the Ghost Trail toggle asks the device's coalescer: urgent, and ONLINE as a reassert", () => {
    const flow = src("src/features/settings/hooks/useSettingsFlow.ts");
    expect(flow).toContain("presenceFor(userId).request(");
    expect(flow).toMatch(/urgent: true,\s*reassert: true/);
  });

  it("every trigger goes through presence.request, background as urgent, heartbeat and reconnect as reassert", () => {
    expect(lifecycle).toContain('this.deps.presence.request("OFFLINE", { urgent: true })');
    expect(lifecycle.match(/\{ reassert: true \}/g)).toHaveLength(2);
    expect(hook).toContain("lifecycle.backgrounded()");
    expect(hook).toContain("lifecycle.heartbeat()");
    expect(hook).toContain("lifecycle.reconnected()");
  });
});

describe("updatePresence says whether the ping reached the server", () => {
  const deps = (invoke: (op: string, payload: unknown) => Promise<unknown>) => {
    const db = makeTestDb();
    db.raw
      .prepare(
        `INSERT INTO users (user_id, username, is_active, status, created_at, updated_at)
         VALUES ('u1', 'me', 1, 'OFFLINE', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    const tx = db.tx();
    return {
      close: () => db.close(),
      deps: {
        db: { runInTransaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) } as never,
        userRepo: new UserRepository(db),
        rpc: { invoke },
      },
    };
  };

  it("published when the server accepted it — presence.set, the status alone", async () => {
    const calls: Array<[string, unknown]> = [];
    const t = deps(async (op, payload) => {
      calls.push([op, payload]);
      return { status: "ONLINE" };
    });
    expect(await updatePresence({ userId: "u1", status: "ONLINE" }, t.deps)).toBe("published");
    // The old presence.update had no function left and every
    // ping waited out its timeout. MUTATION: the old op or payload put back.
    expect(calls).toEqual([["presence.set", { status: "ONLINE" }]]);
    t.close();
  });

  it("publish_failed when the call throws", async () => {
    const failing = deps(async () => {
      throw new Error("not connected");
    });
    expect(await updatePresence({ userId: "u1", status: "ONLINE" }, failing.deps)).toBe(
      "publish_failed",
    );
    failing.close();
  });
});
