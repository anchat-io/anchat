/**
 * `pnpm secrets:generate` (scripts/secrets-generate.mjs, -lib.cjs, secrets-catalog.cjs):
 * a new namespace's secrets file holds every secret the functions read, the random
 * ones in the exact form each reader checks, the optional ones empty — which
 * secrets-sync reads as "not configured" — and is written owner-only, outside the
 * repository, never over an existing file, printing names and never a value.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* eslint-disable @typescript-eslint/no-require-imports */
const catalog: {
  GENERATED: Record<string, { permanent: boolean; use: string; pin: string | null }>;
  GENERATED_BYTES: number;
  GENERATED_FORM: RegExp;
  FROM_NAMESPACE: Record<string, string>;
  LISTS: Record<string, { value: string; use: string }>;
  OPTIONAL: Record<string, { feature: string; without: string }>;
  missingCompanions(secrets: Map<string, string>): string[];
} = require("../../scripts/secrets-catalog.cjs");
const lib: {
  permanentNames(): string[];
  fileNames(): string[];
  renderSecretsFile(randomBytes: (n: number) => Buffer): string;
} = require("../../scripts/secrets-generate-lib.cjs");
const secretsLib: {
  FUNCTIONS: { one: string; none: string };
  readNames(dir: string): string[];
  judgeSecrets(
    names: string[],
    secrets: Map<string, string>,
    opts: {
      reader: { one: string; none: string };
      source: string;
      optional: string[];
      markers?: string[];
    },
  ): string[];
  configuredNames(names: string[], secrets: Map<string, string>): string[];
  unconfiguredNames(optional: string[], secrets: Map<string, string>): string[];
} = require("../../scripts/infisical-lib.cjs");
const source: {
  parseDotenv(text: string): Map<string, string>;
} = require("../../scripts/secret-source-lib.cjs");
/* eslint-enable @typescript-eslint/no-require-imports */

const ROOT = join(__dirname, "..", "..");
const NAMES = secretsLib.readNames(join(ROOT, "serverless"));
const OPTIONAL = Object.keys(catalog.OPTIONAL);

// A known source: each call a different, recognisable 32 bytes.
const counting = () => {
  let n = 0;
  return (size: number) => Buffer.alloc(size, ++n);
};

describe("the catalog", () => {
  it("places every secret a function reads exactly once, beside the namespace's own name", () => {
    // MUTATION: a new GetSecret with no place here — the generated file lacks it and
    // secrets-sync refuses a namespace the doc said was ready.
    const markers = Object.keys(catalog.FROM_NAMESPACE);
    expect(markers).toEqual(["NAMESPACE_GATEWAY_URL"]);
    expect(lib.fileNames().filter(n => !markers.includes(n)).sort()).toEqual(NAMES);
    // MUTATION: the marker read by a function — it would be set on the namespace again.
    for (const m of markers) expect(NAMES).not.toContain(m);
    expect(new Set(lib.fileNames()).size).toBe(lib.fileNames().length);
  });

  it("the permanent ones are the pepper and the mailbox refund key", () => {
    expect(lib.permanentNames()).toEqual(["USERNAME_PEPPER", "MAILBOX_REFUND_KEY"]);
  });

  it("each optional one names the feature it serves and what happens without it", () => {
    for (const [name, o] of Object.entries(catalog.OPTIONAL)) {
      expect([name, o.feature.length > 0, o.without.length > 0]).toEqual([name, true, true]);
    }
  });
});

describe("a feature set by halves", () => {
  it("is refused by the sync: crypto pay without Helius, one Blockstream credential alone", () => {
    const m = (o: Record<string, string>) => catalog.missingCompanions(new Map(Object.entries(o)));
    // MUTATION: the treasury alone accepted — a quote asks for a payment no confirm can read.
    expect(m({ CRYPTO_TREASURY_WALLET: "w", HELIUS_API_KEY: "" })).toEqual([
      expect.stringMatching(/^CRYPTO_TREASURY_WALLET: set without HELIUS_API_KEY/),
    ]);
    expect(m({ CRYPTO_TREASURY_WALLET: "w" })).toHaveLength(1);
    expect(m({ BLOCKSTREAM_CLIENT_ID: "c" })).toEqual([
      expect.stringMatching(/^BLOCKSTREAM_CLIENT_ID: set without BLOCKSTREAM_CLIENT_SECRET/),
    ]);
    expect(m({ CRYPTO_TREASURY_WALLET: "w", HELIUS_API_KEY: "k" })).toEqual([]);
    expect(m({ HELIUS_API_KEY: "k" })).toEqual([]);
    expect(m({ BLOCKSTREAM_CLIENT_ID: "c", BLOCKSTREAM_CLIENT_SECRET: "s" })).toEqual([]);
    expect(m({})).toEqual([]);
  });

  it("says what each missing third-party key answers, by name, never SERVER_ERROR", () => {
    for (const [name, o] of Object.entries(catalog.OPTIONAL)) {
      expect([name, /SERVER_ERROR|fail and log/.test(o.without)]).toEqual([name, false]);
    }
    expect(readFileSync(join(__dirname, "../../scripts/secrets-sync.mjs"), "utf8")).toContain(
      "...catalog.missingCompanions(secrets),",
    );
  });
});

describe("the file", () => {
  const text = lib.renderSecretsFile(counting());
  const file = source.parseDotenv(text);

  it("is read back by the parser secrets-sync uses, every name in it", () => {
    expect([...file.keys()]).toEqual(lib.fileNames());
  });

  it("holds each generated secret as 32 bytes in 64 lowercase hex, each its own", () => {
    const values = Object.keys(catalog.GENERATED).map(n => file.get(n)!);
    for (const v of values) expect(v).toMatch(/^[0-9a-f]{64}$/);
    // MUTATION: one draw for all — every key the same.
    expect(new Set(values).size).toBe(values.length);
  });

  it("passes each pin script's parser (the Go readers take the same form)", () => {
    // The Go readers (oramahost usertag.go, tiercert.go, introtokens.go, glogcred.go,
    // mailboxrefund.go) decode 64 hex characters; the pin scripts are stricter.
    /* eslint-disable @typescript-eslint/no-require-imports */
    const tier = require("../../scripts/tier-keys-lib.cjs");
    const glogReceipt = require("../../scripts/glog-receipt-key-lib.cjs");
    const token = require("../../scripts/token-keys-lib.cjs");
    const directory = require("../../scripts/directory-keys-lib.cjs");
    /* eslint-enable @typescript-eslint/no-require-imports */
    expect(tier.parseSeedHex(file.get("TIER_CERT_SEED"))).toHaveLength(32);
    expect(glogReceipt.parseSeedHex(file.get("GLOG_RECEIPT_KEY"))).toHaveLength(32);
    expect(token.parseSeedHex(file.get("INTRO_OPRF_SEED"), "INTRO_OPRF_SEED")).toHaveLength(32);
    expect(token.parseSeedHex(file.get("GLOG_OPRF_SEED"), "GLOG_OPRF_SEED")).toHaveLength(32);
    expect(directory.parsePepperHex(file.get("USERNAME_PEPPER"))).toHaveLength(32);
    expect(file.get("MAILBOX_REFUND_KEY")).toMatch(catalog.GENERATED_FORM);
  });

  it("leaves the namespace's gateway to fill, writes [] for the NFT list, and every optional one empty", () => {
    expect(file.get("NAMESPACE_GATEWAY_URL")).toBe("");
    expect(file.get("NFT_TIER_COLLECTIONS")).toBe("[]");
    for (const name of OPTIONAL) expect([name, file.get(name)]).toEqual([name, ""]);
  });

  it("secrets-sync accepts it with the optional ones off, and never sets the namespace's gateway", () => {
    const judge = (m: Map<string, string>) =>
      secretsLib.judgeSecrets(NAMES, m, {
        reader: secretsLib.FUNCTIONS,
        source: "f",
        optional: OPTIONAL,
        markers: Object.keys(catalog.FROM_NAMESPACE),
      });
    const filled = new Map(file);
    filled.set("NAMESPACE_GATEWAY_URL", "https://ns-example.invalid");
    expect(judge(file)).toEqual([]);
    expect(judge(filled)).toEqual([]);
    expect(secretsLib.configuredNames(NAMES, filled)).not.toContain("NAMESPACE_GATEWAY_URL");
    expect(secretsLib.unconfiguredNames(OPTIONAL, filled)).toEqual(OPTIONAL);
    expect(secretsLib.configuredNames(NAMES, filled).sort()).toEqual(
      NAMES.filter(n => !OPTIONAL.includes(n)),
    );
  });

  it("says which secrets are permanent", () => {
    expect(text).toContain("PERMANENT for a namespace: USERNAME_PEPPER, MAILBOX_REFUND_KEY.");
  });

  it("refuses a source that gives the wrong number of bytes", () => {
    expect(() => lib.renderSecretsFile(n => Buffer.alloc(n - 1))).toThrow(/gave no 32 bytes/);
  });
});

describe("the script", () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "anchat-secrets-")));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(ROOT, "scripts", "secrets-generate.mjs"), ...args], {
      encoding: "utf8",
    });

  it("writes the file owner-only and prints names, never a value", () => {
    const out = join(dir, "ns.env");
    const r = run("--out", out);
    expect(r.status).toBe(0);
    // MUTATION: created with the default mode — the secrets readable by every user.
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const file = source.parseDotenv(readFileSync(out, "utf8"));
    for (const name of Object.keys(catalog.GENERATED)) {
      expect(file.get(name)).toMatch(/^[0-9a-f]{64}$/);
      // MUTATION: a value printed — the seed in the terminal and its scrollback.
      expect(r.stdout + r.stderr).not.toContain(file.get(name)!);
    }
    expect(r.stdout).toContain("PERMANENT, back them up: USERNAME_PEPPER, MAILBOX_REFUND_KEY");
  });

  it("never overwrites a file", () => {
    const out = join(dir, "kept.env");
    writeFileSync(out, "USERNAME_PEPPER=the only copy\n");
    const r = run("--out", out);
    // MUTATION: overwritten — the only copy of a permanent secret is gone.
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("exists: a secrets file is never overwritten");
    expect(readFileSync(out, "utf8")).toBe("USERNAME_PEPPER=the only copy\n");
  });

  it("refuses a path inside the repository, a missing directory, and no --out", () => {
    const inside = run("--out", join(ROOT, "tests", "never-written.env"));
    expect(inside.status).toBe(2);
    expect(inside.stderr).toContain("is inside the repository");
    expect(run("--out", join(dir, "no", "such", "x.env")).stderr).toContain("does not exist");
    expect(run().stderr).toContain("--out <path outside the repository> is required");
    expect(run("--out", join(dir, "y.env"), "--force").stderr).toContain(
      "unknown argument --force",
    );
  });
});
