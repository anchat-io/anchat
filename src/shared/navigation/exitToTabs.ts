import type { ImperativeRouter } from "expo-router";

/**
 * Exit a PUSHED leaf screen (chat / profile / group / settings detail) back to
 * the tab root — used after the screen's subject becomes invalid (conversation
 * deleted, group left, user blocked) or a load bails (group/user not found).
 *
 * Why not `router.replace("/(tabs)")`: when `(tabs)` is already at the
 * bottom of the stack and a detail screen is pushed on top, `replace` does NOT
 * pop back to it — react-navigation swaps the CURRENT (top) route for a
 * BRAND-NEW `(tabs)` instance and leaves the old one mounted:
 *
 *   [(tabs)#0, chat, group]  →  replace("/(tabs)")  →  [(tabs)#0, chat, (tabs)#1]
 *
 * Two ChatsScreen/FriendsScreen mount → duplicate reactive subscriptions AND
 * duplicate global DeviceEventEmitter listeners (one FAB tap opened a modal per
 * instance — the visible symptom), the intermediate screen is orphaned,
 * and repeated bounces stack N `(tabs)`. `dismissTo` instead POPS the pushed
 * screens off and lands on the EXISTING `(tabs)` — no duplicate.
 *
 * `canGoBack()` guards the rare deep-link-to-root case (this screen IS the only
 * route, nothing pushed): there `replace("/(tabs)")` is correct and creates no
 * duplicate — it replaces the sole route.
 *
 * Only for "exit this now-dead screen" flows. A plain back BUTTON should keep
 * `router.canGoBack() ? router.back() : router.replace("/(tabs)")` (pop ONE
 * screen), which is already correct.
 */
export function exitToTabs(
  router: Pick<ImperativeRouter, "canGoBack" | "dismissTo" | "replace">,
): void {
  if (router.canGoBack()) {
    router.dismissTo("/(tabs)");
  } else {
    router.replace("/(tabs)");
  }
}
