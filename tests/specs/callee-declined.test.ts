/**
 * The callee's "no" to a 1:1 call is one opaque code (src/calling/calleeDeclined.ts):
 * CALL_DECLINED_BY_RECIPIENT, the ring's deposit refused for the callee's calls off or its call
 * block of the caller. A call that cannot be placed (no ring key, no door, no device rung) is
 * another fact, told "Can't call right now".
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CALLEE_DECLINED_CODES,
  isCalleeDeclined,
  isCallNotPlaceable,
} from "@/calling/calleeDeclined";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const handler = read("src/calling/managers/handlers/P2PCallHandler.ts");
const overlay = read("src/calling/components/GlobalCallOverlay.tsx");

describe("the callee declined", () => {
  it("is the one code the door refuses a ring with for the callee's sake, and nothing else", () => {
    expect([...CALLEE_DECLINED_CODES].sort()).toEqual(["CALL_DECLINED_BY_RECIPIENT"]);
    // A call that cannot be placed is not the callee's "no".
    // MUTATION: RING_KEY_MISSING told as a decline — the caller learns of a block that is not.
    expect(isCalleeDeclined("RING_KEY_MISSING")).toBe(false);
    expect(isCallNotPlaceable("RING_KEY_MISSING")).toBe(true);
    expect(isCallNotPlaceable("AWAITING_DOOR")).toBe(true);
    expect(isCallNotPlaceable("CALL_DECLINED_BY_RECIPIENT")).toBe(false);
    // The caller's own block, its quota and a failure are not the callee's "no".
    expect(isCalleeDeclined("CALL_BLOCKED_BY_CALLER")).toBe(false);
    expect(isCalleeDeclined("TIER_GATE")).toBe(false);
    expect(isCalleeDeclined(undefined)).toBe(false);
  });

  it("the handler ends such a call as declined, and the overlay tells it as not accepting calls", () => {
    // The setup failure's end (`endReasonOfSetupFailure`, which also names the ring budget).
    expect(handler).toMatch(/if \(isCalleeDeclined\(code\)\) return CallEndReason\.DECLINED;/);
    expect(handler).toMatch(/endCallInternal\(endReasonOfSetupFailure\(code\)\)/);
    const tell = overlay.slice(overlay.indexOf("if (isCalleeDeclined(rpcCode))"));
    expect(tell).toMatch(
      /^if \(isCalleeDeclined\(rpcCode\)\) \{[\s\S]{0,400}"This user isn't accepting calls\."/,
    );
  });

  it("neither file compares the code by hand: the one definition decides", () => {
    // MUTATION: a screen that tests `=== "CALL_DECLINED_BY_RECIPIENT"` alone drifts from the set.
    for (const src of [handler, overlay]) {
      expect(src).not.toMatch(/=== "CALL_DECLINED_BY_RECIPIENT"/);
    }
  });
});
