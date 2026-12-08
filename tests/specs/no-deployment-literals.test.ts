/**
 * The public tree names no deployment of ours (docs/run-your-own.md): no
 * network host, namespace, CLI network name, app id, Apple team, Firebase
 * project, EAS project, App Store id, link host, signing digest, vault, git or
 * package host, and no trace of our machines. Every deployment value is the
 * config overlay's (scripts/deployment-config.cjs); a value written back into
 * the code would reach a stranger's build, or tell them ours. The company that
 * holds the copyright is named in the legal files alone.
 *
 * This file must not name those values either, not even in pieces. It keeps
 * two kinds of entry:
 *
 * - Names (hosts, namespaces, a person, a vault command) as the SHA-256 of the
 *   lowercased value, its length and a 16-bit fingerprint of a rolling hash.
 *   Every file is lowercased and every window of each listed length is rolled
 *   over; a window whose fingerprint matches is hashed and compared. That is
 *   the same case-insensitive substring test a plain search would make: no
 *   token boundaries, so a value inside a longer word or path is still found.
 *   A value can only be recovered from here by guessing it.
 * - Short or regular identifiers (team and project ids, store ids, signing
 *   digest prefixes) that a hash would not hide: anyone could enumerate them.
 *   They live in the overlay (`forbidden-literals.json`) and are checked only
 *   when the overlay is present, as it is on our machines; a stranger's
 *   checkout skips that part.
 *
 * Nothing is exempt: the internal material lives outside the repository.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const config = require("../../scripts/deployment-config.cjs") as {
  configPath(name: string, env?: Record<string, string | undefined>): string;
};

/**
 * The rolling hash: polynomial over UTF-16 code units, base 257, modulo 2^32.
 * Plain products stay exact below 2^53 and `| 0` reduces them; Math.imul would
 * give the same numbers but runs many times slower inside Jest's sandbox.
 */
const BASE = 257;

type Hashed = {
  /** Length of the lowercased value. */
  length: number;
  /** The high 16 bits of its rolling hash: a cheap filter, nothing more. */
  fp: number;
  /** SHA-256 of the lowercased value, hex. */
  sha256: string;
  what: string;
  /** Extra context the match needs, tested on up to 32 lowercased characters each side. */
  where?: (before: string, after: string) => boolean;
};

const noLetterAfter = (_before: string, after: string) => !/^[a-z]/.test(after);

/** Our deployment's names and our machines' traces. Case-insensitive. */
const FORBIDDEN: Hashed[] = [
  {
    length: 14,
    fp: 20980,
    sha256: "29c46f62769d68169f65986fd227ed3b698dc0b8bf16908f9546a66d77087c34",
    what: "an Orama network host",
  },
  {
    length: 20,
    fp: 33477,
    sha256: "5b2fff7ab57cb7e2b94b51c0b6e36130958c91b65b8127ae0bdf51a322dd5635",
    what: "a retired network host",
  },
  {
    length: 9,
    fp: 10076,
    sha256: "95927623ae658aa14f9d5447a735b466f8f995201267385757e79c5451b1ccde",
    what: "our namespace",
  },
  {
    length: 11,
    fp: 62716,
    sha256: "3259254d4d3e76eb37238a40e80fa4a1cbf9919d68fa4953a70e09d8a73f18bd",
    what: "a retired namespace",
  },
  {
    length: 13,
    fp: 50082,
    sha256: "550d5a5f753c062db65d9fe8fc8193071d93a9d0c623cf54b1122bd4b028999d",
    what: "our CLI network name",
  },
  {
    length: 17,
    fp: 11853,
    sha256: "c57951c3d2842da9edb9ff121802ca5ab8bc7018d45ee19021c3b38c0f85de2e",
    what: "our CLI network name",
  },
  {
    length: 13,
    fp: 5744,
    sha256: "2aea6d71d8b18b6d86764e2f24d0fe07ec18f82ce4e86468115212175ce1427f",
    what: "our development app id",
    where: noLetterAfter,
  },
  {
    length: 10,
    fp: 33633,
    sha256: "7268e291ffb252bf9500786f8be8d27bf23aac404c6d851872c9f12fd82cb5d6",
    what: "our repository or Firebase project",
    // A path segment, a host label, or the value of a project id. The bare
    // word alone is allowed: it is also the start of other, harmless names.
    where: (before, after) =>
      (before.endsWith("/") && !/^[a-z]/.test(after)) ||
      after.startsWith(".") ||
      /project[_ -]?id\W{0,8}$/.test(before),
  },
  {
    length: 11,
    fp: 40949,
    sha256: "c71b58e64484f18c68186a88237370f8635ec8a2bbff37713ed7ed7bcd42d5e7",
    what: "our group-link host",
  },
  {
    length: 17,
    fp: 62138,
    sha256: "c37bdc553f7a7cdd69c70a1b629ac03a9fee5da76e82991a44bb168efc68299f",
    what: "a retired site of ours",
  },
  {
    length: 12,
    fp: 41972,
    sha256: "5c183aca8eda9ec0d5c05a7269000fffb789e13f0501187d5364180d65c6c09a",
    what: "our Infisical project's name",
  },
  {
    length: 25,
    fp: 19542,
    sha256: "aaf1cd7a0f68702c1ba81385dc95ea5fefbfa9c660d5082b74b5e15df4826ad6",
    what: "a command of our vault",
  },
  {
    length: 13,
    fp: 4258,
    sha256: "2f24ae80b202da327b853ae495eb6ce511f590c6ccc25f03c592ef36228189d9",
    what: "our former git host",
  },
  {
    length: 15,
    fp: 1164,
    sha256: "e75f771b8a44f6bc2a104b9d27c1480380715bce6d5f0d01a5ac86fca91dee8e",
    what: "our git and package host",
  },
  {
    length: 7,
    fp: 31405,
    sha256: "3e44fb009899c0f900c1e74cd803b171d70a5d799d2cc933898d78e8d5fc17ca",
    what: "a path on one of our machines",
  },
  {
    length: 10,
    fp: 551,
    sha256: "4fe8247e7f69f816dff1881a90b122d4e13ec904a564e1dbedaf934d88f00262",
    what: "a person",
  },
];

/** The company that holds the copyright: named in the legal files, and only there. */
const COMPANY: Hashed = {
  length: 8,
  fp: 55338,
  sha256: "a6e60829ba9160e8324eaf647738a222dfca1bb40be22f6a3cfb9722cd9f8f8e",
  what: "the company, outside the legal files",
};
const LEGAL = new Set([
  "LICENSE",
  "NOTICE",
  "README.md",
  "legal/CLA.md",
  "legal/CLA-ENTITY.md",
  "legal/TRADEMARKS.md",
  "SECURITY.md",
  "REUSE.toml",
  "serverless/LICENSE",
  "LICENSES/BUSL-1.1.txt",
  "LICENSES/LicenseRef-AnChat-Trademark.txt",
  "LICENSE-EXCEPTION.md",
  "LICENSES/LicenseRef-AnChat-AGPL-3.0-with-store-exception.txt",
]);

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** The rolling hash of a whole string (what the fingerprints were made with). */
function rollingHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * BASE + s.charCodeAt(i)) | 0;
  return h;
}

/** A scan for `entries`: which of them a text contains, as a case-insensitive substring. */
function scanner(entries: Hashed[]): (text: string) => Set<Hashed> {
  const lengths = [...new Set(entries.map(e => e.length))];
  // Per length: which fingerprints any entry has, and the entries behind each.
  const seen = new Map<number, Uint8Array>();
  const byKey = new Map<number, Hashed[]>();
  for (const e of entries) {
    if (!seen.has(e.length)) seen.set(e.length, new Uint8Array(1 << 16));
    seen.get(e.length)![e.fp] = 1;
    const key = e.length * 65536 + e.fp;
    byKey.set(key, [...(byKey.get(key) ?? []), e]);
  }
  return text => {
    const lower = text.toLowerCase();
    const found = new Set<Hashed>();
    for (const len of lengths) {
      if (lower.length < len) continue;
      const fps = seen.get(len)!;
      let top = 1; // BASE^(len-1) mod 2^32: the weight of the character leaving the window.
      for (let i = 1; i < len; i++) top = (top * BASE) | 0;
      let h = rollingHash(lower.slice(0, len));
      for (let start = 0; ; start++) {
        if (fps[h >>> 16] === 1) {
          const digest = sha256(lower.slice(start, start + len));
          for (const e of byKey.get(len * 65536 + (h >>> 16)) ?? []) {
            if (e.sha256 !== digest || found.has(e)) continue;
            const before = lower.slice(Math.max(0, start - 32), start);
            const after = lower.slice(start + len, start + len + 32);
            if (!e.where || e.where(before, after)) found.add(e);
          }
        }
        const next = start + len;
        if (next >= lower.length) break;
        h = (h - lower.charCodeAt(start) * top) | 0;
        h = (h * BASE + lower.charCodeAt(next)) | 0;
      }
    }
    return found;
  };
}

const hashedMatches = scanner([...FORBIDDEN, COMPANY]);

/**
 * The overlay's short identifiers, when this checkout has the overlay. The
 * suite points ANCHAT_CONFIG_DIR at its fake example (tests/env.ts), so this
 * reads the real one where a build would: ANCHAT_OVERLAY_CHECK_DIR when
 * `pnpm config:check` names it, else the checkout's ./config.local/.
 */
function overlayLiterals(): Array<{ value: string; what: string }> | null {
  const path = config.configPath("forbiddenLiterals", {
    ANCHAT_CONFIG_DIR: process.env.ANCHAT_OVERLAY_CHECK_DIR,
  });
  if (!existsSync(path)) return null;
  const { literals } = JSON.parse(readFileSync(path, "utf8")) as {
    literals: Array<{ value: string; what: string }>;
  };
  return literals.map(l => ({ value: l.value.toLowerCase(), what: l.what }));
}

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 1 << 28,
})
  .split("\0")
  .filter(Boolean);

function readScanned(f: string): string | null {
  try {
    if (statSync(join(ROOT, f)).size > 8 * 1024 * 1024) return null;
    return readFileSync(join(ROOT, f), "utf8");
  } catch {
    // Listed but not on disk (a deletion not yet staged): nothing to scan.
    return null;
  }
}

/**
 * The README links our store listings for readers: the App Store's public URL carries the app's
 * id. That link, there and only in that form, is not a value written into the code, so it is
 * taken out of the README's text before the overlay's identifiers are looked for. Anywhere
 * else, or in any other form, the id is still refused.
 */
const STORE_LINK_DOCS = new Set(["README.md"]);
const APP_STORE_URL = /https:\/\/apps\.apple\.com\/app\/id\d+/g;

function withoutStoreLinks(file: string, text: string): string {
  return STORE_LINK_DOCS.has(file) ? text.replace(APP_STORE_URL, "") : text;
}

describe("the guard itself", () => {
  it("finds a value anywhere in a word, in any case, and only with its context", () => {
    // Fingerprints made the same way as the entries': a probe hashed here
    // must be found by the scan, at the start, the middle and the end.
    const probe: Hashed = {
      length: 9,
      fp: rollingHash("probe-x1y") >>> 16,
      sha256: sha256("probe-x1y"),
      what: "probe",
      where: noLetterAfter,
    };
    const scan = scanner([probe]);
    expect(scan("PROBE-X1Y").has(probe)).toBe(true);
    expect(scan("a/xxprobe-x1y9.json").has(probe)).toBe(true);
    expect(scan("the probe-x1y").has(probe)).toBe(true);
    // MUTATION: the context ignored — a harmless longer word is refused.
    expect(scan("probe-x1yz").has(probe)).toBe(false);
    expect(scan("probe-x1").has(probe)).toBe(false);
  });
  it("lets the README link the App Store, and nothing else carry its id", () => {
    const link = "on the [App Store](https://apps.apple.com/app/id1234567890), on";
    expect(withoutStoreLinks("README.md", link)).toBe("on the [App Store](), on");
    // MUTATION: the link allowed everywhere — the id written into the code passes.
    expect(withoutStoreLinks("src/app.ts", link)).toBe(link);
    // MUTATION: any mention allowed in the README — a bare id there passes.
    expect(withoutStoreLinks("README.md", "appStoreId: 1234567890")).toBe("appStoreId: 1234567890");
  });
});

describe("the public tree", () => {
  it("is scanned whole", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain("app.config.js");
  });

  it("names none of our deployment's values, and the company only where the law asks", () => {
    const found: string[] = [];
    for (const f of new Set(files)) {
      const text = readScanned(f);
      if (text === null) continue;
      for (const e of hashedMatches(text)) {
        if (e === COMPANY) {
          if (!LEGAL.has(f)) found.push(`${f}: ${e.what}`);
        } else {
          found.push(`${f}: ${e.what}`);
        }
      }
    }
    // MUTATION: a namespace, host, digest or path written back into the code —
    // the overlay is bypassed and a stranger's build talks to ours.
    expect(found).toEqual([]);
  });

  const literals = overlayLiterals();
  (literals ? it : it.skip)("names none of the overlay's private identifiers", () => {
    const found: string[] = [];
    for (const f of new Set(files)) {
      const text = readScanned(f);
      if (text === null) continue;
      const lower = withoutStoreLinks(f, text).toLowerCase();
      for (const { value, what } of literals ?? []) {
        if (lower.includes(value)) found.push(`${f}: ${what}`);
      }
    }
    // MUTATION: an id or a signing digest written back into the code.
    expect(found).toEqual([]);
  });
});
