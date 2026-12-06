/**
 * The sender's own fetch of a link preview.
 *
 * No server of ours is asked: the phone fetches the page and its picture. What a
 * hostile page can make it do is bounded, and each bound is held here through a
 * fake of the fetch port (expo/fetch on the phone): https only on every hop, at
 * most three redirects followed by hand with each target judged again by the one
 * URL parser, a page read no further than its bound, a picture past its bound
 * refused, the content type asked for and no other, one deadline, no cookies, a
 * User-Agent that does not name the app.
 *
 * The fake models expo/fetch's native side: once the answer's
 * head is in, the body keeps arriving into a native sink whether or not JS reads
 * it, and only the request's abort (OkHttp `Call.cancel`, `URLSessionTask.cancel`)
 * stops it; a stream cancel before the first pull does nothing. And
 * the whole preview — thumbnail included — fits the wire bound, and no log line
 * carries the URL.
 */
const mockInfo = jest.fn();
const mockWarn = jest.fn();
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (...a: unknown[]) => mockInfo(...a),
    warn: (...a: unknown[]) => mockWarn(...a),
    error: jest.fn(),
  },
}));

import {
  LINK_PREVIEW_IMAGE_MAX_BYTES,
  LINK_PREVIEW_MAX_REDIRECTS,
  LINK_PREVIEW_PAGE_MAX_BYTES,
  LinkPreviewRefusal,
  fetchBounded,
  type FetchLike,
  type FetchRequest,
  type FetchResponseLike,
} from "@/features/chats/services/linkPreviewFetch";
import {
  fetchLinkPreview,
  type LinkPreview,
  type LinkPreviewDeps,
  type LinkPreviewOutcome,
} from "@/features/chats/services/linkPreview";
import { linkPreviewBytes } from "@/data/crypto/v2/messageBody";
import { WIRE_LINK_PREVIEW_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";

interface Served {
  status?: number;
  headers?: Record<string, string>;
  /** The body, in chunks. */
  chunks?: Uint8Array[];
  /** A body that never ends: this chunk, again and again, until the request is aborted. */
  endless?: Uint8Array;
  /** A body that never sends a byte (a server that drips nothing). */
  silent?: boolean;
}

const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
const tick = () => new Promise<void>(r => setTimeout(r, 0));

/**
 * A fake fetch: answers by URL, records each request, how much of each body the
 * native side downloaded, how much JS read, and which requests were aborted.
 */
function server(routes: Record<string, Served | ((n: number) => Served)>) {
  const requests: { url: string; init: FetchRequest }[] = [];
  const reads: Record<string, number> = {};
  const downloaded: Record<string, number> = {};
  const aborted: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    requests.push({ url, init });
    if (init.signal.aborted) throw abortError();
    const route = routes[url];
    if (!route) throw new TypeError("network down");
    const served = typeof route === "function" ? route(requests.length) : route;
    const headers = Object.fromEntries(
      Object.entries(served.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const chunks = [...(served.chunks ?? [])];
    // The native side: a sink the pump fills on its own, until aborted or ended.
    const sink: Uint8Array[] = [];
    let ended = false;
    let cancelled = false;
    let wake: (() => void) | null = null;
    init.signal.addEventListener("abort", () => {
      cancelled = true;
      aborted.push(url);
      wake?.();
    });
    const pump = () => {
      if (cancelled || served.silent) return;
      const next = served.endless ?? chunks.shift();
      if (!next) {
        ended = true;
      } else {
        sink.push(next);
        downloaded[url] = (downloaded[url] ?? 0) + next.length;
        setTimeout(pump, 0);
      }
      wake?.();
    };
    setTimeout(pump, 0);
    const res: FetchResponseLike = {
      status: served.status ?? 200,
      headers: { get: name => headers[name.toLowerCase()] ?? null },
      body: {
        getReader: () => ({
          read: async () => {
            // A native read that is never answered, abort or not: only the
            // client's own race against its abort ends the wait.
            if (served.silent) return new Promise<never>(() => undefined);
            for (;;) {
              if (cancelled) throw abortError();
              const value = sink.shift();
              if (value) {
                reads[url] = (reads[url] ?? 0) + 1;
                return { done: false, value };
              }
              if (ended) return { done: true };
              await new Promise<void>(r => (wake = r));
              wake = null;
            }
          },
        }),
      },
    };
    return res;
  };
  return { fetch, requests, reads, downloaded, aborted };
}

const html = (s: string): Served => ({
  headers: { "Content-Type": "text/html; charset=utf-8" },
  chunks: [new TextEncoder().encode(s)],
});
const signal = () => new AbortController().signal;

beforeEach(() => {
  mockInfo.mockReset();
  mockWarn.mockReset();
});

const page = (url: string, f: ReturnType<typeof server>, sig: AbortSignal = signal()) =>
  fetchBounded(url, "page", { fetch: f.fetch, signal: sig });
const image = (url: string, f: ReturnType<typeof server>, sig: AbortSignal = signal()) =>
  fetchBounded(url, "image", { fetch: f.fetch, signal: sig });

/** Whether the native download stopped: nothing more arrives after a few turns. */
async function downloadStopped(f: ReturnType<typeof server>, url: string): Promise<boolean> {
  const before = f.downloaded[url] ?? 0;
  for (let i = 0; i < 20; i++) await tick();
  return (f.downloaded[url] ?? 0) === before;
}

describe("fetchBounded: every refusal aborts the request", () => {
  const MiB = new Uint8Array(1024 * 1024);

  it.each<[string, Served, string]>([
    [
      "a body of the wrong type (a 4 GB .iso)",
      { headers: { "Content-Type": "application/octet-stream" }, endless: MiB },
      "not_html",
    ],
    [
      "a status other than 2xx with an endless body",
      { status: 404, headers: { "Content-Type": "text/html" }, endless: MiB },
      "upstream_status",
    ],
  ])("%s: aborted, nothing read, the download stops", async (_, served, reason) => {
    const f = server({ "https://a.example/": served });
    await expect(page("https://a.example/", f)).rejects.toMatchObject({ reason });
    // MUTATION: the abort in fetchBounded's finally removed — the native side
    // keeps appending the body to memory (`aborted` empty, `downloaded` grows).
    expect(f.aborted).toEqual(["https://a.example/"]);
    expect(f.reads).toEqual({});
    expect(await downloadStopped(f, "https://a.example/")).toBe(true);
  });

  it("a redirect's body is aborted before the next hop", async () => {
    const f = server({
      "https://a.example/": { status: 302, headers: { Location: "/b" }, endless: MiB },
      "https://a.example/b": html("<title>t</title>"),
    });
    await page("https://a.example/", f);
    expect(f.aborted).toEqual(["https://a.example/"]);
    expect(await downloadStopped(f, "https://a.example/")).toBe(true);
  });

  it("a picture that declares too much is aborted unread; one that streams past its bound is aborted at it", async () => {
    const declared = server({
      "https://a.example/big.png": {
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(LINK_PREVIEW_IMAGE_MAX_BYTES + 1),
        },
        endless: MiB,
      },
    });
    await expect(image("https://a.example/big.png", declared)).rejects.toMatchObject({
      reason: "too_large",
    });
    expect(declared.reads).toEqual({});
    expect(declared.aborted).toEqual(["https://a.example/big.png"]);
    expect(await downloadStopped(declared, "https://a.example/big.png")).toBe(true);

    const chunk = new Uint8Array(512 * 1024);
    const streamed = server({
      "https://a.example/big.png": { headers: { "Content-Type": "image/png" }, endless: chunk },
    });
    // MUTATION: an image cut at the bound instead of refused — a truncated picture goes on.
    await expect(image("https://a.example/big.png", streamed)).rejects.toMatchObject({
      reason: "too_large",
    });
    // Four chunks fill the bound; the fifth crosses it; nothing is read after.
    expect(streamed.reads["https://a.example/big.png"]).toBe(5);
    expect(streamed.aborted).toEqual(["https://a.example/big.png"]);
    expect(await downloadStopped(streamed, "https://a.example/big.png")).toBe(true);
  });

  it("a page is read no further than its bound: the head is kept, the request aborted there", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const f = server({
      "https://a.example/": { headers: { "Content-Type": "text/html" }, endless: chunk },
    });
    const got = await page("https://a.example/", f);
    // MUTATION: the bound removed (the whole body read) — the read never ends.
    expect(got.bytes.length).toBe(LINK_PREVIEW_PAGE_MAX_BYTES);
    expect(got.truncated).toBe(true);
    // One read past the bound tells "cut" from "ended"; it is dropped, not kept.
    expect(f.reads["https://a.example/"]).toBe(LINK_PREVIEW_PAGE_MAX_BYTES / chunk.length + 1);
    expect(f.aborted).toEqual(["https://a.example/"]);
    expect(await downloadStopped(f, "https://a.example/")).toBe(true);
  });

  it("the deadline reaches a read that waits on a silent server: aborted, a deadline", async () => {
    const f = server({
      "https://a.example/": { headers: { "Content-Type": "text/html" }, silent: true },
    });
    const deadline = new AbortController();
    const pending = page("https://a.example/", f, deadline.signal);
    await tick();
    deadline.abort();
    // MUTATION: the read not raced against the abort — this never settles.
    await expect(pending).rejects.toMatchObject({ reason: "deadline" });
    expect(f.aborted).toEqual(["https://a.example/"]);
  });

  it("a body read to its end is not aborted", async () => {
    const f = server({ "https://a.example/": html("<title>t</title>") });
    await page("https://a.example/", f);
    expect(f.aborted).toEqual([]);
  });

  it("past the deadline before a request it is a deadline, and no request goes", async () => {
    const controller = new AbortController();
    controller.abort();
    const f = server({ "https://a.example/": html("<title>t</title>") });
    await expect(page("https://a.example/", f, controller.signal)).rejects.toEqual(
      expect.any(LinkPreviewRefusal),
    );
    await expect(page("https://a.example/", f, controller.signal)).rejects.toMatchObject({
      reason: "deadline",
    });
    expect(f.requests).toEqual([]);
  });
});

describe("fetchBounded: where a link may lead", () => {
  it("anything but https is refused before any request: http gets no preview", async () => {
    const f = server({});
    for (const url of [
      "http://a.example/",
      "ftp://x.example/",
      "file:///etc/hosts",
      "javascript:alert(1)",
      "data:text/html,x",
    ]) {
      // MUTATION: http let through — the request goes out in cleartext.
      await expect(page(url, f)).rejects.toMatchObject({ reason: "not-https" });
    }
    expect(f.requests).toEqual([]);
  });

  it("the person's own link is held to the host policy too", async () => {
    const f = server({});
    await expect(page("https://192.168.1.1/", f)).rejects.toMatchObject({
      reason: "ip-literal",
      detail: { hop: 0 },
    });
    await expect(page("https://router/", f)).rejects.toMatchObject({ reason: "single-label" });
    await expect(page("https://a.example:8443/", f)).rejects.toMatchObject({ reason: "port" });
    expect(f.requests).toEqual([]);
  });

  it("follows at most three redirects by hand, each target judged; the fourth is refused", async () => {
    const hop = (to: string): Served => ({ status: 302, headers: { Location: to } });
    const three = server({
      "https://a.example/": hop("/b"),
      "https://a.example/b": hop("https://c.example/c"),
      "https://c.example/c": hop("//d.example/d"),
      "https://d.example/d": html("<title>end</title>"),
    });
    const got = await page("https://a.example/", three);
    expect(got.finalUrl).toBe("https://d.example/d");
    expect(three.requests.map(r => r.init.redirect)).toEqual([
      "manual",
      "manual",
      "manual",
      "manual",
    ]);

    const four = server({
      "https://a.example/": hop("/1"),
      "https://a.example/1": hop("/2"),
      "https://a.example/2": hop("/3"),
      "https://a.example/3": hop("/4"),
      "https://a.example/4": html("<title>never</title>"),
    });
    // MUTATION: the redirect cap off by one (or removed) — the fifth request goes out.
    await expect(page("https://a.example/", four)).rejects.toMatchObject({
      reason: "too_many_redirects",
    });
    expect(four.requests).toHaveLength(LINK_PREVIEW_MAX_REDIRECTS + 1);
  });

  it.each([
    ["http://a.example/", "not-https"],
    ["file:///x", "not-https"],
    ["https://192.168.1.1/", "ip-literal"],
    ["https://[0:0:0:0:0:0:0:1]:8080/", "ip-literal"],
    ["https://2130706433/", "ip-literal"],
    ["https://router/", "single-label"],
    ["https://nas.home.arpa/", "local-name"],
    ["https://a.example:631/", "port"],
    ["https://127.0.0.1\\@evil.example/", "backslash"],
    ["https://user@evil.example/", "userinfo"],
  ])("a redirect to %s is refused (%s), and nothing is asked of it", async (to, reason) => {
    const f = server({ "https://a.example/": { status: 302, headers: { Location: to } } });
    // MUTATION: hops after the first not judged — the redirect's target is asked.
    await expect(page("https://a.example/", f)).rejects.toMatchObject({
      reason,
      detail: { hop: 1 },
    });
    expect(f.requests.map(r => r.url)).toEqual(["https://a.example/"]);
  });

  it("only the canonical href is fetched, never the text as written", async () => {
    const f = server({ "https://news.example/a?b=1": html("<title>t</title>") });
    await page("  HTTPS://News.Example.:443/a?b=1#frag ", f);
    expect(f.requests.map(r => r.url)).toEqual(["https://news.example/a?b=1"]);
  });
});

describe("fetchBounded: what is asked and what is accepted", () => {
  it("only the content type asked for: a page must be HTML, a picture an image", async () => {
    const s = server({
      "https://a.example/": {
        headers: { "Content-Type": "application/json" },
        chunks: [new Uint8Array(4)],
      },
      "https://a.example/i": {
        headers: { "Content-Type": "text/html" },
        chunks: [new Uint8Array(4)],
      },
    });
    // MUTATION: the type check removed — a JSON body is parsed as a page.
    await expect(page("https://a.example/", s)).rejects.toMatchObject({ reason: "not_html" });
    await expect(image("https://a.example/i", s)).rejects.toMatchObject({ reason: "not_image" });
    expect(s.reads).toEqual({});
  });

  it("sends no cookies, stores nothing, asks only GET, and names no app in its User-Agent", async () => {
    const s = server({ "https://a.example/": html("<title>t</title>") });
    await page("https://a.example/", s);
    const { init } = s.requests[0];
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("omit");
    // MUTATION: no-store dropped — the linked page lands in the platform's HTTP disk cache.
    expect(init.headers["Cache-Control"]).toBe("no-store");
    expect(init.headers.Accept).toBe("text/html,application/xhtml+xml");
    expect(init.headers["User-Agent"]).not.toMatch(/anchat|linkpreview/i);
  });

  it("a status other than 2xx, or a failed request, is a named refusal", async () => {
    const s = server({ "https://a.example/": { status: 404 } });
    await expect(page("https://a.example/", s)).rejects.toMatchObject({
      reason: "upstream_status",
      detail: { status: 404 },
    });
    await expect(page("https://down.example/", s)).rejects.toMatchObject({
      reason: "network",
      detail: { error: "TypeError" },
    });
  });
});

/** The preview an outcome carries; any other outcome fails the spec here. */
function previewOf(o: LinkPreviewOutcome): LinkPreview {
  if (o.kind !== "preview") throw new Error(`expected a preview, got ${JSON.stringify(o)}`);
  return o.preview;
}

describe("fetchLinkPreview: the preview the message carries", () => {
  const JPEG = `/9j/${"A".repeat(2000)}`;
  const thumbOk: LinkPreviewDeps["makeThumb"] = async (_bytes, room) => ({
    kind: "thumb",
    thumb: { base64: JPEG.slice(0, Math.min(JPEG.length, room)), width: 320, height: 168 },
  });
  const PAGE = `<meta property="og:title" content="Title"><meta property="og:description" content="Desc"><meta property="og:image" content="/hero.jpg">`;

  it("builds the preview with the thumbnail inside the wire bound; the image URL itself is not carried", async () => {
    const s = server({
      "https://a.example/post": {
        status: 301,
        headers: { Location: "https://www.a.example/post" },
      },
      "https://www.a.example/post": html(PAGE),
      "https://www.a.example/hero.jpg": {
        headers: { "Content-Type": "image/jpeg" },
        chunks: [new Uint8Array(10)],
      },
    });
    const rooms: number[] = [];
    const p = previewOf(
      await fetchLinkPreview("https://a.example/post", {
        fetch: s.fetch,
        makeThumb: async (b, room) => {
          rooms.push(room);
          return thumbOk(b, room);
        },
      }),
    );
    expect(p).toEqual({
      url: "https://a.example/post",
      title: "Title",
      description: "Desc",
      siteName: "a.example",
      thumb: JPEG,
      thumbWidth: 320,
      thumbHeight: 168,
    });
    // The picture's URL is resolved against the FINAL page and never travels.
    expect(s.requests.map(r => r.url)).toEqual([
      "https://a.example/post",
      "https://www.a.example/post",
      "https://www.a.example/hero.jpg",
    ]);
    expect(p).not.toHaveProperty("image");
    // MUTATION: the room not taken from the wire bound (a fixed number) — the preview can pass it.
    expect(linkPreviewBytes(p as unknown as Record<string, unknown>)).toBeLessThanOrEqual(
      WIRE_LINK_PREVIEW_MAX_BYTES,
    );
    const fullRoom = linkPreviewBytes({
      ...p,
      thumb: "".padEnd(rooms[0], "A"),
      thumbWidth: 999,
      thumbHeight: 999,
    });
    expect(fullRoom).toBe(WIRE_LINK_PREVIEW_MAX_BYTES);
  });

  it("a picture that fails leaves the preview without it, named; the preview still goes", async () => {
    const s = server({
      "https://a.example/": html(PAGE),
      "https://a.example/hero.jpg": { status: 500 },
    });
    const p = previewOf(
      await fetchLinkPreview("https://a.example/", { fetch: s.fetch, makeThumb: thumbOk }),
    );
    expect(p).toMatchObject({ title: "Title" });
    expect(p).not.toHaveProperty("thumb");
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.thumb: none", {
      reason: "upstream_status",
      status: 500,
    });
  });

  it("the page's picture is held to the host policy: never fetched when refused", async () => {
    const s = server({
      "https://a.example/": html(
        `<meta property="og:title" content="T"><meta property="og:image" content="https://10.0.0.1/cam.jpg">`,
      ),
      "https://b.example/": html(
        `<meta property="og:title" content="T"><meta property="og:image" content="http://b.example/i.jpg">`,
      ),
    });
    const p = previewOf(
      await fetchLinkPreview("https://a.example/", { fetch: s.fetch, makeThumb: thumbOk }),
    );
    expect(p).not.toHaveProperty("thumb");
    const q = previewOf(
      await fetchLinkPreview("https://b.example/", { fetch: s.fetch, makeThumb: thumbOk }),
    );
    expect(q).not.toHaveProperty("thumb");
    expect(s.requests.map(r => r.url)).toEqual(["https://a.example/", "https://b.example/"]);
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.thumb: none", { reason: "ip-literal" });
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.thumb: none", { reason: "not-https" });
  });

  it("a defect is not a refusal: it is thrown on, not logged as no preview", async () => {
    const s = server({ "https://a.example/": html("<title>t</title>") });
    const broken: FetchLike = async (url, init) => {
      const res = await s.fetch(url, init);
      return { ...res, headers: null as never };
    };
    // MUTATION: a catch-all in fetchLinkPreview — the defect reads as "no preview".
    await expect(
      fetchLinkPreview("https://a.example/", { fetch: broken, makeThumb: thumbOk }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("a page that yields nothing is a named no preview — no_metadata and unreadable_text apart", async () => {
    const s = server({
      "https://a.example/none": html(`<meta name="robots" content="all">`),
      "https://a.example/lost": {
        headers: { "Content-Type": "text/html; charset=big5" },
        chunks: [
          Uint8Array.from([
            0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0xa4, 0xa4, 0x3c, 0x2f, 0x74, 0x69, 0x74,
            0x6c, 0x65, 0x3e,
          ]),
        ],
      },
    });
    expect(
      await fetchLinkPreview("https://a.example/none", { fetch: s.fetch, makeThumb: thumbOk }),
    ).toEqual({ kind: "none", reason: "no_metadata" });
    expect(
      await fetchLinkPreview("https://a.example/lost", { fetch: s.fetch, makeThumb: thumbOk }),
    ).toEqual({ kind: "none", reason: "unreadable_text" });
    expect(mockInfo.mock.calls.map(c => c[1].reason)).toEqual(["no_metadata", "unreadable_text"]);
    expect(mockInfo.mock.calls[1][1]).toMatchObject({ charset: "big5", lostFields: ["title"] });
  });

  it("C9: a preview whose text alone passes the bound is no preview, said with its size", async () => {
    const long = `https://a.example/${"a".repeat(WIRE_LINK_PREVIEW_MAX_BYTES)}`;
    const s = server({ [long]: html(`<title>t</title>`) });
    expect(await fetchLinkPreview(long, { fetch: s.fetch, makeThumb: thumbOk })).toEqual({
      kind: "none",
      reason: "over_bound",
    });
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.fetch: no preview", {
      reason: "over_bound",
      bytes: expect.any(Number),
      bound: WIRE_LINK_PREVIEW_MAX_BYTES,
    });
  });

  it("never throws, and no log line carries the URL", async () => {
    const secret = "https://share.example/s/SECRET-TOKEN-123";
    const s = server({
      [secret]: { status: 302, headers: { Location: "ftp://x/SECRET-TOKEN-123" } },
    });
    expect(await fetchLinkPreview(secret, { fetch: s.fetch, makeThumb: thumbOk })).toEqual({
      kind: "none",
      reason: "not-https",
    });
    const failing: FetchLike = async () => {
      throw new Error(`refused ${secret}`);
    };
    expect(await fetchLinkPreview(secret, { fetch: failing, makeThumb: thumbOk })).toEqual({
      kind: "failed",
      reason: "network",
    });
    const page = server({
      [secret]: html(`<title>t</title><meta property="og:image" content="/SECRET-TOKEN-123.png">`),
      "https://share.example/SECRET-TOKEN-123.png": {
        headers: { "Content-Type": "image/png" },
        chunks: [new Uint8Array(8)],
      },
    });
    const throwing: LinkPreviewDeps["makeThumb"] = async () => {
      throw new Error(`cannot decode ${secret}`);
    };
    expect(
      previewOf(await fetchLinkPreview(secret, { fetch: page.fetch, makeThumb: throwing })),
    ).toMatchObject({
      title: "t",
    });
    expect(mockWarn).toHaveBeenCalledWith("linkPreview.thumb: none", {
      reason: "undecodable",
      error: "Error",
    });
    const logged = JSON.stringify([...mockInfo.mock.calls, ...mockWarn.mock.calls]);
    // MUTATION: an error's message (or the URL) put in the log.
    expect(logged).not.toContain("SECRET-TOKEN");
    expect(logged).not.toContain("share.example");
  });
});
