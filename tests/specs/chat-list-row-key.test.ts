/**
 * The chat list keys a row by its conversation alone, and
 * the motion that depends on the row staying mounted (A-2, I-5, I-7).
 *
 * The key held the last message's id and the unread count (Dec 2025), a
 * workaround for the deleted dataCache stack, which mutated summaries in place so
 * a row's memo never saw a change. `useSummaries` now hands a new object for every
 * changed row, so the key only remounted the row on every message: its scroll
 * position jumped and nothing in it could animate.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  EDGE_OPACITY_MIN,
  EDGE_OVERHANG,
  EDGE_RAMP,
  EDGE_SCALE_MIN,
  edgeAvatarStyle,
  edgeBox,
  edgeProgress,
  edgeScrollY,
  rowCenters,
} from "@/features/chats/listEdge";
import { rollsFrom, unreadLabel } from "@/ui/UnreadBadge/unreadRoll";
import { dialFrame, pullOf, PULL_THRESHOLD } from "@/ui/PullToRefresh/pullDial";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

/** Every row key the chat list and the pinned orbs are drawn with. */
function rowKeys(): string[] {
  const chats = read("features/chats/screens/ChatsScreen.tsx");
  const orbs = read("features/chats/components/GroupChatsSection/GroupChatsSection.tsx");
  const extractors = [...chats.matchAll(/keyExtractor=\{([^}]*)\}/g)].map(m => m[1]);
  const orbKeys = [...orbs.matchAll(/<GlassOrbItem\s+(?:\/\/[^\n]*\n\s*)*key=\{([^}]*)\}/g)].map(
    m => m[1],
  );
  return [...extractors, ...orbKeys];
}

describe("the row key holds no per-message value", () => {
  it("both lists are keyed, each by the conversation id alone", () => {
    const keys = rowKeys();
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key).toMatch(/\.conversation\.conversation_id/);
      expect(key).not.toMatch(
        /message_id|unreadCount|unread|lastMessage|sent_at|version|server_seq|`/,
      );
    }
  });

  it("no version counter forces the list to re-render", () => {
    expect(read("features/chats/hooks/useChatListFlow.ts")).not.toMatch(/listVersion/);
    expect(read("features/chats/screens/ChatsScreen.tsx")).not.toMatch(/listVersion/);
  });

  it("the summaries a row is drawn from are never mutated once set", () => {
    // The cause the key worked around: a published summary changed in place.
    // Assignments to a summary's fields happen only on the rows a load is still
    // building (the decrypt pass), before `setSummaries`.
    const summaries = read("presentation/hooks/useSummaries.ts");
    const assigned = [
      ...summaries.matchAll(
        /\bs\.(unreadCount|lastMessage|lastMessageDecrypted|previewLocked|decryptionFailed)\s*=[^=]/g,
      ),
    ];
    const decryptPass = summaries.indexOf("const needsDecryption");
    const published = summaries.indexOf("setSummaries(nextList)");
    expect(decryptPass).toBeGreaterThan(-1);
    for (const m of assigned) {
      expect(m.index).toBeGreaterThan(decryptPass);
      expect(m.index).toBeLessThan(published);
    }
  });

  it("the list still reports its visible rows (door presence) and draws its header", () => {
    const chats = read("features/chats/screens/ChatsScreen.tsx");
    expect(chats).toContain("onViewableItemsChanged={onViewableChats}");
    expect(chats).toContain("<Animated.FlatList");
    expect(chats).toMatch(/<View onLayout=\{onHeaderLayout\}>\{ListHeader\}<\/View>/);
  });
});

describe("A-2: avatars at the list's edges", () => {
  const top = 50;
  const bottom = 750;

  it("still in the middle, 0.7 and faded at an edge", () => {
    expect(edgeAvatarStyle(400, top, bottom, false)).toEqual({
      opacity: 1,
      transform: [{ scale: 1 }],
    });
    const atTop = edgeAvatarStyle(top - 10, top, bottom, false);
    expect(atTop.opacity).toBeCloseTo(EDGE_OPACITY_MIN);
    expect(atTop.transform).toEqual([{ scale: EDGE_SCALE_MIN }]);
    expect(edgeProgress(bottom + 40, top, bottom)).toBe(0);
    expect(edgeProgress(bottom - 25, top, bottom)).toBeCloseTo(0.5);
  });

  it("under reduced motion the avatar never scales", () => {
    const style = edgeAvatarStyle(top, top, bottom, true);
    expect(style.transform).toBeUndefined();
    expect(style.opacity).toBeLessThan(1);
  });

  it("Android's overscroll is held to the content's ends; iOS keeps its bounce", () => {
    expect(edgeScrollY(-30, 2000, 800, true)).toBe(0);
    expect(edgeScrollY(1300, 2000, 800, true)).toBe(1200);
    expect(edgeScrollY(-30, 2000, 800, false)).toBe(-30);
  });

  it("a row's centre comes from the padding, the header and the rows above it", () => {
    const heights = new Map([
      ["a", 80],
      ["b", 60],
    ]);
    expect(rowCenters(["a", "b"], heights, 100, 20)).toEqual({ a: 160, b: 231 });
  });

  it("an unmeasured row has no centre, and neither has any row after it", () => {
    const heights = new Map([
      ["a", 80],
      ["c", 80],
    ]);
    expect(rowCenters(["a", "b", "c"], heights, 0, 0)).toEqual({ a: 40 });
  });

  it("a list that fills in under a header that goes away leaves its middle rows still", () => {
    // Seen on a phone: a linked phone's list fills in as the sync lands, rows
    // arriving above the ones already drawn, under the hand-over notice that then
    // goes. Each step is what ChatsScreen writes (the order, the measured heights,
    // the padding, the header); at rest (scroll 0) every row whose centre is inside
    // the edges' ramp is drawn at full size, so the inputs are not what faded them.
    const screen = { top: 24, bottom: 915 - 24 };
    const padding = 254;
    const heights = new Map<string, number>();
    let order: string[] = [];
    const steps: { add: string[]; header: number }[] = [
      { add: ["c1", "c2", "c3"], header: 320 },
      { add: ["c4", "c5"], header: 320 },
      { add: ["c6", "c7", "c8", "c9"], header: 320 },
      { add: [], header: 0 },
    ];
    let centers: Record<string, number> = {};
    for (const step of steps) {
      order = [...step.add, ...order];
      for (const id of step.add) heights.set(id, 72);
      centers = rowCenters(order, heights, padding, step.header);
    }
    for (const [id, center] of Object.entries(centers)) {
      const style = edgeAvatarStyle(center, screen.top, screen.bottom, false);
      const inside = center < screen.bottom - (EDGE_RAMP - EDGE_OVERHANG);
      if (inside) expect({ id, ...style }).toEqual({ id, opacity: 1, transform: [{ scale: 1 }] });
    }
    // The rows at 55-85 % of the screen are among them.
    const mid = Object.values(centers).filter(c => c > 0.5 * 915 && c < 0.85 * 915);
    expect(mid.length).toBeGreaterThanOrEqual(3);
  });
});

describe("A-2: the edges are the window's, never a height the list measured", () => {
  // On a Pixel: linked with the keyboard up, then the link cover; six rows at
  // rest, centres 507 and 588 dp on a 923 dp screen, drawn at ~0.8 and ~0.7. Those
  // two figures put the bottom edge the avatars read near 520 dp, where a list
  // height taken with the keyboard up puts it; a tab return laid the screen out
  // again and they were right. The window's height is the same with a keyboard up
  // or down (edge to edge) and under any cover.
  const screen = 2424 / 2.625;
  const insets = { top: 24, bottom: 24 };

  it("rows in the middle of a short list are still at rest, at the device's own figures", () => {
    const box = edgeBox(screen, insets.top, insets.bottom);
    expect(box).toEqual({ top: 24, bottom: screen - 24 });
    for (const center of [184, 268, 342, 424, 507, 588]) {
      expect(edgeAvatarStyle(center, box.top, box.bottom, false)).toEqual({
        opacity: 1,
        transform: [{ scale: 1 }],
      });
    }
    // What a list height taken with a ~310 dp keyboard up made of the same rows.
    const stale = { top: 24, bottom: screen - 310 - 24 - 69 };
    expect(edgeAvatarStyle(507, stale.top, stale.bottom, false).opacity).toBeLessThan(1);
    expect(edgeAvatarStyle(588, stale.top, stale.bottom, false).opacity).toBeCloseTo(
      EDGE_OPACITY_MIN,
    );
  });

  it("a window shorter than the screen fades at the window's bottom", () => {
    // Split screen, freeform, an iPad's Split View: the window is the list.
    const appWindow = screen / 2;
    const box = edgeBox(appWindow, insets.top, insets.bottom);
    expect(box.bottom).toBe(appWindow - insets.bottom);
    expect(edgeAvatarStyle(box.bottom, box.top, box.bottom, false).opacity).toBeLessThan(0.5);
    expect(edgeAvatarStyle(box.bottom - 2 * EDGE_RAMP, box.top, box.bottom, false).opacity).toBe(1);
  });

  it("the real edges still shrink and fade", () => {
    const box = edgeBox(screen, insets.top, insets.bottom);
    expect(edgeAvatarStyle(box.bottom + EDGE_OVERHANG, box.top, box.bottom, false)).toEqual({
      opacity: EDGE_OPACITY_MIN,
      transform: [{ scale: EDGE_SCALE_MIN }],
    });
    expect(edgeAvatarStyle(box.top - EDGE_OVERHANG, box.top, box.bottom, false).opacity).toBe(
      EDGE_OPACITY_MIN,
    );
  });

  it("the chat list sets its box from the window and the insets, and logs it", () => {
    const chats = read("features/chats/screens/ChatsScreen.tsx");
    expect(chats).toMatch(/const \{ height: windowHeight \} = useWindowDimensions\(\);/);
    expect(chats).toMatch(/edgeBox\(windowHeight, insets\.top, insets\.bottom\)/);
    expect(chats).not.toMatch(/Dimensions\.get\("screen"\)/);
    expect(chats).toContain('logger.info("[Chats] A-2 edge box"');
    // No list measurement reaches the box: the list's layout is only logged.
    expect(chats).not.toMatch(/setListHeight|listHeight -/);
  });
});

/**
 * A separate defect, held here: Reanimated up to 4.5.2 could put back a
 * stale animated value. With FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS (on by default) a settled
 * animated value is copied into React state and then evicted from the native
 * registry. Up to 4.5.2 the eviction was by AGE (2 s, at the start of each 500 ms
 * JS tick): a JS stall over a second, which a linked phone's sync makes, evicted a
 * value React never got, and the next React commit put back the last value React
 * held. An avatar that sat faded long enough to settle, then rose to the middle,
 * could go back to faded. Not the Pixel's fade (that one survived 4.5.5,
 * see above). Fixed upstream in
 * 4.5.3 (software-mansion/react-native-reanimated#9987, cherry-pick of #9527):
 * a value is evicted only once React holds it, and a fresh worklet update
 * invalidates the synced copy. Native: it reaches a phone only with a rebuild.
 */
describe("A-2 rests on a Reanimated whose settled values reach React before eviction", () => {
  const ROOT = path.join(__dirname, "..", "..");
  const atLeast453 = (v: string) => {
    const [maj, min, pat] = v.split(".").map(n => parseInt(n, 10));
    return maj > 4 || (maj === 4 && (min > 5 || (min === 5 && pat >= 3)));
  };

  it("the lockfile resolves react-native-reanimated to 4.5.3 or later", () => {
    const lock = fs.readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
    const resolved = [...lock.matchAll(/^ {2}react-native-reanimated@(\d+\.\d+\.\d+)/gm)].map(
      m => m[1],
    );
    expect(resolved.length).toBeGreaterThan(0);
    for (const v of resolved) expect({ v, ok: atLeast453(v) }).toEqual({ v, ok: true });
  });

  it("the installed native registry evicts by sync status, never by age", () => {
    const pkg = path.join(ROOT, "node_modules", "react-native-reanimated");
    const proxy = fs.readFileSync(
      path.join(pkg, "Common/cpp/reanimated/NativeModules/ReanimatedModuleProxy.cpp"),
      "utf8",
    );
    expect(proxy).toContain("collectSettledUpdates");
    expect(proxy).not.toContain("getUpdatesOlderThanTimestamp");
    const registry = fs.readFileSync(
      path.join(pkg, "Common/cpp/reanimated/Fabric/updates/AnimatedPropsRegistry.cpp"),
      "utf8",
    );
    expect(registry).toContain("syncedTags_");
  });
});

/**
 * A further defect, held here: on React Native 0.86, Reanimated up to 4.7.0 sent
 * Android's synchronous prop updates to views that had no native view yet or no
 * longer had one. Each throw was caught and logged with its full stack on the
 * main thread, once per animated view and per native event, so a chat with many
 * animated rows froze for seconds on open and on unlock (Pixel). Fixed upstream
 * in 4.7.1 (software-mansion/react-native-reanimated#10435): the update is skipped
 * when the mounting manager has no such view, and any other failure is a one-line
 * warning. Native: it reaches a phone only with a rebuild.
 */
describe("Android's synchronous prop updates skip views that are not mounted", () => {
  const ROOT = path.join(__dirname, "..", "..");
  const atLeast471 = (v: string) => {
    const [maj, min, pat] = v.split(".").map(n => parseInt(n, 10));
    return maj > 4 || (maj === 4 && (min > 7 || (min === 7 && pat >= 1)));
  };

  it("the lockfile resolves react-native-reanimated to 4.7.1 or later", () => {
    const lock = fs.readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
    const resolved = [...lock.matchAll(/^ {2}react-native-reanimated@(\d+\.\d+\.\d+)/gm)].map(
      m => m[1],
    );
    expect(resolved.length).toBeGreaterThan(0);
    // MUTATION: a downgrade below 4.7.1 brings the main-thread exception flood back.
    for (const v of resolved) expect({ v, ok: atLeast471(v) }).toEqual({ v, ok: true });
  });

  it("the installed native proxy checks the view exists and never logs the full stack", () => {
    const proxy = fs.readFileSync(
      path.join(
        ROOT,
        "node_modules",
        "react-native-reanimated",
        "android/src/main/java/com/swmansion/reanimated/NativeProxy.kt",
      ),
      "utf8",
    );
    expect(proxy).toContain("getViewExists");
    expect(proxy).not.toContain('failed for tag $viewTag", e)');
  });
});

describe("I-5: the unread badge rolls only on an arrival", () => {
  it("rolls up, never down, and not past 99", () => {
    expect(rollsFrom(2, 3)).toBe(true);
    expect(rollsFrom(3, 0)).toBe(false);
    expect(rollsFrom(5, 2)).toBe(false);
    expect(rollsFrom(4, 4)).toBe(false);
    expect(rollsFrom(99, 100)).toBe(true);
    expect(rollsFrom(120, 140)).toBe(false);
    expect(unreadLabel(100)).toBe("99+");
  });

  it("the row draws the badge that rolls", () => {
    const row = read("features/chats/components/ChatListItem/ChatListItem.tsx");
    expect(row).toMatch(/<UnreadBadge\s+count=\{unreadCount\}/);
  });
});

describe("I-7: pull to sync", () => {
  it("the dial fills with the pull and is a full sweep at the threshold", () => {
    expect(pullOf(10)).toBe(0);
    expect(pullOf(-100)).toBe(50);
    expect(dialFrame(0, PULL_THRESHOLD)).toEqual({ dash: 0, scale: 0.5, rotate: 0 });
    expect(dialFrame(PULL_THRESHOLD * 2, PULL_THRESHOLD)).toEqual({
      dash: 70,
      scale: 1,
      rotate: 270,
    });
  });

  it("iOS turns the spinner while refreshing; Android keeps the native gesture with the same indicator", () => {
    const pull = read("ui/PullToRefresh/PullToRefresh.tsx");
    // While the screen reports a refresh, or until the dial a refresh held has settled out.
    expect(pull).toMatch(/refreshing \|\| spinnerShown \? \(\s*<Spinner/);
    expect(pull).toMatch(/<RefreshControl[\s\S]*colors=\{\["transparent"\]\}/);
    expect(pull).not.toMatch(/ActivityIndicator/);
    expect(pull).toContain('fireHaptic("selection")');
  });
});
