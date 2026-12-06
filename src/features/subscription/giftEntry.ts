/**
 * Where a gift code may be entered.
 *
 * The App Store (guideline 3.1.1) and Google Play (payments policy) do not allow a
 * code that unlocks a paid tier outside their billing, so the "Redeem a gift
 * code" card exists only in the APK channel (`direct`: GrapheneOS and direct
 * download) and in the development build. The rule is this one function; the
 * server still accepts a redeem from any build (it cannot tell the channel, and a
 * code is the operator's own).
 */

import { ENV, type Channel } from "@/config/env";

export function giftCodeEntryAllowed(
  build: { CHANNEL: Channel; IS_DEVELOPMENT_VARIANT: boolean } = ENV,
): boolean {
  return build.CHANNEL === "direct" || build.IS_DEVELOPMENT_VARIANT;
}
