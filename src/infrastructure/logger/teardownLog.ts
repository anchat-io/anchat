/**
 * Diagnostics of the duress path and of an account wipe — in a development
 * build only.
 *
 * A wipe runs on the duress destruct path, and what it would say — that a
 * duress PIN fired, that a Keychain delete was refused, that artifacts
 * survived, that a purge is owed, even that it completed — is exactly what the
 * person doing the coercing must not be able to read. Today no shipped build
 * exposes the logger's ring buffer (no exporter or external sink exists), so
 * this guards the day one does: such lines never reach it. A development build
 * run from Metro (`__DEV__`) keeps them, so the path can be debugged where
 * nobody is under duress.
 *
 * The retry itself is not a log and stays everywhere: the pending-purge ledger
 * (shared/purgeLedger.ts) is what finishes a refused wipe later.
 */
import { logger } from "./Logger";

export const teardownLog = {
  debug(msg: string, fields?: Record<string, unknown>): void {
    if (__DEV__) logger.debug(msg, fields);
  },
  info(msg: string, fields?: Record<string, unknown>): void {
    if (__DEV__) logger.info(msg, fields);
  },
  warn(msg: string, fields?: Record<string, unknown>): void {
    if (__DEV__) logger.warn(msg, fields);
  },
  error(msg: string, err?: unknown, fields?: Record<string, unknown>): void {
    if (__DEV__) logger.error(msg, err, fields);
  },
};
