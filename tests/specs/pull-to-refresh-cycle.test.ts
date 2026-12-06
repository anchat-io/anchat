/**
 * Pull to refresh always lets go of its dial.
 *
 * The bug (iOS): on the message requests screen a pull left the dial
 * half-drawn at the top for good, and every later pull was ignored. The
 * screen's handler set `refreshing` true, awaited a refresh that resolved at
 * once, and set it false: React batched the two into no change of the prop,
 * so the dial, which only let go when the prop turned false, stayed held.
 *
 * The dial now owns the end of a refresh it starts (`runOwnedRefresh`), and
 * still follows the prop for a refresh the screen drives (`followParent`).
 * The component cannot be rendered in this suite, so the cases drive those
 * two pure pieces through a small model of the dial, and static cases pin
 * that the component uses them and that screen handlers clear their flag in
 * a `finally`.
 *
 * MUTATION: drop the `release()` call from `runOwnedRefresh`, or move it out
 * of the `finally`; the instant and throwing cases fail. Remove a `finally`
 * from a screen's refresh handler; the static case names the file.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  followParent,
  MIN_REFRESH_SHOW_MS,
  runOwnedRefresh,
} from "@/ui/PullToRefresh/refreshCycle";

/** The dial as the iOS component keeps it: held while a refresh runs, and how many refreshes started. */
class Dial {
  held = false;
  started = 0;
  /** The screen's `refreshing` prop as last rendered. */
  prop = false;
  waits: number[] = [];
  errors: unknown[] = [];

  constructor(private onRefresh: () => void | Promise<void>) {}

  /** A pull released past the threshold. Resolves when the refresh the pull started has ended. */
  async pull(): Promise<void> {
    if (this.held) return;
    this.held = true;
    if (this.prop) return;
    this.started += 1;
    await runOwnedRefresh({
      onRefresh: this.onRefresh,
      parentRefreshing: () => this.prop,
      release: () => {
        this.held = false;
      },
      onError: err => this.errors.push(err),
      now: () => 0,
      wait: async ms => {
        this.waits.push(ms);
      },
    });
  }

  /** The screen renders a new `refreshing` prop. */
  render(refreshing: boolean): void {
    this.prop = refreshing;
    const step = followParent(refreshing, this.held);
    if (step === "release") this.held = false;
    else if (step === "hold") this.held = true;
  }
}

describe("pull to refresh lets go of its dial", () => {
  it("an instantly resolving refresh releases the dial, and the next pull starts another", async () => {
    // The screen's true and false were batched: the prop never changed.
    const dial = new Dial(async () => {});
    await dial.pull();
    expect(dial.held).toBe(false);
    await dial.pull();
    expect(dial.started).toBe(2);
    expect(dial.held).toBe(false);
  });

  it("a synchronous handler that returns nothing releases the dial too", async () => {
    const dial = new Dial(() => undefined);
    await dial.pull();
    expect(dial.held).toBe(false);
  });

  it("an instant refresh keeps the spinner up for the minimum time first", async () => {
    const dial = new Dial(async () => {});
    await dial.pull();
    expect(dial.waits).toEqual([MIN_REFRESH_SHOW_MS]);
  });

  it("a slow refresh is not held any longer than it took", async () => {
    let t = 0;
    const waits: number[] = [];
    let released = false;
    await runOwnedRefresh({
      onRefresh: async () => {
        t = 2000;
      },
      parentRefreshing: () => false,
      release: () => {
        released = true;
      },
      now: () => t,
      wait: async ms => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([]);
    expect(released).toBe(true);
  });

  it("a rejecting refresh releases the dial and reports the error", async () => {
    const boom = new Error("offline");
    const dial = new Dial(async () => {
      throw boom;
    });
    await dial.pull();
    expect(dial.held).toBe(false);
    expect(dial.errors).toEqual([boom]);
    await dial.pull();
    expect(dial.started).toBe(2);
  });

  it("a synchronously throwing refresh releases the dial too", async () => {
    const dial = new Dial(() => {
      throw new Error("bad state");
    });
    await expect(dial.pull()).resolves.toBeUndefined();
    expect(dial.held).toBe(false);
    expect(dial.errors).toHaveLength(1);
  });

  it("while the screen still reports a refresh, the dial waits for its prop to turn false", async () => {
    let finish!: () => void;
    const dial = new Dial(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        }),
    );
    const running = dial.pull();
    dial.render(true);
    expect(dial.held).toBe(true);

    // The handler returned, but the screen's own refresh goes on (it did not await it).
    finish();
    await running;
    expect(dial.held).toBe(true);

    dial.render(false);
    expect(dial.held).toBe(false);
    const next = dial.pull();
    expect(dial.started).toBe(2);
    finish();
    await next;
    expect(dial.held).toBe(false);
  });

  it("a refresh the screen starts on its own holds the dial and releases it when it ends", () => {
    const dial = new Dial(async () => {});
    dial.render(true);
    expect(dial.held).toBe(true);
    dial.render(true);
    expect(dial.held).toBe(true);
    dial.render(false);
    expect(dial.held).toBe(false);
  });

  it("a pull during a refresh the screen drives does not start a second one", async () => {
    const dial = new Dial(async () => {});
    dial.render(true);
    await dial.pull();
    expect(dial.started).toBe(0);
    expect(dial.held).toBe(true);
  });

  it("an unchanged false prop does nothing to a dial at rest", () => {
    expect(followParent(false, false)).toBeNull();
    expect(followParent(true, true)).toBeNull();
  });
});

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe("the refresh wiring", () => {
  it("the iOS dial ends its own refresh and follows the screen's prop through the pure pieces", () => {
    const text = readFileSync(join(SRC, "ui/PullToRefresh/PullToRefresh.tsx"), "utf8");
    expect(text).toMatch(/runOwnedRefresh\(\{/);
    expect(text).toMatch(/parentRefreshing: \(\) => refreshingRef\.current/);
    expect(text).toMatch(/followParent\(refreshing, isRefreshing\.value\)/);
    // The old trigger fired and forgot: nothing let go of the dial when the prop did not change.
    expect(text).not.toMatch(/void onRefresh\(\)/);
  });

  it("the spinner fades out as itself and the list keeps its rows while it refreshes", () => {
    const pull = readFileSync(join(SRC, "ui/PullToRefresh/PullToRefresh.tsx"), "utf8");
    // Hidden only once the settle back to rest has finished, never when the refresh ends.
    expect(pull).toMatch(/pull\.value = settle\(0, hideSpinner\)/);
    expect(pull).toMatch(/reduced \|\| isRefreshing\.value \|\| spinning\.value/);
    expect(pull).not.toMatch(/\.finally\(\(\) => setSpinnerShown\(false\)\)/);
    const summaries = readFileSync(join(SRC, "presentation/hooks/useSummaries.ts"), "utf8");
    const refresh = summaries.slice(summaries.indexOf("const refresh = useCallback"));
    expect(refresh.slice(0, refresh.indexOf("}, [load]);"))).toMatch(/await load\(true\)/);
    const list = readFileSync(
      join(SRC, "features/chats/components/ChatListContainer/ChatListContainer.tsx"),
      "utf8",
    );
    expect(list).not.toMatch(/data=\{loading \? \[\]/);
  });

  it("Android shows the spinner for a refresh that ends at once, through the same owned cycle", () => {
    const pull = readFileSync(join(SRC, "ui/PullToRefresh/PullToRefresh.tsx"), "utf8");
    const android = pull.slice(
      pull.indexOf("function PullToRefreshAndroid"),
      pull.indexOf("function PullToRefreshIOS"),
    );
    expect(android).toMatch(/const showing = refreshing \|\| ownRefreshing/);
    expect(android).toMatch(/runOwnedRefresh\(\{/);
    expect(android).toMatch(/<RefreshControl\s+refreshing=\{showing\}/);
    expect(android).toMatch(/if \(showing\) \{/);
  });

  it("every refresh handler that awaits clears its refreshing flag in a finally", () => {
    const files = sources(SRC).map(p => ({
      rel: relative(ROOT, p),
      text: readFileSync(p, "utf8"),
    }));
    const handlers: string[] = [];
    const bad: string[] = [];
    for (const f of files) {
      for (const m of f.text.matchAll(/(set\w*Refreshing)\(true\)/g)) {
        const setter = m[1];
        // The handler's body: up to the end of its useCallback, or the next one.
        const rest = f.text.slice(m.index);
        const end = rest.search(/\n\s*\},\s*\[|\n\s*\}\s*,?\s*\[[^\]]*\]\s*\)/);
        const body = end > 0 ? rest.slice(0, end) : rest;
        if (!/\bawait\b/.test(body)) continue;
        handlers.push(f.rel);
        const cleared = new RegExp(`finally\\s*\\{[^}]*${setter}\\(false\\)`);
        if (!cleared.test(body)) bad.push(f.rel);
      }
    }
    expect(handlers.length).toBeGreaterThanOrEqual(4);
    expect(handlers).toContain("src/features/chats/screens/MessageRequestsScreen.tsx");
    expect(bad).toEqual([]);
  });
});
