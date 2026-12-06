/**
 * The motion config helpers run on the UI thread too (on an iPhone 13 the
 * pull-to-refresh's release built its spring with `springFor` inside a scroll
 * worklet and threw "Tried to synchronously call a Remote Function"). Each one is
 * a worklet: its first statement is the directive.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(
  join(__dirname, "..", "..", "src", "ui", "motion", "reducedMotion.ts"),
  "utf8",
);

it.each(["easingOf", "reducedFade", "timingFor", "springFor"])("%s is a worklet", name => {
  const at = src.indexOf(`export function ${name}(`);
  expect(at).toBeGreaterThan(-1);
  const body = src.slice(src.indexOf("{", src.indexOf(")", at)) + 1);
  // MUTATION: the directive removed (or moved below another statement).
  expect(body.trimStart().startsWith('"worklet";')).toBe(true);
});
