/**
 * The one URL parser of a link preview, and its host policy.
 *
 * Every hop — the person's link, each redirect, the page's picture — is read by
 * `parsePreviewUrl` and only its canonical href is fetched. The old filter judged
 * strings a second, lenient parser produced, and these passed it: IPv6 not
 * written with a leading `::`, NAT64 and 6to4, a backslash before userinfo,
 * percent-encoded and ideographic-dot hosts, single-label names, `.home` /
 * `.corp`, octal quads, and every http link on any port. The parser is not the
 * platform's `URL`, which on the phone is React Native's regexes and in Jest is
 * WHATWG: a spec of it would hold a parser the phone does not run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parsePreviewUrl } from "@/shared/linkPreviewParse";

const reason = (u: string) => {
  const r = parsePreviewUrl(u);
  return r.ok ? "ok" : r.reason;
};

describe("parsePreviewUrl: what is refused, by name", () => {
  it.each([
    // https only
    ["http://a.example/", "not-https"],
    ["HTTP://a.example/", "not-https"],
    ["ftp://a.example/", "not-https"],
    ["javascript:alert(1)", "not-https"],
    // port 443 only
    ["https://a.example:8443/", "port"],
    ["https://printer.example:631/", "port"],
    ["https://a.example:0443x/", "port"],
    // IPv6 in any spelling, mapped, compatible, NAT64, 6to4, zone
    ["https://[::1]/", "ip-literal"],
    ["https://[0:0:0:0:0:0:0:1]/", "ip-literal"],
    ["https://[0::1]/", "ip-literal"],
    ["https://[0:0:0:0:0:ffff:7f00:1]/", "ip-literal"],
    ["https://[::ffff:127.0.0.1]/", "ip-literal"],
    ["https://[fe90::1]/", "ip-literal"],
    ["https://[64:ff9b::7f00:1]/", "ip-literal"],
    ["https://[2002:7f00:1::]/", "ip-literal"],
    ["https://[fe80::1%25en0]/", "ip-literal"],
    ["https://[2001:db8::1]/", "ip-literal"],
    // IPv4 in any notation a WHATWG parser accepts, public or not
    ["https://127.0.0.1/", "ip-literal"],
    ["https://8.8.8.8/", "ip-literal"],
    ["https://2130706433/", "ip-literal"],
    ["https://0x7f.1/", "ip-literal"],
    ["https://0x7f000001/", "ip-literal"],
    ["https://127.1/", "ip-literal"],
    ["https://012.0.0.1/", "ip-literal"],
    ["https://192.0.0.8/", "ip-literal"],
    ["https://198.18.0.1/", "ip-literal"],
    ["https://127。0。0。1/", "ip-literal"],
    ["https://127.0.0.1./", "ip-literal"],
    // userinfo, backslash, percent-encoded host
    ["https://127.0.0.1\\@evil.example/", "backslash"],
    ["https://good.example\\evil.example/", "backslash"],
    ["https://user@a.example/", "userinfo"],
    ["https://a.example@evil.example/", "userinfo"],
    ["https://127.0.0.%31/", "percent-host"],
    ["https://%6c%6f%63%61%6c%68%6f%73%74/", "percent-host"],
    // single-label and local names
    ["https://router/", "single-label"],
    ["https://localhost/", "single-label"],
    ["https://router.local/", "local-name"],
    ["https://nas.lan/", "local-name"],
    ["https://metadata.google.internal/", "local-name"],
    ["https://nas.home.arpa/", "local-name"],
    ["https://1.0.0.127.in-addr.arpa/", "local-name"],
    ["https://app.localhost/", "local-name"],
    ["https://box.localdomain/", "local-name"],
    ["https://wiki.intranet/", "local-name"],
    ["https://jira.corp/", "local-name"],
    ["https://tv.home/", "local-name"],
    ["https://ROUTER.LOCAL./", "local-name"],
    // an internationalized name is judged in its ASCII form: a local suffix or a
    // single label is refused as any (MUTATION: the policy skipped for an IDN host)
    ["https://νας.local/", "local-name"],
    ["https://ρούτερ/", "single-label"],
    // shapes two parsers read differently
    ["https:/a.example/", "unparseable"],
    ["https:a.example", "unparseable"],
    ["https:///a.example/", "unparseable"],
    ["https://a..example/", "unparseable"],
    ["https://a.example:/", "unparseable"],
    ["https://a b.example/", "unparseable"],
    ["https://a.example/\u0000", "unparseable"],
    ["/relative/without/base", "unparseable"],
  ])("%s → %s", (url, why) => {
    // MUTATION: any one check of the policy removed — its rows answer "ok".
    expect(reason(url)).toBe(why);
  });
});

describe("parsePreviewUrl: what passes, and the canonical href it returns", () => {
  it.each([
    ["https://example.com", "https://example.com/"],
    ["https://Example.COM./a/b?q=1#frag", "https://example.com/a/b?q=1"],
    ["https://example.com:443/x", "https://example.com/x"],
    ["https://news.example.co.uk/?a", "https://news.example.co.uk/?a"],
    ["https://1password.com/", "https://1password.com/"],
    ["https://example.com/café", "https://example.com/caf%C3%A9"],
    ["https://a.example/%2e%2e/x", "https://a.example/%2e%2e/x"],
  ])("%s → %s", (url, href) => {
    expect(parsePreviewUrl(url)).toEqual({ ok: true, host: expect.any(String), href });
  });

  it("relative references resolve against the hop that named them, and are judged again", () => {
    const base = "https://a.example/dir/page?x=1";
    expect(parsePreviewUrl("img.png", base)).toMatchObject({
      href: "https://a.example/dir/img.png",
    });
    expect(parsePreviewUrl("/root", base)).toMatchObject({ href: "https://a.example/root" });
    expect(parsePreviewUrl("?y=2", base)).toMatchObject({ href: "https://a.example/dir/page?y=2" });
    expect(parsePreviewUrl("//cdn.example/c", base)).toMatchObject({
      href: "https://cdn.example/c",
    });
    expect(parsePreviewUrl("//10.0.0.1/c", base)).toEqual({ ok: false, reason: "ip-literal" });
    expect(parsePreviewUrl("\\\\evil.example/c", base)).toEqual({ ok: false, reason: "backslash" });
  });
});

describe("parsePreviewUrl: an internationalized host gets a preview, in its ASCII form", () => {
  // The ASCII forms are what Node's own IDNA gives (url.domainToASCII).
  it("a Greek domain is converted, then judged and fetched as ASCII", () => {
    // MUTATION: the IDN host refused (as before) — a Greek site never gets a preview.
    expect(parsePreviewUrl("https://παράδειγμα.δοκιμή/σελίδα?q=1#x")).toEqual({
      ok: true,
      host: "xn--hxajbheg2az3al.xn--jxalpdlp",
      href: "https://xn--hxajbheg2az3al.xn--jxalpdlp/%CF%83%CE%B5%CE%BB%CE%AF%CE%B4%CE%B1?q=1",
    });
    // A mixed name: only the non-ASCII label is converted; case and NFKC first.
    expect(parsePreviewUrl("https://www.ΕΛΛΗΝΙΚΆ.gr/")).toMatchObject({
      host: "www.xn--hxargifdar.gr",
    });
    // A relative hop on an IDN page resolves against its ASCII href.
    expect(parsePreviewUrl("/a", "https://xn--hxargifdar.gr/")).toMatchObject({
      href: "https://xn--hxargifdar.gr/a",
    });
  });

  it("a lookalike is named by its ASCII form, never as the name it imitates", () => {
    expect(parsePreviewUrl("https://аррӏе.com/")).toEqual({
      ok: true,
      host: "xn--80ak6aa92e.com",
      href: "https://xn--80ak6aa92e.com/",
    });
  });
});

describe("one parser (source)", () => {
  it("the fetcher and the page reader use parsePreviewUrl and no other URL reader", () => {
    const root = join(__dirname, "..", "..", "src");
    const fetcher = readFileSync(join(root, "features/chats/services/linkPreviewFetch.ts"), "utf8");
    const reader = readFileSync(join(root, "shared/linkPreviewParse.ts"), "utf8");
    // MUTATION: the old string filter, or the platform's URL, comes back.
    for (const src of [fetcher, reader]) {
      expect(src).not.toMatch(/isLocalTarget|resolveUrl|hostOf\(|new URL\(/);
    }
    expect(fetcher).toContain("parsePreviewUrl(url)");
    expect(fetcher).toContain("parsePreviewUrl(location, href)");
  });
});
