/**
 * Topic capabilities: the phone registers and
 * deletes its topics with a cap and nothing else. The caps are the PHONE's, minted 8 at a time
 * under the serving account's session when fewer than 4 have a day of life left; one cap per
 * registration or deletion, oldest first, then discarded whatever it answered. A token holding 16
 * topics (409) is healed by one registration without `shared_token`. A leave's pair is deleted
 * with the caps in stock, or by the next pass of ANY account.
 */
import { capsLow, takeCap, usableCaps } from "@/infrastructure/notify/pushTopicState";
import { NoTopicCapError } from "@/infrastructure/notify/PushTopicKeeper";
import { DAY, HOUR, MAILBOX_A, MAILBOX_B, harness, serve } from "../helpers/pushTopicHarness";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const said = (): string[] => {
  const { logger } = jest.requireMock("@/infrastructure/logger") as {
    logger: Record<string, jest.Mock>;
  };
  return Object.values(logger).flatMap(fn => fn.mock.calls.map(c => c[0] as string));
};

beforeEach(() => {
  const { logger } = jest.requireMock("@/infrastructure/logger") as {
    logger: Record<string, jest.Mock>;
  };
  for (const fn of Object.values(logger)) fn.mockClear();
});

describe("the stock", () => {
  it("one cap per use, oldest first, then gone: never reused, whatever the request answered", async () => {
    const h = harness({ tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" } });
    await serve(h, h.account("acct-a", MAILBOX_A));
    // Two registrations: the two oldest caps of the batch, one each.
    expect(h.capsUsed).toEqual(["cap-1-0", "cap-1-1"]);
    expect(h.state().caps.map(c => c.token)).toEqual([
      "cap-1-2",
      "cap-1-3",
      "cap-1-4",
      "cap-1-5",
      "cap-1-6",
      "cap-1-7",
    ]);
    // A registration that failed spent its cap too: the next one takes the next cap.
    const f = harness({ failRegister: { times: 1 } });
    await serve(f, f.account("acct-a", MAILBOX_A));
    await f.keeper.refresh("retry");
    // MUTATION: a cap put back after a failure — a cap is used twice and the gateway's 5-at-once
    // window is the only thing between the phone and a refusal.
    expect(f.capsUsed).toEqual(["cap-1-0", "cap-1-1"]);
  });

  it("mints 8 when fewer than 4 caps have a day of life left, and not before", async () => {
    const h = harness();
    await serve(h, h.account("acct-a", MAILBOX_A));
    expect(h.steps.filter(x => x.startsWith("mint"))).toEqual(["mint:8"]);
    // 7 caps left, all fresh: no mint for days.
    h.take();
    h.advance(5 * DAY);
    await h.keeper.refresh("foreground");
    expect(h.take()).toEqual(["tags"]);
    // Past 6 days the batch has under a day left: below the low water mark, a mint.
    h.advance(DAY + HOUR);
    await h.keeper.refresh("foreground");
    // MUTATION: minted only when the stock is EMPTY — a phone woken after a week finds every cap
    // expired, and a ring's re-registration waits for a session.
    expect(h.take()).toEqual(["mint:8", "tags"]);
    expect(h.state().caps).toHaveLength(15);
  });

  it("drops expired caps and never spends one in its last minute", () => {
    const now = 10 * DAY;
    const state = {
      v: 2 as const,
      accounts: {},
      deleting: [],
      caps: [
        { id: "0".repeat(32), token: "expired", expiresAtMs: now - 1 },
        { id: "1".repeat(32), token: "last-minute", expiresAtMs: now + 30_000 },
        { id: "2".repeat(32), token: "later", expiresAtMs: now + 2 * DAY },
        { id: "3".repeat(32), token: "soon", expiresAtMs: now + HOUR },
      ],
    };
    expect(usableCaps(state, now).map(c => c.token)).toEqual(["soon", "later"]);
    expect(capsLow(state, now)).toBe(true);
    // MUTATION: the first in the list taken — the expired cap is spent and refused.
    expect(takeCap(state, now)?.token).toBe("soon");
    expect(state.caps.map(c => c.token)).toEqual(["later"]);
    expect(takeCap(state, now)?.token).toBe("later");
    expect(takeCap(state, now)).toBeNull();
  });

  it("a mint that fails is said, and the stock left is used", async () => {
    const h = harness();
    await serve(h, h.account("acct-a", MAILBOX_A));
    h.advance(6 * DAY + HOUR);
    const failing = harness({ failMint: true });
    failing.setStored(JSON.stringify(h.state()));
    failing.advance(6 * DAY + HOUR);
    failing.setTokens({ provider: "fcm", token: "tok-2", voipToken: null });
    await serve(failing, failing.account("acct-a", MAILBOX_A));
    expect(failing.steps).toEqual(["mint:failed", "register:01:fcm:tok-2", "tags"]);
    expect(said()).toContain("push.topic_caps_mint_failed");
  });

  it("no cap at all: the registration is not sent, the pass fails by name and is retried", async () => {
    const h = harness({ failMint: true });
    await serve(h, h.account("acct-a", MAILBOX_A));
    // MUTATION: the request sent without a cap (or with a session) — refused, or the account
    // named beside the token.
    expect(h.steps).toEqual(["mint:failed"]);
    expect(h.capsUsed).toEqual([]);
    expect(said()).toContain("push.topic_no_cap");
    expect(h.timers).toHaveLength(1);
    await expect(h.keeper.refresh("retry")).rejects.toBeInstanceOf(NoTopicCapError);
  });
});

describe("a token that holds 16 topics (409)", () => {
  it("is healed by one registration without shared_token, and the delete entries of that token go", async () => {
    const h = harness({ onPhone: ["acct-a", "acct-b"], tokenFull: { times: 0 } });
    await serve(h, h.account("acct-b", MAILBOX_B));
    // acct-b leaves, its delete fails: its pair waits on the list.
    const failing = harness({ onPhone: ["acct-a"], failRemove: true });
    failing.setStored(JSON.stringify(h.state()));
    await failing.keeper.leave("acct-b", { clear: false });
    expect(failing.state().deleting.map(d => d.kind)).toEqual(["alert"]);
    // acct-a serves; its registration meets a full token.
    const full = harness({ onPhone: ["acct-a"], tokenFull: { times: 1 } });
    full.setStored(JSON.stringify(failing.state()));
    full.take();
    await serve(full, full.account("acct-a", MAILBOX_A));
    // MUTATION: the 409 thrown — the phone is never pushed again until a token change.
    // MUTATION: the eviction registered with shared_token — refused 409 again.
    expect(full.steps.filter(x => x.startsWith("register"))).toEqual([
      "register:01:fcm:tok-1:full",
      "register:01:fcm:tok-1:alone",
    ]);
    // Everything else of that token was evicted: nothing of it is left to delete.
    expect(full.steps.filter(x => x.startsWith("remove"))).toEqual([]);
    expect(full.state().deleting).toEqual([]);
    expect(said()).toContain("push.topic_token_full_healed");
  });

  it("drops only the delete entries of the token that was full", async () => {
    const h = harness({
      onPhone: ["acct-a"],
      tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" },
    });
    h.setStored(
      JSON.stringify({
        v: 2,
        caps: [],
        accounts: {},
        deleting: [
          { secret: "e1".repeat(32), kind: "alert" },
          { secret: "e2".repeat(32), kind: "voip" },
        ],
      }),
    );
    const full = harness({
      onPhone: ["acct-a"],
      tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" },
      tokenFull: { times: 1 },
    });
    full.setStored(JSON.stringify(h.state()));
    await serve(full, full.account("acct-a", MAILBOX_A));
    // MUTATION: every entry dropped — the PushKit token's old topic is never deleted.
    expect(full.steps.filter(x => x.startsWith("remove"))).toEqual(["remove:e2"]);
  });
});

describe("a leave is finished by whoever comes next", () => {
  it("no caps in stock at the leave: the pair waits on the delete list; the next pass of ANOTHER account deletes it", async () => {
    const h = harness({ onPhone: ["acct-a", "acct-b"] });
    await serve(h, h.account("acct-a", MAILBOX_A));
    // Spend the stock: nothing left for the leave.
    const s = h.state();
    s.caps = [];
    h.setStored(JSON.stringify(s));
    h.take();
    expect(await h.keeper.leave("acct-a", { clear: true })).toBe("cleared");
    expect(h.take()).toEqual(["clear:acct-a", "tags"]);
    expect(h.state().deleting.map(d => d.secret.slice(0, 2))).toEqual(["01"]);
    expect(said()).toContain("push.topic_deletes_waiting");
    // acct-b signs in on the phone: its pass mints (its session), registers its own pair, and
    // deletes acct-a's — a DELETE needs only a cap and the secret.
    await serve(h, h.account("acct-b", MAILBOX_B));
    // MUTATION: the delete list tied to the account that left — a clear that never landed would
    // keep the phone pushed for an account nobody is signed in to.
    expect(h.take()).toEqual([
      "mint:8",
      "register:02:fcm:tok-1",
      "row:acct-b",
      "tags",
      "remove:01",
    ]);
    expect(h.state().deleting).toEqual([]);
  });

  it("a pass with no token yet still deletes what is on the list, with the stock", async () => {
    const h = harness({ onPhone: ["acct-a", "acct-b"] });
    await serve(h, h.account("acct-a", MAILBOX_A));
    const s = h.state();
    const stock = s.caps;
    s.caps = [];
    h.setStored(JSON.stringify(s));
    await h.keeper.leave("acct-a", { clear: true });
    const back = h.state();
    back.caps = stock;
    h.setStored(JSON.stringify(back));
    h.setTokens(null);
    h.take();
    await serve(h, h.account("acct-b", MAILBOX_B));
    expect(h.take()).toEqual(["remove:01"]);
  });

  it("a refused delete stops the run and keeps the entry; a gone topic is off the list", async () => {
    const h = harness({
      onPhone: ["acct-a"],
      failRemove: true,
      tokens: { provider: "apns", token: "apns-1", voipToken: "voip-1" },
    });
    await serve(h, h.account("acct-a", MAILBOX_A));
    h.take();
    await h.keeper.leave("acct-a", { clear: false });
    // MUTATION: every entry tried after a refusal — a gateway that refuses burns the whole stock.
    expect(h.take()).toEqual(["tags", "remove:01"]);
    expect(h.state().deleting.map(d => d.kind)).toEqual(["alert", "voip"]);
    expect(h.state().caps).toHaveLength(5);
    expect(said()).toContain("push.topic_delete_failed");
    const ok = harness({ onPhone: ["acct-b"] });
    ok.setStored(JSON.stringify(h.state()));
    ok.deps.gateway.remove = async () => "gone";
    await serve(ok, ok.account("acct-b", MAILBOX_B));
    expect(ok.state().deleting).toEqual([]);
  });
});
