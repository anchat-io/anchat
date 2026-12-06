/**
 * Nothing the gateway answers is written to the platform's HTTP disk cache.
 * Seen on a phone: a Forget left ~100 `/v1/storage/get/<cid>`
 * responses in Android's network cache. Every SDK request asks not to be stored,
 * and keeps everything else it was given.
 */
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

it("asks for no-store and keeps the request's own headers and options", async () => {
  const seen: Array<{ input: unknown; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    seen.push({ input, init });
    return new Response("ok");
  }) as typeof fetch;

  const signal = new AbortController().signal;
  await noStoreFetch("https://gw/v1/storage/get/Qm1", {
    method: "GET",
    headers: { Authorization: "Bearer jwt" },
    signal,
  });

  const { input, init } = seen[0];
  const headers = new Headers(init?.headers);
  expect(input).toBe("https://gw/v1/storage/get/Qm1");
  expect(headers.get("Cache-Control")).toBe("no-store");
  expect(headers.get("Authorization")).toBe("Bearer jwt");
  expect(init?.method).toBe("GET");
  expect(init?.signal).toBe(signal);
});

it("keeps a Request's own headers when it is handed one", async () => {
  let seen: Headers | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seen = new Headers(init?.headers);
    return new Response("ok");
  }) as typeof fetch;
  await noStoreFetch(new Request("https://gw/x", { headers: { Authorization: "Bearer jwt" } }));
  expect(seen?.get("Authorization")).toBe("Bearer jwt");
  expect(seen?.get("Cache-Control")).toBe("no-store");
});
