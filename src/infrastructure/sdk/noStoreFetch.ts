/**
 * The app's ONLY fetch: nothing any server answers is written to the
 * platform's HTTP disk cache. The SDK gets it as its `fetch`; every other call
 * in `src/` uses it directly, and a bare `fetch` / `globalThis.fetch` there is
 * an ESLint error (`eslint.config.mjs`) — an IPFS image, a push registration or
 * an auth call written to that cache is a record of this device's activity no
 * erase knows of, the same as the attachments below.
 *
 * Android's networking caches GET responses (OkHttp, `cache/http-cache/`), and
 * an attachment download is a GET: after a Forget, ~100 entries of
 * `/v1/storage/get/<cid>` were still on the disk — ciphertext whose keys were
 * gone, but a list of what this device fetched and when, which no erase knew of
 * (seen on a phone). Every response this app needs again it keeps
 * itself, under its account's directory; the platform's cache is never one of
 * them. `no-store` on the request keeps the response out of it.
 */
export const noStoreFetch: typeof fetch = (input, init) => {
  // A Request carries its own headers (auth included): start from them when
  // `init` does not override.
  const own =
    typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined;
  const headers = new Headers(init?.headers ?? own);
  headers.set("Cache-Control", "no-store");
  return globalThis.fetch(input, { ...init, headers });
};
