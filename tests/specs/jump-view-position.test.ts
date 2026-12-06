/**
 * Where a jumped-to message lands.
 *
 * Three things made this arithmetic lie, and each shipped once.
 *
 *   - The list's frame is 500pt taller than what the reader can see, so
 *     `viewPosition: 0.5` reads as "centre it" and is not.
 *   - The list is INVERTED, so the fraction is measured from the visual BOTTOM
 *     — which 0.5 hides, being the same point either way, and which turned the
 *     first fix into a push further behind the composer.
 *   - The bottom of what can be read is the top of the floating stack, not the
 *     top of the composer: the scroll-down button and the unread pills sit in
 *     between, and a message centred against the composer landed behind them.
 *
 * The function now takes the band and makes no layout assumption of its own,
 * which is the point — every wrong version was an assumption that had gone
 * stale.
 *
 * RULE FOR THIS FILE: every assertion traces to a rule stated in the source.
 * Never to inferred behaviour.
 */
import { jumpLanding, jumpViewPosition } from "@/features/chats/jumpViewPosition";

/** Distance from the VISUAL top, which is how a person looking would measure. */
const fromTop = (listHeight: number, bandTop: number, bandBottom: number) =>
  (1 - jumpViewPosition(listHeight, bandTop, bandBottom)) * listHeight;

describe("landing a jumped-to message where it can be read", () => {
  it("puts it in the middle of the band", () => {
    // Stated as the rule rather than as a magic fraction.
    expect(fromTop(1000, 200, 500)).toBeCloseTo(350, 5);
  });

  it("lands HIGHER than the frame's centre", () => {
    // The device report. A phone-sized case: frame 1260, chrome 190, and the
    // band ending at the top of the floating stack (1260 − 572 = 688). 0.5
    // would land at 630, below the middle of what is readable.
    const landing = fromTop(1260, 190, 688);
    expect(landing).toBeCloseTo(439, 0);
    expect(landing).toBeLessThan(1260 * 0.5);
  });

  it("is measured from the visual BOTTOM, because the list is inverted", () => {
    // The mistake this guards: reading the fraction as a distance from the top.
    // Landing above the middle of the screen means a value ABOVE 0.5 here, and
    // anything below 0.5 pushes the message toward the composer.
    expect(jumpViewPosition(1260, 190, 688)).toBeGreaterThan(0.5);
  });

  it("rises as the floating stack grows", () => {
    // A second unread pill pushes the scroll-down button up, so the band gets
    // shorter and the landing must follow it — the reported symptom was a
    // message sitting exactly on that button.
    const oneButton = fromTop(1260, 190, 688);
    const twoButtons = fromTop(1260, 190, 688 - 60);
    expect(twoButtons).toBeLessThan(oneButton);
  });

  it("moves down as the chrome grows", () => {
    // Opening a room slider or a pinned banner pushes the band down, and the
    // landing has to follow or the message hides behind them.
    expect(fromTop(1260, 242, 688)).toBeGreaterThan(fromTop(1260, 190, 688));
  });

  it("falls back to the frame's centre when the band is not knowable", () => {
    // The first jump of a cold open, before the list has been measured: a
    // wrong-but-close landing beats not scrolling at all.
    expect(jumpViewPosition(0, 190, -572)).toBe(0.5);
    // And any layout pathological enough to invert the band.
    expect(jumpViewPosition(600, 500, 400)).toBe(0.5);
  });

  it("never leaves the frame", () => {
    // viewPosition outside 0..1 is not a scroll position RN will honour.
    const p = jumpViewPosition(600, 0, 599);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThanOrEqual(1);
  });
});

describe("landing on the part of the message the reader came for", () => {
  // A screen taller than the band it can be read in, which is the whole point:
  // the frame runs 500pt past the composer (COMPOSER_OVERLAP) and the chrome
  // covers its top.
  const LIST = 1310;
  const BAND_TOP = 242;
  const BAND_BOTTOM = 678;
  const MIDDLE = (BAND_TOP + BAND_BOTTOM) / 2;

  it("leaves a jump that means the message centred, as before", () => {
    // Reply, pinned and push jumps aim at the message, so nothing changes for
    // them — same value the band-only function returns.
    expect(jumpLanding(LIST, BAND_TOP, BAND_BOTTOM, "message")).toEqual({
      viewPosition: jumpViewPosition(LIST, BAND_TOP, BAND_BOTTOM),
      viewOffset: 0,
    });
  });

  /**
   * Where the anchored edge ends up on screen, derived from the list's OWN
   * formula rather than from the numbers this function happens to return:
   *
   *   offset = max(0, cellOffset − viewPosition × (visibleLength − frameLength))
   *            − viewOffset
   *
   * The list is inverted, so a distance measured from the viewport's start is a
   * distance from the VISUAL BOTTOM. Working the two cases through:
   *
   *   viewPosition 0 → the bubble's visual BOTTOM sits `viewOffset` above the
   *                    screen's bottom, i.e. at `listHeight − viewOffset`.
   *   viewPosition 1 → the bubble's visual TOP sits at `−viewOffset`.
   *
   * Neither depends on the bubble's height, which is the property that lets the
   * jump be issued before the row has been drawn.
   *
   * Asserting this rather than the returned constants on purpose: the first
   * version of these tests pinned the constants, so it passed with the mention's
   * sign inverted and the mention landing off the top of the screen.
   */
  const anchorLandsAt = (anchor: "start" | "end") => {
    const { viewPosition, viewOffset } = jumpLanding(LIST, BAND_TOP, BAND_BOTTOM, anchor);
    return viewPosition === 0 ? LIST - viewOffset : -viewOffset;
  };

  it("lands a reaction's end of the bubble in the middle of the band", () => {
    // The reaction row is at the bottom of every bubble, so that edge is the
    // one that has to arrive at the middle.
    expect(anchorLandsAt("end")).toBe(MIDDLE);
  });

  it("lands a mention's start of the bubble in the middle of the band", () => {
    expect(anchorLandsAt("start")).toBe(MIDDLE);
  });

  it("says nothing about the item's height, which is the reason it works", () => {
    // An edge is placed the same way whatever the bubble measures — which is
    // what lets the jump be issued before the row has ever been drawn. The
    // function is not given a height at all; this pins that as the contract.
    expect(jumpLanding.length).toBe(4);
  });

  it("falls back to the centred landing before the list has been measured", () => {
    // Same rule the band function follows: a wrong-but-close landing beats not
    // scrolling at all on the first jump of a cold open.
    expect(jumpLanding(0, BAND_TOP, BAND_BOTTOM, "end")).toEqual({
      viewPosition: 0.5,
      viewOffset: 0,
    });
  });
});
