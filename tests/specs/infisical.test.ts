/**
 * What the source holds for a namespace (a dotenv file or an
 * Infisical environment) reaches it exactly, and never another namespace
 * (scripts/infisical-lib.cjs): the functions' secrets (secrets-sync) and the
 * app's configuration (env-pull).
 *
 * The "this repo" blocks read the REAL tree — the serverless code, .env.example,
 * src/config/env.ts, app.config.js — so a function that starts reading a new
 * secret, or an app variable added in one place and not the other, makes the
 * sync refuse or this file fail before anything is pulled.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FAKE_ADMIN_KEY,
  FAKE_RUNTIME_KEY,
  fakeOramaKey,
} from "../helpers/fakeOramaKeys";

interface Reader {
  one: string;
  none: string;
}
interface Lib {
  FUNCTIONS: Reader;
  APP: Reader;
  readNames(serverlessDir: string): string[];
  readAppNames(envExamplePath: string): string[];
  parseExport(out: string): Map<string, string>;
  judgeSecrets(
    names: string[],
    secrets: Map<string, string>,
    opts: { reader: Reader; source: string; optional: string[]; markers?: string[] },
  ): string[];
  configuredNames(names: string[], secrets: Map<string, string>): string[];
  unconfiguredNames(optional: string[], secrets: Map<string, string>): string[];
  namespaceProblems(secrets: Map<string, string>, env: string, gateway: string): string[];
  appNamespaceProblems(vars: Map<string, string>, env: string, gateway: string): string[];
  parseSecretsList(out: string): string[];
  parseSecretNames(answer: unknown): string[];
  renderDotenv(names: string[], vars: Map<string, string>, header: string[]): string;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/infisical-lib.cjs");
const ROOT = join(__dirname, "../..");

const GATEWAY = "https://ns-example.invalid";
const OTHER_GATEWAY = "https://ns-other.invalid";
const NS = "example";
const RUNTIME_KEY = FAKE_RUNTIME_KEY;
const SERVICE_KEY = FAKE_ADMIN_KEY;
const own = (extra: Record<string, string> = {}) =>
  new Map(
    Object.entries({
      NAMESPACE_GATEWAY_URL: GATEWAY,
      ...extra,
    }),
  );

describe("this repo", () => {
  it("reads every secret a function asks for, through GetSecret or a wrapper of it", () => {
    const names = lib.readNames(join(ROOT, "serverless"));
    // MUTATION: matching GetSecret only — rpc-btc-http's two are missed and
    // the sync sets a namespace whose Bitcoin RPC cannot authenticate.
    expect(names).toEqual([
      "ALCHEMY_API_KEY",
      // The store billing credentials.
      "APPLE_BUNDLE_ID",
      "APPLE_ENVIRONMENT",
      "APPLE_IAP_ISSUER_ID",
      "APPLE_IAP_KEY_ID",
      "APPLE_IAP_KEY_P8",
      "BLOCKSTREAM_CLIENT_ID",
      "BLOCKSTREAM_CLIENT_SECRET",
      // The APK crypto payment's receiving address (oramahost/cryptopay.go).
      // The owner sets it and may change it; no code holds it.
      "CRYPTO_TREASURY_WALLET",
      // The group log's VOPRF master seed and its receipt key
      // (oramahost/glogcred.go). The owner sets both; `pnpm glog-receipt-key`
      // pins the receipt key's public half.
      "GLOG_OPRF_SEED",
      "GLOG_RECEIPT_KEY",
      "GOOGLE_PLAY_PACKAGE",
      "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON",
      "GOOGLE_RTDN_SUBSCRIPTION",
      "HELIUS_API_KEY",
      // The intro and lookup tokens' monthly keys (oramahost/introtokens.go).
      "INTRO_OPRF_SEED",
      // The key a door's stored count is kept under (oramahost/mailboxrefund.go). The
      // operator sets it; permanent for a namespace.
      "MAILBOX_REFUND_KEY",
      // The NFT collections that grant a tier (oramahost/nfttiers.go), a JSON
      // list. The owner sets and edits it; `[]` is a value (no NFT grants a tier).
      "NFT_TIER_COLLECTIONS",
      // The tier certificates' signing seed (tier-cert-issue, oramahost/tiercert.go).
      // The sync names it because the functions read it; the owner sets it, and
      // `pnpm tier-keys` pins its public half in the config overlay's keys/tierKeys.json.
      "TIER_CERT_SEED",
      // The username and pair-code tags' key (oramahost/usertag.go).
      "USERNAME_PEPPER",
    ]);
  });
});

describe("reading the Infisical export", () => {
  it("reads a list of key and value", () => {
    const s = lib.parseExport(
      JSON.stringify([
        { key: "A", value: "1" },
        { key: "B", value: "" },
      ]),
    );
    expect([...s]).toEqual([
      ["A", "1"],
      ["B", ""],
    ]);
  });

  it("reads the secretKey / secretValue spelling and a flat object", () => {
    expect(lib.parseExport(JSON.stringify([{ secretKey: "A", secretValue: "1" }])).get("A")).toBe(
      "1",
    );
    expect(lib.parseExport(JSON.stringify({ A: "1" })).get("A")).toBe("1");
  });

  it("an output it cannot read is an error, never an empty folder", () => {
    expect(() => lib.parseExport("A=1")).toThrow(/not JSON/);
    expect(() => lib.parseExport(JSON.stringify([{ name: "A" }]))).toThrow(/no key and value/);
    expect(() => lib.parseExport("42")).toThrow(/neither a list nor an object/);
  });
});

describe("judging the source", () => {
  const names = ["A", "B", "OPT"];
  const fn = { reader: lib.FUNCTIONS, source: "the file", optional: ["OPT"] };

  it("passes exactly the secrets the functions read, each required one with a value", () => {
    expect(
      lib.judgeSecrets(
        names,
        new Map([
          ["A", "1"],
          ["B", "2"],
          ["OPT", "3"],
        ]),
        fn,
      ),
    ).toEqual([]);
  });

  it("refuses one missing, one empty, and one no function reads — by name", () => {
    const problems = lib.judgeSecrets(
      names,
      new Map([
        ["A", ""],
        ["OPT", ""],
        ["C", "secret-value"],
      ]),
      fn,
    );
    // MUTATION: dropping any of the three checks lets that case through.
    expect(problems).toEqual([
      "A: empty in the file, and it is required",
      "B: a function reads it, the file does not hold it",
      "C: in the file, read by no function",
    ]);
    expect(problems.join(" ")).not.toContain("secret-value");
  });

  it("an empty optional one is not configured: not set, and said by name; an absent one is refused", () => {
    const secrets = new Map([
      ["A", "1"],
      ["B", "2"],
      ["OPT", ""],
    ]);
    // MUTATION: an empty optional refused — a namespace without a wallet key cannot be synced;
    // or set — the function reads "" as a value and the feature fails half-way.
    expect(lib.judgeSecrets(names, secrets, fn)).toEqual([]);
    expect(lib.configuredNames(names, secrets)).toEqual(["A", "B"]);
    expect(lib.unconfiguredNames(["OPT"], secrets)).toEqual(["OPT"]);
    // MUTATION: absent read as "not configured" — a typo of the name passes as a decision.
    expect(
      lib.judgeSecrets(
        names,
        new Map([
          ["A", "1"],
          ["B", "2"],
        ]),
        fn,
      ),
    ).toEqual([
      "OPT: a function reads it, the file does not name it (optional: an empty value leaves it not configured)",
    ]);
  });

  it("is never judged without its reader, its source and its optional list", () => {
    expect(() =>
      lib.judgeSecrets(names, new Map(), { reader: lib.FUNCTIONS, source: "x" } as never),
    ).toThrow(/required/);
  });
});

describe("the source is this namespace's own", () => {
  it("passes the namespace's gateway (a trailing slash is the same URL)", () => {
    expect(lib.namespaceProblems(own(), NS, GATEWAY)).toEqual([]);
    expect(
      lib.namespaceProblems(own({ NAMESPACE_GATEWAY_URL: GATEWAY + "/" }), NS, GATEWAY),
    ).toEqual([]);
  });

  it("refuses another namespace's gateway, without saying what it is", () => {
    const problems = lib.namespaceProblems(
      own({ NAMESPACE_GATEWAY_URL: OTHER_GATEWAY }),
      NS,
      GATEWAY,
    );
    // MUTATION: the check removed — a sync writes one namespace's secrets into another.
    expect(problems).toEqual(['NAMESPACE_GATEWAY_URL is not the gateway of "example"']);
    expect(problems.join(" ")).not.toContain(OTHER_GATEWAY);
  });

  it("refuses a source that does not name its namespace", () => {
    // MUTATION: an absent marker passed — nothing then says which namespace the secrets are for.
    for (const source of [new Map<string, string>(), own({ NAMESPACE_GATEWAY_URL: " " })]) {
      expect(lib.namespaceProblems(source, NS, GATEWAY)).toEqual([
        "NAMESPACE_GATEWAY_URL: the source does not name its namespace's gateway",
      ]);
    }
  });

  it("holds the marker in the source without asking a function to read it", () => {
    const problems = lib.judgeSecrets(["A"], new Map([["A", "1"], ["NAMESPACE_GATEWAY_URL", GATEWAY]]), {
      reader: lib.FUNCTIONS,
      source: "f",
      optional: [],
      markers: ["NAMESPACE_GATEWAY_URL"],
    });
    // MUTATION: markers ignored — every sync refused for the name that says its namespace.
    expect(problems).toEqual([]);
  });
});

describe("reading the secrets list", () => {
  it("reads the CLI's list, and its none line", () => {
    expect(lib.parseSecretsList("Secrets (2):\n  A\n  B\n")).toEqual(["A", "B"]);
    expect(lib.parseSecretsList("No secrets found.\n")).toEqual([]);
  });

  it("an output that is not the CLI's is an error", () => {
    expect(() => lib.parseSecretsList("Error: unauthorized\n")).toThrow(/not the CLI's/);
  });

  it("reads the names from the gateway's JSON, and nothing but names", () => {
    // GET /v1/functions/secrets (secrets_handler.go HandleListSecrets).
    expect(lib.parseSecretNames({ secrets: ["A", "B"], count: 2 })).toEqual(["A", "B"]);
    expect(lib.parseSecretNames({ secrets: [], count: 0 })).toEqual([]);
    // Go answers a nil list as null; only a count of 0 excuses it.
    expect(lib.parseSecretNames({ secrets: null, count: 0 })).toEqual([]);
  });

  it("an answer in another shape is an error, never an empty list", () => {
    // MUTATION: a missing `secrets` read as none — every secret then reads as
    // "a function reads this secret, the namespace does not hold it".
    expect(() => lib.parseSecretNames({ count: 0 })).toThrow(/could not read the secrets list/);
    expect(() => lib.parseSecretNames({ secrets: null, count: 2 })).toThrow(/could not read/);
    expect(() => lib.parseSecretNames({ secrets: ["A"], count: 2 })).toThrow(/could not read/);
    expect(() => lib.parseSecretNames({ secrets: ["A", 3], count: 2 })).toThrow(/could not read/);
    expect(() => lib.parseSecretNames(null)).toThrow(/could not read/);
    // The shape, never the content: an answer can echo a credential.
    expect(() => lib.parseSecretNames({ secrets: fakeOramaKey("sk", "ECHOED"), count: 1 })).toThrow(
      /^(?!.*ECHOED)/s,
    );
    expect(() => lib.parseSecretNames({ secrets: ["A", "ECHOED", 3], count: 3 })).toThrow(
      /first bad name 2/,
    );
  });
});

describe("the app's configuration, in this repo", () => {
  it(".env.example documents exactly what src/config/env.ts requires", () => {
    const required = [
      ...readFileSync(join(ROOT, "src/config/env.ts"), "utf8").matchAll(
        /^\s+(EXPO_PUBLIC_[A-Z0-9_]+): string \| undefined;$/gm,
      ),
    ].map(m => m[1]);
    // MUTATION: a variable added to env.ts and not to .env.example — env-pull
    // would never write it, and the app would refuse to start.
    expect(lib.readAppNames(join(ROOT, ".env.example"))).toEqual(required);
    expect(required).toHaveLength(3);
  });

  it("env-pull writes the file app.config.js loads for each variant", () => {
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    const pull = readFileSync(join(ROOT, "scripts/env-pull.mjs"), "utf8");
    expect(config).toMatch(/development: \{[^}]*envFile: "envDevelopment"/);
    expect(config).toMatch(/production: \{[^}]*envFile: "envProduction"/);
    expect(pull).toContain('{ development: "envDevelopment", production: "envProduction" }');
    // Both read the overlay's path through the one module (scripts/deployment-config.cjs).
    expect(config).toContain("deployment.configPath(variant.envFile)");
    expect(pull).toContain("deployment.configPath(ENV_FILES[variant])");
  });

  it("app.config.js loads only a file env-pull wrote: the header it checks is the one env-pull writes", () => {
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    const header = config.match(/const ENV_PULL_HEADER = "([^"]+)";/)?.[1];
    // MUTATION: the two drift apart — every pulled file is refused, or the
    // check matches nothing env-pull writes.
    expect(header).toBeDefined();
    const written = lib.renderDotenv([], new Map(), [
      "Written by scripts/env-pull.mjs from /home/op/app.env for example.",
    ]);
    expect(written.startsWith(header!)).toBe(true);
    expect(readFileSync(join(ROOT, "scripts/env-pull.mjs"), "utf8")).toContain(
      "`Written by scripts/env-pull.mjs from ${label} for ${target.namespace}.`",
    );
  });
});

describe("the app's values are this namespace's own", () => {
  const app = (extra: Record<string, string> = {}) =>
    new Map(
      Object.entries({
        EXPO_PUBLIC_GATEWAY_BASE_URL: GATEWAY,
        EXPO_PUBLIC_NAMESPACE: NS,
        ...extra,
      }),
    );

  it("passes its name and its one gateway", () => {
    expect(lib.appNamespaceProblems(app(), NS, GATEWAY)).toEqual([]);
  });

  it("refuses another namespace's name, another gateway, a list that mixes two, and any key", () => {
    // MUTATION: any of the checks removed — the app is built against another
    // namespace, or ships a key anyone can unpack from the bundle.
    expect(lib.appNamespaceProblems(app({ EXPO_PUBLIC_NAMESPACE: "other" }), NS, GATEWAY)).toEqual([
      'EXPO_PUBLIC_NAMESPACE is not "example"',
    ]);
    expect(
      lib.appNamespaceProblems(
        app({
          EXPO_PUBLIC_GATEWAY_BASE_URL: `${GATEWAY},${OTHER_GATEWAY}`,
        }),
        NS,
        GATEWAY,
      ),
    ).toEqual(['EXPO_PUBLIC_GATEWAY_BASE_URL is not the gateway of "example"']);
    // Whatever its name, and a runtime key as much as a service key (the runtime profile could unpin every object).
    for (const key of [RUNTIME_KEY, SERVICE_KEY, ` ${RUNTIME_KEY} `]) {
      expect(lib.appNamespaceProblems(app({ EXPO_PUBLIC_ANYTHING: key }), NS, GATEWAY)).toEqual([
        "EXPO_PUBLIC_ANYTHING holds an Orama key: the app ships none, and a bundle gives it away",
      ]);
    }
  });

  it("names the app, not a function, as the reader", () => {
    expect(
      lib.judgeSecrets(["A"], new Map([["B", "1"]]), {
        reader: lib.APP,
        source: "Infisical dev/app",
        optional: [],
      }),
    ).toEqual([
      "A: the app reads it, Infisical dev/app does not hold it",
      "B: in Infisical dev/app, read by nothing in the app",
    ]);
  });
});

describe("the env file", () => {
  it("is the header, then one line per name in order", () => {
    const vars = new Map([
      ["B", "https://x.network"],
      ["A", "1"],
    ]);
    expect(lib.renderDotenv(["A", "B"], vars, ["made here"])).toBe(
      "# made here\nA=1\nB=https://x.network\n",
    );
  });

  it("refuses a value a dotenv line would not read back unchanged", () => {
    // MUTATION: writing it as is — "1 # x" reads back as "1".
    expect(() => lib.renderDotenv(["A"], new Map([["A", "1 # x"]]), [])).toThrow(
      /not a plain value: A/,
    );
  });
});
