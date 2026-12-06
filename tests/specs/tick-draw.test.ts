/**
 * The ticks. Only a sent message becoming delivered draws its
 * second check in, inside the fixed slot; a mark already there when the slot
 * mounts (opening a chat) is drawn at rest, and the clock, the upload ring,
 * parked and failed are unchanged (media-bubble.test.ts pins the slot and the
 * ring). Node, no JSX: the decision is a plain module, the view is read as source.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { drawsSecondCheck, secondCheckWipe } from "@/ui/MessageStatusIndicator/tickDraw";
import type { StatusMark } from "@/ui/MessageStatusIndicator/statusMark";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const KINDS: StatusMark["kind"][] = [
  "upload-ring",
  "upload-spinner",
  "clock",
  "parked",
  "failed",
  "check",
  "double-check",
];

describe("I-3: the second check draws itself in on an upgrade only", () => {
  it("nothing animates on mount: there is no mark before the first render", () => {
    // MUTATION: `previous === null || previous === "check"` — every delivered
    // message would draw its tick each time a chat opens.
    for (const kind of KINDS) expect(drawsSecondCheck(null, kind)).toBe(false);
  });

  it("only check → double-check draws; every other change is drawn at once", () => {
    for (const previous of KINDS) {
      for (const current of KINDS) {
        expect(drawsSecondCheck(previous, current)).toBe(
          previous === "check" && current === "double-check",
        );
      }
    }
    // A delivered message being read turns teal; it is not drawn again.
    expect(drawsSecondCheck("double-check", "double-check")).toBe(false);
    // The clock straight to delivered (an ack that came late) is not an upgrade of a check.
    expect(drawsSecondCheck("clock", "double-check")).toBe(false);
  });

  it("the wipe moves only the clip's edge: the glyph stays where it rests", () => {
    expect(secondCheckWipe(0, 14)).toEqual({ clip: -14, glyph: 14 });
    expect(secondCheckWipe(1, 14)).toEqual({ clip: -0, glyph: 0 });
    const half = secondCheckWipe(0.5, 14);
    expect(half.clip + half.glyph).toBe(0);
    // Clamped: a spring overshoot never shows the glyph out of place.
    expect(secondCheckWipe(1.2, 14).glyph).toBe(0);
  });

  it("the indicator holds the previous mark in a ref and reads the upgrade from it", () => {
    const src = read("src/ui/MessageStatusIndicator/MessageStatusIndicator.tsx");
    expect(src).toMatch(/const previousKind = useRef<StatusMark\["kind"\] \| null>\(null\);/);
    expect(src).toMatch(/drawsSecondCheck\(previousKind\.current, mark\?\.kind \?\? null\)/);
    // The ref is written after the render that read it, never during it.
    expect(src).toMatch(/useEffect\(\(\) => \{\s*previousKind\.current = mark\?\.kind \?\? null;/);
    // The double check starts drawn unless it was mounted by the upgrade.
    expect(src).toMatch(/useSharedValue\(drawIn \? 0 : 1\)/);
    // Transforms and opacity only: the slot never changes size.
    const doubleCheck = src.slice(src.indexOf("function DoubleCheck"));
    expect(doubleCheck).not.toMatch(/width: [^s]|width: size \*|drawn\.value \* size/);
  });

  it("the clock, the ring, parked and failed draw nothing animated", () => {
    const src = read("src/ui/MessageStatusIndicator/MessageStatusIndicator.tsx");
    const switchBody = src.slice(
      src.indexOf("function drawMark"),
      src.indexOf("function DoubleCheck"),
    );
    for (const kind of ["clock", "parked", "failed", "check", "upload-ring", "upload-spinner"]) {
      const at = switchBody.indexOf(`case "${kind}":`);
      expect(at).toBeGreaterThan(0);
      const branch = switchBody.slice(at, switchBody.indexOf("case ", at + 6));
      expect(branch).not.toMatch(/Animated|drawIn/);
    }
  });
});
