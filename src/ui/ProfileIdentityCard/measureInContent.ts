/**
 * Where a view sits in a scroll view's CONTENT: what the action bar
 * pins from. `onLayout`'s `y` is relative to the view's parent, so inside any
 * wrapper (a section, a list header) it reads 0 and the bar would pin at once; the
 * measure is taken against the scroll view's inner content view instead.
 */
/** A host view that can measure itself against an ancestor (RN `View`). */
export interface ContentMeasurable {
  measureLayout(
    relativeTo: never,
    onSuccess: (x: number, y: number, width: number, height: number) => void,
    onFail?: () => void,
  ): void;
}

/** What a scroll view instance offers (RN `ScrollView.getInnerViewRef`). */
export interface ScrollContentHost {
  getInnerViewRef?: () => unknown;
}

/** The scroll view's ref was not given to the `Animated.ScrollView` (`useProfileScroll`). */
export class ProfileScrollNotAttachedError extends Error {
  constructor() {
    super(
      "the profile's scroll view is not attached: pass `ref={scroll.scrollRef}` to its Animated.ScrollView",
    );
    this.name = "ProfileScrollNotAttachedError";
  }
}

/** The measure itself was refused (the bar is not inside that scroll view's content). */
export class ProfileScrollMeasureError extends Error {
  constructor() {
    super("the action bar could not be measured against the scroll view's content");
    this.name = "ProfileScrollMeasureError";
  }
}

/** Measure `node` against `scrollView`'s content and hand on its top; a refusal throws by name. */
export function measureInScrollContent(
  node: ContentMeasurable,
  scrollView: ScrollContentHost | null | undefined,
  onTop: (y: number) => void,
): void {
  const content = scrollView?.getInnerViewRef?.();
  if (!content) throw new ProfileScrollNotAttachedError();
  node.measureLayout(
    content as never,
    (_x, y) => onTop(y),
    () => {
      throw new ProfileScrollMeasureError();
    },
  );
}
