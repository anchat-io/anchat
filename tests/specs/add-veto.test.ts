/**
 * Who may be added to a group call: the veto round.
 *
 * The REAL adderMayAdd, VetoRound and answerVetoAsk; the ledger is the REAL
 * `call_veto_asks` table (migration 0250) on the REAL LocalDb (node:sqlite); the
 * judge is scripted.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - adderMayAdd lets an unpaid adder through               → "this device refuses its own add: unpaid, no ring key, a block, no contact"
 *   - a silent party read as a yes                          → "a party silent for 4 s refuses the add, and nothing more is waited for"
 *   - any `false` ignored                                    → "any party's no refuses the add as a whole, opaquely"
 *   - an answer counted for another ask                      → "an answer counts only for the ask it names"
 *   - an ask that could not be sent read as a yes            → "a party the ask cannot reach refuses the add"
 *   - an ask answered for an adder who is no contact here    → "answers yes only to its own contact, a paid adder, every invitee its contact and unblocked"
 *   - the per-call bound dropped                             → "budgets three invitee sets per call; the same set asked again counts once"
 *   - the per-day bound dropped                              → "budgets twenty asks a day per adder, and forgets them after a day"
 *   - the ask not logged                                     → "answers yes only to its own contact, a paid adder, every invitee its contact and unblocked"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  CallAddRefusedError,
  VETO_ANSWER_TIMEOUT_MS,
  VETO_ASKS_PER_ADDER_PER_DAY,
  VetoRound,
  adderMayAdd,
  answerVetoAsk,
  newAskId,
  type AddJudge,
  type VetoAsk,
} from "@/calling/mesh/addVeto";
import { logger } from "@/infrastructure/logger";

function judge(
  over: Partial<{
    contacts: string[];
    ringKeys: string[];
    blocked: string[];
    ownPaid: boolean | null;
    paid: string[];
  }> = {},
): AddJudge {
  const o = {
    contacts: ["a", "b", "c", "d"],
    ringKeys: ["c", "d"],
    blocked: [] as string[],
    ownPaid: true as boolean | null,
    paid: ["a"],
    ...over,
  };
  return {
    isActiveContact: async u => o.contacts.includes(u),
    hasRingKey: async u => o.ringKeys.includes(u),
    blockedEitherWay: async u => o.blocked.includes(u),
    ownTierCert: async () => (o.ownPaid === null ? null : { encoded: "cert", paid: o.ownPaid }),
    paidCertOf: (encoded, userId) => encoded === `cert-of-${userId}` && o.paid.includes(userId),
  };
}

const ask = (invitees: string[], adder = "a"): VetoAsk => ({
  askId: newAskId(),
  originCallId: "c-1to1",
  invitees,
  adderTierCert: `cert-of-${adder}`,
});

describe("the adder's own check", () => {
  it("this device refuses its own add: unpaid, no ring key, a block, no contact", async () => {
    expect(await adderMayAdd(["c"], judge())).toEqual({ ok: true, cert: "cert" });
    expect(await adderMayAdd(["c"], judge({ ownPaid: false }))).toEqual({
      ok: false,
      why: "unpaid",
    });
    expect(await adderMayAdd(["c"], judge({ ownPaid: null }))).toEqual({
      ok: false,
      why: "no_cert",
    });
    expect(await adderMayAdd(["b"], judge())).toEqual({ ok: false, why: "invitee" });
    expect(await adderMayAdd(["c"], judge({ blocked: ["c"] }))).toEqual({
      ok: false,
      why: "invitee",
    });
    expect(await adderMayAdd(["x"], judge({ ringKeys: ["x"] }))).toEqual({
      ok: false,
      why: "invitee",
    });
  });
});

describe("the round", () => {
  it("every party's yes lets the add go", async () => {
    const round = new VetoRound();
    const a = ask(["c"]);
    const sent: string[] = [];
    const done = round.ask(a, ["b", "d"], async p => {
      sent.push(p);
      round.answered(a.askId, p, true);
    });
    await expect(done).resolves.toBeUndefined();
    expect(sent).toEqual(["b", "d"]);
  });

  it("any party's no refuses the add as a whole, opaquely", async () => {
    const round = new VetoRound();
    const a = ask(["c"]);
    const done = round.ask(a, ["b", "d"], async p => round.answered(a.askId, p, p === "b"));
    await expect(done).rejects.toBeInstanceOf(CallAddRefusedError);
    await expect(done).rejects.toMatchObject({ code: "CALL_ADD_REFUSED" });
  });

  it("an answer within two relayed pulls is not read as a refusal", async () => {
    jest.useFakeTimers();
    try {
      const round = new VetoRound();
      const a = ask(["c"]);
      const done = round.ask(a, ["b"], async () => {});
      await Promise.resolve();
      // The ask relayed and pulled (p95 2.3 s), judged, the answer relayed and pulled back.
      jest.advanceTimersByTime(2 * 2_300 + 2_000);
      round.answered(a.askId, "b", true);
      await expect(done).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it("a silent party refuses the add, and nothing more is waited for", async () => {
    jest.useFakeTimers();
    try {
      const round = new VetoRound();
      const a = ask(["c"]);
      const done = round.ask(a, ["b", "d"], async p => {
        if (p === "b") round.answered(a.askId, p, true);
      });
      const caught = done.catch(e => e);
      await Promise.resolve();
      jest.advanceTimersByTime(VETO_ANSWER_TIMEOUT_MS);
      expect(await caught).toBeInstanceOf(CallAddRefusedError);
      // A late yes is an answer to no ask.
      round.answered(a.askId, "d", true);
      expect(logger.info).toHaveBeenCalledWith("call.mesh.veto_answer_unasked", {});
    } finally {
      jest.useRealTimers();
    }
  });

  it("an answer counts only for the ask it names", async () => {
    jest.useFakeTimers();
    try {
      const round = new VetoRound();
      const first = ask(["c"]);
      const second = ask(["d"]);
      const done = round.ask(second, ["b"], async () => {
        // A late yes to an earlier ask, then nothing for this one.
        round.answered(first.askId, "b", true);
      });
      const caught = done.catch(e => e);
      await Promise.resolve();
      jest.advanceTimersByTime(VETO_ANSWER_TIMEOUT_MS);
      expect(await caught).toBeInstanceOf(CallAddRefusedError);
    } finally {
      jest.useRealTimers();
    }
  });

  it("a party the ask cannot reach refuses the add", async () => {
    const round = new VetoRound();
    const a = ask(["c"]);
    await expect(
      round.ask(a, ["b"], async () => {
        throw new Error("AWAITING_DOOR");
      }),
    ).rejects.toBeInstanceOf(CallAddRefusedError);
  });
});

describe("the answering device", () => {
  let f: LocalDbFixture;
  let now: number;
  beforeEach(async () => {
    f = await makeLocalDb();
    now = 1_763_380_000_000;
  });
  afterEach(async () => {
    await f.close();
  });
  const answer = (a: VetoAsk, j: AddJudge = judge(), adder = "a", callKey = "c-1to1") =>
    answerVetoAsk(
      { adder, callKey, ask: a, selfUserId: "b" },
      { judge: j, ledger: f.db, now: () => now },
    );
  const asks = () => f.raw.prepare(`SELECT * FROM call_veto_asks`).all() as Array<{ ok: number }>;

  it("answers yes only to its own contact, a paid adder, every invitee its contact and unblocked", async () => {
    expect(await answer(ask(["c"]))).toBe(true);
    expect(logger.info).toHaveBeenCalledWith("call.mesh.veto_answered", { ok: true, invitees: 1 });
    // The adder is no contact here: no answer that says anything.
    expect(await answer(ask(["c"], "x"), judge({ paid: ["x"] }), "x")).toBe(false);
    // An unpaid adder.
    expect(await answer(ask(["d"]), judge({ paid: [] }))).toBe(false);
    // An invitee this account blocks, or is blocked by, or does not know.
    expect(await answer(ask(["c", "d"]), judge({ blocked: ["d"] }), "a", "k2")).toBe(false);
    expect(await answer(ask(["y"]), judge(), "a", "k3")).toBe(false);
    // Asked about itself.
    expect(await answer(ask(["b"]), judge(), "a", "k4")).toBe(false);
    expect(asks().length).toBeGreaterThan(0);
  });

  it("budgets three invitee sets per call; the same set asked again counts once", async () => {
    expect(await answer(ask(["c"]))).toBe(true);
    expect(await answer(ask(["c"]))).toBe(true);
    expect(await answer(ask(["d"]))).toBe(true);
    expect(await answer(ask(["c", "d"]))).toBe(true);
    // A fourth set in the same call: refused, said by name.
    const known = judge({ contacts: ["a", "c", "d", "x"] });
    expect(await answer(ask(["d", "x"]), known)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("call.mesh.veto_ask_over_budget", { invitees: 2 });
    // Another call is another budget.
    expect(await answer(ask(["c"]), judge(), "a", "another-call")).toBe(true);
  });

  it("budgets twenty asks a day per adder, and forgets them after a day", async () => {
    for (let i = 0; i < VETO_ASKS_PER_ADDER_PER_DAY; i++) {
      expect(await answer(ask(["c"]), judge(), "a", `call-${i}`)).toBe(true);
    }
    expect(await answer(ask(["c"]), judge(), "a", "call-20")).toBe(false);
    now += 24 * 3600 * 1000 + 1;
    expect(await answer(ask(["c"]), judge(), "a", "call-21")).toBe(true);
  });
});
