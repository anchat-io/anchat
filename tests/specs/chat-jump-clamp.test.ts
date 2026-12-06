/**
 * A mention on the newest message, and the follow that ran over a jump.
 *
 * Two causes, either alone reproduced it:
 *
 *   - ARITHMETIC. The list clamps only the bracket of its formula,
 *       offset = max(0, cellOffset − viewPosition × (visible − item)) − viewOffset
 *     so for a row in the first screenful a mention's negative viewOffset
 *     survived alone and scrolled the list BACK, carrying the mention off the
 *     bottom. `landingWithinClamp` lands what the landing meant: max(0, intended).
 *   - RACE. The automatic follow of a new message was held back only by a
 *     remote jump; an in-window pill jump was overrun by a message landing in
 *     the same beat. `FollowHold` holds it per jump, released by that jump.
 *
 * REACT NATIVE UPGRADES FAIL HERE FIRST, BY DESIGN. The correction needs the
 * target row's measured frame, which RN exposes through no public API, so
 * useChatScroll `readMeasuredCell` reads VirtualizedList's own fields. The last
 * block below reads the installed react-native sources and fails when an
 * upgrade moves them. Re-read
 * `VirtualizedList.scrollToIndex` and update `readMeasuredCell` with it.
 *
 * RULE FOR THIS FILE: every assertion traces to a rule stated in the source
 * (jumpViewPosition.ts `landingWithinClamp`, followHold.ts), never to inferred
 * behaviour.
 */
import * as fs from "fs";
import * as path from "path";
import {
  jumpLanding,
  landingWithinClamp,
  listScrollOffset,
  type MeasuredCell,
} from "@/features/chats/jumpViewPosition";
import { FollowHold } from "@/features/chats/followHold";

// A phone-sized list: the frame runs 500pt under the composer, and the newest
// row starts 540pt from the content's start (MESSAGE_LIST_BOTTOM_PADDING).
const LIST = 1310;
const BAND_TOP = 242;
const BAND_BOTTOM = 678;
const MIDDLE = (BAND_TOP + BAND_BOTTOM) / 2;
const NEWEST_OFFSET = 540;

/** Where the row's visual TOP edge sits on screen after scrolling to `offset`. */
const topEdgeAt = (cell: MeasuredCell, offset: number) =>
  LIST - (cell.offset + cell.length - offset);
/** Where the row's visual BOTTOM edge sits on screen after scrolling to `offset`. */
const bottomEdgeAt = (cell: MeasuredCell, offset: number) => LIST - (cell.offset - offset);

const land = (anchor: "start" | "end" | "message", cell: MeasuredCell) => {
  const corrected = landingWithinClamp(
    jumpLanding(LIST, BAND_TOP, BAND_BOTTOM, anchor),
    cell,
    LIST,
  );
  return listScrollOffset(corrected, cell, LIST);
};

describe("a jump lands what it meant, within the list's clamp", () => {
  it("leaves the newest short mention where it is: it is already on screen", () => {
    const cell = { offset: NEWEST_OFFSET, length: 100 };
    // The bug, stated: the uncorrected landing scrolls back by half the band.
    const raw = listScrollOffset(jumpLanding(LIST, BAND_TOP, BAND_BOTTOM, "start"), cell, LIST);
    expect(raw).toBe(MIDDLE);
    expect(topEdgeAt(cell, raw)).toBeGreaterThan(BAND_BOTTOM);
    // Corrected: no scroll at all, and the mention stays above the band's bottom.
    expect(land("start", cell)).toBe(0);
    expect(topEdgeAt(cell, 0)).toBeLessThanOrEqual(BAND_BOTTOM);
  });

  it("brings the top of a newest mention taller than the screen to the band", () => {
    const cell = { offset: NEWEST_OFFSET, length: 2000 };
    const offset = land("start", cell);
    expect(offset).toBeGreaterThan(0);
    expect(topEdgeAt(cell, offset)).toBe(MIDDLE);
  });

  it("does the same for a short mention that is not the newest but within the first screen", () => {
    // Not only index 0: any row whose bracket is negative was scrolled back.
    const cell = { offset: NEWEST_OFFSET + 300, length: 100 };
    const offset = land("start", cell);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(topEdgeAt(cell, offset)).toBeLessThanOrEqual(MIDDLE);
    expect(topEdgeAt(cell, offset)).toBeGreaterThanOrEqual(BAND_TOP);
  });

  it("keeps a reaction on the newest message at the bottom, short or taller than the screen", () => {
    for (const length of [100, 2000]) {
      const cell = { offset: NEWEST_OFFSET, length };
      // The landing clamps to 0, which is what the native clamp gave it before.
      expect(land("end", cell)).toBe(0);
      // Not scrolled back to the middle of a tall message: its reaction row,
      // at the bubble's bottom, stays where the reader can see it.
      expect(bottomEdgeAt(cell, 0)).toBeLessThanOrEqual(LIST - NEWEST_OFFSET);
    }
  });

  it("changes nothing for a mention or reaction further up", () => {
    const cell = { offset: 5000, length: 180 };
    for (const anchor of ["start", "end", "message"] as const) {
      const asked = jumpLanding(LIST, BAND_TOP, BAND_BOTTOM, anchor);
      expect(landingWithinClamp(asked, cell, LIST)).toEqual(asked);
    }
    expect(topEdgeAt(cell, land("start", cell))).toBe(MIDDLE);
    expect(bottomEdgeAt(cell, land("end", cell))).toBe(MIDDLE);
  });

  it("never asks the list for a negative offset", () => {
    for (const offset of [0, NEWEST_OFFSET, 900, 5000]) {
      for (const length of [40, 400, 3000]) {
        for (const anchor of ["start", "end", "message"] as const) {
          expect(land(anchor, { offset, length })).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});

describe("a jump holds the automatic follow until it has landed", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("holds from take to its own release", () => {
    const hold = new FollowHold();
    expect(hold.held).toBe(false);
    const release = hold.take(10_000).release;
    expect(hold.held).toBe(true);
    release();
    expect(hold.held).toBe(false);
  });

  it("is released by the jump that took it, not by an earlier one's", () => {
    // Mention pill, then reaction pill within a second.
    const hold = new FollowHold();
    const releaseFirst = hold.take(10_000).release;
    const releaseSecond = hold.take(10_000).release;
    releaseFirst();
    expect(hold.held).toBe(true);
    releaseSecond();
    expect(hold.held).toBe(false);
  });

  it("an earlier jump's bound does not end a later jump's hold", () => {
    const hold = new FollowHold();
    hold.take(1000);
    jest.advanceTimersByTime(900);
    hold.take(1000);
    jest.advanceTimersByTime(200);
    expect(hold.held).toBe(true);
  });

  it("ends by its bound when no release ever comes", () => {
    const hold = new FollowHold();
    hold.take(1000);
    jest.advanceTimersByTime(999);
    expect(hold.held).toBe(true);
    jest.advanceTimersByTime(1);
    expect(hold.held).toBe(false);
  });

  it("ends when the reader drags, whoever held it", () => {
    const hold = new FollowHold();
    const release = hold.take(10_000).release;
    hold.releaseAll();
    expect(hold.held).toBe(false);
    // A late release afterwards changes nothing, and a new jump holds again.
    release();
    hold.take(10_000);
    expect(hold.held).toBe(true);
  });
});

describe("a follow the hold suppressed is not lost", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("is handed back when the jump's own release ends the hold", () => {
    const owed = jest.fn();
    const hold = new FollowHold(owed);
    const ticket = hold.take(10_000);
    hold.markOwed();
    expect(owed).not.toHaveBeenCalled();
    ticket.release();
    expect(owed).toHaveBeenCalledTimes(1);
  });

  it("is handed back when the hold ends by its bound", () => {
    const owed = jest.fn();
    const hold = new FollowHold(owed);
    hold.take(1000);
    hold.markOwed();
    jest.advanceTimersByTime(1000);
    expect(owed).toHaveBeenCalledTimes(1);
  });

  it("waits for a newer jump's end, not the older one's release", () => {
    const owed = jest.fn();
    const hold = new FollowHold(owed);
    const first = hold.take(10_000);
    hold.markOwed();
    const second = hold.take(10_000);
    first.release();
    expect(owed).not.toHaveBeenCalled();
    second.release();
    expect(owed).toHaveBeenCalledTimes(1);
  });

  it("is dropped when the reader drags, and owes nothing with no hold", () => {
    const owed = jest.fn();
    const hold = new FollowHold(owed);
    const ticket = hold.take(10_000);
    hold.markOwed();
    hold.releaseAll();
    ticket.release();
    hold.markOwed();
    hold.take(10_000).release();
    expect(owed).not.toHaveBeenCalled();
  });
});

describe("a window replacement's slow fetch does not use the hold up", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("renew restarts the bound for the same jump, even after it ran out", () => {
    const hold = new FollowHold();
    const ticket = hold.take(1000);
    jest.advanceTimersByTime(1000);
    expect(hold.held).toBe(false);
    expect(ticket.renew()).toBe(true);
    expect(hold.held).toBe(true);
    jest.advanceTimersByTime(999);
    expect(hold.held).toBe(true);
    ticket.release();
    expect(hold.held).toBe(false);
  });

  it("renew is refused once a newer jump took the hold", () => {
    const hold = new FollowHold();
    const older = hold.take(1000);
    const newer = hold.take(1000);
    expect(older.renew()).toBe(false);
    newer.release();
    expect(hold.held).toBe(false);
  });

  it("dispose leaves no timer behind", () => {
    const hold = new FollowHold();
    hold.take(1000);
    hold.dispose();
    expect(hold.held).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("the list internals the clamp correction reads", () => {
  // useChatScroll `readMeasuredCell` reads what VirtualizedList.scrollToIndex
  // reads; RN exposes no public getter. This holds the installed version to it.
  const rnDir = path.dirname(require.resolve("react-native/package.json"));
  const flatList = fs.readFileSync(path.join(rnDir, "Libraries/Lists/FlatList.js"), "utf8");
  const vlDir = path.dirname(
    require.resolve("@react-native/virtualized-lists/package.json", { paths: [rnDir] }),
  );
  const virtualizedList = fs.readFileSync(path.join(vlDir, "Lists/VirtualizedList.js"), "utf8");
  const metrics = fs.readFileSync(path.join(vlDir, "Lists/ListMetricsAggregator.js"), "utf8");

  it("FlatList keeps its VirtualizedList on `_listRef`", () => {
    expect(flatList).toMatch(/this\._listRef\.scrollToIndex\(/);
  });

  it("scrollToIndex uses `_listMetrics` and `_scrollMetrics.visibleLength` in the formula the correction inverts", () => {
    expect(virtualizedList).toMatch(/_listMetrics: ListMetricsAggregator/);
    expect(virtualizedList).toMatch(
      /Math\.max\(\s*0,\s*this\._listMetrics\.getCellOffsetApprox\(index, this\.props\) -\s*\(viewPosition \|\| 0\) \*\s*\(this\._scrollMetrics\.visibleLength - frame\.length\),?\s*\) - \(viewOffset \|\| 0\)/,
    );
  });

  it("the metrics answer an exact cell by `getCellMetrics(index, props)`", () => {
    expect(metrics).toMatch(
      /getCellMetrics\(index: number, props: CellMetricProps\): \?CellMetrics/,
    );
  });
});
