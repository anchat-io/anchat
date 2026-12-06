/**
 * proxyClient's edges: a JSON answer reaches its caller only through the
 * caller's validator, an image only when it says it is one and is at most 5 MiB, the
 * allowlist is matched by host, and the direct IPFS-gateway requests have a deadline.
 *
 * Only the SDK, the JWT and the platform fetch are faked, at their module seams.
 *
 * Not covered here, on purpose: a deadline on `proxyAnon`. The SDK's
 * `proxyAnon(request)` takes no options, so a proxied request is bounded by the SDK's
 * own 60 s default until it takes `{ timeout, signal }` (requested from
 * Orama); a JS race around it would leave the request running.
 */
const mockProxyAnon = jest.fn();
const mockFetch = jest.fn();
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ network: { proxyAnon: mockProxyAnon }, storage: {} }),
}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => "jwt" }));
jest.mock("@/data/attachments/storageAuth", () => ({ ensureStorageReadSession: async () => {} }));
jest.mock("@/infrastructure/sdk/noStoreFetch", () => ({
  noStoreFetch: (...args: unknown[]) => mockFetch(...args),
}));

import { logger } from "@/infrastructure/logger";
import { RequestDeadlineError } from "@/infrastructure/sdk/boundedFetch";
import { GEOJS_NO_LOCATION, parseGeoJs } from "@/shared/geoJs";
import {
  IPFS_GATEWAY_DEADLINE_MS,
  PROXY_IMAGE_MAX_BYTES,
  ProxyImageRefusedError,
  ProxyResponseInvalidError,
  proxyFetchImage,
  proxyFetchJson,
} from "@/shared/proxyClient";

const b64 = (s: string) => Buffer.from(s, "utf-8").toString("base64");
const jsonAnswer = (body: string) => ({
  status_code: 200,
  headers: { "Content-Type": "application/json; charset=utf-8" },
  body: b64(body),
});
let n = 0;
/** A fresh URL per call: the module caches proxied GETs for five minutes. */
const fresh = (base: string) => `${base}/${++n}`;

beforeEach(() => {
  mockProxyAnon.mockReset();
  mockFetch.mockReset();
  jest.spyOn(logger, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("proxyFetchJson: the answer is the validator's", () => {
  const parseCity = (raw: unknown): { city: string } => {
    const city = (raw as { city?: unknown } | null)?.city;
    if (typeof city !== "string") throw new Error(`no city in ${JSON.stringify(raw)}`);
    return { city };
  };

  it("returns what the validator returns", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"city":"Athens","extra":1}`));
    const url = fresh("https://get.geojs.io/v1");
    await expect(proxyFetchJson(url, parseCity)).resolves.toEqual({ city: "Athens" });
    expect(mockProxyAnon).toHaveBeenCalledWith(expect.objectContaining({ url, method: "GET" }));
  });

  it("a validator that throws is a ProxyResponseInvalidError naming the host, never the content", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"town":"secret-street-12"}`));
    const err = await proxyFetchJson(fresh("https://get.geojs.io/v1"), parseCity).catch(e => e);
    expect(err).toBeInstanceOf(ProxyResponseInvalidError);
    expect(err).toMatchObject({ host: "get.geojs.io", reason: "rejected" });
    expect(err.message).not.toContain("secret-street-12");
  });

  it("a body that is not JSON is the other reason, by name", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`<html>challenge</html>`));
    const err = await proxyFetchJson(fresh("https://get.geojs.io/v1"), parseCity).catch(e => e);
    expect(err).toBeInstanceOf(ProxyResponseInvalidError);
    expect(err).toMatchObject({ host: "get.geojs.io", reason: "not-json" });
    expect(err.message).not.toContain("challenge");
  });

  it("a refused answer is not cached: the next read asks again", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"town":"x"}`));
    const url = fresh("https://get.geojs.io/v1");
    await expect(proxyFetchJson(url, parseCity)).rejects.toBeInstanceOf(ProxyResponseInvalidError);
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"city":"Athens"}`));
    // MUTATION: the body cached before the validator — the retry re-reads the refused body.
    await expect(proxyFetchJson(url, parseCity)).resolves.toEqual({ city: "Athens" });
    expect(mockProxyAnon).toHaveBeenCalledTimes(2);
  });

  it("a body that is not JSON is not cached either", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`<html>challenge</html>`));
    const url = fresh("https://get.geojs.io/v1");
    await expect(proxyFetchJson(url, parseCity)).rejects.toBeInstanceOf(ProxyResponseInvalidError);
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"city":"Athens"}`));
    await expect(proxyFetchJson(url, parseCity)).resolves.toEqual({ city: "Athens" });
    expect(mockProxyAnon).toHaveBeenCalledTimes(2);
  });

  it("a refusal the validator names is kept by name; content never", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"error":"secret-street-12"}`));
    const err = await proxyFetchJson(fresh("https://get.geojs.io/v1"), parseGeoJs).catch(e => e);
    expect(err).toBeInstanceOf(ProxyResponseInvalidError);
    expect(err).toMatchObject({ reason: "rejected", refusal: GEOJS_NO_LOCATION });
    expect(err.message).not.toContain("secret-street-12");
    // A refusal with no name (or a name that is not a code) stays unnamed.
    const odd = await proxyFetchJson(fresh("https://get.geojs.io/v1"), () => {
      throw Object.assign(new Error("x"), { refusal: "Secret Street 12" });
    }).catch(e => e);
    expect(odd).toMatchObject({ reason: "rejected", refusal: null });
  });

  it("a cached answer is validated again on every read", async () => {
    mockProxyAnon.mockResolvedValue(jsonAnswer(`{"city":"Athens"}`));
    const url = fresh("https://get.geojs.io/v1");
    await proxyFetchJson(url, parseCity);
    const refuse = () => {
      throw new Error("no");
    };
    await expect(proxyFetchJson(url, refuse)).rejects.toBeInstanceOf(ProxyResponseInvalidError);
    expect(mockProxyAnon).toHaveBeenCalledTimes(1);
  });

  it("the type: a validator is required and its type is the answer's", () => {
    // Never run: what the compiler accepts is the point (type-check:tests).
    const typeOnly = async () => {
      // @ts-expect-error a validator is required: there is no default type
      await proxyFetchJson("https://get.geojs.io/v1/ip/geo.json");
      const city: { city: string } = await proxyFetchJson("https://get.geojs.io/x", parseCity);
      // @ts-expect-error the answer is the validator's type, not any
      const wrong: { lat: number } = await proxyFetchJson("https://get.geojs.io/x", parseCity);
      return [city, wrong];
    };
    expect(typeof typeOnly).toBe("function");
  });
});

describe("the allowlist is by host", () => {
  const parseAny = (raw: unknown) => raw;

  it.each(["https://ipfs.io.evil.example/x", "https://notipfs.io/x", "https://geojs.io/x"])(
    "refuses %s without sending it",
    async url => {
      await expect(proxyFetchJson(url, parseAny)).rejects.toThrow(/not in allowlist/);
      expect(mockProxyAnon).not.toHaveBeenCalled();
    },
  );

  it.each(["https://gateway.ipfs.io", "https://ipfs.io", "https://get.geojs.io"])(
    "proxies %s (an entry, or a subdomain of one)",
    async base => {
      mockProxyAnon.mockResolvedValue(jsonAnswer(`{}`));
      await expect(proxyFetchJson(fresh(base), parseAny)).resolves.toEqual({});
      expect(mockProxyAnon).toHaveBeenCalledTimes(1);
    },
  );
});

describe("proxyFetchImage through the proxy: an image, and a bounded one", () => {
  const imageAnswer = (contentType: string | null, bytes: number) => ({
    status_code: 200,
    headers: contentType ? { "Content-Type": contentType } : {},
    body: Buffer.alloc(bytes, 7).toString("base64"),
  });

  it("an image within the bound is a data URI of its own type", async () => {
    mockProxyAnon.mockResolvedValue(imageAnswer("image/webp; q=1", 1024));
    const uri = await proxyFetchImage("https://cdn.example.com/a.webp");
    expect(uri.startsWith("data:image/webp;base64,")).toBe(true);
  });

  it.each([
    ["text/html", 1024],
    ["application/octet-stream", 1024],
    [null, 1024],
  ])("refuses an answer of %p as not an image", async (contentType, bytes) => {
    mockProxyAnon.mockResolvedValue(imageAnswer(contentType, bytes));
    const err = await proxyFetchImage("https://cdn.example.com/a").catch(e => e);
    expect(err).toBeInstanceOf(ProxyImageRefusedError);
    expect(err).toMatchObject({ host: "cdn.example.com", reason: "not-image" });
  });

  it("refuses an image of 6 MiB as too large, and takes one of exactly 5 MiB", async () => {
    mockProxyAnon.mockResolvedValue(imageAnswer("image/png", 6 * 1024 * 1024));
    const err = await proxyFetchImage("https://cdn.example.com/big.png").catch(e => e);
    expect(err).toBeInstanceOf(ProxyImageRefusedError);
    expect(err).toMatchObject({ reason: "too-large" });

    mockProxyAnon.mockResolvedValue(imageAnswer("image/png", PROXY_IMAGE_MAX_BYTES));
    await expect(proxyFetchImage("https://cdn.example.com/edge.png")).resolves.toMatch(
      /^data:image\/png;base64,/,
    );
  });
});

describe("the direct IPFS gateways have a deadline", () => {
  const CID = "bafybeigdyrztq";
  const url = `https://ipfs.io/ipfs/${CID}`;
  /** A gateway that never answers, as a real fetch does until it is aborted. */
  const hang = (_url: string, init: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("Aborted")));
    });
  const image = (contentType = "image/png", bytes = 64) => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": contentType }),
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  });

  it("a hung gateway is abandoned at the deadline and the next one answers", async () => {
    jest.useFakeTimers();
    mockFetch.mockImplementationOnce(hang).mockResolvedValueOnce(image());
    let settled: string | null = null;
    const done = proxyFetchImage(url).then(u => (settled = u));
    await jest.advanceTimersByTimeAsync(IPFS_GATEWAY_DEADLINE_MS - 1);
    expect(settled).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // MUTATION: the candidates fetched with noStoreFetch again (no deadline) — this waits for ever.
    await jest.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toMatch(/^data:image\/png;base64,/);
    expect(mockFetch.mock.calls[1][0]).toBe(`https://dweb.link/ipfs/${CID}`);
  });

  it("every gateway hung: the call fails by the deadline's name, within three deadlines", async () => {
    jest.useFakeTimers();
    mockFetch.mockImplementation(hang);
    let failure: unknown = null;
    const done = proxyFetchImage(url).catch(e => (failure = e));
    await jest.advanceTimersByTimeAsync(3 * IPFS_GATEWAY_DEADLINE_MS - 1);
    expect(failure).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    await done;
    expect(failure).toBeInstanceOf(RequestDeadlineError);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("a gateway's error page served as 200 is not an image: the next gateway is asked", async () => {
    mockFetch.mockResolvedValueOnce(image("text/html")).mockResolvedValueOnce(image("image/gif"));
    await expect(proxyFetchImage(url)).resolves.toMatch(/^data:image\/gif;base64,/);
  });

  it("an image too large is refused at once: every gateway serves the same bytes", async () => {
    mockFetch.mockResolvedValue(image("image/png", PROXY_IMAGE_MAX_BYTES + 1));
    const err = await proxyFetchImage(url).catch(e => e);
    expect(err).toBeInstanceOf(ProxyImageRefusedError);
    expect(err).toMatchObject({ host: "ipfs.io", reason: "too-large" });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
