/**
 * Android: the links another app opened AnChat with, taken from
 * `LinkReceiveActivity`'s native slot (`takePendingOpenedLink`, memory only, taken
 * once) at mount and whenever the slot says a link waits, and received
 * (`receiveOpenedLink`). Mounted at the root, above the lock and the account gate:
 * a link is parked under the lock and signed out too; nothing here draws, navigates
 * or sends. A no-op on iOS and on a build without the native function.
 */

import { useEffect } from "react";
import { Platform } from "react-native";

import { addOpenedLinkListener, takePendingOpenedLink } from "anchat-ntfy";

import { receiveOpenedLink } from "./openedLinkIntake";

/** Take what the slot holds and receive it. The slot empties on every take. */
export function takeAndroidOpenedLink(): void {
  const address = takePendingOpenedLink();
  if (address) receiveOpenedLink(address, "android_slot");
}

export function useAndroidOpenedLinks(): void {
  useEffect(() => {
    if (Platform.OS !== "android") return;
    // Listening first, then taking: a link offered between the two is not missed.
    const stop = addOpenedLinkListener(takeAndroidOpenedLink);
    takeAndroidOpenedLink();
    return stop;
  }, []);
}
