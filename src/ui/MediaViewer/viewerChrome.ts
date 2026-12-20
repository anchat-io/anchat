/**
 * The full-screen viewer's buttons: the rules, apart from the views.
 *
 * The buttons are round and icon-only, on the surface each system draws its
 * own buttons with: liquid glass where the OS has it, the system blur on an
 * older iPhone, a Material tonal circle on Android. One tap on a picture hides
 * them and one brings them back; they stay mounted while hidden, so a hidden
 * button must take no tap at all.
 */
import { motion } from "@/ui/theme/motion";

/** Which surface a viewer button is drawn on. */
export type ChromeSurface = "glass" | "blur" | "material";

/**
 * Whether the buttons are shown. None before the viewer is presented: the
 * buttons enter once the viewer's own fade-in has ended, so a glass button
 * never mounts under a view that is still nearly transparent (the system skips
 * its effect there and never installs it again). A video page keeps them
 * whatever the toggle says: a tap on a video belongs to the player's own
 * controls, so nothing of ours could bring them back, and the player is laid
 * out between them.
 */
export function chromeShownFor({
  showControls,
  isVideo,
  presented,
}: {
  showControls: boolean;
  isVideo: boolean;
  presented: boolean;
}): boolean {
  return presented && (showControls || isVideo);
}

/**
 * Whether Close is shown: always, once the viewer is presented. The tap that
 * hides the other buttons never hides it, since on iOS it is the only way out
 * (no back button, and closing is not a swipe by decision).
 */
export function closeShownFor({ presented }: { presented: boolean }): boolean {
  return presented;
}

/**
 * The surface for this phone. Glass only where the OS draws it: a glass view
 * on an iPhone without it is not drawn as glass, so an older iPhone takes the
 * blur. Anything that is not iOS takes the Material circle.
 */
export function chromeSurfaceOf(os: string, liquidGlass: boolean): ChromeSurface {
  if (os !== "ios") return "material";
  return liquidGlass ? "glass" : "blur";
}

/**
 * The button rows' `pointerEvents`. Shown, the rows let a tap between the
 * buttons through to the picture; hidden, the rows and every button in them
 * take none (a tap where Close was must not close the viewer).
 */
export function chromePointerEvents(shown: boolean): "box-none" | "none" {
  return shown ? "box-none" : "none";
}

/**
 * How long the fade takes, in milliseconds: an enter is `normal`, an exit
 * `fast`, and under reduced motion only the short `reduced` fade is left.
 */
export function chromeFadeMs(shown: boolean, reduced: boolean): number {
  if (reduced) return motion.duration.reduced;
  return shown ? motion.duration.normal : motion.duration.fast;
}

/** The glass view takes its animation's duration in seconds, the tokens are milliseconds. */
export function glassSeconds(ms: number): number {
  return ms / 1000;
}
