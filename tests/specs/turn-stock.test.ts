/**
 * TURN on capabilities.
 *
 * The REAL TurnService over the REAL TurnCapStore on the REAL LocalDb and its migrations
 * (node:sqlite, `turn_caps`, migration 0315); the TURN cap socket is scripted.
 *
 * What this pins:
 *   - credentials are minted on a TURN cap's socket, with the cap's token, never the account's;
 *   - a stock of two, filled when the device starts serving, refilled 30-90 s after a take — never
 *     at the take — and when one ages out;
 *   - a credential is bound to the call that took it: every ask of that call gets it, no other
 *     call ever does, and it serves its call past the stock's 13 h rule;
 *   - a stock credential with less than 13 h left is handed to no new call;
 *   - a cap whose budget is spent passes the mint to the next; a dead cap is retired;
 *   - a cap is passed over by every name the router gives a spent cap (review fix 2, b46): its
 *     last credential's `remaining` 0, `turn_cap_budget`, and `turn_cap_refused` (what a FRESH
 *     socket on a spent cap is answered); a refusal that is not the cap's (`turn_uncounted`,
 *     `turn_not_configured`) ends the mint by its own name and leaves the cap as it was;
 *   - no cap left with budget is `turn_budget_spent`, no cap held at all is `no_turn_cap`: two
 *     facts, two names, and the first is said to the person by name;
 *   - a refusal or an empty stock NEVER gives a configuration: no relay-less ICE; every
 *     configuration is relay-only and every rung TURN.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the stock head handed out unbound             → "one credential per call: never another call's"
 *   - refilled at the take                          → "refills at a random moment 30-90 s after a take, never at it"
 *   - the 13 h rule dropped from the stock          → "a stock credential with less than 13 h left goes to no new call"
 *   - a budget refusal returned as the failure      → "a cap whose budget is spent passes the mint to the next"
 *   - one name for "spent" and "none held"          → "no cap with budget left is turn_budget_spent; none held is no_turn_cap"
 *   - an answer with a stun: rung used              → "an answer that offers anything but TURN is no credential"
 *   - `turn_cap_refused` read as network_error      → "a cap the router answers turn_cap_refused is passed over, never handed back"
 *   - `remaining` ignored                           → "a credential that says its cap has none left passes the cap over"
 *   - iceTransportPolicy other than relay           → "a call's configuration is relay-only, and none exists without TURN"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "fs";
import { join } from "path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { STOCK_SIZE, TurnService } from "@/infrastructure/turn/TurnService";
import { TurnCapStore } from "@/infrastructure/turn/TurnCapStore";
import { TurnUnavailableError, turnFailureText } from "@/infrastructure/turn/types";
import { RpcError } from "@/infrastructure/sync/types";

const H = 3600 * 1000;
const TTL_S = 86_400;

let f: LocalDbFixture;
let minted: number;
/** Per cap token, what its socket answers next (an Error is thrown); default a credential. */
let scripted: Map<string, unknown[]>;
let calls: Array<{ token: string; op: string }>;

beforeEach(async () => {
  f = await makeLocalDb();
  // After the database is open: its open runs on real timers.
  jest.useFakeTimers({ now: 1_763_380_000_000, doNotFake: ["setImmediate", "nextTick"] });
  minted = 0;
  scripted = new Map();
  calls = [];
});
afterEach(async () => {
  jest.useRealTimers();
  await f.close();
});

const credential = () => ({
  username: `${Math.floor(Date.now() / 1000) + TTL_S}:example-ns:${String(minted++).padStart(16, "0")}`,
  password: "p",
  ttl: TTL_S,
  uris: ["turn:relay.example:3478", "turns:relay.example:443"],
  remaining: 15,
});

const refusal = (code: string, reason: string, retryable = false) =>
  new RpcError({ code: code as never, message: reason, retryable, details: { reason } });

const budgetSpent = (retryAfter?: number) =>
  new RpcError({
    code: "RATE_LIMITED",
    message: "turn cap budget",
    retryable: true,
    details: { reason: "turn_cap_budget", ...(retryAfter ? { retry_after: retryAfter } : {}) },
  });

async function seedCaps(n: number, lifeMs = 48 * H) {
  const store = new TurnCapStore({ db: f.db });
  await f.db.runInTransaction(tx =>
    store.insert(
      tx,
      Array.from({ length: n }, (_, i) => ({
        capId: `cap-${i}`,
        token: `token-${i}`,
        // Each a minute apart: cap-0 expires first and is spent first.
        expiresAt: Math.floor((Date.now() + lifeMs + i * 60_000) / 1000),
      })),
      Math.floor(Date.now() / 1000),
    ),
  );
  return store;
}

/** Every pending step settled: the database answers on real ticks, the timers stay fake. */
async function settle() {
  for (let i = 0; i < 30; i++) {
    await jest.advanceTimersByTimeAsync(0);
    await new Promise(r => setImmediate(r));
  }
}

function service(store: TurnCapStore, random = () => 0) {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const socket = {
    callWithToken: jest.fn(async (token: string, op: string) => {
      calls.push({ token, op });
      const next = scripted.get(token)?.shift();
      if (next instanceof Error) throw next;
      return next ?? credential();
    }),
  };
  const turn = new TurnService({ caps: store, socket, logger: logger as never }, random);
  return { turn, socket, logger };
}

describe("the stock", () => {
  it("is filled on TURN caps when the device starts serving, with the cap's token, never the account's socket", async () => {
    const t = service(await seedCaps(4));
    t.turn.start();
    await settle();
    expect(t.turn.stockCount()).toBe(STOCK_SIZE);
    // The cap that expires first is spent first, and only `turn.credentials` is ever sent.
    expect(calls).toEqual([
      { token: "token-0", op: "turn.credentials" },
      { token: "token-0", op: "turn.credentials" },
    ]);
    // A call takes what is held: nothing is minted at the call.
    expect((await t.turn.ensureFresh("call-1")).ok).toBe(true);
    expect(calls).toHaveLength(2);
    t.turn.stop();
  });

  it("refills at a random moment 30-90 s after a take, never at it", async () => {
    const t = service(await seedCaps(4));
    t.turn.start();
    await settle();
    await t.turn.ensureFresh("call-1");
    await jest.advanceTimersByTimeAsync(29_000);
    await settle();
    expect(calls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(calls).toHaveLength(3);
    expect(t.turn.stockCount()).toBe(STOCK_SIZE);
    t.turn.stop();
    await jest.advanceTimersByTimeAsync(48 * H);
    // MUTATION: the timer left running after stop — the old account's stack keeps minting.
    expect(calls).toHaveLength(3);
  });

  it("a stock credential with less than 13 h left goes to no new call", async () => {
    const t = service(await seedCaps(4));
    t.turn.start();
    await settle();
    const stocked = calls.length;
    jest.setSystemTime(Date.now() + 11 * H - 1_000);
    expect(t.turn.stockCount()).toBe(STOCK_SIZE);
    jest.setSystemTime(Date.now() + 2_000);
    expect(t.turn.stockCount()).toBe(0);
    const r = await t.turn.ensureFresh("late-call");
    expect(r.ok).toBe(true);
    // Minted for the call, said by name.
    expect(calls.length).toBe(stocked + 1);
    expect(t.logger.info).toHaveBeenCalledWith("turn.credentials.minted_for_call", {});
    t.turn.stop();
  });

  it("a refill due while the app was in the background is done at the foreground, not at a ring", async () => {
    const t = service(await seedCaps(4));
    t.turn.start();
    await settle();
    t.turn.foregrounded();
    await settle();
    expect(calls).toHaveLength(2);
    // Twelve hours away: the clock moved, no timer ran, both aged out of the stock.
    jest.setSystemTime(Date.now() + 12 * H);
    t.turn.foregrounded();
    await settle();
    expect(calls).toHaveLength(4);
    expect(t.logger.info).toHaveBeenCalledWith("turn.credentials.refilled_at_foreground", {});
    t.turn.stop();
  });
});

describe("one credential per call", () => {
  it("one credential per call: never another call's", async () => {
    const t = service(await seedCaps(4));
    t.turn.start();
    await settle();
    const a1 = await t.turn.ensureFresh("call-a");
    const a2 = await t.turn.ensureFresh("call-a");
    const b = await t.turn.ensureFresh("call-b");
    if (!a1.ok || !a2.ok || !b.ok) throw new Error("no credential");
    // Every ask of a call (pre-flight, WebRTC, each mesh pair, an SFU reconnect) gets its own one.
    expect(a2.credentials.username).toBe(a1.credentials.username);
    // Two calls never share a TURN subject: the relay cannot pair them.
    expect(b.credentials.username).not.toBe(a1.credentials.username);
    // Two asks of one call at once bind ONE credential.
    const [c1, c2] = await Promise.all([
      t.turn.ensureFresh("call-c"),
      t.turn.ensureFresh("call-c"),
    ]);
    if (!c1.ok || !c2.ok) throw new Error("no credential");
    expect(c1.credentials.username).toBe(c2.credentials.username);
    t.turn.stop();
  });

  it("serves its own call past the stock's 13 h rule, until it expires", async () => {
    const t = service(await seedCaps(4));
    const first = await t.turn.ensureFresh("long-call");
    const before = calls.length;
    jest.setSystemTime(Date.now() + 20 * H);
    const later = await t.turn.ensureFresh("long-call");
    if (!first.ok || !later.ok) throw new Error("no credential");
    expect(later.credentials.username).toBe(first.credentials.username);
    expect(calls).toHaveLength(before);
  });
});

describe("the caps' budgets", () => {
  it("a cap whose budget is spent passes the mint to the next", async () => {
    const store = await seedCaps(2);
    scripted.set("token-0", [budgetSpent(3600)]);
    const t = service(store);
    const r = await t.turn.ensureFresh("call-1");
    expect(r.ok).toBe(true);
    expect(calls.map(c => c.token)).toEqual(["token-0", "token-1"]);
    // The spent cap rests until its retry_after: the next mint goes straight to the other one.
    await t.turn.ensureFresh("call-2");
    expect(calls.map(c => c.token)).toEqual(["token-0", "token-1", "token-1"]);
    jest.setSystemTime(Date.now() + 3601_000);
    await t.turn.ensureFresh("call-3");
    expect(calls[calls.length - 1]!.token).toBe("token-0");
  });

  it("a cap the gateway refuses outright is retired, and the next is tried", async () => {
    const store = await seedCaps(2);
    scripted.set("token-0", [
      new RpcError({ code: "DOOR_CLOSED" as never, message: "dead", retryable: false }),
    ]);
    const t = service(store);
    expect((await t.turn.ensureFresh("call-1")).ok).toBe(true);
    expect((await t.turn.ensureFresh("call-2")).ok).toBe(true);
    expect(calls.map(c => c.token)).toEqual(["token-0", "token-1", "token-1"]);
  });

  it("no cap with budget left is turn_budget_spent; none held is no_turn_cap", async () => {
    const store = await seedCaps(2);
    scripted.set("token-0", [budgetSpent()]);
    scripted.set("token-1", [budgetSpent()]);
    const t = service(store);
    const spent = await t.turn.ensureFresh("call-1");
    expect(spent).toMatchObject({ ok: false, reason: "turn_budget_spent" });
    // Said again for the next call, without asking the spent caps again (a day's rest).
    const again = await t.turn.ensureFresh("call-2");
    expect(again).toMatchObject({ ok: false, reason: "turn_budget_spent" });
    expect(calls).toHaveLength(2);
    // Said to the person by name, not as "unavailable".
    expect(turnFailureText("turn_budget_spent").title).toBe("Call limit reached");
    expect(turnFailureText("no_turn_cap").title).toBe("Calling unavailable");

    const empty = service(new TurnCapStore({ db: f.db, now: () => Date.now() + 49 * H }));
    expect(await empty.turn.ensureFresh("call-3")).toMatchObject({
      ok: false,
      reason: "no_turn_cap",
    });
  });

  it("a cap the router answers turn_cap_refused is passed over, never handed back", async () => {
    // A spent cap on a fresh socket: the router cannot see the budget and says turn_cap_refused.
    const store = await seedCaps(2);
    scripted.set("token-0", [refusal("SERVER_ERROR", "turn_cap_refused")]);
    const t = service(store);
    expect((await t.turn.ensureFresh("call-1")).ok).toBe(true);
    expect((await t.turn.ensureFresh("call-2")).ok).toBe(true);
    expect((await t.turn.ensureFresh("call-3")).ok).toBe(true);
    // Never the soonest cap again: "Calling unavailable" for a day while another cap has budget.
    expect(calls.map(c => c.token)).toEqual(["token-0", "token-1", "token-1", "token-1"]);
    expect(t.logger.info).toHaveBeenCalledWith(
      "turn.cap.passed_over",
      expect.objectContaining({ reason: "turn_cap_refused" }),
    );
  });

  it("a credential that says its cap has none left passes the cap over", async () => {
    const store = await seedCaps(2);
    scripted.set("token-0", [{ ...credential(), remaining: 0 }]);
    const t = service(store);
    expect((await t.turn.ensureFresh("call-1")).ok).toBe(true);
    expect((await t.turn.ensureFresh("call-2")).ok).toBe(true);
    // No socket is opened on a cap this device knows is spent.
    expect(calls.map(c => c.token)).toEqual(["token-0", "token-1"]);
    expect(await store.usableCount()).toBe(1);
  });

  it("a refusal that is not the cap's ends the mint by its own name and keeps the cap", async () => {
    const store = await seedCaps(1);
    scripted.set("token-0", [
      refusal("SERVER_ERROR", "turn_uncounted", true),
      refusal("SERVICE_UNAVAILABLE", "turn_not_configured"),
    ]);
    const t = service(store);
    expect(await t.turn.ensureFresh("call-1")).toMatchObject({
      ok: false,
      reason: "endpoint_unavailable",
    });
    expect(await t.turn.ensureFresh("call-2")).toMatchObject({
      ok: false,
      reason: "namespace_not_configured",
    });
    // Neither is the cap's fault: it is still usable, and the next ask goes to it.
    expect(await store.usableCount()).toBe(1);
    expect((await t.turn.ensureFresh("call-3")).ok).toBe(true);
    expect(calls.map(c => c.token)).toEqual(["token-0", "token-0", "token-0"]);
  });

  it("an answer that offers anything but TURN is no credential", async () => {
    const store = await seedCaps(1);
    scripted.set("token-0", [
      { username: "u", password: "p", ttl: TTL_S, uris: ["stun:relay.example:3478"] },
    ]);
    const t = service(store);
    expect(await t.turn.ensureFresh("call-1")).toMatchObject({
      ok: false,
      reason: "unreadable_answer",
    });
    // The router never hands out an uncounted credential: one with no `remaining` is not its.
    const uncounted = service(await seedCaps(1));
    const { remaining: _dropped, ...noCount } = credential();
    scripted.set("token-0", [noCount]);
    expect(await uncounted.turn.ensureFresh("call-2")).toMatchObject({
      ok: false,
      reason: "unreadable_answer",
    });
  });
});

describe("relay only, or no call", () => {
  it("a call's configuration is relay-only, and none exists without TURN", async () => {
    const t = service(await seedCaps(1));
    const config = await t.turn.getWebRTCConfig("call-1");
    expect(config.iceTransportPolicy).toBe("relay");
    const urls = config.iceServers.flatMap(s => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u).toMatch(/^turns?:/);

    // Every cap spent: the configuration is refused by name — never one without a relay.
    const store = await seedCaps(1);
    scripted.set("token-0", [budgetSpent()]);
    const none = service(store);
    await expect(none.turn.getWebRTCConfig("call-2")).rejects.toBeInstanceOf(TurnUnavailableError);
    await expect(none.turn.getWebRTCConfig("call-2")).rejects.toMatchObject({
      reason: "turn_budget_spent",
    });
  });

  it("no call path builds an ICE configuration of its own: TURN's or nothing", () => {
    const read = (p: string) => readFileSync(join(__dirname, "../../src", p), "utf8");
    // The 1:1 and the mesh media take the call's configuration from TurnService alone.
    expect(read("calling/managers/handlers/P2PCallHandler.ts")).toMatch(
      /getTurnService\(\)\.getWebRTCConfig\(callId\)/,
    );
    expect(read("calling/managers/meshRing.ts")).toMatch(/turn\.getWebRTCConfig\(call\.callId\)/);
    // The one place a policy is written for a call: relay.
    const service = read("infrastructure/turn/TurnService.ts");
    expect(service.match(/iceTransportPolicy: "[a-z]+"/g)).toEqual(['iceTransportPolicy: "relay"']);
    expect(service).not.toMatch(/["'`]stun:/);
  });
});

describe("the wiring", () => {
  const root = () =>
    readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");

  it("mints on TURN caps' sockets, never with the account's rpc", () => {
    const src = root();
    const built = src.slice(src.indexOf("const turnService = new TurnService("));
    const ctor = built.slice(0, built.indexOf("});") + 3);
    expect(ctor).toMatch(/caps: turnCapStore/);
    expect(ctor).toMatch(
      /doorCallerFor\(delivery\.pool, "interactive", "cap"\)\.callWithToken\(\s*token/,
    );
    // MUTATION: the old account-socket path kept beside it — two paths, one of them named.
    expect(ctor).not.toMatch(/[^-\w]rpc[^-\w]/);
  });

  it("the stack's ordinary shutdown stops the schedule, and the foreground asks for it", () => {
    const src = root();
    const shutdown = src.slice(src.indexOf("const shutdown = async"));
    expect(shutdown).toMatch(/turnSchedule: \(\) => turnService\.stop\(\)/);
    const start = src.indexOf("const unwireMailboxForeground = onAppStanding(edge => {");
    expect(start).toBeGreaterThan(-1);
    expect(src.slice(start, src.indexOf("\n  });", start))).toContain(
      "turnService.foregrounded();",
    );
  });

  it("subscribes no `user/<uid>/calls`: nothing writes it since the calls left the server", () => {
    expect(root()).not.toMatch(/`user\/\$\{uid\}\/calls`/);
    expect(readFileSync(join(__dirname, "../../src/calling/topics.ts"), "utf8")).not.toMatch(
      /getUserCallsTopic/,
    );
  });
});
