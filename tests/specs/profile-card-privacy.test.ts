/**
 * The shared profile pieces every
 * profile is built from: the identity card, its action bar and
 * compact title, and the tab strip.
 *
 * 1. PRIVACY, read from the source (this suite renders no native view): every
 *    avatar, name, handle, pill, bio and footer the card draws is inside a
 *    `PrivacyShield` of its kind, in the card itself, so no screen can draw one
 *    bare. A pill and the footer's end are shielded as images: their colour can
 *    name a tier or a role (the rule of UserProfileScreen's tier pill). The card
 *    never sees a person: no `username`, no `@{…}` (profile-directory-static).
 * 2. NO SHADOW on scroll (the owner): none of these files draws one.
 * 3. The tab strip is a tab list with selected states.
 * 4. The scroll effect's and the strip's geometry, computed.
 * 5. the cover hero (the friend profile and the own one on Settings): the
 *    cover (the face, blurred), the avatar, the name, handle, tier, bio and line are
 *    each inside their shield in the hero itself; the cover's scroll and the own
 *    avatar coming into the Settings title, computed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";

import {
  measureInScrollContent,
  ProfileScrollNotAttachedError,
} from "@/ui/ProfileIdentityCard/measureInContent";
import {
  SURFACE_LEAD,
  surfaceProgress,
  CARD_LAG,
  CARD_MIN_SCALE,
  COMPACT_DISTANCE,
  cardScrollStyle,
  compactProgress,
  pinOffset,
  titleProgress,
} from "@/ui/ProfileIdentityCard/profileScroll";
import {
  COVER_MAX_DIM,
  COVER_PARALLAX,
  coverDim,
  coverTransform,
} from "@/ui/ProfileCover/coverScroll";
import { titleAvatarProgress, titleAvatarRange } from "@/ui/ProfileIdentityCard/titleAvatarScroll";
import {
  pillMove,
  ProfileTabsSelectionError,
  segmentOffset,
  segmentWidth,
  selectedIndex,
  TAB_STRIP_INSET,
} from "@/ui/ProfileTabs/tabGeometry";

const SRC = join(__dirname, "..", "..", "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");

const CARD = "ui/ProfileIdentityCard/ProfileIdentityCard.tsx";
const TITLE = "ui/ProfileIdentityCard/ProfileCompactTitle.tsx";
const BAR = "ui/ProfileIdentityCard/ProfileActionBar.tsx";
const TABS = "ui/ProfileTabs/ProfileTabs.tsx";
const COVER = "ui/ProfileCover/ProfileCoverHero.tsx";
const COVER_ACTIONS = "ui/ProfileCover/ProfileCoverActions.tsx";
const OWN_TITLE = "features/settings/components/ProfileHero/OwnTitleAvatar.tsx";
const TITLE_SLOT = "ui/ProfileIdentityCard/TitleAvatarSlot.tsx";
const TITLE_PANEL = "ui/ProfileIdentityCard/ProfileTitlePanel.tsx";

type Kind = "text" | "image" | "avatar";

/**
 * Each `{expr}` JSX child whose text is in `wanted`, with the kind of the nearest
 * enclosing `<PrivacyShield kind="…">`, or null when none encloses it.
 */
function shieldsOf(source: string, wanted: readonly string[]): Map<string, (Kind | null)[]> {
  const sf = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = new Map<string, (Kind | null)[]>();
  const kindOf = (node: ts.Node): Kind | null => {
    for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
      if (ts.isJsxElement(p) && p.openingElement.tagName.getText(sf) === "PrivacyShield") {
        for (const attr of p.openingElement.attributes.properties) {
          if (
            ts.isJsxAttribute(attr) &&
            attr.name.getText(sf) === "kind" &&
            attr.initializer &&
            ts.isStringLiteral(attr.initializer)
          ) {
            return attr.initializer.text as Kind;
          }
        }
        return null;
      }
    }
    return null;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isJsxExpression(n) && n.expression && ts.isJsxElement(n.parent)) {
      const text = n.expression.getText(sf);
      if (wanted.includes(text)) found.set(text, [...(found.get(text) ?? []), kindOf(n)]);
    }
    // A drawn element, asked for as `<Tag>` (the hero draws its own `UserAvatar`s).
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = `<${n.tagName.getText(sf)}>`;
      if (wanted.includes(tag)) found.set(tag, [...(found.get(tag) ?? []), kindOf(n)]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("the identity card shields everything it draws of a person or a group", () => {
  const card = read(CARD);
  const expected: Record<string, Kind> = {
    avatar: "avatar",
    avatarBadge: "avatar",
    name: "text",
    nameAdornment: "text",
    handle: "text",
    "pill.label": "avatar",
    bio: "text",
    footerStart: "text",
    footerEnd: "avatar",
  };

  it("each one is drawn, and every place it is drawn is inside its kind of shield", () => {
    const found = shieldsOf(card, Object.keys(expected));
    for (const [expr, kind] of Object.entries(expected)) {
      // MUTATION: `{name}` moved out of its `<PrivacyShield kind="text">` — [null] here.
      expect([expr, found.get(expr)]).toEqual([expr, expect.arrayContaining([kind])]);
      expect([expr, found.get(expr)!.every(k => k === kind)]).toEqual([expr, true]);
    }
  });

  it("the compact title shields its avatar and name too", () => {
    const found = shieldsOf(read(TITLE), ["avatar", "name"]);
    expect(found.get("avatar")).toEqual(["avatar"]);
    expect(found.get("name")).toEqual(["text"]);
  });

  it("the finder catches a bare one", () => {
    const bare = `const a = <View><Text>{name}</Text><PrivacyShield kind="text"><Text>{bio}</Text></PrivacyShield></View>;`;
    const found = shieldsOf(bare, ["name", "bio"]);
    expect(found.get("name")).toEqual([null]);
    expect(found.get("bio")).toEqual(["text"]);
  });

  it("never sees a person: no username and no hand-made @handle", () => {
    for (const file of [CARD, TITLE, BAR, TABS]) {
      const src = read(file);
      expect([file, /username/.test(src)]).toEqual([file, false]);
      expect([file, /@\{|`@\$\{/.test(src)]).toEqual([file, false]);
    }
  });
});

describe("the avatar's shape", () => {
  it.each([CARD, TITLE])(
    "%s clips the avatar shield to `avatarRadius`, a circle by default",
    file => {
      const src = read(file);
      // MUTATION: the shield's radius fixed at avatarSize / 2 — a group's rounded-square
      // avatar and its LIVE badge are cut to a circle.
      expect(src).toMatch(/avatarRadius\?: number;/);
      expect(src).toContain("avatarRadius ?? avatarSize / 2");
      expect(src).not.toMatch(/coverBorderRadius=\{avatarSize \/ 2\}/);
    },
  );
});

describe("the cover hero shields everything it draws of a person", () => {
  const hero = read(COVER);

  it("the cover and the avatar (both the face) are inside avatar shields, every place", () => {
    const found = shieldsOf(hero, ["<UserAvatar>"]);
    // MUTATION: the blurred cover drawn outside its shield — the face shows under the shields.
    expect(found.get("<UserAvatar>")).toEqual(["avatar", "avatar"]);
    expect(hero).toMatch(/size=\{side\}\s*backdrop/);
  });

  it("the name, handle, bio and line are text shields; the tier's name an image shield", () => {
    const expected: Record<string, Kind> = {
      name: "text",
      nameAdornment: "text",
      handle: "text",
      bio: "text",
      meta: "text",
      tierLabel: "avatar",
      avatarOverlay: "avatar",
    };
    const found = shieldsOf(hero, Object.keys(expected));
    for (const [expr, kind] of Object.entries(expected)) {
      expect([expr, found.get(expr)]).toEqual([expr, [kind]]);
    }
  });

  it("never sees a person: no username and no hand-made @handle", () => {
    for (const file of [COVER, COVER_ACTIONS]) {
      const src = read(file);
      expect([file, /username/.test(src)]).toEqual([file, false]);
      expect([file, /@\{|`@\$\{/.test(src)]).toEqual([file, false]);
    }
  });

  it("the own avatar in the Settings title is shielded and carries no name", () => {
    // The slot (shared with the friend's panel) draws the picture inside its shield.
    expect(shieldsOf(read(TITLE_SLOT), ["picture"]).get("picture")).toEqual(["avatar"]);
    const own = read(OWN_TITLE);
    expect(own).toMatch(/<TitleAvatarSlot\b/);
    expect(own).not.toMatch(/<Text\b/);
  });

  it("a friend's title panel shields its avatar (the slot) and its name", () => {
    const panel = read(TITLE_PANEL);
    expect(panel).toMatch(/<TitleAvatarSlot\b[^>]*picture=\{avatar\}/);
    expect(shieldsOf(panel, ["name"]).get("name")).toEqual(["text"]);
  });
});

describe("the cover and the Settings title avatar, computed", () => {
  it("a pull grows the picture so the uncovered strip stays filled", () => {
    // A pull of 50 on a 400 picture: 100 more, 50 on each side, the strip above covered.
    expect(coverTransform(-50, 400, false)).toEqual([{ scale: 1.25 }]);
    expect(coverTransform(100, 400, false)).toEqual([{ translateY: 100 * COVER_PARALLAX }]);
    expect(coverTransform(0, 400, false)).toEqual([{ translateY: 0 }]);
    // Reduced motion: nothing moves or grows.
    expect(coverTransform(-50, 400, true)).toEqual([]);
    expect(coverTransform(100, 400, true)).toEqual([]);
  });

  it("the cover darkens as it goes, and not before it is measured", () => {
    expect(coverDim(0, 200)).toBe(0);
    expect(coverDim(100, 200)).toBeCloseTo(COVER_MAX_DIM / 2);
    expect(coverDim(400, 200)).toBe(COVER_MAX_DIM);
    expect(coverDim(-30, 200)).toBe(0);
    expect(coverDim(100, 0)).toBe(0);
  });

  it("the title avatar comes in while the hero's avatar passes under the bar", () => {
    // Avatar top 150 in the content, 108 tall, the bar's bottom at 100.
    const r = titleAvatarRange(150, 108, 100);
    expect(r).toEqual({ from: 50, to: 158 });
    expect(titleAvatarProgress(0, r.from, r.to, false)).toBe(0);
    expect(titleAvatarProgress(104, r.from, r.to, false)).toBeCloseTo(0.5);
    expect(titleAvatarProgress(400, r.from, r.to, false)).toBe(1);
    // Reduced: a switch at half way, no glide.
    expect(titleAvatarProgress(90, r.from, r.to, true)).toBe(0);
    expect(titleAvatarProgress(110, r.from, r.to, true)).toBe(1);
    // An avatar already under the bar at rest starts at 0, never a negative scroll.
    expect(titleAvatarRange(40, 108, 100)).toEqual({ from: 0, to: 108 });
  });
});

describe("no shadow on scroll (owner)", () => {
  it.each([CARD, TITLE, BAR, TABS, COVER, COVER_ACTIONS, OWN_TITLE, TITLE_SLOT, TITLE_PANEL])(
    "%s draws none",
    file => {
      const code = read(file)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      // MUTATION: an `elevation` to lift the pinned bar on Android — a black shadow under it.
      expect(code).not.toMatch(/shadow(Color|Opacity|Radius|Offset)|elevation\s*:/);
    },
  );
});

describe("the tab strip is a tab list", () => {
  const src = read(TABS);
  it("the strip, its tabs and their selected state are said to assistive technology", () => {
    expect(src).toContain('accessibilityRole="tablist"');
    expect(src).toContain('accessibilityRole="tab"');
    expect(src).toContain("accessibilityState={{ selected: on }}");
  });
  it("the pill moves on the UI thread, on the tokens", () => {
    expect(src).toMatch(/withSpring\(to, springFor\(theme\.motion\.spring\.smooth\)\)/);
    const fade = src.slice(src.indexOf('move === "fade"'), src.indexOf("} else {"));
    expect(fade).toContain("x.value = to;");
    expect(fade).toContain("withTiming(1, reducedFade())");
    // No chosen tab: no pill.
    expect(src).toContain("width > 0 && index >= 0 ?");
  });

  it("an unknown `selected` is a named error in development, no chosen tab in a release", () => {
    const keys = ["media", "files", "groups"];
    expect(selectedIndex(keys, "files", true)).toBe(1);
    // MUTATION: `Math.max(0, …)` — tab 0 lit for a key the screen got wrong.
    expect(() => selectedIndex(keys, "links", true)).toThrow(ProfileTabsSelectionError);
    expect(selectedIndex(keys, "links", false)).toBe(-1);
  });

  it("the pill is set, never slid, the first time and on a new width (a rotation)", () => {
    expect(pillMove(null, { width: 300, index: 1 }, false)).toBe("snap");
    // MUTATION: a width change springs — the pill slides across on a rotation.
    expect(pillMove({ width: 300, index: 1 }, { width: 600, index: 1 }, false)).toBe("snap");
    expect(pillMove({ width: 300, index: 1 }, { width: 300, index: 2 }, false)).toBe("spring");
    expect(pillMove({ width: 300, index: 1 }, { width: 300, index: 2 }, true)).toBe("fade");
    expect(pillMove({ width: 300, index: 1 }, { width: 300, index: 1 }, false)).toBe("none");
    expect(pillMove({ width: 300, index: 1 }, { width: 300, index: -1 }, false)).toBe("none");
    expect(pillMove({ width: 300, index: -1 }, { width: 300, index: 2 }, false)).toBe("snap");
    expect(pillMove(null, { width: 0, index: 0 }, false)).toBe("none");
  });
});

describe("the action bar pins from where it sits in the scroll CONTENT", () => {
  it("wrapped: measured against the scroll view's content, not its parent's frame", () => {
    const content = { name: "inner content view" };
    const scrollView = { getInnerViewRef: () => content };
    // The bar inside a wrapper: 0 in its parent, 340 in the scroll content.
    const bar = {
      measureLayout: (relativeTo: unknown, ok: (x: number, y: number) => void) =>
        ok(0, relativeTo === content ? 340 : 0),
    };
    let top = -1;
    measureInScrollContent(bar as never, scrollView, y => {
      top = y;
    });
    // MUTATION: `layout.y` (the parent's frame) — 0, and the bar pins at once.
    expect(top).toBe(340);
  });

  it("a scroll view not given `scroll.scrollRef` is a named error", () => {
    const bar = { measureLayout: () => undefined };
    expect(() => measureInScrollContent(bar as never, null, () => undefined)).toThrow(
      ProfileScrollNotAttachedError,
    );
  });

  it("the bar never reads its parent-relative layout", () => {
    const bar = read(BAR)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(bar).not.toMatch(/layout\.y|nativeEvent\.layout/);
    expect(bar).toContain("measureInScrollContent(");
  });
});

describe("the card never shows through the bar", () => {
  it("the card lags inside its own clipped frame", () => {
    const card = read(CARD);
    expect(card).toMatch(/frame: \{\s*overflow: "hidden",/);
    expect(card).toMatch(/<View testID=\{testID\} onLayout=\{onLayout\} style=\{styles\.frame\}>/);
  });

  it("the bar's surface is opaque by the time it pins", () => {
    // The bar lies at 300 in the content and pins 56 from the top: at 244.
    expect(surfaceProgress(244 - SURFACE_LEAD - 1, 300, 56, false)).toBe(0);
    expect(surfaceProgress(244 - SURFACE_LEAD / 2, 300, 56, false)).toBeCloseTo(0.5);
    // MUTATION: the surface on the compact progress — still clear at the pin.
    expect(surfaceProgress(244, 300, 56, false)).toBe(1);
    expect(surfaceProgress(243, 300, 56, true)).toBe(0);
    expect(surfaceProgress(244, 300, 56, true)).toBe(1);
  });
});

describe("geometry", () => {
  it("the strip's segments are equal, inside its inset", () => {
    expect(segmentWidth(0, 4)).toBe(0);
    expect(segmentWidth(208, 4)).toBe(50);
    expect(segmentOffset(208, 4, 0)).toBe(TAB_STRIP_INSET);
    expect(segmentOffset(208, 4, 3)).toBe(TAB_STRIP_INSET + 150);
    // A stale index never puts the pill outside the strip.
    expect(segmentOffset(208, 4, 9)).toBe(TAB_STRIP_INSET + 150);
    expect(segmentOffset(208, 4, -1)).toBe(TAB_STRIP_INSET);
  });

  it("the card rises more slowly than the page, shrinks a little and fades", () => {
    expect(cardScrollStyle(0, 200, false)).toEqual({
      opacity: 1,
      transform: [{ translateY: 0 }, { scale: 1 }],
    });
    const half = cardScrollStyle(100, 200, false);
    expect(half.opacity).toBeCloseTo(0.5);
    expect(half.transform).toEqual([
      { translateY: 100 * CARD_LAG },
      { scale: 1 - (1 - CARD_MIN_SCALE) / 2 },
    ]);
    // A pull past the top leaves it at rest; a card not measured stays put.
    expect(cardScrollStyle(-40, 200, false).transform).toEqual([{ translateY: 0 }, { scale: 1 }]);
    expect(cardScrollStyle(100, 0, false).opacity).toBe(1);
  });

  it("reduced motion: the card only fades, and the compact forms switch", () => {
    // MUTATION: the parallax kept under reduced motion — the card moves.
    expect(cardScrollStyle(100, 200, true)).toEqual({ opacity: 0.5, transform: [] });
    expect(compactProgress(300 + COMPACT_DISTANCE * 0.4, 300, 0, true)).toBe(0);
    expect(compactProgress(300 + COMPACT_DISTANCE * 0.6, 300, 0, true)).toBe(1);
    expect(titleProgress(170, 200, true)).toBe(1);
  });

  it("the bar pins under the header and turns compact over a fixed distance", () => {
    expect(pinOffset(100, 300, 56)).toBe(0);
    expect(pinOffset(300, 300, 56)).toBe(56);
    expect(compactProgress(244, 300, 56, false)).toBe(0);
    expect(compactProgress(244 + COMPACT_DISTANCE / 2, 300, 56, false)).toBeCloseTo(0.5);
    expect(compactProgress(1000, 300, 56, false)).toBe(1);
  });

  it("the compact title comes in over the card's last third", () => {
    expect(titleProgress(100, 300, false)).toBe(0);
    expect(titleProgress(250, 300, false)).toBeCloseTo(0.5);
    expect(titleProgress(400, 300, false)).toBe(1);
    expect(titleProgress(400, 0, false)).toBe(0);
  });
});
