/**
 * A group call's tile animates its speaking border from the boolean alone: a worklet
 * that captures the participant copies its MediaStream to the UI runtime, which
 * throws "Cannot copy value of type MediaStream" (group call).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

it("the speaking border's worklet captures no participant", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "src", "calling", "components", "VideoGrid.tsx"),
    "utf8",
  );
  const at = src.indexOf("const speakingStyle = useAnimatedStyle(");
  expect(at).toBeGreaterThan(-1);
  const body = src.slice(at, src.indexOf("}));", at));
  // MUTATION: `participant.isSpeaking` read inside the worklet again.
  expect(body).not.toMatch(/participant\./);
  expect(body).toContain("isSpeaking ? 3 : 0");
});
