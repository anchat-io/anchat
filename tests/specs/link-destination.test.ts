/**
 * The "Leave AnChat?" dialogs name the destination host, in ASCII, and refuse a
 * link they cannot read.
 *
 * mailto:, tel: and the other schemes in APP_URL_SCHEMES are deliberately
 * supported and stay: they are classified `app` and opened as before.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { classifyLink, destinationLine, refusalMessage } from "@/features/browser/linkDestination";
// One encoder for the dialog and the link preview.
import { punycodeEncode } from "@/shared/punycode";

// The app passes proxyClient's isValidUrl; a bare-domain stub keeps the network stack out of the spec.
const isBareDomain = (text: string) => /^([a-z0-9-]+\.)+[a-z]{2,}(\/.*)?$/i.test(text);
const classify = (url: string) => classifyLink(url, isBareDomain);
const hostOf = (url: string) => {
  const d = classify(url);
  if (d.kind !== "web") throw new Error(`not web: ${JSON.stringify(d)}`);
  return d.host;
};

describe("punycode", () => {
  // RFC 3492 / IDNA reference encodings.
  it.each([
    ["bücher", "bcher-kva"],
    ["münchen", "mnchen-3ya"],
    ["аррӏе", "80ak6aa92e"],
    ["例え", "r8jz45g"],
  ])("%s -> %s", (input, expected) => {
    expect(punycodeEncode(input)).toBe(expected);
  });
});

describe("the host a web link shows", () => {
  it("is the plain host of an ordinary link", () => {
    expect(hostOf("https://example.com/path?q=1#x")).toBe("example.com");
    expect(hostOf("HTTP://Example.COM")).toBe("example.com");
    expect(hostOf("https://example.com:8443/a")).toBe("example.com");
    expect(hostOf("https://example.com.")).toBe("example.com");
  });

  it("is the ASCII (punycode) form of a lookalike, and says it was internationalized", () => {
    const d = classify("https://аррӏе.com/login");
    expect(d).toMatchObject({ kind: "web", host: "xn--80ak6aa92e.com", internationalized: true });
    expect(hostOf("https://bücher.example")).toBe("xn--bcher-kva.example");
    // The dialog says so in words.
    expect(destinationLine(d as Extract<typeof d, { kind: "web" }>)).toContain(
      "You are about to open xn--80ak6aa92e.com.",
    );
  });

  it("is what follows the userinfo, never what precedes it", () => {
    // MUTATION (take the host before the last '@'): shows paypal.com for an evil.example link.
    expect(hostOf("https://paypal.com@evil.example/signin")).toBe("evil.example");
    expect(hostOf("https://user:pw@example.com:81/x")).toBe("example.com");
  });

  it("reads a bare domain as https", () => {
    expect(classify("anchat.io/x")).toMatchObject({
      kind: "web",
      url: "https://anchat.io/x",
      host: "anchat.io",
    });
  });

  it("keeps an IPv6 literal as the host", () => {
    expect(hostOf("http://[::1]:3000/")).toBe("[::1]");
  });
});

describe("a link that is refused by name", () => {
  it.each([
    ["javascript:alert(1)", "scheme", "javascript"],
    ["file:///etc/passwd", "scheme", "file"],
    ["data:text/html,hi", "scheme", "data"],
    ["intent://x#Intent;end", "scheme", "intent"],
  ])("%s", (url, reason, scheme) => {
    const d = classify(url);
    expect(d).toEqual({ kind: "refused", reason, scheme });
    expect(refusalMessage(d as Extract<typeof d, { kind: "refused" }>)).toContain(`"${scheme}:"`);
  });

  it.each([
    "https://",
    "https:///nohost",
    "https://good.example\\@evil.example/",
    "https://exa mple.com/",
    "https://exa%6Dple.com/",
    "https://a..b/",
    "https://-bad.example/",
    "https://example.com:80x/",
    "http:example.com",
    "",
    "not a link",
    "https://exa\u0000mple.com",
  ])("%j cannot be read", url => {
    expect(classify(url)).toEqual({ kind: "refused", reason: "unparseable" });
  });
});

describe("mailto: and tel: stay supported", () => {
  it.each(["mailto:a@b.example", "tel:+302101234567", "tg://resolve?domain=x"])("%s", url => {
    expect(classify(url)).toMatchObject({ kind: "app", url });
  });
});

describe("the hook uses it", () => {
  const hook = fs.readFileSync(
    path.resolve(__dirname, "../../src/features/browser/hooks/useLinkHandler.ts"),
    "utf8",
  );

  // MUTATION (a handler back to opening on isValidUrl): the host is not shown, nothing is refused.
  it("classifies on both entry points and names the host in both web dialogs", () => {
    expect(hook.match(/classifyLink\(url, isValidUrl\)/g)?.length).toBe(2);
    expect(hook.match(/destinationLine\(dest\)/g)?.length).toBe(1);
    expect(hook.match(/\$\{where\}/g)?.length).toBe(2);
    expect(hook).toMatch(/dest\.kind === "refused"/);
  });
});
