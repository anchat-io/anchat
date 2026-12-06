/**
 * The signed-prekey rotation policy THIS build runs: the
 * production day and 24-hour grace, unless a DEVELOPMENT build sets
 * `EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS` / `EXPO_PUBLIC_DEV_SPK_GRACE_MS` so
 * a tester can watch a rotation and a purge in minutes.
 *
 * A production build cannot set them: `app.config.js` refuses to build a
 * `production` variant with either present (`scripts/dev-overrides-guard.cjs`),
 * so the value never reaches a store binary.
 */

import { ENV } from "./env";
import { signedPrekeyPolicy } from "@/data/crypto/v2/signedPrekeyPolicy";

export const SPK_POLICY = signedPrekeyPolicy({
  rotationPeriodMs: ENV.DEV_SPK_ROTATION_PERIOD_MS,
  graceMs: ENV.DEV_SPK_GRACE_MS,
});
