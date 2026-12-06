/**
 * The same first step the app takes (index.js): load the native crypto core,
 * run its RNG health check and make it the global `crypto`'s source. Every spec runs on the core's randomness, as the phone does. The
 * SDK seams (`sdkSeams.ts`) are not loaded for every spec: they pull in the whole
 * wallet SDK, and `sdk-scrypt-seam.test.ts` loads them itself.
 */
import "@/data/crypto/core/bootCore";

/**
 * The real Logger writes to console on every level (Logger.ts:211). That is
 * correct in the app and pure noise in a test report — and it hides the one
 * line that matters when something fails.
 *
 * Silenced globally rather than per-suite so a new spec cannot forget. If a
 * test ever needs to assert on log output, spy on the logger in that spec.
 */
import { logger } from "@/infrastructure/logger";

beforeAll(() => {
  for (const level of ["debug", "info", "warn", "error"] as const) {
    jest.spyOn(logger, level).mockImplementation(() => {});
  }
});

/**
 * CI runs a failing test once more (JEST_RETRY_TIMES=1, .github/workflows/ci.yml):
 * on a starved runner a spec can miss a wall-clock wait it meets everywhere else.
 * The first failure is still printed, and a test that fails again fails the run.
 * Every retried test is named and counted (helpers/retryReporter.cjs, jest.config.cjs).
 * Unset locally: a developer sees every failure the first time.
 */
const retryTimes = Number(process.env.JEST_RETRY_TIMES ?? 0);
if (retryTimes > 0) jest.retryTimes(retryTimes, { logErrorsBeforeRetry: true });
