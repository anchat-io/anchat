/**
 * The door pool's fill at the account's start and its retries (`PoolFill`): a fill that met no
 * answer is tried again at fixed steps, one the server asked to wait is tried at the server's
 * time, any other refusal is left to the door pass; "a fill is coming" is held exactly while one
 * is.
 *
 * STANDING IN (stated): the keeper's fill (a scripted `ensurePool`), the stack's timer (a list of
 * armed waits the spec fires) and its job runner (the work run at once, its failure handed on).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PoolFill } from "@/infrastructure/delivery/poolFill";
import { POOL_FILL_RETRY_MS } from "@/config/deliveryTiming";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type Answer = "ok" | Error;

function harness(answers: Answer[], opts: { member?: boolean } = {}) {
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  const owedSeen: boolean[] = [];
  let jobs: Promise<void> = Promise.resolve();
  const state = { member: opts.member ?? true, fills: 0, ready: 0, nowMs: 1_000_000 };
  const fill: PoolFill = new PoolFill({
    ensurePool: async () => {
      state.fills += 1;
      const next = answers.shift() ?? "ok";
      if (next !== "ok") throw next;
      return "minted";
    },
    run: (_label, work, onFailure) => {
      jobs = jobs.then(() => work().then(() => undefined, onFailure));
    },
    after: (ms, fn) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    isMember: () => state.member,
    closing: () => false,
    now: () => state.nowMs,
    owedChanged: () => owedSeen.push(fill.owed),
    ready: () => {
      state.ready += 1;
    },
  });
  const settle = async () => {
    await jobs;
    await jobs;
  };
  /** Fire the one armed, uncancelled wait and let its fill settle; answers its delay. */
  const fireNext = async (): Promise<number> => {
    const live = timers.filter(t => !t.cancelled);
    expect(live).toHaveLength(1);
    live[0].cancelled = true;
    live[0].fn();
    await settle();
    return live[0].ms;
  };
  const armed = () => timers.filter(t => !t.cancelled).map(t => t.ms);
  return { fill, state, owedSeen, settle, fireNext, armed };
}

const noAnswer = () => new RpcError({ code: "TIMEOUT", message: "no answer", retryable: true });
const neverSent = () => new RequestNeverSentError("queue full", true, "queue_full");
const serverWait = (s: number) =>
  new RpcError({
    code: "RATE_LIMITED",
    message: "door_mint_socket",
    retryable: true,
    details: { reason: "door_mint_socket", retry_after: s },
  });
const refusal = () =>
  new RpcError({
    code: "RATE_LIMITED",
    message: "door_mint_day",
    retryable: true,
    details: { reason: "door_mint_day", retry_after: 6 * 3600 },
  });

describe("the pool's fill at the start", () => {
  it("a fill that met no answer is tried again at 5, 15, 60, 300, 300 s, owed all along", async () => {
    const h = harness([noAnswer(), neverSent(), noAnswer(), noAnswer(), noAnswer(), "ok"]);
    h.fill.servingStarted();
    h.fill.fill("serving");
    await h.settle();
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      expect(h.fill.owed).toBe(true);
      delays.push(await h.fireNext());
    }
    // MUTATION: a failed fill left to the next door pass — nothing armed, and a person waits
    // the whole fifteen seconds for nothing.
    expect(delays).toEqual([...POOL_FILL_RETRY_MS, 300_000]);
    expect(h.state.fills).toBe(6);
    expect(h.fill.owed).toBe(false);
    expect(h.state.ready).toBe(1);
    expect(h.armed()).toEqual([]);
  });

  it("the server's own wait is kept, the fill still owed", async () => {
    const h = harness([serverWait(30), "ok"]);
    h.fill.servingStarted();
    h.fill.fill("serving");
    await h.settle();
    // MUTATION: the server's time ignored — retried at 5 s, into the same refusal.
    expect(h.armed()).toEqual([30_000]);
    expect(h.fill.owed).toBe(true);
    await h.fireNext();
    expect(h.fill.owed).toBe(false);
    expect(h.state.fills).toBe(2);
  });

  it("any other refusal is not tried again here, and no fill is owed", async () => {
    const h = harness([refusal()]);
    h.fill.servingStarted();
    h.fill.fill("serving");
    await h.settle();
    // MUTATION: a refusal retried on the clock — the day's budget asked every few minutes.
    expect(h.armed()).toEqual([]);
    expect(h.fill.owed).toBe(false);
    expect(h.owedSeen).toEqual([true, false]);
  });

  it("the door pass's fill landing cancels the retry", async () => {
    const h = harness([noAnswer()]);
    h.fill.servingStarted();
    h.fill.fill("serving");
    await h.settle();
    expect(h.armed()).toEqual([5_000]);
    // MUTATION: the pass's success not told — the retry mints again, and the flag stays owed.
    h.fill.succeeded();
    expect(h.armed()).toEqual([]);
    expect(h.fill.owed).toBe(false);
  });

  it("nothing is filled or retried for a device that is not a member", async () => {
    const h = harness([noAnswer()]);
    h.fill.servingStarted();
    h.fill.fill("serving");
    await h.settle();
    h.state.member = false;
    await h.fireNext();
    // MUTATION: the member check dropped — a removed device keeps minting every five minutes.
    expect(h.state.fills).toBe(1);
    expect(h.armed()).toEqual([]);
    expect(h.fill.owed).toBe(false);
  });

  it("a serving run that failed before its fill owes none", () => {
    const h = harness([]);
    h.fill.servingStarted();
    expect(h.fill.owed).toBe(true);
    h.fill.servingFailed();
    expect(h.fill.owed).toBe(false);
    expect(h.state.fills).toBe(0);
  });

  it("says when the next fill runs: none, about to run, or the time left to its retry", async () => {
    const h = harness([noAnswer(), noAnswer(), "ok"]);
    expect(h.fill.dueInMs()).toBeNull();
    h.fill.servingStarted();
    // The serving run's fill is about to run.
    expect(h.fill.dueInMs()).toBe(0);
    h.fill.fill("serving");
    await h.settle();
    // MUTATION: 0 while a retry waits — a person waits out the backoff.
    expect(h.fill.dueInMs()).toBe(POOL_FILL_RETRY_MS[0]);
    h.state.nowMs += 2_000;
    expect(h.fill.dueInMs()).toBe(POOL_FILL_RETRY_MS[0] - 2_000);
    const told = h.owedSeen.length;
    await h.fireNext();
    // The second failure waits its own step, and the keeper heard of each change.
    expect(h.fill.dueInMs()).toBe(POOL_FILL_RETRY_MS[1]);
    expect(h.owedSeen.length).toBeGreaterThan(told);
    await h.fireNext();
    expect(h.fill.dueInMs()).toBeNull();
  });
});

describe("the start's timeline", () => {
  it("marks the first doors once a start, never at every door pass's landing", () => {
    const root = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    // MUTATION: marked at every landing — the timeline says `pool_ready` at every door pass.
    expect(root).toMatch(
      /if \(!poolReadyMarked\) \{\s*poolReadyMarked = true;\s*startupMark\("pool_ready"\);\s*\}/,
    );
    // Set back at each start.
    expect(root).toMatch(
      /startSocket\.begin\(rpc\.getConnectionState\(\)\);\s*poolReadyMarked = false;/,
    );
  });
});
