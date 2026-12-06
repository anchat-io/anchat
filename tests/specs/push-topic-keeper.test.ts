/**
 * The phone's push topics (state version 2): ONE PAIR PER ACCOUNT, registered with
 * a topic capability and no session. A pass draws the account's pair, mints caps when the stock is
 * low, registers, names the pair on the account's mailbox row, writes the tag table, and only then
 * deletes what it replaced. A registration is made again at 7 days ± 2, a pair is drawn again at
 * 30 days ± 3 or when the mailbox is replaced, and a provider token change re-registers the SAME
 * secrets. The caps themselves (stock, one per use, the 409 heal, a leave finished by another
 * account) are push-topic-caps.test.ts.
 */
import {
  LEAVE_WAIT_MS,
  PushTopicKeeper,
  RETRY_BACKOFF_MS,
} from "@/infrastructure/notify/PushTopicKeeper";
import {
  PREVIOUS_KEPT_MS,
  REGISTER_EVERY_MS,
  REGISTER_JITTER_MS,
  ROTATE_EVERY_MS,
  ROTATE_JITTER_MS,
  parsePushTopicState,
} from "@/infrastructure/notify/pushTopicState";
import { pushTagOf, pushTopicIdOf } from "@/data/crypto/v2/pushTag";
import {
  DAY,
  HOUR,
  MAILBOX_A,
  MAILBOX_A2,
  MAILBOX_B,
  harness,
  serve,
} from "../helpers/pushTopicHarness";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

describe("PushTopicKeeper: one pair per account, registered with a cap", () => {
  it("first serve: caps minted, the account's pair registered, named on its row with its tag, then the tags", async () => {
    const h = harness();
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    // MUTATION: the row named before the registration — a push between them reaches no topic.
    expect(h.steps).toEqual(["mint:8", "register:01:fcm:tok-1", "row:acct-a", "tags"]);
    const pair = h.state().accounts["acct-a"].pair;
    expect(a.sent[0]).toEqual({
      alert: { topic_id: pushTopicIdOf(pair.alert), provider: "fcm" },
      voip: null,
      tag: pushTagOf(pair.alert, MAILBOX_A),
    });
    expect(h.tagTables.at(-1)).toEqual({ [pushTagOf(pair.alert, MAILBOX_A)]: "acct-a" });
    expect(await h.keeper.accountForTag(pushTagOf(pair.alert, MAILBOX_A))).toBe("acct-a");
  });

  it("a second pass with nothing changed registers nothing and sends no row (the server's budget)", async () => {
    const h = harness();
    await serve(h, h.account("acct-a", MAILBOX_A));
    h.take();
    await h.keeper.refresh("foreground");
    expect(h.steps).toEqual(["tags"]);
  });

  it("two accounts on one phone: each its own pair, its own topic, its own tag", async () => {
    const h = harness({ onPhone: ["acct-a", "acct-b"] });
    const a = h.account("acct-a", MAILBOX_A);
    const b = h.account("acct-b", MAILBOX_B);
    await serve(h, a);
    await serve(h, b);
    // MUTATION: one pair for the phone (the earlier state) — both mailbox rows name one topic, and
    // the push store links the two accounts by it.
    expect(a.sent[0].alert.topic_id).not.toBe(b.sent[0].alert.topic_id);
    const s = h.state();
    expect(s.accounts["acct-a"].pair.alert).not.toBe(s.accounts["acct-b"].pair.alert);
    expect(h.tagTables.at(-1)).toEqual({
      [a.sent[0].tag]: "acct-a",
      [b.sent[0].tag]: "acct-b",
    });
  });

  it("registered again, the SAME secret, once the registration is 7 days ± 2 old: no row, no new tag", async () => {
    const h = harness({ random: 0.5 });
    await serve(h, h.account("acct-a", MAILBOX_A));
    const atMs = h.state().accounts["acct-a"].pair.registered!.atMs;
    expect(h.state().accounts["acct-a"].pair.reregisterAtMs).toBe(atMs + REGISTER_EVERY_MS);
    h.take();
    // (The caps minted at the first serve have less than a day left by then: a mint, its own
    // spec in push-topic-caps.test.ts.)
    const noMint = (steps: string[]) => steps.filter(x => !x.startsWith("mint"));
    h.advance(REGISTER_EVERY_MS - HOUR);
    await h.keeper.refresh("background");
    expect(noMint(h.take())).toEqual(["tags"]);
    h.advance(HOUR);
    await h.keeper.refresh("background");
    // MUTATION: never registered again — Orama forgets the topic at 30 days and the phone is
    // pushed by nobody, said by nothing.
    expect(noMint(h.take())).toEqual(["register:01:fcm:tok-1", "tags"]);
    // The jitter is drawn once per registration, within ± 2 days.
    const early = harness({ random: 0 });
    await serve(early, early.account("acct-a", MAILBOX_A));
    const p = early.state().accounts["acct-a"].pair;
    expect(p.reregisterAtMs - p.registered!.atMs).toBe(REGISTER_EVERY_MS - REGISTER_JITTER_MS);
  });

  it("a token change re-registers the SAME secrets with the new token: no new pair, no row", async () => {
    const h = harness();
    await serve(h, h.account("acct-a", MAILBOX_A));
    const pair = h.state().accounts["acct-a"].pair.alert;
    h.take();
    h.setTokens({ provider: "fcm", token: "tok-2", voipToken: null });
    await h.keeper.refresh("token");
    // MUTATION: a new pair on a token change — a row move and a delete for nothing.
    expect(h.take()).toEqual(["register:01:fcm:tok-2", "tags"]);
    expect(h.state().accounts["acct-a"].pair.alert).toBe(pair);
  });

  it("rotation at 30 days ± 3: the new pair registered → the row names it → the old one deleted; both tags map 48 h", async () => {
    const h = harness();
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    const oldTag = a.sent[0].tag;
    expect(h.state().accounts["acct-a"].pair.rotateAtMs).toBe(1_000_000 + ROTATE_EVERY_MS);
    h.take();
    h.advance(ROTATE_EVERY_MS);
    await h.keeper.refresh("foreground");
    // MUTATION: the old pair deleted before the row names the new one — a push (a ring among
    // them) in that gap reaches no topic. (Why `replaces_topic_secret` is never used.)
    expect(h.take()).toEqual([
      "mint:8",
      "register:02:fcm:tok-1",
      "row:acct-a",
      "tags",
      "remove:01",
    ]);
    const newTag = a.sent[1].tag;
    expect(h.tagTables.at(-1)).toEqual({ [newTag]: "acct-a", [oldTag]: "acct-a" });
    // Past 48 h the old tag no longer maps.
    h.advance(PREVIOUS_KEPT_MS);
    await h.keeper.refresh("foreground");
    expect(h.tagTables.at(-1)).toEqual({ [newTag]: "acct-a" });
    expect(h.state().accounts["acct-a"].previous).toBeNull();
    // The rotation's moment carries its own jitter, ± 3 days.
    const late = harness({ random: 0.999999 });
    await serve(late, late.account("acct-a", MAILBOX_A));
    const p = late.state().accounts["acct-a"].pair;
    expect(p.rotateAtMs - p.drawnMs).toBeGreaterThan(ROTATE_EVERY_MS + ROTATE_JITTER_MS - 1000);
    expect(p.rotateAtMs - p.drawnMs).toBeLessThanOrEqual(ROTATE_EVERY_MS + ROTATE_JITTER_MS);
  });

  it("a rotation whose row never moved deletes the pair it never named, and keeps the named one mapped", async () => {
    const h = harness();
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    const named = h.state().accounts["acct-a"].pair.alert;
    h.advance(ROTATE_EVERY_MS);
    a.pushTopic = async () => {
      throw new Error("socket down");
    };
    await expect(h.keeper.refresh("foreground")).rejects.toThrow("socket down");
    // The row still names the first pair: it is the previous one, not on the delete list.
    let s = h.state();
    expect(s.accounts["acct-a"].previous!.alert).toBe(named);
    expect(s.deleting).toEqual([]);
    // The mailbox replaced before the next pass: a third pair; the second (never named) goes.
    a.mailbox.id = MAILBOX_A2;
    a.pushTopic = async payload => void a.sent.push(payload);
    h.take();
    await h.keeper.refresh("foreground");
    s = h.state();
    expect(h.take()).toEqual(["register:03:fcm:tok-1", "tags", "remove:02", "remove:01"]);
    expect(s.accounts["acct-a"].pair.alert.slice(0, 2)).toBe("03");
    expect(s.deleting).toEqual([]);
  });

  it("the mailbox replaced: a new pair, its tag drawn for the new mailbox", async () => {
    const h = harness();
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    a.mailbox.id = MAILBOX_A2;
    h.take();
    await h.keeper.refresh("foreground");
    // MUTATION: the old pair kept — its tag is the old mailbox's, and the new row's wakes map to
    // nobody.
    expect(h.take()).toEqual(["register:02:fcm:tok-1", "row:acct-a", "tags", "remove:01"]);
    expect(a.sent[1].tag).toBe(pushTagOf(h.state().accounts["acct-a"].pair.alert, MAILBOX_A2));
  });

  it("an iPhone registers a PushKit topic beside the alert one and names both on the row", async () => {
    const h = harness({ tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" } });
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    expect(h.steps).toEqual([
      "mint:8",
      "register:01:apns:apns-1",
      "register:02:apns_voip:voip-1",
      "row:acct-a",
      "tags",
    ]);
    const pair = h.state().accounts["acct-a"].pair;
    expect(a.sent[0].voip).toEqual({ topic_id: pushTopicIdOf(pair.voip!) });
  });

  it("PushKit's token not in JavaScript yet after a launch is no change: no register", async () => {
    const h = harness({ tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" } });
    await serve(h, h.account("acct-a", MAILBOX_A));
    const live = h.state().accounts["acct-a"].pair.alert;
    h.take();
    h.setTokens({ provider: "apns", token: "apns-1", voipToken: null });
    await h.keeper.refresh("foreground");
    // MUTATION: null read as a change — the alert topic re-registered and the PushKit topic left
    // as it was, or a rotation.
    expect(h.take()).toEqual(["tags"]);
    expect(h.state().accounts["acct-a"].pair.alert).toBe(live);
    // When due, both topics are registered again with the known PushKit token.
    h.advance(REGISTER_EVERY_MS);
    await h.keeper.refresh("background");
    expect(h.take().filter(x => x.startsWith("register"))).toEqual([
      "register:01:apns:apns-1",
      "register:02:apns_voip:voip-1",
    ]);
  });

  it("no token yet, or no mailbox yet: nothing is registered or sent", async () => {
    const h = harness();
    h.setTokens(null);
    await serve(h, h.account("acct-a", MAILBOX_A));
    expect(h.steps).toEqual([]);
    h.setTokens({ provider: "fcm", token: "tok-1", voipToken: null });
    const none = h.account("acct-a", MAILBOX_A);
    none.mailboxId = async () => null;
    await serve(h, none);
    expect(h.steps).toEqual([]);
  });

  it("an old state (version 1, one pair for the phone) puts its secrets on the delete list; each account draws its own", async () => {
    const h = harness({ tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" } });
    h.setStored(
      JSON.stringify({
        v: 1,
        current: {
          alert: "e1".repeat(32),
          voip: "e2".repeat(32),
          createdMs: 0,
          registered: { provider: "apns", token: "apns-1", voipToken: "voip-1", atMs: 0 },
        },
        previous: { alert: "e3".repeat(32), voip: null, createdMs: 0, retiredMs: 0, deleted: true },
        rows: { "acct-a": { mailboxId: MAILBOX_A, topicId: "x", provider: "apns" } },
      }),
    );
    await serve(h, h.account("acct-a", MAILBOX_A));
    // MUTATION: the old pair kept as the account's — one topic for every account stays.
    expect(h.steps).toEqual([
      "mint:8",
      "register:01:apns:apns-1",
      "register:02:apns_voip:voip-1",
      "row:acct-a",
      "tags",
      "remove:e1",
      "remove:e2",
    ]);
    expect(h.state().deleting).toEqual([]);
  });

  it("a stored text that is not a topic state is refused by name, never read as no topic", () => {
    expect(() =>
      parsePushTopicState(
        JSON.stringify({
          v: 2,
          caps: [],
          accounts: {
            a: {
              mailboxId: MAILBOX_A,
              named: null,
              previous: null,
              pair: {
                alert: "01".repeat(32),
                voip: null,
                drawnMs: 0,
                rotateAtMs: 0,
                reregisterAtMs: 0,
                // A registration without its time.
                registered: { provider: "fcm", token: "t", voipToken: null },
              },
            },
          },
          deleting: [],
        }),
      ),
    ).toThrow(/not a topic state/);
    expect(() => parsePushTopicState('{"v":3}')).toThrow(/not a topic state/);
  });

  it("refreshWithin: a pass past its budget is said unsettled and never rejects", async () => {
    const h = harness();
    await serve(h, h.account("acct-a", MAILBOX_A));
    expect(await h.keeper.refreshWithin("background", 1000)).toBe("settled");
    const hung = new PushTopicKeeper({
      ...h.deps,
      state: { read: () => new Promise(() => undefined), write: async () => undefined },
      schedule: (run, ms) => {
        const t = setTimeout(run, ms);
        return () => clearTimeout(t);
      },
    });
    hung.attach(h.account("acct-a", MAILBOX_A));
    expect(await hung.refreshWithin("background", 5)).toBe("unsettled");
  });

  it("a failed pass is run again on a backoff while the account serves, and stops once it went through", async () => {
    const h = harness({ failRegister: { times: 2 } });
    const flush = () => new Promise(r => setImmediate(r));
    await serve(h, h.account("acct-a", MAILBOX_A));
    // MUTATION: never retried — a pass that met no network waits for the next foreground.
    expect(h.timers.map(t => t.ms)).toEqual([RETRY_BACKOFF_MS[0]]);
    h.timers[0].run();
    await flush();
    expect(h.timers.map(t => t.ms)).toEqual([RETRY_BACKOFF_MS[0], RETRY_BACKOFF_MS[1]]);
    h.timers[1].run();
    await flush();
    expect(h.steps.filter(x => x.startsWith("register"))).toEqual([
      "register:failed",
      "register:failed",
      "register:01:fcm:tok-1",
    ]);
    expect(h.state().accounts["acct-a"].named).not.toBeNull();
    expect(h.timers).toHaveLength(2);
  });

  it("a retry is cancelled when the account stops serving", async () => {
    const h = harness({ failRegister: { times: 1 } });
    const attached = await serve(h, h.account("acct-a", MAILBOX_A));
    expect(h.timers).toHaveLength(1);
    attached.detach();
    expect(h.timers[0].cancelled).toBe(true);
  });

  it("a leaving account's row is cleared under its session, its tags go, and its pair is deleted", async () => {
    const h = harness({ onPhone: ["acct-a"] });
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    const tag = a.sent[0].tag;
    h.take();
    expect(await h.keeper.leave("acct-a", { clear: true })).toBe("cleared");
    // MUTATION: nothing cleared on a log out — the signed-out account's wakes and rings keep
    // reaching this phone (the cross-account leak). MUTATION: the pair left registered —
    // a clear that never landed would push this phone for 30 days.
    expect(h.take()).toEqual(["clear:acct-a", "tags", "remove:01"]);
    expect(h.state().accounts["acct-a"]).toBeUndefined();
    expect(h.tagTables.at(-1)).toEqual({});
    expect(await h.keeper.accountForTag(tag)).toBeNull();
    // It no longer serves: a pass does nothing for it.
    await h.keeper.refresh("foreground");
    expect(h.steps).toEqual([]);
  });

  it("a clear that cannot land is said; the pair is deleted all the same (it no longer depends on the clear)", async () => {
    const h = harness({ onPhone: ["acct-a"] });
    await serve(
      h,
      h.account("acct-a", MAILBOX_A, async () => {
        throw new Error("socket down");
      }),
    );
    h.take();
    expect(await h.keeper.leave("acct-a", { clear: true })).toBe("clear_failed");
    expect(h.take()).toEqual(["clear:acct-a", "tags", "remove:01"]);
    // A removed device has no session to clear with: its pair is deleted without asking.
    const h2 = harness({ onPhone: ["acct-a"] });
    await serve(h2, h2.account("acct-a", MAILBOX_A));
    h2.take();
    expect(await h2.keeper.leave("acct-a", { clear: false })).toBe("not_served");
    expect(h2.take()).toEqual(["tags", "remove:01"]);
  });

  it("an account no longer on the phone is dropped and its pair deleted; an untellable registry drops none", async () => {
    const h = harness({ onPhone: ["acct-a", "acct-b"] });
    await serve(h, h.account("acct-b", MAILBOX_B));
    await serve(h, h.account("acct-a", MAILBOX_A));
    expect(Object.keys(h.state().accounts).sort()).toEqual(["acct-a", "acct-b"]);
    const h2 = harness({ onPhone: null });
    await serve(h2, h2.account("acct-b", MAILBOX_B));
    await serve(h2, h2.account("acct-a", MAILBOX_A));
    // MUTATION: "could not tell" read as "none" — acct-b's pair deleted under its live row.
    expect(Object.keys(h2.state().accounts).sort()).toEqual(["acct-a", "acct-b"]);
    const h3 = harness({ onPhone: ["acct-a"] });
    await serve(h3, h3.account("acct-b", MAILBOX_B));
    h3.take();
    await serve(h3, h3.account("acct-a", MAILBOX_A));
    // acct-b was forgotten: its tag stops mapping and its topic is deleted.
    expect(Object.keys(h3.state().accounts)).toEqual(["acct-a"]);
    expect(h3.take()).toEqual(["register:02:fcm:tok-1", "row:acct-a", "tags", "remove:01"]);
  });

  it("a sign-out does not wait on a pass that hangs: the leave is said unsettled and runs after it", async () => {
    const h = harness({ hang: true });
    h.keeper.attach(h.account("acct-a", MAILBOX_A));
    await new Promise(r => setImmediate(r));
    const leaving = h.keeper.leave("acct-a", { clear: true });
    await new Promise(r => setImmediate(r));
    const wait = h.timers.find(t => t.ms === LEAVE_WAIT_MS)!;
    // MUTATION: no bound — the sign-out overlay waits for ever behind a gateway that hangs.
    wait.run();
    expect(await leaving).toBe("unsettled");
    h.take();
    await h.keeper.refreshWithin("foreground", 0).catch(() => undefined);
    expect(h.steps).toEqual([]);
  });

  it("logs counts and names only: no secret, cap, topic id, tag or mailbox id", async () => {
    const { logger } = jest.requireMock("@/infrastructure/logger") as {
      logger: Record<string, jest.Mock>;
    };
    for (const fn of Object.values(logger)) fn.mockClear();
    const h = harness({ tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" } });
    const a = h.account("acct-a", MAILBOX_A);
    await serve(h, a);
    h.advance(ROTATE_EVERY_MS);
    await h.keeper.refresh("foreground");
    await h.keeper.leave("acct-a", { clear: true });
    const said = JSON.stringify(Object.values(logger).flatMap(fn => fn.mock.calls));
    const s = h.capsUsed.concat([
      MAILBOX_A,
      a.sent[0].tag,
      a.sent[0].alert.topic_id,
      "01".repeat(32),
    ]);
    for (const secret of s) expect(said).not.toContain(secret);
    void DAY;
  });
});
