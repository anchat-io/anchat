/**
 * A scan of a friend's code waits for the account's relations only while they are on their way
 * (`whenRelationsComing`): at once when they are built, at once "not ready" when nothing brings
 * them (no connection), and the wait ends the moment the connection drops or its deadline passes.
 */
import { StartSocket, whenRelationsComing } from "@/infrastructure/delivery/relationsComing";

function rig(start: { wired?: boolean; coming?: boolean } = {}) {
  const state = { wired: start.wired ?? false, coming: start.coming ?? true, now: 0 };
  const wiredWaiters = new Set<(wired: boolean) => void>();
  const stateWaiters = new Set<() => void>();
  const timers: Array<{ at: number; fn: () => void; off: boolean }> = [];
  const deps = {
    wired: () => state.wired,
    coming: () => state.coming,
    onWired: (settle: (wired: boolean) => void) => {
      wiredWaiters.add(settle);
      return () => wiredWaiters.delete(settle);
    },
    onStateChange: (changed: () => void) => {
      stateWaiters.add(changed);
      return () => stateWaiters.delete(changed);
    },
    now: () => state.now,
    after: (ms: number, fn: () => void) => {
      const t = { at: state.now + ms, fn, off: false };
      timers.push(t);
      return () => {
        t.off = true;
      };
    },
  };
  const wire = () => {
    state.wired = true;
    for (const w of [...wiredWaiters]) w(true);
  };
  const drop = () => {
    state.coming = false;
    for (const s of [...stateWaiters]) s();
  };
  const advance = (ms: number) => {
    state.now += ms;
    for (const t of timers) if (!t.off && t.at <= state.now) t.fn();
  };
  return { deps, wire, drop, advance, wiredWaiters, stateWaiters };
}

const settledNow = async (p: Promise<boolean>): Promise<boolean | "pending"> => {
  let out: boolean | "pending" = "pending";
  void p.then(v => {
    out = v;
  });
  await new Promise(r => setImmediate(r));
  return out;
};

describe("waiting for the relations while they are coming", () => {
  it("built already: at once", async () => {
    const r = rig({ wired: true });
    expect(await settledNow(whenRelationsComing(r.deps, 15_000))).toBe(true);
  });

  it("nothing bringing them (offline): not ready at once, and nothing is waited for", async () => {
    const r = rig({ coming: false });
    // MUTATION: waited for regardless — a scan with no connection spins its whole deadline.
    expect(await settledNow(whenRelationsComing(r.deps, 15_000))).toBe(false);
    expect(r.wiredWaiters.size).toBe(0);
  });

  it("on their way: waited for, and answered when built", async () => {
    const r = rig();
    const p = whenRelationsComing(r.deps, 15_000);
    expect(await settledNow(p)).toBe("pending");
    r.wire();
    expect(await p).toBe(true);
    expect(r.stateWaiters.size).toBe(0);
  });

  it("the connection drops while waiting: not ready at once", async () => {
    const r = rig();
    const p = whenRelationsComing(r.deps, 15_000);
    expect(await settledNow(p)).toBe("pending");
    // MUTATION: the socket's state not followed — the wait runs to its deadline.
    r.drop();
    expect(await settledNow(p)).toBe(false);
    expect(r.wiredWaiters.size).toBe(0);
  });

  it("not built by the deadline: not ready", async () => {
    const r = rig();
    const p = whenRelationsComing(r.deps, 15_000);
    r.advance(14_999);
    expect(await settledNow(p)).toBe("pending");
    r.advance(1);
    expect(await p).toBe(false);
  });
});

describe("whether the start's socket can bring them, by the client's own states", () => {
  it("before the account's start: nothing, whatever the socket says", () => {
    const socket = new StartSocket();
    expect(socket.comingWith("connected")).toBe(false);
    expect(socket.comingWith("connecting")).toBe(false);
  });

  it("open: coming; the start's very first try: coming", () => {
    const socket = new StartSocket();
    socket.begin("disconnected");
    socket.seen("connecting");
    expect(socket.comingWith("connecting")).toBe(true);
    socket.seen("connected");
    expect(socket.comingWith("connected")).toBe(true);
  });

  it("offline: once the first try failed, `reconnecting` and `disconnected` bring nothing", () => {
    const socket = new StartSocket();
    socket.begin("connecting");
    socket.seen("reconnecting");
    // MUTATION: any state but disconnected/revoked counted — the offline client sits here.
    expect(socket.comingWith("reconnecting")).toBe(false);
    socket.seen("disconnected");
    expect(socket.comingWith("disconnected")).toBe(false);
    // The client's next try after a failure: still not the start's first.
    socket.seen("connecting");
    expect(socket.comingWith("connecting")).toBe(false);
    expect(socket.comingWith("revoked")).toBe(false);
  });

  it("a forced reconnect after the socket was open is not a first try", () => {
    const socket = new StartSocket();
    socket.begin("connected");
    socket.seen("connecting");
    expect(socket.comingWith("connecting")).toBe(false);
  });

  it("a start that begins while the socket already failed waits for nothing until it opens", () => {
    const socket = new StartSocket();
    socket.begin("reconnecting");
    expect(socket.comingWith("reconnecting")).toBe(false);
    socket.seen("connected");
    expect(socket.comingWith("connected")).toBe(true);
  });
});
