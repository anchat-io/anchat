/**
 * A request with a deadline. The platform's fetch has none (React Native's
 * OkHttp client is built with every timeout at 0): a half-open connection
 * waits forever, and anything awaiting it with it — a session renewal that
 * attests, every renewal that joins it. Past the deadline the request is
 * aborted and the caller told so by name. A deadline that passed while the app
 * was suspended is marked `interrupted` (`suspension.ts`).
 */

import { deadlineHeldBySuspension } from "@/infrastructure/sync/suspension";
import type { noStoreFetch } from "./noStoreFetch";

export class RequestDeadlineError extends Error {
  constructor(
    readonly url: string,
    readonly ms: number,
    /** The deadline passed while the app was suspended, not while the request waited. */
    readonly interrupted: boolean = false,
  ) {
    super(`no answer from ${url} within ${ms} ms` + (interrupted ? ": the app was suspended" : ""));
    this.name = "RequestDeadlineError";
  }
}

export function fetchWithin(fetchImpl: typeof noStoreFetch, ms: number): typeof noStoreFetch {
  return async (input, init) => {
    const controller = new AbortController();
    const startedAt = Date.now();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    try {
      return await fetchImpl(input, { ...init, signal: controller.signal });
    } catch (err) {
      if (timedOut) {
        throw new RequestDeadlineError(String(input), ms, deadlineHeldBySuspension(startedAt, ms));
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}
