/**
 * Whether a launch of the app for a ringing call is still unsettled, so the App Lock must not
 * prompt over it (Seeker, a true cold start: the call's trampoline launched
 * the app over the keyguard, the JS booted from nothing, and the App Lock showed the system
 * fingerprint prompt in front of the call before the call was seated from the persisted action).
 *
 * The fact is native (`CallLaunch.kt`, Android), and so is its END: begun by the call's trampoline
 * before the app's activity is launched, ended by the replay of the persisted action (seated,
 * refused, stale, dropped: `settleCallLaunch`, by the launch's call id), by the ring's own end
 * (cancel, missed, answered elsewhere, the shade's Decline), or by the ring's own window from its
 * start, which native ends by its own wake-up and reports like every other change. This hook only
 * reads the fact and hears its changes: no timer, no clock read in render. While it holds, the
 * gate draws its neutral cover, never the prompt and never the app; once the call is seated, the
 * call surface's own rule (`selectCallSurfaceCoversApp`) takes over.
 *
 * iOS has no such launch (CallKit owns its incoming call): the getter answers null there.
 */
import { useEffect, useState } from "react";
import { addNtfyCallLaunchListener, getNtfyCallLaunch } from "anchat-ntfy";

/** The launch holds while native names one (native judges its window on every read). */
const launchHolds = (): boolean => getNtfyCallLaunch() !== null;

/** The launch, read from the native fact at mount and again on every change it reports. */
export function useCallLaunchUnsettled(): boolean {
  const [holds, setHolds] = useState<boolean>(launchHolds);

  useEffect(() => {
    const reread = () => setHolds(launchHolds());
    const dispose = addNtfyCallLaunchListener(reread);
    // A change between the first render and the subscription is not missed.
    reread();
    return dispose;
  }, []);

  return holds;
}
