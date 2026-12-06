/**
 * A DM's chat has no server history and no server topic.
 * An accepted DM with no message yet opened to a loading
 * skeleton that never ended (the window called "nothing held" a gap to fetch,
 * and the fetch is refused for a DM), and the chat kept reloading (it asked the
 * server for `conversation/<dm>`, which the server refuses, at every open).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { planWindow } from "@/presentation/hooks/messageWindow";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const LIVE = { kind: "live" } as const;
const empty = (domain: "author" | "server" | null) =>
  planWindow(null, true, { view: LIVE, lo: Number.MAX_SAFE_INTEGER, hi: null }, domain);

describe("a window that holds nothing", () => {
  it("of a DM ends at the start of what this device holds", () => {
    // MUTATION: "gap" for every domain — an empty DM draws a loading row no
    // fill can end, because a DM's history is on no server.
    expect(empty("author").olderEdge).toBe("start");
    expect(empty("author").newerEdge).toBe("live");
  });

  it("of a group (or a row not held yet) is a gap the newest page fills", () => {
    expect(empty("server").olderEdge).toBe("gap");
    expect(empty(null).olderEdge).toBe("gap");
  });

  it("with a range, the range decides: a DM's rows claim from 0", () => {
    const plan = planWindow({ from: 0, to: 10 }, true, { view: LIVE, lo: 0, hi: null }, "author");
    expect(plan.olderEdge).toBe("start");
  });
});

describe("the chat screen subscribes no server topic for a DM", () => {
  const hook = read("src/features/chats/hooks/useChatSubscriptions.ts");

  it("reads the conversation's domain before subscribing its topic", () => {
    const check = hook.indexOf('seqDomainOf(conv) === "author"');
    const subscribe = hook.indexOf(".subscribeTopic(conversationTopic");
    // MUTATION: the subscribe made before (or without) the check — the server
    // refuses `conversation/<dm>` at every open and the chat keeps reloading.
    expect(check).toBeGreaterThan(-1);
    expect(subscribe).toBeGreaterThan(check);
    expect(hook.match(/\.subscribeTopic\(conversationTopic/g)).toHaveLength(1);
  });

  it("unsubscribes only what it subscribed", () => {
    expect(hook).toMatch(
      /if \(!topicSubscribed\) return;[\s\S]*unsubscribeTopic\(conversationTopic\)/,
    );
  });
});

describe("an empty DM says so, without a topic to wait for", () => {
  const screen = read("src/features/chats/screens/ChatScreen.tsx");

  it("knows a DM's emptiness from the device", () => {
    // MUTATION: `topicSynced || creationUnsettled` alone — no pull of
    // `conversation/<dm>` ever completes, and an empty DM stays on the
    // skeleton for good.
    expect(screen).toContain(
      'const emptyIsKnown = topicSynced || creationUnsettled || seqDomain === "author";',
    );
  });
});
