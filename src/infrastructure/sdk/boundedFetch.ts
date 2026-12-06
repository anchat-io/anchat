/**
 * A request with a deadline. The platform's fetch has none (React Native's
 * OkHttp client is built with every timeout at 0): a half-open connection
 * waits forever, and anything awaiting it with it — a session renewal that
 * attests, every renewal that joins it. Past the deadline the request is
 * aborted and the caller told so by name.
 */

import type { noStoreFetch } from "./noStoreFetch";

export class RequestDeadlineError extends Error {
  constructor(
    readonly url: string,
    readonly ms: number,
  ) {
    super(`no answer from ${url} within ${ms} ms`);
    this.name = "RequestDeadlineError";
  }
}

export function fetchWithin(fetchImpl: typeof noStoreFetch, ms: number): typeof noStoreFetch {
  return async (input, init) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    try {
      return await fetchImpl(input, { ...init, signal: controller.signal });
    } catch (err) {
      if (timedOut) throw new RequestDeadlineError(String(input), ms);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}
