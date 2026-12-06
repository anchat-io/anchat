/**
 * The link preview's page reader, on the sender's phone.
 *
 * The rules are the deleted `serverless/link-preview` function's, ported with
 * its cases: precedence of the fields, references decoded once, a cap never
 * ending inside a character, a tag found whatever came before it, a quoted '>'
 * or a word inside another value never taken for structure, the declared-charset
 * order. What the phone does better: it holds the BYTES, so a windows-1253 or
 * ISO-8859-7 page is decoded and its Greek shown (the server could only drop
 * it). A charset this file does not know still yields "unreadable", never
 * replacement characters on a card.
 */
import {
  LINK_PREVIEW_DESCRIPTION_MAX_BYTES,
  LINK_PREVIEW_TITLE_MAX_BYTES,
  attrValue,
  asciiLower,
  clipUtf8,
  decodeEntities,
  decodePage,
  declaredCharset,
  parsePreviewUrl,
  readPageFields,
} from "@/shared/linkPreviewParse";

const utf8 = (s: string) => new TextEncoder().encode(s);
const utf8Bytes = (s: string) => utf8(s).length;

/** Greek written in a single-byte charset, the way Python's codec writes it. */
function greek(text: string): Uint8Array {
  // Both charsets put Α..ω at the same bytes (0xC1..0xF9) and differ elsewhere;
  // the texts below use only those letters, spaces and ASCII.
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) out.push(cp);
    else if (cp >= 0x391 && cp <= 0x3c9) out.push(cp - 0x391 + 0xc1);
    else throw new Error(`no byte for ${ch} in this helper`);
  }
  return Uint8Array.from(out);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

const fieldsOf = (bytes: Uint8Array, contentType: string | null, url = "https://example.gr/") =>
  readPageFields(decodePage(bytes, contentType).text, url);

describe("fields and their precedence", () => {
  it("og, then twitter, then <title> / <meta name=description>; site from og:site_name", () => {
    const page = `<html><head><title>T</title>
      <meta name="twitter:title" content="TW"><meta property="og:title" content="OG">
      <meta name="description" content="D"><meta name="twitter:description" content="TD">
      <meta property="og:site_name" content="Site"></head></html>`;
    // MUTATION: <title> read before og:title.
    expect(fieldsOf(utf8(page), "text/html")).toMatchObject({
      title: "OG",
      description: "TD",
      siteName: "Site",
    });
    expect(fieldsOf(utf8("<title>Only</title>"), "text/html").title).toBe("Only");
  });

  it("a relative og:image is resolved against the page's FINAL url", () => {
    const page = utf8(
      `<meta property="og:title" content="x"><meta property="og:image" content="img/a.png">`,
    );
    expect(fieldsOf(page, "text/html", "https://b.example/news/item?id=1").imageUrl).toBe(
      "https://b.example/news/img/a.png",
    );
    const at = (ref: string, base: string) => parsePreviewUrl(ref, base);
    expect(at("/root.png", "https://b.example/x/y")).toMatchObject({
      href: "https://b.example/root.png",
    });
    expect(at("//cdn.example/c.png", "https://b.example/x")).toMatchObject({
      href: "https://cdn.example/c.png",
    });
    expect(at("https://o.example/d.png", "https://b.example/x")).toMatchObject({
      href: "https://o.example/d.png",
    });
  });

  it("a picture the policy refuses is no image URL, and the reason is kept", () => {
    const page = utf8(
      `<meta property="og:title" content="x"><meta property="og:image" content="http://b.example/a.png">`,
    );
    // MUTATION: readPageFields resolving the picture with a second, lenient parser.
    expect(fieldsOf(page, "text/html", "https://b.example/")).toMatchObject({
      imageUrl: "",
      imageRefusal: "not-https",
    });
  });

  it("control and bidi characters never reach a field (LP-5 d)", () => {
    const page = utf8(
      `<meta property="og:title" content="Pay\u202Eevil&#10;line"><meta property="og:description" content="a&#x2066;b">`,
    );
    const f = fieldsOf(page, "text/html");
    // MUTATION: cleanPreviewText removed from readPageFields.
    expect(f.title).toBe("Pay evil line");
    expect(f.description).toBe("a b");
  });

  it("a page with no title is no metadata, not unreadable", () => {
    const f = fieldsOf(utf8(`<html><head><meta name="robots" content="all"></head></html>`), null);
    expect(f.title).toBe("");
    expect(f.lostFields).toEqual([]);
  });
});

describe("text", () => {
  it("UTF-8 Greek comes through whole", () => {
    const f = fieldsOf(
      utf8(`<meta charset="utf-8"><meta property="og:title" content="Ελληνική Δημοκρατία">`),
      "text/html; charset=utf-8",
    );
    expect(f.title).toBe("Ελληνική Δημοκρατία");
  });

  it.each([
    ["the header", "text/html; charset=windows-1253", ""],
    ["<meta charset>", "text/html", `<meta charset="windows-1253">`],
    [
      "http-equiv",
      null,
      `<meta http-equiv="Content-Type" content="text/html; charset=windows-1253">`,
    ],
  ])(
    "a windows-1253 page whose charset is in %s is DECODED, its Greek readable",
    (_, header, meta) => {
      const bytes = concat(
        utf8(`<html><head>${meta}<meta property="og:title" content="`),
        greek("ΚΑΛΗΜΕΡΑ ΚΟΣΜΕ"),
        utf8(`"></head></html>`),
      );
      // MUTATION: the single-byte tables removed (every page read as UTF-8) — U+FFFD, the title lost.
      expect(fieldsOf(bytes, header)).toMatchObject({ title: "ΚΑΛΗΜΕΡΑ ΚΟΣΜΕ", lostFields: [] });
    },
  );

  it("an ISO-8859-7 page is decoded too", () => {
    const bytes = concat(
      utf8(`<meta charset="ISO-8859-7"><title>`),
      greek("ΑΘΗΝΑ"),
      utf8(`</title>`),
    );
    expect(fieldsOf(bytes, null).title).toBe("ΑΘΗΝΑ");
  });

  it("a charset this phone does not decode yields unreadable, named, never replacement characters", () => {
    const bytes = concat(
      utf8(`<meta charset="big5"><meta property="og:title" content="`),
      Uint8Array.from([0xa4, 0xa4, 0xa4, 0xe5]),
      utf8(`"><meta property="og:description" content="plain ascii">`),
    );
    const decoded = decodePage(bytes, null);
    expect(decoded).toMatchObject({ charset: "big5", decoded: false });
    const f = readPageFields(decoded.text, "https://x.example/");
    // MUTATION: firstReadable keeps a value holding U+FFFD — the card shows "��".
    expect(f.title).toBe("");
    expect(f.lostFields).toEqual(["title"]);
    expect(f.description).toBe("plain ascii");
  });

  it("an unreadable description does not cost the readable title", () => {
    const bytes = concat(
      utf8(
        `<meta charset="utf-8"><meta property="og:title" content="Gov.gr portal"><meta property="og:description" content="`,
      ),
      Uint8Array.from([0xc1, 0xc2, 0xc3]),
      utf8(`">`),
    );
    expect(fieldsOf(bytes, null)).toMatchObject({
      title: "Gov.gr portal",
      description: "",
      lostFields: ["description"],
    });
  });

  it("references in any form become their letters, in one pass", () => {
    expect(decodeEntities("&#931;&#x3B1;&#947;&#940; &alpha;&beta; &Omega;&sigma;&sigmaf;")).toBe(
      "Σαγά αβ Ωσς",
    );
    expect(decodeEntities("Caf&eacute; &ndash; &#8220;x&#8221; &amp;lt; &nbsp;end &unknown;")).toBe(
      "Café – “x” &lt;  end &unknown;",
    );
    expect(decodeEntities("&#0; &#x110000; &#128;")).toBe("� � €");
  });

  it("a cap never ends inside a character", () => {
    const title = "α".repeat(LINK_PREVIEW_TITLE_MAX_BYTES); // 2 bytes each
    const f = fieldsOf(utf8(`<meta property="og:title" content="${title}">`), "text/html");
    expect(utf8Bytes(f.title)).toBe(LINK_PREVIEW_TITLE_MAX_BYTES);
    expect(f.title).not.toContain("�");
    expect(clipUtf8("aαβ", 4)).toBe("aα");
    expect(clipUtf8("a😀", 4)).toBe("a"); // never half a surrogate pair
    const description = "€".repeat(LINK_PREVIEW_DESCRIPTION_MAX_BYTES); // 3 bytes each
    const g = fieldsOf(
      utf8(
        `<meta property="og:title" content="t"><meta name="description" content="${description}">`,
      ),
      "text/html",
    );
    expect(utf8Bytes(g.description)).toBeLessThanOrEqual(LINK_PREVIEW_DESCRIPTION_MAX_BYTES);
    expect(g.description.length).toBe(LINK_PREVIEW_DESCRIPTION_MAX_BYTES / 3);
  });

  it("a tag is found where it is, whatever came before it; asciiLower keeps every index", () => {
    const page = `<!-- ȺȺȺȺ İ ΩΩ --><meta charset="utf-8"><META NAME="Description" CONTENT="Περιγραφή"><title>t</title>`;
    expect(asciiLower("ȺİΩ<META ab>")).toBe("ȺİΩ<meta ab>");
    expect(fieldsOf(utf8(page), null).description).toBe("Περιγραφή");
  });

  it("a '>' inside a quoted value does not end the tag; a word inside a value is not an attribute", () => {
    const page = `<meta property="og:title" content="Τιμές > 100€"><meta property="og:description" content="Αν x > y">`;
    expect(fieldsOf(utf8(page), "text/html")).toMatchObject({
      title: "Τιμές > 100€",
      description: "Αν x > y",
    });
    const tag = `<meta name="description" content="name=wrong property=wrong charset=wrong">`;
    expect(attrValue(tag, "property")).toBe("");
    expect(attrValue(tag, "charset")).toBe("");
    expect(attrValue(`<meta PROPERTY=og:title CONTENT='a b'/>`, "content")).toBe("a b");
  });
});

describe("the declared charset: BOM, header, then a meta within 1024 bytes", () => {
  it.each<[string, string | null, string, string]>([
    ["BOM", null, "﻿<html>", "utf-8"],
    ["header", "text/html; charset=windows-1253", "", "windows-1253"],
    ["meta charset quoted", null, `<meta charset='koi8-r'>`, "koi8-r"],
    [
      "meta http-equiv",
      null,
      `<meta http-equiv="content-type" content="text/html; charset=ISO-8859-7">`,
      "iso-8859-7",
    ],
    ["header wins over meta", "text/html; charset=utf-8", `<meta charset="windows-1253">`, "utf-8"],
    ["header without charset", "text/html", `<meta charset="windows-1253">`, "windows-1253"],
    ["none", null, "<html><head><title>x</title></head>", ""],
    ["meta beyond 1024 bytes", null, `${"a".repeat(1100)}<meta charset="windows-1253">`, ""],
    [
      "unrelated content attr",
      null,
      `<meta name="description" content="charset=windows-1253">`,
      "",
    ],
    [
      "http-equiv other header",
      null,
      `<meta http-equiv="refresh" content="0; charset=windows-1253">`,
      "",
    ],
  ])("%s", (_, header, page, want) => {
    expect(declaredCharset(header, utf8(page))).toBe(want);
  });

  it("a BOM is not part of the text", () => {
    expect(decodePage(utf8("﻿<title>x</title>"), null).text.startsWith("<title>")).toBe(true);
  });
});
