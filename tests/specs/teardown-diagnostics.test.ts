/**
 * A wipe's diagnostics exist only in a development build:
 * in a shipped one, a line saying a Keychain delete was
 * refused — or that a wipe completed — tells a complete destruct from a partial
 * one, from the exportable debug bundle.
 */
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

const g = globalThis as unknown as { __DEV__: boolean };
const was = g.__DEV__;
afterEach(() => {
  g.__DEV__ = was;
  jest.clearAllMocks();
});

it("writes in a development build", () => {
  g.__DEV__ = true;
  teardownLog.warn("teardown.wallet_purge_deferred", { rootId: "r" });
  teardownLog.error("logout.wipe_failed", new Error("x"));
  teardownLog.info("teardown.wallet_artifacts_purged", { rootId: "r" });
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledTimes(1);
});

it("writes nothing in a shipped build", () => {
  g.__DEV__ = false;
  teardownLog.warn("teardown.wallet_purge_deferred", { rootId: "r" });
  teardownLog.error("logout.wipe_failed", new Error("x"));
  teardownLog.info("teardown.wallet_artifacts_purged", { rootId: "r" });
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
});
