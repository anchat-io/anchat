/**
 * Which pin the banner names as the reader scrolls.
 *
 * One reference line — the bottom edge — is the whole reason this file exists.
 * Earlier versions read the answer out of the SET of visible items, and a set
 * is ambiguous: with two pins sharing a screenful there is no fact about which
 * one the reader is "at", so each version needed an exception, and the
 * exceptions contradicted each other on a device. A line has exactly one answer
 * at every scroll position.
 *
 * RULE FOR THIS FILE: every assertion traces to a rule stated in the source.
 * Never to inferred behaviour.
 */
import { pinIndexForPosition } from "@/features/chats/pinnedBannerPosition";
import { segmentWindow } from "@/ui/PinnedMessageBanner/segmentWindow";

/** Oldest first, the order usePinnedMessages produces. */
const pins = [
  { sentAt: "2026-01-01T10:00:00.000Z" }, // 1
  { sentAt: "2026-01-02T10:00:00.000Z" }, // 2
  { sentAt: "2026-01-03T10:00:00.000Z" }, // 3
];

describe("the pin the banner names", () => {
  it("is the last one that has crossed the bottom edge", () => {
    // Just past pin 2 and not yet at 3.
    expect(pinIndexForPosition(pins, "2026-01-02T11:00:00.000Z")).toBe(1);
  });

  it("counts a pin exactly at the edge as reached", () => {
    // At-or-before, not strictly-before. This is also what makes a tap work:
    // the jump brings the pinned message to the edge, and the scroll report
    // that follows must name that same pin rather than the one before it.
    expect(pinIndexForPosition(pins, "2026-01-02T10:00:00.000Z")).toBe(1);
  });

  it("names a pin as soon as it crosses, even with an earlier one still on screen", () => {
    // Two pins sharing a screenful is the case every earlier rule needed an
    // exception for. With one reference line there is nothing to decide: 3 has
    // crossed the bottom edge, so 3 is where the reader has got to.
    expect(pinIndexForPosition(pins, "2026-01-03T00:00:01.000Z")).toBe(1);
    expect(pinIndexForPosition(pins, "2026-01-03T10:00:01.000Z")).toBe(2);
  });

  it("needs no special case at the end of the conversation", () => {
    // The end used to be handled separately, and the exception contradicted the
    // rule it was bolted onto. At the bottom the last pin has crossed the edge
    // like any other, so it is simply the answer.
    expect(pinIndexForPosition(pins, "2026-06-01T00:00:00.000Z")).toBe(2);
  });

  it("holds the first pin before the earliest one instead of vanishing", () => {
    // The decided behaviour: hold the nearest rather than hide. A banner that
    // flickers in and out while scrolling is worse, and hiding it also removes
    // the only way to tap through to the pins.
    expect(pinIndexForPosition(pins, "2025-12-31T00:00:00.000Z")).toBe(0);
  });

  it("answers nothing when there is nothing to name", () => {
    // null leaves the caller's choice untouched — before the first scroll
    // report the banner falls back to the newest pin, which is where an
    // inverted list opens.
    expect(pinIndexForPosition([], "2026-01-02T10:00:00.000Z")).toBeNull();
    expect(pinIndexForPosition(pins, null)).toBeNull();
  });
});

describe("the segmented bar's window", () => {
  // Fewer pins than the cap: every pin gets a segment, from the top.
  it("draws every pin when they fit", () => {
    expect(segmentWindow(3, 0)).toEqual({ from: 0, length: 3 });
    expect(segmentWindow(5, 4)).toEqual({ from: 0, length: 5 });
  });

  // Past the cap it slides, and it must ALWAYS draw a full window — a short
  // one at an end would make the bar change length as the reader scrolls.
  it("keeps the window full at the start", () => {
    expect(segmentWindow(30, 0)).toEqual({ from: 0, length: 5 });
    expect(segmentWindow(30, 1)).toEqual({ from: 0, length: 5 });
  });

  it("keeps the window full at the end", () => {
    // Clamped so it cannot run past the last pin: from 25 covers 25..29.
    expect(segmentWindow(30, 29)).toEqual({ from: 25, length: 5 });
    expect(segmentWindow(30, 28)).toEqual({ from: 25, length: 5 });
  });

  it("centres on the active pin in the middle", () => {
    // 15 sits third of five, so the window starts two earlier.
    expect(segmentWindow(30, 15)).toEqual({ from: 13, length: 5 });
  });

  it("always contains the active pin", () => {
    // The invariant the whole thing exists for: whatever the count and
    // position, the highlighted segment is one of the ones drawn.
    for (const count of [1, 2, 5, 6, 12, 30]) {
      for (let active = 0; active < count; active++) {
        const { from, length } = segmentWindow(count, active);
        expect(active).toBeGreaterThanOrEqual(from);
        expect(active).toBeLessThan(from + length);
      }
    }
  });
});
