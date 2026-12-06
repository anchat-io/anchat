/**
 * The shared scroll state of a profile screen: the offset a parent
 * `Animated.ScrollView` writes on the UI thread, and the card's height the card
 * writes from its layout. The card, the action bar and the compact title read
 * both; nothing crosses to the JS thread while the page scrolls.
 *
 *   const scroll = useProfileScroll();
 *   <Animated.ScrollView ref={scroll.scrollRef} onScroll={scroll.onScroll} scrollEventThrottle={16}>
 *     <ProfileIdentityCard scroll={scroll} … />
 *     <ProfileActionBar scroll={scroll} pinTop={barHeight} … />
 *   </Animated.ScrollView>
 *   // in the header: <ProfileCompactTitle scroll={scroll} … />
 */

import {
  type default as Animated,
  scrollTo,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";

export interface ProfileScroll {
  /** The scroll view's vertical offset. */
  scrollY: SharedValue<number>;
  /** The card's laid-out height (0 until measured). */
  cardHeight: SharedValue<number>;
  /** The `onScroll` of the parent `Animated.ScrollView`. */
  onScroll: ReturnType<typeof useAnimatedScrollHandler>;
  /** The `ref` of the parent `Animated.ScrollView`: the action bar measures against its content. */
  scrollRef: ReturnType<typeof useAnimatedRef<Animated.ScrollView>>;
  /** The parent scroll view's `onLayout` and `onContentSizeChange`: how far it can scroll. */
  onLayout: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onContentSizeChange: (width: number, height: number) => void;
}

/**
 * The scroll range over which the title comes in (`titleAvatarRange`). Given, a scroll that
 * stops part way through it settles at the nearer end (a short page left the
 * title half in), so the bar is always either the hero's or the title's, never between.
 */
export interface ProfileSnapRange {
  from: number;
  to: number;
}

/**
 * Where a scroll that stopped at `y` settles: the nearer end of the range, or where it is.
 * A page too short to scroll the hero away (`maxY` short of `to`) settles back at `from`: the
 * hero and its text stay in full rather than half gone over an empty page.
 */
export function snapTarget(y: number, from: number, to: number, maxY: number): number {
  "worklet";
  if (to <= from || y <= from || y >= to) return y;
  if (maxY < to) return from;
  return y - from < to - y ? from : to;
}

/**
 * `rest` is the offset the page rests at when it is not 0 (iOS: a list under a bar by
 * `contentInset` rests at -inset). `scrollY` and the snap range are then relative to it, so
 * a screen reads the same numbers on both platforms.
 */
export function useProfileScroll(snap?: ProfileSnapRange, rest = 0): ProfileScroll {
  const scrollY = useSharedValue(0);
  const cardHeight = useSharedValue(0);
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const from = snap?.from ?? 0;
  const to = snap?.to ?? 0;
  const viewportHeight = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const settle = (y: number) => {
    "worklet";
    const maxY = Math.max(0, contentHeight.value - viewportHeight.value);
    const target = snapTarget(y - rest, from, to, maxY - rest);
    if (target !== y - rest) scrollTo(scrollRef, 0, target + rest, true);
  };
  const onScroll = useAnimatedScrollHandler(
    {
      onScroll: event => {
        scrollY.value = event.contentOffset.y - rest;
      },
      // A drag let go with no fling settles at once; a fling settles where its momentum ends.
      onEndDrag: event => {
        if (snap && Math.abs(event.velocity?.y ?? 0) < 0.1) settle(event.contentOffset.y);
      },
      onMomentumEnd: event => {
        if (snap) settle(event.contentOffset.y);
      },
    },
    [from, to, rest],
  );
  const onLayout = (event: { nativeEvent: { layout: { height: number } } }) => {
    viewportHeight.value = event.nativeEvent.layout.height;
  };
  const onContentSizeChange = (_width: number, height: number) => {
    contentHeight.value = height;
  };
  return { scrollY, cardHeight, onScroll, scrollRef, onLayout, onContentSizeChange };
}
