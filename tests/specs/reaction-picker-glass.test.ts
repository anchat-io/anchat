/**
 * The reaction picker's glass panel never claims the touch.
 *
 * The bug (device, iOS with Liquid Glass): the expanded emoji list scrolled on
 * some opens and not on others. Interactive glass claims the touch to draw its
 * own press; the panel wraps the picker's two scrollers, so on every open where
 * the glass had rendered it took the pan and the list below stayed still.
 *
 * And its glass was drawn on some opens and not on others: the context menu
 * faded in from fully transparent, and UIKit skips a glass effect set up while
 * its view is nearly transparent, and never sets it up again. Under Liquid
 * Glass the menu opens by its spring alone; only the scrim fades.
 *
 * The suite renders no components (see stubs/react-native.js), so this pins
 * what each fix rests on, in the source.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(
  join(__dirname, "..", "..", "src", "ui", "ReactionPicker", "ReactionPicker.tsx"),
  "utf8",
);
const menuSource = readFileSync(
  join(__dirname, "..", "..", "src", "ui", "MessageContextMenu", "MessageContextMenu.tsx"),
  "utf8",
);

/** Every `<GlassView ...>` opening tag in the file. */
function glassTags(text: string): string[] {
  return text.match(/<GlassView\b[^>]*>/g) ?? [];
}

describe("the reaction picker's glass leaves the scroll to the emoji list", () => {
  it("wraps the picker in glass at all (the case below would pass vacuously otherwise)", () => {
    expect(glassTags(source).length).toBeGreaterThan(0);
  });

  it("never makes that glass interactive", () => {
    for (const tag of glassTags(source)) {
      expect(tag).toMatch(/\bisInteractive=\{false\}/);
    }
  });
});

describe("the menu that holds the glass never fades in under Liquid Glass", () => {
  it("fades the menu only where there is no Liquid Glass", () => {
    expect(menuSource).toMatch(/const menuFades = !hasLiquidGlass;/);
    expect(menuSource).toMatch(/const hasLiquidGlass = isLiquidGlassAvailable\(\);/);
  });

  it("keeps the menu fully opaque when it does not fade", () => {
    expect(menuSource).toMatch(/opacity: menuFades \? fade\.value : 1,/);
  });
});
