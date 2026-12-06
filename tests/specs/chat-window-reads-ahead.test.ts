/**
 * Bug-1596: a chat's window plan (its ranges, the live cursor, the window's
 * positions) is read through the write connection, and behind the lane's queue it waited
 * 0.5-1.1 s of the 0.7-1.2 s a room took to open, the rows themselves 15-140 ms. Its question is
 * what has committed by now (a fill or a jump it awaited has), so it reads AHEAD of the queue.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (f: string) => readFileSync(join(__dirname, "../../src", f), "utf8");

describe("the chat window's plan reads ahead of the write lane's queue", () => {
  it("the range repository is built on the chat window's ahead reads", () => {
    expect(read("infrastructure/CompositionRoot.ts")).toMatch(
      /const chatWindowReads = db\.freshReadsAhead\("chat-window"\);\s*const messageRangeRepo = new MessageRangeRepository\(/,
    );
  });

  it("the window's positions come from the same repository, not the queued message reads", () => {
    const hook = read("presentation/hooks/useMessages.ts");
    // MUTATION: back to messageRepo — the window's sizing waits at the back of the queue again.
    expect(hook).not.toMatch(/infra\.messageRepo\.position(Below|Above)\(/);
    expect(hook).toMatch(/infra\.messageRangeRepo\.positionBelow\(/);
  });

  it("the open names where its time went", () => {
    const hook = read("presentation/hooks/useMessages.ts");
    for (const f of ["plan_ms", "type_ms", "rows_ms", "loop_lag_ms", "reads_started_during"]) {
      expect(hook).toContain(f);
    }
  });
});
