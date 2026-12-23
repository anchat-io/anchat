/**
 * The turns of the delivery plane's pairwise steps (`Turns`, `src/shared/turns.ts`): work nobody
 * waits on to see (this account's own copies) asks `behind`, and is never in front of a step a
 * person waits on.
 *
 * What this pins:
 *   - `behind` steps hold at most `bound − 1` turns: one is always free for the others;
 *   - a step that is not `behind` takes a free turn at once, whatever `behind` steps wait;
 *   - a turn given back goes to a waiting step that is not `behind` before an earlier
 *     `behind` one;
 *   - a step lent aside comes back in its own class.
 *
 * MUTATIONS (each fails the named case):
 *   - no bound for `behind`                      → "four behind steps: three run, the fourth waits"
 *   - one queue in arrival order                 → "a turn given back goes to the other class first"
 */
import { Turns, type HeldTurn } from "@/shared/turns";

/** A step that holds its turn until released, saying when it started. */
function holder(turns: Turns, behind: boolean, log: string[], name: string) {
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  let turn!: HeldTurn;
  const done = turns.run(
    async t => {
      turn = t;
      log.push(name);
      await held;
    },
    { behind },
  );
  return { release, done, turn: () => turn };
}

const tick = () => new Promise(r => setImmediate(r));

describe("turns asked behind", () => {
  it("four behind steps: three run, the fourth waits; a step asked then runs at once", async () => {
    const turns = new Turns(4);
    const log: string[] = [];
    const b = [0, 1, 2, 3].map(i => holder(turns, true, log, `b${i}`));
    await tick();
    expect(log).toEqual(["b0", "b1", "b2"]);
    const p = holder(turns, false, log, "p");
    await tick();
    expect(log).toEqual(["b0", "b1", "b2", "p"]);
    // The person's step done: its turn is free, but the fourth behind step may still take
    // none while three behind steps hold theirs.
    p.release();
    await p.done;
    await tick();
    expect(log).toEqual(["b0", "b1", "b2", "p"]);
    b[0].release();
    await b[0].done;
    await tick();
    expect(log).toEqual(["b0", "b1", "b2", "p", "b3"]);
    for (const h of b.slice(1)) h.release();
    await Promise.all(b.map(h => h.done));
  });

  it("a turn given back goes to the other class first, before an earlier behind waiter", async () => {
    const turns = new Turns(2);
    const log: string[] = [];
    const p0 = holder(turns, false, log, "p0");
    const p1 = holder(turns, false, log, "p1");
    await tick();
    // Both turns held: a behind step queues, then a person's step.
    const b = holder(turns, true, log, "b");
    await tick();
    const p2 = holder(turns, false, log, "p2");
    await tick();
    expect(log).toEqual(["p0", "p1"]);
    p0.release();
    await p0.done;
    await tick();
    expect(log).toEqual(["p0", "p1", "p2"]);
    p1.release();
    await p1.done;
    await tick();
    expect(log).toEqual(["p0", "p1", "p2", "b"]);
    p2.release();
    b.release();
    await Promise.all([p2.done, b.done]);
  });

  it("a step lent aside comes back in its own class", async () => {
    const turns = new Turns(2);
    const log: string[] = [];
    let lend!: () => void;
    const lent = new Promise<void>(r => (lend = r));
    const b0Done = turns.run(
      async t => {
        log.push("b0");
        await t.aside(lent);
        log.push("b0-back");
      },
      { behind: true },
    );
    await tick();
    // b0 lent its turn aside: a second behind step may take it (one behind at a time here).
    const b1 = holder(turns, true, log, "b1");
    await tick();
    expect(log).toEqual(["b0", "b1"]);
    // b0's wait ends: it needs a behind turn again, and waits for b1's.
    lend();
    await tick();
    expect(log).toEqual(["b0", "b1"]);
    b1.release();
    await b1.done;
    await b0Done;
    expect(log).toEqual(["b0", "b1", "b0-back"]);
  });

  it("with no behind step, the turns are first come first served as before", async () => {
    const turns = new Turns(1);
    const log: string[] = [];
    const a = holder(turns, false, log, "a");
    const b = holder(turns, false, log, "b");
    const c = holder(turns, false, log, "c");
    await tick();
    expect(log).toEqual(["a"]);
    a.release();
    await a.done;
    await tick();
    expect(log).toEqual(["a", "b"]);
    b.release();
    await b.done;
    await tick();
    expect(log).toEqual(["a", "b", "c"]);
    c.release();
    await c.done;
  });
});
