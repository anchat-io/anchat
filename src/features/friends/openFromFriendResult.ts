import type { ImperativeRouter } from "expo-router";
import { exitToTabs } from "@/shared/navigation/exitToTabs";

/**
 * Open the friend's chat or profile from the result. The add-friend screens below it (the
 * Add friend choice, the QR screen with its camera, the confirm screen) are finished, so they
 * leave the stack first and the destination goes on the Friends tab: back from the chat is the
 * tabs, never a camera or a half-finished add flow. A `replace` only
 * swapped the one screen on top and left whatever lay under it.
 */
export function openFromFriendResult(
  router: Pick<ImperativeRouter, "canGoBack" | "dismissTo" | "replace" | "push">,
  href: string,
): void {
  exitToTabs(router);
  router.push(href as never);
}
