/**
 * A recipient fetches nothing for a link preview, and no server of ours fetches
 * one.
 *
 * The card draws what the message carried: the text, and the sender's thumbnail
 * as the message's own bytes. It used to fetch the og:image URL through the
 * gateway's proxy under the recipient's session — the gateway learned which
 * account drew which URL, and the URL was the sender's to choose (a read
 * receipt to a host of the sender's). An older message that names an image URL
 * is drawn without a picture.
 *
 * And the server's fetcher is gone: `serverless/link-preview` (an open fetcher
 * on our gateway, that read every URL typed into an encrypted chat) no longer exists, no client op names it, and its budget left
 * `oramahost`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import {
  previewSiteLabel,
  readLinkPreview,
  thumbDataUri,
  type LinkPreview,
} from "@/shared/linkPreviewShape";
import { WIRE_LINK_PREVIEW_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const SERVERLESS = join(ROOT, "serverless");

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : files(path, ext);
    return ext.test(name) ? [path] : [];
  });
}
const readSrc = (path: string) => readFileSync(path, "utf8");

/** A JPEG whose own header (SOF0) says `width` x `height`, as base64. */
function jpeg(width: number, height: number, padding = 0): string {
  const b = new Uint8Array(4 + 19 + padding);
  b.set([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
  ]);
  return Buffer.from(b).toString("base64");
}
const JPEG = jpeg(320, 168);

/** What the card may draw of `raw`, under a message whose text is `text`. */
const read = (raw: unknown, text = "see https://a.example/") =>
  readLinkPreview(raw, { messageText: text, maxBytes: WIRE_LINK_PREVIEW_MAX_BYTES });
const shown = (raw: unknown, text?: string): LinkPreview | null => read(raw, text).preview;

describe("what a recipient's device reads of a preview", () => {
  it("the old image URL is dropped: nothing to fetch, a card without a picture", () => {
    const fetchSpy = jest.spyOn(globalThis, "fetch" as never);
    const p = shown(
      {
        url: "https://news.example/a",
        title: "Title",
        image: "https://tracker.example/unique-per-recipient.png",
      },
      "https://news.example/a",
    );
    // MUTATION: the reader passes unknown fields through — `image` reaches the card.
    expect(p).toEqual({ url: "https://news.example/a", title: "Title" });
    expect(thumbDataUri(p!)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("the thumbnail is the message's bytes, drawn as a data URI and nothing else", () => {
    const p = shown({
      url: "https://a.example/",
      title: "T",
      thumb: JPEG,
      thumbWidth: 320,
      thumbHeight: 168,
    });
    expect(p).toMatchObject({ thumb: JPEG, thumbWidth: 320, thumbHeight: 168 });
    expect(thumbDataUri(p!)).toBe(`data:image/jpeg;base64,${JPEG}`);
  });

  it.each([
    ["not a JPEG", { thumb: "iVBORw0KGgo=", thumbWidth: 10, thumbHeight: 10 }, "not-base64-jpeg"],
    ["not base64", { thumb: "/9j/<script>", thumbWidth: 10, thumbHeight: 10 }, "not-base64-jpeg"],
    [
      "a URL",
      { thumb: "https://x.example/a.jpg", thumbWidth: 10, thumbHeight: 10 },
      "not-base64-jpeg",
    ],
    ["without its size", { thumb: JPEG }, "declared-size"],
    ["declared past 320", { thumb: JPEG, thumbWidth: 321, thumbHeight: 10 }, "declared-size"],
    ["declared 0", { thumb: JPEG, thumbWidth: 0, thumbHeight: 10 }, "declared-size"],
    [
      "declared smaller than its header",
      { thumb: jpeg(65535, 65535), thumbWidth: 320, thumbHeight: 320 },
      "size-not-the-header",
    ],
    [
      "a header past 320 declared as 320",
      { thumb: jpeg(4000, 320), thumbWidth: 320, thumbHeight: 320 },
      "size-not-the-header",
    ],
    [
      "with no header to read",
      { thumb: `/9j/${"A".repeat(40)}`, thumbWidth: 10, thumbHeight: 10 },
      "no-jpeg-header",
    ],
    [
      "past the wire bound",
      { thumb: jpeg(10, 10, WIRE_LINK_PREVIEW_MAX_BYTES), thumbWidth: 10, thumbHeight: 10 },
      "over-bound",
    ],
  ])("a thumbnail %s is left out whole, named; the text stays", (_, extra, why) => {
    const r = read({ url: "https://a.example/", title: "T", ...extra });
    // MUTATION: a check of the thumbnail removed — the card is handed what it is not.
    expect(r.preview).toEqual({ url: "https://a.example/", title: "T" });
    expect(r.dropped).toEqual([{ part: "thumb", reason: why }]);
  });

  it("text past the sender's caps is not drawn; control and bidi characters are cleaned", () => {
    const r = read({
      url: "https://a.example/",
      title: "Pay\u202Elive\nnow",
      description: "d".repeat(601),
      siteName: "s".repeat(121),
    });
    // MUTATION: no length bound on receive — a megabyte of description reaches the card.
    expect(r.preview).toEqual({ url: "https://a.example/", title: "Pay live now" });
    expect(r.dropped).toEqual([
      { part: "description", reason: "over-bound" },
      { part: "siteName", reason: "over-bound" },
    ]);
    expect(read({ url: "https://a.example/", title: "t".repeat(301) })).toEqual({
      preview: null,
      dropped: [{ part: "title", reason: "over-bound" }],
    });
  });

  it("the card is for the message's own first link, an https link the policy accepts", () => {
    // MUTATION: `url` not tied to the text — a card for another site sits under the link.
    expect(read({ url: "https://bank.example/", title: "T" }, "see https://a.example/")).toEqual({
      preview: null,
      dropped: [{ part: "url", reason: "not-the-text-link" }],
    });
    expect(read({ url: "http://a.example/", title: "T" }, "http://a.example/").dropped).toEqual([
      { part: "url", reason: "not-https" },
    ]);
    expect(read({ url: "https://10.0.0.1/", title: "T" }, "https://10.0.0.1/").dropped).toEqual([
      { part: "url", reason: "ip-literal" },
    ]);
    expect(read({ url: "https://a.example/" }).dropped).toEqual([
      { part: "title", reason: "missing" },
    ]);
    expect(read({ url: "javascript:alert(1)", title: "T" }).preview).toBeNull();
    expect(read("not an object").dropped).toEqual([{ part: "preview", reason: "not-an-object" }]);
    expect(read(null)).toEqual({ preview: null, dropped: [] });
    expect(read(undefined)).toEqual({ preview: null, dropped: [] });
  });

  it("the site label is the link's own host, never the sender's siteName", () => {
    const p = shown({ url: "https://a.example/", title: "T", siteName: "Your Bank" })!;
    expect(p.siteName).toBe("Your Bank");
    // MUTATION: the card draws siteName — "Your Bank" over a link to a.example.
    expect(previewSiteLabel(p)).toBe("a.example");
  });
});

describe("the recipient's render path holds no fetch (source)", () => {
  const card = readSrc(join(SRC, "ui/LinkPreviewCard/LinkPreviewCard.tsx"));

  it("the card imports nothing that reaches the network or a cache, and draws only thumbDataUri", () => {
    // MUTATION: the proxy fetch put back into the card.
    expect(card).not.toMatch(
      /proxyClient|proxyFetch|expo\/fetch|\bfetch\(|linkPreviewImageCache|persistentCache/,
    );
    expect(card).not.toMatch(/preview\.image\b/);
    expect(card).toContain("const imageUri = thumbDataUri(preview);");
    expect(card).toContain("const siteLabel = previewSiteLabel(preview);");
    expect(card).not.toMatch(/preview\.siteName/);
  });

  it("the message hook reads a preview through readLinkPreview against the text, never a cast", () => {
    const hook = readSrc(join(SRC, "presentation/hooks/useMessages.ts"));
    expect(hook.match(/readLinkPreview\(raw, \{/g)).toHaveLength(1);
    expect(hook).toContain("messageText: text,");
    expect(hook).not.toMatch(/as LinkPreview\b/);
  });

  it("the image cache that served the proxy fetch is gone", () => {
    expect(existsSync(join(SRC, "shared/linkPreviewImageCache.ts"))).toBe(false);
  });
});

describe("no server of ours fetches a preview", () => {
  it("the link-preview function does not exist, and no client file names its op", () => {
    expect(existsSync(join(SERVERLESS, "link-preview"))).toBe(false);
    const named = files(SRC, /\.(ts|tsx)$/)
      .filter(path => /["'`]link\.preview["'`]/.test(readSrc(path)))
      .map(path => relative(ROOT, path));
    // MUTATION: a client call to `link.preview` comes back.
    expect(named).toEqual([]);
  });

  it("no function and no shared server code names the op or its budget", () => {
    const go = files(SERVERLESS, /\.go$/)
      .filter(path =>
        /link\.preview|LinkPreview(Budget|sPerHour)|"linkpreview:"/.test(readSrc(path)),
      )
      .map(path => relative(ROOT, path));
    expect(go).toEqual([]);
  });

  it("the sender's fetch is the phone's own: no rpc, no proxy", () => {
    const sender = ["linkPreview.ts", "linkPreviewFetch.ts", "linkPreviewThumbnail.ts"]
      .map(name => readSrc(join(SRC, "features/chats/services", name)))
      .join("\n");
    expect(sender).not.toMatch(/rpc\.invoke|proxyClient|proxyFetch|getLocalFirstInfra/);
    expect(sender).toContain('import { fetch as expoFetch } from "expo/fetch";');
  });
});
