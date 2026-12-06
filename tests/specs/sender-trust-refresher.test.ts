/**
 * Healing "this device cannot judge that sender yet".
 *
 * The two ways this could go wrong are opposite and both bad: misjudge a genuine
 * new phone because a refresh that could not have seen it already ran, or ask
 * for refreshes forever. The rule between them is clock-free — a device stops
 * being "unverified" and becomes "unlisted" only when a refresh that STARTED
 * after the sighting has FINISHED without placing it — and every test here pins
 * one edge of it.
 */
import {
  SenderTrustRefresher,
  type RosterRefreshResult,
} from "@/infrastructure/sync/SenderTrustRefresher";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";

const PEER = "peer-account";

function harness(
  opts: {
    refresh?: (userId: string) => Promise<void>;
    /** What each refresh found; a roster was read unless said otherwise. */
    result?: () => RosterRefreshResult;
  } = {},
) {
  let now = 0;
  const refreshed: string[] = [];
  const reopened: string[] = [];
  const refresher = new SenderTrustRefresher({
    refresh: async userId => {
      await (
        opts.refresh ??
        (async () => {
          refreshed.push(userId);
        })
      )(userId);
      return opts.result ? opts.result() : { readRoster: true };
    },
    reopen: async userId => {
      reopened.push(userId);
    },
    now: () => now,
  });
  return {
    refresher,
    refreshed,
    reopened,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("SenderTrustRefresher", () => {
  it("gives a device our copy lists as lapsed ONE refresh, and after it a final refusal", async () => {
    // A renewal our copy of the roster predates reads exactly as a lapse: one
    // refresh decides it. After that the answer is "lapsed" — refused, never
    // "not listed yet": two facts, two verdicts.
    const h = harness();
    expect(h.refresher.lapsed(PEER, "ios-a", "2026-12-24T10:00:00.000Z", "lapsed in v3")).toEqual({
      ok: false,
      verdict: "unverified",
      reason: "lapsed in v3",
    });
    await h.refresher.drain();
    expect(h.refreshed).toEqual([PEER]);
    expect(
      h.refresher.lapsed(PEER, "ios-a", "2026-12-24T10:00:00.000Z", "lapsed in v3"),
    ).toMatchObject({
      ok: false,
      verdict: "refused",
    });
  });

  it("gives a later lapse of the same device a refresh of its own", async () => {
    // Keyed on the window our copy lists: the device lapsing again after a
    // renewal is a new question, not the old answer.
    const h = harness();
    h.refresher.lapsed(PEER, "ios-a", "2026-12-24T10:00:00.000Z", "lapsed");
    await h.refresher.drain();
    expect(h.refresher.lapsed(PEER, "ios-a", "2027-03-24T10:00:00.000Z", "lapsed")).toMatchObject({
      verdict: "unverified",
    });
  });

  it("answers the first sighting with a retryable verdict and asks for a refresh", async () => {
    const h = harness();
    expect(h.refresher.unknown(PEER, "ios-new", "not in roster v2")).toEqual({
      ok: false,
      verdict: "unverified",
      reason: "not in roster v2",
    });
    await h.refresher.drain();
    expect(h.refreshed).toEqual([PEER]);
    expect(h.reopened).toEqual([PEER]);
  });

  it("reports it unlisted — not refused — once a refresh begun after the sighting still cannot place it", async () => {
    const h = harness();
    h.refresher.unknown(PEER, "ios-forged", "not in roster v2");
    await h.refresher.drain();

    // The signature was genuine: what it sent is kept, not discarded, and a
    // later roster may yet list it.
    expect(h.refresher.unknown(PEER, "ios-forged", "not in roster v2")).toMatchObject({
      ok: false,
      verdict: "unlisted",
    });
  });

  it("judges a contact afresh once its roster was deleted, and refreshes it again", async () => {
    // A contact removed and re-added a minute later. The
    // verdict from before the removal ("still unknown after a refresh") said
    // "unlisted" about the re-added contact's first message and never asked
    // for the roster again — the new DM waited behind "Loading messages".
    const h = harness();
    h.refresher.unknown(PEER, "*", "no verified roster for the account");
    await h.refresher.drain();
    expect(h.refresher.unknown(PEER, "*", "no verified roster")).toMatchObject({
      verdict: "unlisted",
    });

    // The contact is deleted: its key and roster go, and so does this.
    h.refresher.forget(PEER);

    // Within the old cooldown, on purpose: a refresh before the deletion says
    // nothing about the account after it.
    h.advance(1_000);
    expect(h.refresher.unknown(PEER, "*", "no verified roster")).toMatchObject({
      verdict: "unverified",
    });
    await h.refresher.drain();
    expect(h.refreshed).toEqual([PEER, PEER]);
  });

  it("does not let a refresh from before the forget answer a sighting after it", async () => {
    // Forget used to reset the attempt counters. A refresh
    // still on the wire then finished as attempt 1 while the new sighting had
    // recorded 0 — and the next message read "unlisted" on the strength of an
    // answer from before the contact was re-added.
    const gates: Array<() => void> = [];
    const h = harness({
      refresh: () =>
        new Promise<void>(resolve => {
          gates.push(resolve);
        }),
    });
    h.refresher.unknown(PEER, "*", "no verified roster");
    const running = h.refresher.drain();
    h.refresher.forget(PEER);
    h.refresher.unknown(PEER, "*", "no verified roster");
    // The refresh from before the forget answers; the drain may start the one
    // the new sighting asked for, which is still on the wire.
    gates[0]();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(h.refresher.unknown(PEER, "*", "no verified roster")).toMatchObject({
      verdict: "unverified",
    });
    for (const open of gates.slice(1)) open();
    await running;
  });

  it("does not count a refresh that was already running when the device was first seen", async () => {
    // The refresh in flight was issued before the new phone existed on the
    // roster; its answer says nothing about the phone.
    let release!: () => void;
    const h = harness({
      refresh: () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
    });
    h.refresher.unknown(PEER, "ios-a", "reason");
    const running = h.refresher.drain();
    // Sighted while the first refresh is still on the wire.
    h.refresher.unknown(PEER, "ios-b", "reason");
    release();
    await running;

    expect(h.refresher.unknown(PEER, "ios-b", "reason")).toMatchObject({ verdict: "unverified" });
    expect(h.refresher.unknown(PEER, "ios-a", "reason")).toMatchObject({ verdict: "unlisted" });
  });

  it("does not count a refresh that failed", async () => {
    const h = harness({
      refresh: async () => {
        throw new Error("offline");
      },
    });
    h.refresher.unknown(PEER, "ios-new", "reason");
    await h.refresher.drain();

    expect(h.refresher.unknown(PEER, "ios-new", "reason")).toMatchObject({ verdict: "unverified" });
    expect(h.reopened).toEqual([]);
  });

  it("refreshes an account at most once per cooldown, and again after it", async () => {
    let calls = 0;
    const h = harness({
      refresh: async () => {
        calls += 1;
        throw new Error("offline");
      },
    });
    h.refresher.request(PEER);
    await h.refresher.drain();
    h.refresher.request(PEER);
    await h.refresher.drain();
    expect(calls).toBe(1);

    h.advance(30_000);
    await h.refresher.drain();
    expect(calls).toBe(2);
  });

  it("does not ask again for an account whose keys are not served to us", async () => {
    let calls = 0;
    const h = harness({
      refresh: async () => {
        calls += 1;
        throw new NoSharedConversationError(PEER);
      },
    });
    h.refresher.request(PEER);
    await h.refresher.drain();
    h.advance(30_000);
    await h.refresher.drain();
    // MUTATION: keeping it pending asks a stranger's roster every 30 s, forever.
    expect(calls).toBe(1);
    // A new reason to ask asks again.
    h.refresher.request(PEER);
    await h.refresher.drain();
    expect(calls).toBe(2);
  });

  it("runs work registered for an account once, after its next successful refresh", async () => {
    const h = harness();
    let runs = 0;
    h.refresher.after(PEER, "group:g1", async () => {
      runs += 1;
    });
    h.refresher.after(PEER, "group:g1", async () => {
      runs += 1;
    }); // same key collapses
    h.refresher.request(PEER);
    await h.refresher.drain();
    expect(runs).toBe(1);

    h.advance(30_000);
    h.refresher.request(PEER);
    await h.refresher.drain();
    expect(runs).toBe(1);
  });

  it("reopens and re-runs waiting work on a wake, without asking the network", async () => {
    // A session with the sender landed: what their device wrote after its
    // handshake can open now. Nothing about their roster changed.
    const h = harness();
    let pulled = 0;
    h.refresher.after(PEER, "group:g1", async () => {
      pulled += 1;
    });
    h.refresher.wake(PEER);
    await h.refresher.drain();
    expect(h.refreshed).toEqual([]);
    expect(h.reopened).toEqual([PEER]);
    expect(pulled).toBe(1);
  });

  it("follows a wake up once per drain, however often its own follow-up wakes it again", async () => {
    // A follow-up can land a session and so wake the same account; a gateway
    // that keeps serving what causes that must not keep one drain alive.
    let runs = 0;
    const refresher: SenderTrustRefresher = new SenderTrustRefresher({
      refresh: async () => ({ readRoster: true }),
      reopen: async userId => {
        runs += 1;
        refresher.wake(userId);
      },
      now: () => 0,
    });
    refresher.wake(PEER);
    await refresher.drain();
    expect(runs).toBe(1);
    // The repeat waits for the next drain rather than being lost.
    await refresher.drain();
    expect(runs).toBe(2);
  });

  it("does not let a wake stand in for a refresh in the unlisted rule", async () => {
    // "Unlisted" means a refresh begun after the sighting could not place the
    // device. A wake refreshed nothing, so it proves nothing.
    const h = harness({
      refresh: async () => {
        throw new Error("offline");
      },
    });
    h.refresher.unknown(PEER, "ios-new", "reason");
    h.refresher.wake(PEER);
    await h.refresher.drain();
    expect(h.refresher.unknown(PEER, "ios-new", "reason")).toMatchObject({
      verdict: "unverified",
    });
  });

  it("comes back for a refresh held by its cooldown, without waiting for another sync", async () => {
    // Our own roster change is reviewed through here and has no other trigger.
    const h = harness();
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    h.refresher.request(PEER);
    await h.refresher.drain();
    // Asked again inside the cooldown; the drain the request schedules finds
    // nothing due yet.
    h.refresher.request(PEER);
    jest.advanceTimersByTime(0);
    await flush();
    expect(h.refreshed).toEqual([PEER]);

    // No drain from outside: only the refresher's own timer can run it now.
    h.advance(30_000);
    jest.advanceTimersByTime(30_000);
    await flush();
    expect(h.refreshed).toEqual([PEER, PEER]);
  });

  it("does nothing more once stopped", async () => {
    const h = harness();
    h.refresher.request(PEER);
    h.refresher.wake(PEER);
    h.refresher.stop();
    await h.refresher.drain();
    h.refresher.request(PEER);
    jest.advanceTimersByTime(60_000);
    await h.refresher.drain();
    expect(h.refreshed).toEqual([]);
    expect(h.reopened).toEqual([]);
  });

  it("keeps an account's judgements apart from another's", async () => {
    const h = harness();
    h.refresher.unknown(PEER, "ios-x", "reason");
    await h.refresher.drain();
    expect(h.refresher.unknown("other-account", "ios-x", "reason")).toMatchObject({
      verdict: "unverified",
    });
  });

  describe("a refresh that read no roster says nothing about a device", () => {
    const none = (why: string) => (): RosterRefreshResult => ({ readRoster: false, why });

    it.each(["refused: bad link", "not-yet: v4", "absent", "skipped: anchor changed"])(
      "does not promote the sender to unlisted after '%s'",
      async why => {
        const h = harness({ result: none(why) });
        h.refresher.unknown(PEER, "ios-new", "not in roster v2");
        await h.refresher.drain();
        // MUTATION: `finished` set for any refresh that did not throw — the sender is "unlisted"
        // on the strength of an answer that read no roster.
        expect(h.refresher.unknown(PEER, "ios-new", "not in roster v2")).toMatchObject({
          verdict: "unverified",
        });
      },
    );

    it("reopens nothing after it and keeps the work registered for the next refresh", async () => {
      let found: RosterRefreshResult = { readRoster: false, why: "refused" };
      const h = harness({ result: () => found });
      const ran: string[] = [];
      h.refresher.after(PEER, "k", async () => void ran.push("k"));
      h.refresher.request(PEER);
      await h.refresher.drain();
      // MUTATION: the follow-up runs for a refresh that read nothing — a reopen that finds the
      // sender unverified again and asks again, every cooldown, for as long as the gateway refuses.
      expect(h.reopened).toEqual([]);
      expect(ran).toEqual([]);

      found = { readRoster: true };
      h.advance(60_000);
      h.refresher.request(PEER);
      await h.refresher.drain();
      expect(h.reopened).toEqual([PEER]);
      expect(ran).toEqual(["k"]);
    });

    it("does not turn the refresh into a loop: nothing is queued again by the answer itself", async () => {
      const h = harness({ result: none("absent") });
      h.refresher.unknown(PEER, "ios-new", "reason");
      await h.refresher.drain();
      h.advance(120_000);
      await h.refresher.drain();
      expect(h.refreshed).toEqual([PEER]);
    });
  });

  describe("recheck: a sender left unlisted is asked about once more", () => {
    it("takes the sighting again, so ONE fresh refresh decides, and then it is unlisted again", async () => {
      const h = harness();
      h.refresher.unknown(PEER, "ios-a", "not in roster v2");
      await h.refresher.drain();
      expect(h.refresher.unknown(PEER, "ios-a", "not in roster v2")).toMatchObject({
        verdict: "unlisted",
      });

      h.advance(60_000);
      h.refresher.recheck(PEER);
      // MUTATION: the sighting not renewed — "unlisted" is answered at once and nothing is asked.
      expect(h.refresher.unknown(PEER, "ios-a", "not in roster v2")).toMatchObject({
        verdict: "unverified",
      });
      await h.refresher.drain();
      expect(h.refreshed).toEqual([PEER, PEER]);
      expect(h.refresher.unknown(PEER, "ios-a", "not in roster v2")).toMatchObject({
        verdict: "unlisted",
      });
      await h.refresher.drain();
      // One refresh per recheck, not a loop.
      expect(h.refreshed).toEqual([PEER, PEER]);
    });

    it("asks nothing for an account it has no unlisted sighting of", async () => {
      const h = harness();
      h.refresher.recheck(PEER);
      await h.refresher.drain();
      expect(h.refreshed).toEqual([]);
    });

    it("leaves a lapsed device's final answer alone", async () => {
      const h = harness();
      h.refresher.lapsed(PEER, "ios-a", "2026-12-24T10:00:00.000Z", "lapsed in v3");
      await h.refresher.drain();
      h.advance(60_000);
      h.refresher.recheck(PEER);
      await h.refresher.drain();
      expect(h.refreshed).toEqual([PEER]);
      expect(
        h.refresher.lapsed(PEER, "ios-a", "2026-12-24T10:00:00.000Z", "lapsed in v3"),
      ).toMatchObject({ verdict: "refused" });
    });
  });
});

describe("a sender judged before a relation with it existed", () => {
  /** A refresh that finds no relation until `related` is set, then reads the roster. */
  function joinRequester() {
    const state = { related: false, calls: 0 };
    const h = harness({
      refresh: async () => {
        state.calls += 1;
        if (!state.related) throw new NoSharedConversationError(PEER, "no-relation");
      },
    });
    return { h, state };
  }

  it("is read again the moment the relation appears, its cooldown set aside, and what waited is reopened", async () => {
    const { h, state } = joinRequester();
    // The requester's grant arrives before its request is applied: the device is unknown, the
    // refresh finds no relation and asks nothing.
    expect(h.refresher.unknown(PEER, "rq-1", "not in roster")).toMatchObject({
      verdict: "unverified",
    });
    await h.refresher.drain();
    expect(state.calls).toBe(1);
    expect(h.reopened).toEqual([]);
    // A second later the request is applied: the relation exists.
    h.advance(1_000);
    state.related = true;
    h.refresher.relationArrived(PEER);
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    // MUTATION: left to the cooldown — nothing is read for another 29 seconds.
    expect(state.calls).toBe(2);
    // The mail that waited is taken and judged again.
    expect(h.reopened).toEqual([PEER]);
  });

  it("is a read ahead even with nothing waiting: the requester's card finds its roster held", async () => {
    const { h, state } = joinRequester();
    state.related = true;
    h.refresher.relationArrived(PEER);
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    expect(state.calls).toBe(1);
  });

  it("a participant change asks again every sender that found no relation, at once", async () => {
    const { h, state } = joinRequester();
    h.refresher.unknown(PEER, "rq-1", "not in roster");
    await h.refresher.drain();
    // The relation came by a road that names nobody (a membership, a request accepted).
    h.advance(1_000);
    state.related = true;
    h.refresher.relationsMayHaveChanged();
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    // MUTATION: the set not kept — the mail waits for the next connect.
    expect(state.calls).toBe(2);
    expect(h.reopened).toEqual([PEER]);
    // Asked once: it is no longer waiting.
    h.refresher.relationsMayHaveChanged();
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    expect(state.calls).toBe(2);
  });

  it("the server's refusal and a closed door are not waited on as a missing relation", async () => {
    const calls: string[] = [];
    const h = harness({
      refresh: async userId => {
        calls.push(userId);
        throw new NoSharedConversationError(
          userId,
          userId === "contact" ? "no-open-door" : "server-refused",
        );
      },
    });
    h.refresher.request(PEER);
    h.refresher.request("contact");
    await h.refresher.drain();
    h.advance(30_000);
    // MUTATION: every refusal kept — a participant change asks the server again for a stranger.
    h.refresher.relationsMayHaveChanged();
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    expect(calls.sort()).toEqual(["contact", PEER].sort());
    // The door's own road is unchanged.
    h.refresher.doorArrived("contact");
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    expect(calls.filter(c => c === "contact")).toHaveLength(2);
  });

  it("asks nothing once the stack has stopped", async () => {
    const { h, state } = joinRequester();
    await h.refresher.stop();
    h.refresher.relationArrived(PEER);
    await jest.runOnlyPendingTimersAsync();
    await h.refresher.drain();
    expect(state.calls).toBe(0);
  });
});
