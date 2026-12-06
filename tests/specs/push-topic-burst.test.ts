/**
 * On a phone (Seeker): one wake ran `push.topic_pass` three times in 4 s (six Keystore
 * writes) while the wake's notification waited. Each trigger — a headless task's `background`
 * beside every wake, the reconnect's own — queued a WHOLE pass behind the one running. A pass
 * reads everything it acts on when it starts, so a burst of triggers is one pass
 * (`PushTopicKeeper.refresh`), and only a fact the running pass may have read before it changed
 * (a token, the serving account) asks for one pass after it.
 *
 * MUTATIONS (each makes the named cases fail):
 *   - every trigger queues its own pass                → "a burst", "while one runs"
 *   - a token trigger joins the running pass            → "a token change"
 *   - a changed serving account joins the running pass  → "another account"
 */
import { PushTopicKeeper, type PushTokens } from "@/infrastructure/notify/PushTopicKeeper";
import { MAILBOX_A, MAILBOX_B, harness, serve } from "../helpers/pushTopicHarness";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
};

/** The harness with a keeper whose token read can be held: a pass that is running. */
function gated(opts: Parameters<typeof harness>[0] = {}) {
  const h = harness(opts);
  let current: PushTokens = { provider: "fcm", token: "tok-1", voipToken: null };
  const held: Array<() => void> = [];
  let holding = false;
  let started = 0;
  const keeper = new PushTopicKeeper({
    ...h.deps,
    tokens: () => {
      started += 1;
      if (!holding) return Promise.resolve(current);
      // Resolved with the token as it is when the pass READ it.
      const read = current;
      return new Promise(resolve => held.push(() => resolve(read)));
    },
  });
  return {
    h,
    keeper,
    passesStarted: () => started,
    hold: () => {
      holding = true;
    },
    releaseAll: async () => {
      holding = false;
      while (held.length > 0) {
        held.shift()!();
        await flush();
      }
    },
    setToken: (token: string) => {
      current = { provider: "fcm", token, voipToken: null };
    },
  };
}

describe("PushTopicKeeper: one pass per burst of triggers", () => {
  it("a burst: triggers asked before the pass starts are that one pass", async () => {
    const g = gated();
    await serve({ ...g.h, keeper: g.keeper }, g.h.account("acct-a", MAILBOX_A));
    const before = g.passesStarted();
    g.h.take();
    await Promise.all([
      g.keeper.refreshSaid("background"),
      g.keeper.refreshSaid("background"),
      g.keeper.refreshSaid("foreground"),
    ]);
    // MUTATION (a pass per trigger): three passes, three tag tables.
    expect(g.passesStarted() - before).toBe(1);
    expect(g.h.take()).toEqual(["tags"]);
  });

  it("while one runs: keep-alive triggers join it, nothing runs after it", async () => {
    const g = gated();
    await serve({ ...g.h, keeper: g.keeper }, g.h.account("acct-a", MAILBOX_A));
    const before = g.passesStarted();
    g.h.take();
    g.hold();
    const first = g.keeper.refresh("background");
    await flush();
    expect(g.passesStarted() - before).toBe(1);
    const joined = [
      g.keeper.refresh("background"),
      g.keeper.refresh("retry"),
      g.keeper.refresh("foreground"),
    ];
    await flush();
    await g.releaseAll();
    await Promise.all([first, ...joined]);
    // MUTATION (a pass per trigger): four passes started, one after the other.
    expect(g.passesStarted() - before).toBe(1);
    expect(g.h.take()).toEqual(["tags"]);
  });

  it("a token change while one runs: ONE pass after it registers the new token, joined by the rest", async () => {
    const g = gated();
    await serve({ ...g.h, keeper: g.keeper }, g.h.account("acct-a", MAILBOX_A));
    const before = g.passesStarted();
    g.h.take();
    g.hold();
    const first = g.keeper.refresh("background");
    await flush();
    // The running pass read tok-1; the token moves under it.
    g.setToken("tok-2");
    const after = [
      g.keeper.refresh("token"),
      g.keeper.refresh("background"),
      g.keeper.refresh("token"),
    ];
    await g.releaseAll();
    await Promise.all([first, ...after]);
    // MUTATION (a token trigger joins the running pass): tok-2 is registered by nobody.
    expect(g.passesStarted() - before).toBe(2);
    expect(g.h.take()).toEqual(["tags", "register:01:fcm:tok-2", "tags"]);
  });

  it("another account served while one runs: one pass after it serves that account", async () => {
    const g = gated({ onPhone: ["acct-a", "acct-b"] });
    await serve({ ...g.h, keeper: g.keeper }, g.h.account("acct-a", MAILBOX_A));
    g.h.take();
    g.hold();
    const first = g.keeper.refresh("background");
    await flush();
    const b = g.keeper.attach(g.h.account("acct-b", MAILBOX_B));
    await g.releaseAll();
    await Promise.all([first, b.pass]);
    // MUTATION (the serve joins the running pass): acct-b's row is never named.
    expect(g.h.steps).toContain("row:acct-b");
    expect(Object.keys(g.h.state().accounts).sort()).toEqual(["acct-a", "acct-b"]);
  });
});
