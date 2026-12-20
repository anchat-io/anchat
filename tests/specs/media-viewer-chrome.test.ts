/**
 * The full-screen viewer's buttons: round, icon-only, on each system's own
 * surface, hidden and shown by a tap on the picture.
 *
 * The rules live in `viewerChrome.ts` and are tested here. The suite renders
 * no JSX, so how the components use them is read from their source: the
 * viewer's Modal is never mounted on open, both viewers draw the one chrome,
 * the chrome uses the motion tokens, and every button has a role and a name.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  chromeFadeMs,
  chromePointerEvents,
  chromeShownFor,
  chromeSurfaceOf,
  closeShownFor,
  glassSeconds,
} from "@/ui/MediaViewer/viewerChrome";
import { motion } from "@/ui/theme/motion";

/** A source file without its comments: a comment naming the bug is not the bug. */
const read = (rel: string) =>
  readFileSync(join(__dirname, "..", "..", "src", rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

const VIEWER = "ui/MediaViewer/MediaViewer.tsx";
const CHROME = "ui/MediaViewer/MediaViewerChrome.tsx";
const BUTTON = "ui/MediaViewer/ViewerButton.tsx";
const RULES = "ui/MediaViewer/viewerChrome.ts";
const BUBBLE = "ui/AttachmentBubble/AttachmentBubble.tsx";

describe("the viewer's buttons: the rules", () => {
  it("a video page keeps the buttons whatever the toggle says; a picture follows the toggle", () => {
    // MUTATION: `chromeShownFor` returns `showControls` alone.
    const presented = true;
    expect(chromeShownFor({ showControls: false, isVideo: true, presented })).toBe(true);
    expect(chromeShownFor({ showControls: true, isVideo: true, presented })).toBe(true);
    expect(chromeShownFor({ showControls: false, isVideo: false, presented })).toBe(false);
    expect(chromeShownFor({ showControls: true, isVideo: false, presented })).toBe(true);
  });

  it("nothing is shown before the viewer is presented: the glass never mounts under its fade-in", () => {
    // MUTATION: `presented` ignored — the buttons mount while the viewer is still fading in.
    for (const showControls of [true, false]) {
      for (const isVideo of [true, false]) {
        expect(chromeShownFor({ showControls, isVideo, presented: false })).toBe(false);
      }
    }
    expect(closeShownFor({ presented: false })).toBe(false);
  });

  it("Close is shown whenever the viewer is presented, whatever the toggle says", () => {
    // MUTATION: Close follows the toggle — a tap hides the only way out on iOS.
    expect(closeShownFor({ presented: true })).toBe(true);
  });

  it("hidden buttons take no taps; shown, a tap between them reaches the picture", () => {
    // MUTATION: `chromePointerEvents(false)` returns "box-none".
    expect(chromePointerEvents(false)).toBe("none");
    expect(chromePointerEvents(true)).toBe("box-none");
  });

  it("glass only where the OS has it, the blur on an older iPhone, Material on Android", () => {
    // MUTATION: `chromeSurfaceOf("ios", false)` returns "glass".
    expect(chromeSurfaceOf("ios", true)).toBe("glass");
    expect(chromeSurfaceOf("ios", false)).toBe("blur");
    expect(chromeSurfaceOf("android", false)).toBe("material");
    expect(chromeSurfaceOf("android", true)).toBe("material");
  });

  it("the fade is on the motion tokens, and the glass is given it in seconds", () => {
    expect(chromeFadeMs(true, false)).toBe(motion.duration.normal);
    expect(chromeFadeMs(false, false)).toBe(motion.duration.fast);
    expect(chromeFadeMs(true, true)).toBe(motion.duration.reduced);
    expect(chromeFadeMs(false, true)).toBe(motion.duration.reduced);
    // MUTATION: `glassSeconds` returns the milliseconds.
    expect(glassSeconds(motion.duration.normal)).toBeCloseTo(motion.duration.normal / 1000);
    expect(read(BUTTON)).toMatch(
      /animationDuration: glassSeconds\(chromeFadeMs\(shown, reduced\)\)/,
    );
  });
});

describe("the viewer's buttons: the source", () => {
  it("the page counter is drawn on the buttons' own surface, with their fade", () => {
    const chrome = read(CHROME);
    // MUTATION: the counter back on its own dark box — it reads as a different set from the
    // round buttons beside it (glass on iOS, the Material circle on Android).
    expect(chrome).toMatch(/<ViewerPill text=\{counter\} surface=\{surface\} shown=\{shown\} \/>/);
    expect(chrome).not.toMatch(/styles\.counter\b/);
    const button = read(BUTTON);
    expect(button).toMatch(/export function ViewerPill\(/);
    // The pill is as tall as the button on each surface.
    expect(button).toMatch(/iosPill: \{\s+height: IOS_SIZE,/);
    expect(button).toMatch(/materialPill: \{\s+height: MATERIAL_SIZE,/);
  });

  it("the viewer's Modal is mounted whether or not the viewer is open", () => {
    const viewer = read(VIEWER);
    // MUTATION: wrap `<LockAwareModal>` in `visible &&`.
    expect(viewer).toMatch(/return \(\s*<LockAwareModal\s+visible=\{visible\}/);
    expect(viewer).not.toMatch(
      /(visible|showControls|chromeShown|isOpen)\s*&&\s*\(?\s*<LockAwareModal/,
    );
    expect(viewer).not.toMatch(/if \(!visible\) return null/);
    // The single video's player: on whether its file is held, never on open.
    const bubble = read(BUBBLE);
    expect(bubble).not.toMatch(/showVideoPlayer\s*&&\s*\(?\s*<LockAwareModal/);
    expect(bubble.match(/<LockAwareModal\s+visible=\{showVideoPlayer\}/g)).toHaveLength(2);
  });

  it("the buttons stay mounted: `shown` fades them and takes their taps, never unmounts them", () => {
    const chrome = read(CHROME);
    expect(chrome).not.toMatch(/\bshown\s*&&/);
    expect(chrome).not.toMatch(/\bshown\s*\?\s*\(?\s*</);
    expect(chrome.match(/pointerEvents=\{pointerEvents\}/g)).toHaveLength(1);
    expect(chrome).toMatch(/const pointerEvents = chromePointerEvents\(shown\);/);
    // The viewer hands the chrome its rules' answers.
    expect(read(VIEWER)).toMatch(
      /<MediaViewerChrome\s+shown=\{chromeShown\}\s+closeShown=\{closeShown\}/,
    );
  });

  it("Close follows `closeShown` alone, outside what hides the other buttons", () => {
    const chrome = read(CHROME);
    // MUTATION: Close given `shown` — the toggle hides it again.
    expect(chrome).toMatch(
      /icon="xmark"\s+label="Close"\s+surface=\{surface\}\s+shown=\{closeShown\}/,
    );
    // The header row and Close's own wrapper take their taps by `closeShown`.
    expect(chrome.match(/pointerEvents=\{chromePointerEvents\(closeShown\)\}/g)).toHaveLength(2);
    expect(chrome).toMatch(/accessibilityElementsHidden=\{!closeShown\}/);
  });

  it("both viewers present their buttons only once their Modal is shown", () => {
    const viewer = read(VIEWER);
    const bubble = read(BUBBLE);
    // MUTATION: no `onShow` — `presented` never turns true and nothing is drawn.
    expect(viewer).toMatch(/onShow=\{onShown\}/);
    expect(viewer).toMatch(/const chromeShown = chromeShownFor\(\{[\s\S]*?presented,\s*\}\)/);
    expect(bubble.match(/onShow=\{\(\) => setVideoPresented\(true\)\}/g)).toHaveLength(2);
    expect(bubble).toMatch(/shown=\{videoPresented && !videoChromeAway\}/);
  });

  it("a tap on the picture is never lost to the double tap's wait", () => {
    const viewer = read(VIEWER);
    const single = viewer.match(/const singleTapGesture = Gesture\.Tap\(\)[\s\S]*?;/)?.[0] ?? "";
    const double =
      viewer.match(/const doubleTapGesture = Gesture\.Tap\(\)[\s\S]*?\.onEnd/)?.[0] ?? "";
    // MUTATION: the single at a quarter second, or waiting on its own — it ends before the
    // double gives up, and fails.
    expect(single).toMatch(/\.numberOfTaps\(1\)\s*\.maxDuration\(500\)/);
    expect(single).not.toMatch(/maxDelay|requireExternalGestureToFail/);
    // The double gives up a quarter second after the first tap; the one wait is the Exclusive's.
    expect(double).toMatch(/\.maxDelay\(250\)/);
    expect(viewer).toMatch(/Gesture\.Exclusive\(doubleTapGesture, singleTapGesture\)/);
  });

  it("a screen reader stays inside both viewers, and its escape closes them", () => {
    // MUTATION: no escape — with the buttons hidden VoiceOver had no way out.
    expect(read(VIEWER)).toMatch(/accessibilityViewIsModal\s+onAccessibilityEscape=\{onClose\}/);
    expect(
      read(BUBBLE).match(
        /accessibilityViewIsModal\s+onAccessibilityEscape=\{\(\) => closeViewer\(\)\}/g,
      ),
    ).toHaveLength(2);
  });

  it("hidden buttons are hidden from a screen reader too", () => {
    const chrome = read(CHROME);
    // MUTATION: `accessibilityElementsHidden: false`, or a row without the spread.
    expect(chrome).toMatch(/accessibilityElementsHidden: !shown,/);
    expect(chrome).toMatch(
      /importantForAccessibility: shown \? \("auto" as const\) : \("no-hide-descendants" as const\),/,
    );
    // The footer row carries it next to the pointerEvents that takes its taps; in the
    // header only the counter does, since Close is never hidden by the toggle.
    expect(
      chrome.match(/pointerEvents=\{pointerEvents\}[\s\S]{0,120}?\{\.\.\.a11yHidden\}/g),
    ).toHaveLength(1);
    expect(chrome).toMatch(/<View \{\.\.\.a11yHidden\}>\s*<ViewerPill/);
  });

  it("Delete is offered only on the sender's own message", () => {
    // MUTATION: `canDelete={true}` in either viewer.
    expect(read(VIEWER).match(/canDelete=\{([^}]*)\}/g)).toEqual(["canDelete={isFromUser}"]);
    expect(read(BUBBLE).match(/canDelete=\{([^}]*)\}/g)).toEqual(["canDelete={isFromUser}"]);
    // The chrome draws the Delete button only then, and an empty slot otherwise.
    expect(read(CHROME)).toMatch(/\{canDelete \? \(\s*<ViewerButton\s+icon="trash"/);
  });

  it("both viewers draw the one chrome", () => {
    const viewer = read(VIEWER);
    const bubble = read(BUBBLE);
    expect(viewer.match(/<MediaViewerChrome\b/g)).toHaveLength(1);
    expect(bubble.match(/<MediaViewerChrome\b/g)).toHaveLength(1);
    // Drawn in both of the player's branches, and only there.
    expect(bubble.match(/\{videoPresented && renderVideoChrome\(\)\}/g)).toHaveLength(2);
    // MUTATION: restore `renderViewerHeader`.
    for (const src of [viewer, bubble]) {
      expect(src).not.toMatch(/renderViewerHeader|renderViewerFooter/);
      expect(src).not.toMatch(/\bTouchableOpacity\b/);
    }
    // Save, share and delete stay with the viewer that holds the file.
    expect(read(CHROME)).not.toMatch(
      /Sharing|saveMediaToPhotos|showAlert|copyWithFriendlyFilename/,
    );
    expect(read(BUTTON)).not.toMatch(
      /Sharing|saveMediaToPhotos|showAlert|copyWithFriendlyFilename/,
    );
  });

  it("the player's two branches stay distinct: glass on a SafeAreaView without fullscreen, the other on a View", () => {
    const bubble = read(BUBBLE);
    expect(bubble).toMatch(
      /<SafeAreaView style=\{styles\.videoPlayerContainer\}>\s*<AttachmentVideoPlayer[^>]*allowsFullscreen=\{false\}[\s\S]*?<\/SafeAreaView>/,
    );
    expect(bubble).toMatch(
      /<View style=\{styles\.videoPlayerContainer\}>\s*<AttachmentVideoPlayer\s+source=\{imageUri\}\s+playing=\{showVideoPlayer\}\s+style=\{styles\.videoPlayer\}\s*\/>[\s\S]*?<\/View>/,
    );
    // Its swipe-down still closes it.
    expect(bubble).toMatch(/<GestureDetector gesture=\{panGesture\}>/);
  });

  it("the player's buttons are not inside the view that fades with the swipe-down", () => {
    const bubble = read(BUBBLE);
    // The swiped view, in each branch: from its opacity style to its close.
    const swiped =
      bubble.match(
        /<Animated\.View style=\{\[\{ flex: 1 \}, animatedViewerStyle\]\}>[\s\S]*?<\/Animated\.View>\s*<\/GestureDetector>/g,
      ) ?? [];
    expect(swiped).toHaveLength(2);
    // MUTATION: draw `renderVideoChrome()` inside it again.
    for (const view of swiped) expect(view).not.toMatch(/renderVideoChrome|MediaViewerChrome/);
    // A sibling, after the gesture's view, in both branches.
    expect(
      bubble.match(
        /<\/GestureDetector>\s*\{videoPresented && renderVideoChrome\(\)\}\s*<\/GestureHandlerRootView>/g,
      ),
    ).toHaveLength(2);
    // They step aside while a drag is under way, and come back when it does not close.
    expect(bubble).toMatch(/shown=\{videoPresented && !videoChromeAway\}/);
    expect(bubble).toMatch(/\.onStart\(\(\) => \{\s*runOnJS\(setVideoChromeAway\)\(true\);/);
    expect(bubble).toMatch(
      /viewerOpacity\.value = withTiming\(1, \{ duration: 200 \}\);\s*runOnJS\(setVideoChromeAway\)\(false\);/,
    );
  });

  it("the chrome's files use the motion tokens and no TouchableOpacity", () => {
    for (const rel of [CHROME, BUTTON, RULES]) {
      const src = read(rel);
      expect(src).not.toMatch(/\bTouchableOpacity\b/);
      // MUTATION: `FadeIn.duration(200)` in the chrome.
      expect(src).not.toMatch(/\.duration\(\s*\d/);
      expect(src).not.toMatch(/duration:\s*\d/);
    }
    expect(read(BUTTON)).toMatch(
      /timingFor\(reduced, shown \? motion\.duration\.normal : motion\.duration\.fast\)/,
    );
    // The glass fades by its own style, never by a parent's opacity.
    expect(read(BUTTON)).toMatch(
      /<GlassView\s+style=\{styles\.iosCircle\}\s+glassEffectStyle=\{glassEffect\}\s+colorScheme="dark"\s+isInteractive\s*>/,
    );
  });

  it("every button has a role and a name, and the names are today's words", () => {
    const chrome = read(CHROME);
    const buttons = chrome.match(/<ViewerButton\b[\s\S]*?\/>/g) ?? [];
    expect(buttons).toHaveLength(4);
    // MUTATION: drop one label.
    const labels = buttons.map(b => b.match(/\blabel="([^"]+)"/)?.[1] ?? null);
    expect(labels.sort()).toEqual(["Close", "Delete", "Save", "Share"]);
    const icons = Object.fromEntries(
      buttons.map(b => [b.match(/\blabel="([^"]+)"/)?.[1], b.match(/\bicon="([^"]+)"/)?.[1]]),
    );
    expect(icons).toEqual({
      Close: "xmark",
      Delete: "trash",
      Save: "square.and.arrow.down",
      Share: "square.and.arrow.up",
    });

    // Each surface's press target carries the role and the name it is given.
    const button = read(BUTTON);
    const targets = button.match(/<(PlainPressable|Pressable)\b[\s\S]*?>/g) ?? [];
    expect(targets).toHaveLength(3);
    for (const target of targets) {
      expect(target).toMatch(/accessibilityRole="button"/);
      expect(target).toMatch(/accessibilityLabel=\{label\}/);
    }
    // The Material target: no press motion of ours, the system ripple.
    expect(button).toMatch(/feedback="none"\s+android_ripple=\{/);
    // The box-and-arrow symbols are lifted to the optical centre on iOS only.
    expect(button).toMatch(/"square\.and\.arrow\.down": 1\.5/);
    expect(button).toMatch(/"square\.and\.arrow\.up": 1\.5/);
    expect(button).toMatch(/surface === "material" \? 0 :/);
    // Its ripple is the circle, not the view's rectangle.
    expect(button).toMatch(/android_ripple=\{MATERIAL_RIPPLE\}/);
    expect(button).toMatch(/borderless: true,\s+radius: MATERIAL_SIZE \/ 2/);
  });
});
