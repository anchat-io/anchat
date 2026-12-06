/**
 * The deploy guard's namespace-key check
 * (scripts/namespace-keys-lib.cjs): an active key near its expiry, an active key
 * nobody listed and a listed key nobody holds are findings; revoked and expired
 * keys are not.
 *
 * The gateway answer below is KeyInfo as Orama writes it (core pkg/gateway/auth
 * scoped_keys.go, served by keys_routes.go listNamespaceKeys): `expires_at`
 * RFC 3339, `revoked_at` and `rotated_from` left out when unset. The "real
 * manifest" block reads the config overlay's namespace-keys.json, so a malformed entry or
 * a key value committed into it fails here before any deploy.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_ADMIN_KEY, FAKE_RUNTIME_KEY } from "../helpers/fakeOramaKeys";

interface Entry {
  label: string;
  id?: number;
  purpose: string;
  value: string;
}
interface Key {
  id: number;
  label: string;
  permissions: string[];
  expiresMs: number;
  revoked: boolean;
  rotatedFrom: number | null;
}
interface Lib {
  KEY_WARN_DAYS: number;
  readKeyManifest(env?: Record<string, string | undefined>): Record<string, Entry[]>;
  manifestFor(manifest: Record<string, Entry[]>, namespace: string): Entry[];
  parseKeys(answer: unknown, namespace: string): Key[];
  judgeKeys(a: { keys: Key[]; entries: Entry[]; now: number }): string[];
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/namespace-keys-lib.cjs");

const NOW = Date.parse("2026-11-01T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(NOW + n * DAY).toISOString();

const ENTRIES: Entry[] = [
  { label: "unpin-fn", purpose: "unpins deleted files", value: "the vault, /functions" },
  {
    label: "example-admin",
    purpose: "the namespace admin key",
    value: "the vault, ORAMA_TOKEN",
  },
  { label: "", id: 1, purpose: "unconfirmed", value: "unknown" },
];

interface Row {
  id: number;
  name?: string;
  permissions?: unknown;
  expires_at?: string;
  revoked_at?: string;
  rotated_from?: number;
}
const answer = (keys: Row[], namespace = "example-ns") => ({
  namespace,
  keys: keys.map(k => ({
    name: "",
    permissions: ["storage:*:*"],
    created_at: "2026-01-01T00:00:00Z",
    expires_at: inDays(200),
    ...k,
  })),
});
const judge = (rows: Row[], entries = ENTRIES) =>
  lib.judgeKeys({ keys: lib.parseKeys(answer(rows), "example-ns"), entries, now: NOW });

// All three listed keys healthy: the baseline every case below varies.
const HEALTHY: Row[] = [
  { id: 1 },
  { id: 7, name: "unpin-fn" },
  { id: 5, name: "example-admin", permissions: ["*:*:*"] },
];

describe("namespace keys — the deploy guard's judgement", () => {
  it("a healthy namespace has no finding", () => {
    expect(judge(HEALTHY)).toEqual([]);
  });

  it("an active key with fewer than 30 days left is named with its purpose, expiry and days", () => {
    const f = judge([
      HEALTHY[0],
      { id: 7, name: "unpin-fn", expires_at: inDays(12.5) },
      HEALTHY[2],
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("key #7 unpin-fn");
    expect(f[0]).toContain("expires 2026-11-14");
    expect(f[0]).toContain("12 day(s) left");
    expect(f[0]).toContain("storage");
    expect(f[0]).toContain("unpins deleted files");
    expect(f[0]).toContain("the vault, /functions");
    expect(f[0]).toContain("orama namespace keys rotate --id 7 --overlap-days 7");
  });

  it("30 days exactly is not yet a finding; one minute under is", () => {
    expect(
      judge([HEALTHY[0], { id: 7, name: "unpin-fn", expires_at: inDays(30) }, HEALTHY[2]]),
    ).toEqual([]);
    const f = judge([
      HEALTHY[0],
      { id: 7, name: "unpin-fn", expires_at: new Date(NOW + 30 * DAY - 60_000).toISOString() },
      HEALTHY[2],
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("29 day(s) left");
  });

  it("a key with more than 30 days left is not a finding", () => {
    expect(
      judge([HEALTHY[0], { id: 7, name: "unpin-fn", expires_at: inDays(31) }, HEALTHY[2]]),
    ).toEqual([]);
  });

  it("a revoked key is ignored, near its expiry or not", () => {
    const f = judge([
      ...HEALTHY,
      { id: 2, name: "anchat-app-runtime", revoked_at: inDays(-3), expires_at: inDays(5) },
      { id: 6, revoked_at: inDays(-3), expires_at: inDays(80) },
    ]);
    expect(f).toEqual([]);
  });

  it("an expired key is ignored", () => {
    expect(judge([...HEALTHY, { id: 9, expires_at: inDays(-1) }])).toEqual([]);
  });

  it("an active key the manifest does not list is named, unlabelled or not", () => {
    const f = judge([
      ...HEALTHY,
      { id: 9, permissions: ["*:*:*"] },
      { id: 10, name: "someone-elses" },
    ]);
    expect(f).toHaveLength(2);
    expect(f[0]).toContain("key #10 someone-elses");
    expect(f[0]).toContain("not in namespace-keys.json");
    expect(f[1]).toContain("key #9 (no label)");
    expect(f[1]).toContain("*:*:*");
  });

  it("an unlisted key near its expiry is named twice over, once for each fact, and has no purpose", () => {
    const f = judge([...HEALTHY, { id: 9, expires_at: inDays(3) }]);
    expect(f).toHaveLength(2);
    expect(f.some(x => x.includes("not in namespace-keys.json"))).toBe(true);
    expect(f.some(x => x.includes("3 day(s) left") && x.includes("purpose unknown"))).toBe(true);
  });

  it("a manifest entry with no active key is named, by label and by id", () => {
    const f = judge([{ id: 7, name: "unpin-fn" }]);
    expect(f).toHaveLength(2);
    expect(f.some(x => x.startsWith("example-admin:") && x.includes("no active key"))).toBe(true);
    expect(f.some(x => x.startsWith("key #1:") && x.includes("unconfirmed"))).toBe(
      true,
    );
  });

  it("an entry whose only key is revoked or expired is missing", () => {
    const f = judge([
      HEALTHY[0],
      { id: 7, name: "unpin-fn", revoked_at: inDays(-1) },
      { id: 5, name: "example-admin", expires_at: inDays(-2) },
    ]);
    expect(f.map(x => x.split(":")[0]).sort()).toEqual(["example-admin", "unpin-fn"]);
  });

  it("a rotation in its overlap names the old key and its successor, never goes quiet", () => {
    const f = judge([
      HEALTHY[0],
      HEALTHY[2],
      { id: 7, name: "unpin-fn", expires_at: inDays(6) },
      { id: 8, name: "unpin-fn", rotated_from: 7, expires_at: inDays(365) },
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("key #7 unpin-fn");
    expect(f[0]).toContain("rotated to #8");
    expect(f[0]).not.toContain("orama namespace keys rotate");
  });
});

describe("namespace keys — reading the gateway's answer", () => {
  it("refuses an answer about another namespace", () => {
    expect(() => lib.parseKeys(answer([{ id: 1 }], "other-ns"), "example-ns")).toThrow(
      /another namespace, not example-ns/,
    );
  });

  it("refuses a list with no keys: Go marshals a nil slice as null", () => {
    expect(() => lib.parseKeys({ namespace: "example-ns", keys: null }, "example-ns")).toThrow(
      /no keys/,
    );
    expect(() => lib.parseKeys({ namespace: "example-ns", keys: [] }, "example-ns")).toThrow(
      /no keys/,
    );
  });

  it("refuses a key with no readable expiry rather than reading it as far away", () => {
    expect(() => lib.parseKeys(answer([{ id: 3, expires_at: "" }]), "example-ns")).toThrow(
      /key #3/,
    );
    // Orama chg-410: a key is its permissions list; the old `scopes` string is
    // no answer, and neither is an empty or mistyped list.
    for (const permissions of [undefined, "*:*:*", [], [""], [7]]) {
      expect(() => lib.parseKeys(answer([{ id: 3, permissions }]), "example-ns")).toThrow(
        /no id or permissions/,
      );
    }
    expect(() => lib.parseKeys(answer([{ id: 3, expires_at: "soon" }]), "example-ns")).toThrow(
      /key #3/,
    );
  });

  it("reads expires_at in the layout the gateway stores, as UTC, and in RFC 3339 with its zone", () => {
    // scoped_keys.go writes `expiresAt.UTC().Format("2006-01-02 15:04:05")`: no
    // zone. Date.parse would read it as the machine's local time.
    // MUTATION: Date.parse on the zone-less layout — the expiry moves by the
    // machine's offset, and a key about to lapse reads as 30 days away or the reverse.
    const at = (s: string) => lib.parseKeys(answer([{ id: 1, expires_at: s }]), "example-ns")[0];
    const utc = Date.parse("2026-12-01T09:30:00Z");
    expect(at("2026-12-01 09:30:00").expiresMs).toBe(utc);
    expect(at("2026-12-01T09:30:00Z").expiresMs).toBe(utc);
    expect(at("2026-12-01T11:30:00+02:00").expiresMs).toBe(utc);
    expect(at("2026-12-01 11:30:00+02:00").expiresMs).toBe(utc);
    expect(at("2026-12-01T09:30:00.123456Z").expiresMs).toBe(utc + 123);
  });

  it("refuses any other zone-less time rather than guess its zone", () => {
    for (const s of ["2026-12-01T09:30:00", "2026-12-01", "2026-12-01 09:30", "12/01/2026"]) {
      expect(() => lib.parseKeys(answer([{ id: 3, expires_at: s }]), "example-ns")).toThrow(
        /key #3 names no readable expiry \(string\)/,
      );
    }
  });

  it("reads revoked_at and rotated_from as they are written", () => {
    const [a, b] = lib.parseKeys(
      answer([
        { id: 2, name: "x", revoked_at: "2026-10-29T00:00:00Z" },
        { id: 8, rotated_from: 7 },
      ]),
      "example-ns",
    );
    expect(a).toMatchObject({ id: 2, label: "x", revoked: true, rotatedFrom: null });
    expect(b).toMatchObject({ id: 8, label: "", revoked: false, rotatedFrom: 7 });
  });
});

describe("namespace keys — the manifest", () => {
  it("the overlay.s manifest reads, names devnet/example-ns, and holds the keys the ticket names", () => {
    const entries = lib.manifestFor(lib.readKeyManifest(), "devnet/example-ns");
    expect(entries.map(e => e.label || `#${e.id}`).sort()).toEqual([
      "#1",
      "example-admin",
      "unpin-fn",
    ]);
  });

  it("keys are per network: testnet's example-ns is not devnet's", () => {
    // MUTATION: the manifest keyed by name — testnet's keys judged against devnet's list.
    expect(() => lib.manifestFor(lib.readKeyManifest(), "testnet/example-ns")).toThrow(
      /names no entries for testnet\/example-ns/,
    );
  });

  it("a namespace the manifest does not name is not judged", () => {
    expect(() => lib.manifestFor(lib.readKeyManifest(), "devnet/anchat-nowhere")).toThrow(
      /names no entries/,
    );
  });

  describe("malformed manifests are refused", () => {
    const read = (manifest: unknown) => {
      const dir = mkdtempSync(join(tmpdir(), "namespace-keys-"));
      try {
        writeFileSync(join(dir, "namespace-keys.json"), JSON.stringify(manifest));
        return lib.readKeyManifest({ ANCHAT_CONFIG_DIR: dir });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const entry = { label: "k", purpose: "p", value: "v" };

    it("a section not keyed <network>/<namespace>", () => {
      expect(() => read({ "example-ns": [entry] })).toThrow(/is not <network>\/<namespace>/);
    });
    it("accepts a well-formed one", () => {
      expect(
        read({ "devnet/ns": [entry, { label: "", id: 1, purpose: "p", value: "v" }] }),
      ).toBeDefined();
    });
    it("a value that is a key", () => {
      expect(() => read({ "devnet/ns": [{ ...entry, value: "orama_sk_abc_def" }] })).toThrow(
        /never the value/,
      );
      expect(() => read({ "devnet/ns": [{ ...entry, value: "orama_rk_abc" }] })).toThrow(
        /never the value/,
      );
    });
    it("no purpose or no value", () => {
      expect(() => read({ "devnet/ns": [{ ...entry, purpose: " " }] })).toThrow(/no purpose/);
      expect(() => read({ "devnet/ns": [{ label: "k", purpose: "p" }] })).toThrow(/no value/);
    });
    it("an unlabelled entry without an id, a labelled one with an id", () => {
      expect(() => read({ "devnet/ns": [{ ...entry, label: "" }] })).toThrow(/needs the key's id/);
      expect(() => read({ "devnet/ns": [{ ...entry, id: 4 }] })).toThrow(/drop the id/);
    });
    it("a label or an id listed twice", () => {
      expect(() => read({ "devnet/ns": [entry, entry] })).toThrow(/listed twice/);
      const bare = { label: "", id: 1, purpose: "p", value: "v" };
      expect(() => read({ "devnet/ns": [bare, bare] })).toThrow(/listed twice/);
    });
  });
});
