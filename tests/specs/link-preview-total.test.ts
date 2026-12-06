/**
 * The preview reader and the link parser are TOTAL.
 *
 * A received preview's `url` is the sender's to choose, and it is read on the
 * render path of every recipient's chat (`useMessages` → `readLinkPreview` →
 * `parsePreviewUrl`). A lone surrogate survives `JSON.parse` (a `\ud800`
 * escape), and `encodeURIComponent` threw `URIError` on it: the first decode
 * drew a readable message as "unable to decrypt", every later decode (a cache
 * hit, outside any try) rejected the whole window. One sealed preview made a
 * chat unloadable for everyone in it.
 *
 * So: any value answers a value or a named refusal, never a throw — strings of
 * hostile code units, control characters, huge strings, and values that are not
 * strings at all.
 *
 * MUTATION: removing the well-formedness check at the top of `parsePreviewUrl`
 * makes "a lone surrogate is refused by name" and the fuzz rows throw
 * `URIError`; removing the length bound makes "a huge string is refused by
 * name" fail.
 */
import { PREVIEW_URL_MAX_CHARS, parsePreviewUrl, type PreviewUrl } from "@/shared/linkPreviewParse";
import { previewSiteLabel, readLinkPreview, type LinkPreview } from "@/shared/linkPreviewShape";
import { WIRE_LINK_PREVIEW_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";

/** A small deterministic generator, so a failing row can be replayed. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Code units chosen to hit every class the parser treats apart. */
const HOSTILE_UNITS = [
  0x0000, 0x0009, 0x000a, 0x001f, 0x007f, 0x0085, 0x00a0, 0x200b, 0x200e, 0x202e, 0x2028, 0x2066,
  0xfeff, 0xfffd, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0x3002, 0xff0e, 0x0040, 0x005c, 0x0025, 0x003a,
  0x002f, 0x003f, 0x0023, 0x005b, 0x005d,
];

function randomString(rand: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    const r = rand();
    const unit =
      r < 0.4
        ? HOSTILE_UNITS[Math.floor(rand() * HOSTILE_UNITS.length)]
        : r < 0.7
          ? 0x20 + Math.floor(rand() * 0x5f)
          : Math.floor(rand() * 0x10000);
    out += String.fromCharCode(unit);
  }
  return out;
}

function isPreviewUrl(v: PreviewUrl): boolean {
  return v.ok
    ? typeof v.href === "string" && typeof v.host === "string"
    : typeof v.reason === "string";
}

const check = (messageText: string) => ({ messageText, maxBytes: WIRE_LINK_PREVIEW_MAX_BYTES });

describe("parsePreviewUrl is total", () => {
  it("a lone surrogate is refused by name, in the path, the host, and as a base", () => {
    expect(parsePreviewUrl("https://a.com/\ud800")).toEqual({ ok: false, reason: "ill-formed" });
    expect(parsePreviewUrl("https://a.com/\udc00x")).toEqual({ ok: false, reason: "ill-formed" });
    expect(parsePreviewUrl("https://\ud800.com/")).toEqual({ ok: false, reason: "ill-formed" });
    expect(parsePreviewUrl("https://a.com/x\udbff")).toEqual({ ok: false, reason: "ill-formed" });
    expect(parsePreviewUrl("/x", "https://a.com/\ud800")).toEqual({
      ok: false,
      reason: "ill-formed",
    });
    // A well-formed pair is not refused: it is encoded as UTF-8.
    expect(parsePreviewUrl("https://a.com/😀")).toEqual({
      ok: true,
      host: "a.com",
      href: "https://a.com/%F0%9F%98%80",
    });
  });

  it("a value that is not a string is refused by name", () => {
    for (const v of [undefined, null, 1, true, {}, [], Symbol("x"), () => 1, 10n]) {
      expect(parsePreviewUrl(v)).toEqual({ ok: false, reason: "not-a-string" });
    }
    expect(parsePreviewUrl("/x", 42)).toEqual({ ok: false, reason: "not-a-string" });
  });

  it("a huge string is refused by name, and a long non-ASCII label never reaches Punycode", () => {
    const huge = `https://a.com/${"x".repeat(PREVIEW_URL_MAX_CHARS)}`;
    expect(parsePreviewUrl(huge)).toEqual({ ok: false, reason: "too-long" });
    const started = Date.now();
    expect(parsePreviewUrl(`https://${"é".repeat(4000)}.com/`)).toEqual({
      ok: false,
      reason: "unparseable",
    });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("random hostile strings, absolute and relative, never throw", () => {
    const rand = prng(0xb1);
    for (let i = 0; i < 3000; i++) {
      const body = randomString(rand, 1 + Math.floor(rand() * 40));
      for (const raw of [body, `https://${body}`, `https://a.com/${body}`, `//${body}`]) {
        expect(isPreviewUrl(parsePreviewUrl(raw))).toBe(true);
        expect(isPreviewUrl(parsePreviewUrl(raw, "https://a.com/d/p?q"))).toBe(true);
      }
    }
  });
});

describe("readLinkPreview is total", () => {
  it("a preview whose url holds a lone surrogate draws no card, by name", () => {
    const url = "https://a.com/\ud800";
    const read = readLinkPreview({ url, title: "T" }, check(`see ${url}`));
    expect(read).toEqual({ preview: null, dropped: [{ part: "url", reason: "ill-formed" }] });
  });

  it("lone surrogates and control characters in the text fields never throw", () => {
    const url = "https://a.com/x";
    const read = readLinkPreview(
      { url, title: "a\ud800b\u0000c", description: "\udfff", siteName: "‮" },
      check(url),
    );
    expect(read.preview?.title).toBe("a\ud800b c");
  });

  it("random hostile previews never throw", () => {
    const rand = prng(0xb2);
    const anyValue = (): unknown => {
      const r = rand();
      if (r < 0.5) return randomString(rand, Math.floor(rand() * 30));
      if (r < 0.6) return Math.floor(rand() * 1000) - 500;
      if (r < 0.7) return null;
      if (r < 0.8) return [randomString(rand, 3)];
      if (r < 0.9) return { url: randomString(rand, 5) };
      return undefined;
    };
    for (let i = 0; i < 2000; i++) {
      const text = randomString(rand, 20);
      const url = rand() < 0.5 ? `https://a.com/${randomString(rand, 10)}` : anyValue();
      const raw =
        rand() < 0.1
          ? anyValue()
          : {
              url,
              title: anyValue(),
              description: anyValue(),
              siteName: anyValue(),
              thumb: rand() < 0.5 ? `/9j/${randomString(rand, 8)}` : anyValue(),
              thumbWidth: anyValue(),
              thumbHeight: anyValue(),
            };
      const messageText = typeof url === "string" && rand() < 0.5 ? `x ${url}` : text;
      const read = readLinkPreview(raw, check(messageText));
      expect(Array.isArray(read.dropped)).toBe(true);
      if (read.preview) expect(typeof previewSiteLabel(read.preview)).toBe("string");
    }
  });

  it("a megabyte of text in every field is refused by name, without a throw", () => {
    const big = "\ud800".repeat(1 << 20);
    const read = readLinkPreview({ url: big, title: big, thumb: big }, check(big));
    expect(read).toEqual({ preview: null, dropped: [{ part: "url", reason: "over-bound" }] });
  });

  it("the card's site label is total over a stored preview of any url", () => {
    const stored = { url: "https://a.com/\ud800", title: "T" } as LinkPreview;
    expect(previewSiteLabel(stored)).toBe("");
  });
});
