/**
 * What Settings shows of the pair code: every device the code the
 * server holds — never a code drawn on this device — and one note: a new code coming (with the
 * budget's wait when known), or, after another device's rotation, the code on its way from it.
 */
import { pairCodeRotatable, pairCodeShown } from "@/shared/pairCodeShown";
import { PAIR_CODE_BUDGET_REASON, pairCodeComing, pairCodeOnItsWay } from "@/shared/errorMessages";

const NOW = Date.parse("2026-11-23T10:00:00.000Z");
const settings = (code: string | null, awaited = 0) => ({
  invite_code: code,
  invite_code_awaited: awaited,
});
const write = (
  over: Partial<{
    status: string;
    failed_reason: string | null;
    next_attempt_at: string | null;
  }> = {},
) => ({
  status: "PENDING",
  failed_reason: null,
  next_attempt_at: null,
  ...over,
});

describe("the pair code Settings shows", () => {
  it("the server's code, with no note, when nothing is on its way", () => {
    expect(pairCodeShown(settings("K7M2QA"), null, NOW)).toEqual({ code: "K7M2QA", note: null });
  });

  it("a rotation of this device waiting on the budget: the active code, and when the new one comes", () => {
    const shown = pairCodeShown(
      settings("K7M2QA"),
      write({
        failed_reason: PAIR_CODE_BUDGET_REASON,
        next_attempt_at: new Date(NOW + 19 * 60_000 + 1).toISOString(),
      }),
      NOW,
    );
    // MUTATION (the draw shown, or the active code hidden while waiting): this device hands out
    // a code the server does not hold yet, or none at all.
    expect(shown.code).toBe("K7M2QA");
    expect(shown.note).toMatchObject({ code: "PROF-008" });
    expect(shown.note!.message).toBe(
      "A new code is coming in 20 minutes. Until then, your current code still works.",
    );
  });

  it("a rotation of this device on its way: the active code, and that a new one is coming", () => {
    expect(pairCodeShown(settings("K7M2QA"), write({ status: "INFLIGHT" }), NOW)).toEqual({
      code: "K7M2QA",
      note: pairCodeComing,
    });
  });

  it("another device's new code not here yet: no code, and that it is on its way", () => {
    // MUTATION (awaited not read): a blank code with no word, read as "no code at all".
    expect(pairCodeShown(settings(null, 1), null, NOW)).toEqual({
      code: null,
      note: pairCodeOnItsWay,
    });
    // A clear: no code, and nothing promised.
    expect(pairCodeShown(settings(null, 0), null, NOW)).toEqual({ code: null, note: null });
  });

  it("a tap is taken unless this device's rotation is being sent", () => {
    expect(pairCodeRotatable(null)).toBe(true);
    expect(pairCodeRotatable(write())).toBe(true);
    expect(pairCodeRotatable(write({ failed_reason: PAIR_CODE_BUDGET_REASON }))).toBe(true);
    // MUTATION (always rotatable): a tap during a send draws nothing and says nothing.
    expect(pairCodeRotatable(write({ status: "INFLIGHT" }))).toBe(false);
  });
});
