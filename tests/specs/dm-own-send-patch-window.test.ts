/**
 * Investigation spec: a DM's own send keeps the CLOCK in the
 * open chat although the row is SENT. Proves, on the real planWindow/inWindow and
 * dmClock constants, the one decision in useMessages.patchOne that drops the
 * placed/settled row without a re-read.
 */
import { inWindow, planWindow, ABOVE_ALL } from "@/presentation/hooks/messageWindow";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";

const LIVE = { kind: "live" } as const;

describe("patchOne's window guard for an own DM send", () => {
  const P = Date.now() * POSITION_PER_MS; // position drawn at the plan step (placeAuthorPosition)

  it("a chat opened EMPTY: the unplaced row and the same row once placed (then SENT) are both in the live window", () => {
    const plan = planWindow(null, true, { view: LIVE, lo: ABOVE_ALL, hi: null }, "author");
    expect(inWindow(plan, null)).toBe(true); // patch #1 (insert, created_seq NULL) splices
    // MUTATION: the window read against lo = ABOVE_ALL alone — the placement and the
    // SENT are dropped and the clock stays until the chat is re-entered.
    expect(inWindow(plan, P)).toBe(true);
  });

  it("an anchored (bounded) window keeps its bounds: a row outside it is still not its", () => {
    expect(inWindow({ lo: 10, hi: 20, range: { from: 0, to: 30 } }, 25)).toBe(false);
    expect(inWindow({ lo: 10, hi: null, range: { from: 0, to: 30 } }, 5)).toBe(false);
  });

  it("a chat opened with held rows keeps the placed row in (so this is NOT the cause there)", () => {
    const plan = planWindow(
      { from: 0, to: P - 5000 },
      true,
      { view: LIVE, lo: 0, hi: null },
      "author",
    );
    expect(inWindow(plan, P)).toBe(true);
  });

  it("patchOne reads its plan, range included, through inWindow", () => {
    const src = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "../../src/presentation/hooks/useMessages.ts"),
      "utf8",
    ) as string;
    // No plan yet: the patch is deferred to a full read, never applied blind.
    expect(src).toMatch(/if \(!shown\) \{[\s\S]{0,200}scheduleFetch\("patch-before-plan"\)/);
    expect(src).toMatch(/if \(!inWindow\(shown, row\.created_seq \?\? null\)\) \{/);
  });
});
