/**
 * The network a gateway belongs to, and the `<network>/<namespace>` id every
 * namespace-specific file is keyed by (src/shared/oramaNetwork.ts, the app's;
 * scripts/orama-network.cjs, the scripts'). The same namespace NAME is on devnet
 * (the development app) and on testnet (the production app): a file keyed by the
 * name alone would hand one network's key, or one network's self-grant, to the
 * other. Both copies are held to one table here, and every keyed file in the repo
 * is held to the id's shape.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as app from "@/shared/oramaNetwork";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scripts: typeof app = require("../../scripts/orama-network.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require("../../scripts/deploy-guard-lib.cjs") as {
  pinTargetOf(
    want: { network: string; namespace: string },
    networkJson: string,
  ): { network: string; namespace: string; networkGateway: string; namespaceId: string };
  pinSeedEnvProblem(
    env: Record<string, string | undefined>,
    networkGateway: string,
    namespace: string,
  ): string | null;
  gatewayMovedProblem(
    networkJson: string,
    target: { network: string; networkGateway: string },
  ): string | null;
};

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** gateway URL → its network, or null for a refusal. */
const NETWORKS: Array<[string, string | null]> = [
  ["https://devnet.orama.test", "devnet"],
  ["https://devnet.orama.test/", "devnet"],
  ["https://ns-example-ns.devnet.orama.test", "devnet"],
  ["https://push.devnet.orama.test", "devnet"],
  ["https://DEVNET.orama.test", "devnet"],
  ["https://testnet.orama.test", "testnet"],
  ["https://ns-example-ns.testnet.orama.test", "testnet"],
  ["http://ns-example-ns.testnet.orama.test:8080", "testnet"],
  // Refused by name, never guessed:
  ["https://orama.test", null], // mainnet: no settled form yet
  ["https://ns-example-ns.orama.test", null],
  ["https://mainnet.orama.test", null],
  ["https://devnet.orama.test.evil.example", null],
  ["https://evildevnet.orama.test", null],
  ["https://ns-example-ns.orama-devnet.test", null],
  ["https://gateway.test", null],
  ["not a url", null],
  // Hostile forms: userinfo and a backslash are refused before any parser runs
  // (parsers disagree on them); a trailing dot, or the name in a path, query or
  // fragment, is another host.
  ["https://devnet.orama.test@evil.example", null],
  ["https://user:pw@ns-example-ns.devnet.orama.test", null],
  ["https://evil.example\\.devnet.orama.test", null],
  ["https://evil.example/a@x.devnet.orama.test", null],
  ["https://ns-example-ns.devnet.orama.test\\@evil.example", null],
  ["https://devnet.orama.test.", null],
  ["https://ns-example-ns.devnet.orama.test./", null],
  ["https://evil.example/.devnet.orama.test", null],
  ["https://evil.example/?h=x.devnet.orama.test", null],
  ["https://evil.example/#x.devnet.orama.test", null],
];

describe("the network of a gateway", () => {
  for (const [lib, name] of [
    [app, "src/shared/oramaNetwork.ts"],
    [scripts, "scripts/orama-network.cjs"],
  ] as const) {
    it(`${name}: reads the canonical network, and refuses any other host by name`, () => {
      for (const [url, want] of NETWORKS) {
        if (want === null) {
          // MUTATION: an unknown host read as devnet — a build reads devnet's pins
          // and a deploy judges testnet as devnet.
          expect(() => lib.oramaNetworkOf(url)).toThrow(
            /no known Orama network|not a URL|never holds "@" or/,
          );
        } else {
          expect(lib.oramaNetworkOf(url)).toBe(want);
        }
      }
    });

    it(`${name}: keys a namespace by its network`, () => {
      expect(
        lib.namespaceIdOfGateway("https://ns-example-ns.devnet.orama.test", "example-ns"),
      ).toBe("devnet/example-ns");
      expect(lib.namespaceIdOfGateway("https://testnet.orama.test", "example-ns")).toBe(
        "testnet/example-ns",
      );
      expect(() => lib.namespaceIdOf("mainnet", "example-ns")).toThrow(/not a known Orama network/);
      expect(() => lib.namespaceIdOf("devnet", "Anchat v1")).toThrow(/not a namespace name/);
      expect(lib.NAMESPACE_ID.test("devnet/example-ns")).toBe(true);
      expect(lib.NAMESPACE_ID.test("example-ns")).toBe(false);
      expect(lib.NAMESPACE_ID.test("mainnet/example-ns")).toBe(false);
    });
  }

  it("both copies refuse userinfo and a backslash before parsing, whatever the parser", () => {
    // MUTATION: the pre-parse refusal dropped — the answer then depends on the
    // phone's URL parser (WHATWG reads "\\" as "/", others do not).
    for (const lib of [app, scripts]) {
      expect(() => lib.oramaNetworkOf("https://evil.example\\.devnet.orama.test")).toThrow(
        /never holds "@" or/,
      );
      expect(() => lib.oramaNetworkOf("https://devnet.orama.test@evil.example")).toThrow(
        /never holds "@" or/,
      );
    }
  });

  it("the two copies are one rule", () => {
    expect(scripts.VARIANT_NETWORK).toEqual(app.VARIANT_NETWORK);
    expect([...scripts.ORAMA_NETWORKS]).toEqual([...app.ORAMA_NETWORKS]);
    expect(scripts.NAMESPACE_ID.source).toBe(app.NAMESPACE_ID.source);
    expect(scripts.NAMESPACE_NAME.source).toBe(app.NAMESPACE_NAME.source);
    // The id's network alternatives are exactly the networks recognised.
    expect(app.NAMESPACE_ID.source.startsWith(`^(${app.ORAMA_NETWORKS.join("|")})\\/`)).toBe(true);
  });
});

describe("an app variant talks to its own network alone", () => {
  it("development is devnet's, production is testnet's; the other way is refused by name", () => {
    for (const lib of [app, scripts]) {
      expect(lib.variantNetworkProblem("development", "devnet")).toBeNull();
      expect(lib.variantNetworkProblem("production", "testnet")).toBeNull();
      // MUTATION: no binding — the production app on devnet's example-ns would key
      // its device alias, App Attest key and trial mark like the development app's.
      expect(lib.variantNetworkProblem("production", "devnet")).toBe(
        "the production app talks to testnet only, and its gateway is on devnet",
      );
      expect(lib.variantNetworkProblem("development", "testnet")).toBe(
        "the development app talks to devnet only, and its gateway is on testnet",
      );
      expect(lib.variantNetworkProblem("staging", "devnet")).toMatch(/not an app variant/);
    }
  });

  /**
   * app.config.js for `variant` with `gateway` in the environment, over a copy
   * of the example overlay without its env files (they would override the
   * environment, as app.config.js loads them with `override`).
   */
  const configWith = (variant: string, gateway: string) => {
    const overlay = mkdtempSync(join(tmpdir(), "overlay-noenv-"));
    cpSync(process.env.ANCHAT_CONFIG_DIR!, overlay, {
      recursive: true,
      filter: src => !/\.env\.(dev|prod)$/.test(src),
    });
    const saved = {
      v: process.env.APP_VARIANT,
      c: process.env.ANCHAT_CHANNEL,
      g: process.env.EXPO_PUBLIC_GATEWAY_BASE_URL,
      n: process.env.EXPO_PUBLIC_NAMESPACE,
      o: process.env.ANCHAT_CONFIG_DIR,
    };
    process.env.APP_VARIANT = variant;
    process.env.ANCHAT_CHANNEL = "direct";
    process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = gateway;
    process.env.EXPO_PUBLIC_NAMESPACE = "example-ns";
    process.env.ANCHAT_CONFIG_DIR = overlay;
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require(join(ROOT, "app.config.js"));
      });
    } finally {
      for (const [k, v] of [
        ["APP_VARIANT", saved.v],
        ["ANCHAT_CHANNEL", saved.c],
        ["EXPO_PUBLIC_GATEWAY_BASE_URL", saved.g],
        ["EXPO_PUBLIC_NAMESPACE", saved.n],
        ["ANCHAT_CONFIG_DIR", saved.o],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(overlay, { recursive: true, force: true });
    }
  };

  it("app.config.js refuses a build of one variant against the other's network", () => {
    // The check runs after the env file is read: judged on what is in the
    // process once loaded (configWith takes the env files out of the overlay).
    expect(read("app.config.js")).toMatch(
      /require\("dotenv"\)\.config\(\{ path: envPath, override: true \}\);\n\n\/\/ The variant talks to its own network alone/,
    );
    expect(() => configWith("production", "https://ns-example-ns.devnet.orama.test")).toThrow(
      /EXPO_PUBLIC_GATEWAY_BASE_URL is wrong for APP_VARIANT=production: the production app talks to testnet only/,
    );
    expect(() =>
      configWith("production", "https://ns-example-ns.testnet.orama.test"),
    ).not.toThrow();
  });

  it("env-pull refuses a variant's file from the other network, before reading its source", () => {
    const script = read("scripts/env-pull.mjs");
    const check = script.indexOf("oramaNetwork.variantNetworkProblem(");
    // MUTATION: the check removed, or moved after the read — a production .env
    // written from devnet's example-ns.
    expect(check).toBeGreaterThan(script.indexOf('requireTarget(argv, "env-pull", ROOT)'));
    expect(check).toBeLessThan(script.indexOf("readSource(source"));
    expect(script).toMatch(/oramaNetwork\.oramaNetworkOf\(target\.networkGateway\)/);
  });

  it("the app checks it at launch (env.ts), on the variant the build carries", () => {
    expect(read("src/config/env.ts")).toMatch(
      /assertVariantNetwork\(APP_VARIANT, RUNTIME\.NETWORK\);/,
    );
  });
});

describe("a pin script's target", () => {
  const net = (name: string, gateway: string) => JSON.stringify({ name, gateway_url: gateway });

  it("keys the pin by the network the CLI's gateway is on", () => {
    expect(
      guard.pinTargetOf(
        { network: "example-testnet", namespace: "example-ns" },
        net("example-testnet", "https://testnet.orama.test"),
      ).namespaceId,
    ).toBe("testnet/example-ns");
    expect(
      guard.pinTargetOf(
        { network: "example-devnet", namespace: "example-ns" },
        net("example-devnet", "https://devnet.orama.test"),
      ).namespaceId,
    ).toBe("devnet/example-ns");
  });

  it("binds a /functions seed to the target by its folder's NAMESPACE_GATEWAY_URL", () => {
    const testnet = "https://testnet.orama.test";
    expect(
      guard.pinSeedEnvProblem(
        { NAMESPACE_GATEWAY_URL: "https://ns-example-ns.testnet.orama.test/" },
        testnet,
        "example-ns",
      ),
    ).toBeNull();
    // MUTATION: the seed's environment not compared — `infisical run --env dev`
    // with --network example-testnet pins devnet's key under testnet/example-ns.
    expect(
      guard.pinSeedEnvProblem(
        { NAMESPACE_GATEWAY_URL: "https://ns-example-ns.devnet.orama.test" },
        testnet,
        "example-ns",
      ),
    ).toMatch(/NAMESPACE_GATEWAY_URL is not the gateway of example-ns on this network/);
    expect(guard.pinSeedEnvProblem({}, testnet, "example-ns")).toMatch(
      /NAMESPACE_GATEWAY_URL is not in the environment/,
    );
    // The refusal never quotes the value it read.
    expect(
      guard.pinSeedEnvProblem(
        { NAMESPACE_GATEWAY_URL: "https://secret.example" },
        testnet,
        "example-ns",
      ),
    ).not.toContain("secret.example");
  });

  it("the /functions pin scripts go through that check; report-keys takes the full target check", () => {
    // MUTATION: requirePinTarget returning before the seed check.
    expect(read("scripts/orama-target.mjs")).toMatch(
      /lib\.pinSeedEnvProblem\(process\.env, target\.networkGateway, target\.namespace\);\n\s*if \(problem\) refuse\(problem\);\n\s*return target;/,
    );
    for (const s of ["tier-keys", "directory-keys", "token-keys", "glog-receipt-key"]) {
      expect(read(`scripts/${s}.mjs`)).toMatch(/requirePinTarget\(process\.argv\.slice\(2\)/);
    }
    // report-keys' seed is kept beside the admin key: the admin
    // key's own namespace, held by `auth whoami`, is the binding there.
    const report = read("scripts/report-keys.mjs");
    expect(report).toMatch(
      /requireTarget\(process\.argv\.slice\(2\), "report-keys", ROOT\)\.namespaceId/,
    );
    expect(report).not.toMatch(/requirePinTarget/);
  });

  it("refuses a CLI pointing at another network, and a gateway on no known one", () => {
    // MUTATION: the name on the command line believed — a testnet seed pinned as devnet's.
    expect(() =>
      guard.pinTargetOf(
        { network: "example-testnet", namespace: "example-ns" },
        net("example-devnet", "https://devnet.orama.test"),
      ),
    ).toThrow(/points at network "example-devnet", not "example-testnet"/);
    expect(() =>
      guard.pinTargetOf(
        { network: "local", namespace: "example-ns" },
        net("local", "https://gateway.example"),
      ),
    ).toThrow(/no known Orama network/);
  });
});

describe("a recheck before a write", () => {
  const target = { network: "example-testnet", networkGateway: "https://testnet.orama.test" };

  it("names the CLI's network pointed at another gateway under the same name", () => {
    expect(
      guard.gatewayMovedProblem(
        JSON.stringify({
          name: "example-testnet",
          gateway_url: "https://testnet.orama.test/",
        }),
        target,
      ),
    ).toBeNull();
    // MUTATION: the name compared alone — a run checked against testnet writes to devnet.
    expect(
      guard.gatewayMovedProblem(
        JSON.stringify({ name: "example-testnet", gateway_url: "https://devnet.orama.test" }),
        target,
      ),
    ).toMatch(/now points at https:\/\/devnet\.orama\.test, not https:\/\/testnet\.orama\.test/);
    expect(read("scripts/orama-target.mjs")).toMatch(
      /moved = lib\.gatewayMovedProblem\(seen\.network, target\);[\s\S]*if \(moved\) stop\(moved\);/,
    );
  });
});

describe("every namespace-specific file is keyed <network>/<namespace>", () => {
  // The config overlay's (the example one here, tests/env.ts); `pnpm config:check`
  // holds a real overlay to the same readers. The repository holds none of them.
  const OVERLAY = process.env.ANCHAT_CONFIG_DIR!;
  const pinFiles = readdirSync(join(OVERLAY, "keys")).filter(f => /Keys\.json$/.test(f));

  it("finds the pin files, and none in the repository", () => {
    expect(pinFiles.sort()).toEqual([
      "directoryKeys.json",
      "glogKeys.json",
      "glogReceiptKeys.json",
      "introKeys.json",
      "reportKeys.json",
      "tierKeys.json",
    ]);
    expect(readdirSync(join(ROOT, "src", "config")).filter(f => /Keys\.json$/.test(f))).toEqual([]);
  });

  it.each([...pinFiles.map(f => `keys/${f}`), "namespace-keys.json"])("%s", file => {
    const keys = Object.keys(JSON.parse(readFileSync(join(OVERLAY, file), "utf8")));
    for (const key of keys) expect(key).toMatch(app.NAMESPACE_ID);
  });

  it("development-only.json names devnet's example-ns, never the name alone", () => {
    const { namespace } = JSON.parse(readFileSync(join(OVERLAY, "development-only.json"), "utf8"));
    expect(namespace).toBe("devnet/example-ns");
  });
});

describe("the network table is the deployment's", () => {
  for (const [lib, name] of [
    [app, "src/shared/oramaNetwork.ts"],
    [scripts, "scripts/orama-network.cjs"],
  ] as const) {
    it(`${name}: reads any table, and refuses a malformed one by name`, () => {
      const t = lib.parseNetworks({
        networks: { alpha: "alpha.example.org", beta: "beta.example.net" },
        variants: { development: "alpha", production: "beta" },
      });
      // MUTATION: a built-in network list — another deployment's gateway refused.
      expect(lib.oramaNetworkOf("https://ns-x.beta.example.net", t)).toBe("beta");
      expect(lib.namespaceIdOfGateway("https://ns-x.alpha.example.org", "x", t)).toBe("alpha/x");
      expect(lib.variantNetworkProblem("production", "alpha", t)).toMatch(/talks to beta only/);
      expect(() => lib.oramaNetworkOf("https://ns-x.devnet.orama.test", t)).toThrow(
        /no known Orama network/,
      );
      const bad: Array<[unknown, RegExp]> = [
        [null, /not an object/],
        [{ networks: {}, variants: {} }, /names no network/],
        [{ networks: { A: "a.example" }, variants: {} }, /not a network name/],
        [{ networks: { a: "https://a.example" }, variants: {} }, /not a lowercase DNS name/],
        [
          { networks: { a: "x.example", b: "a.x.example" }, variants: {} },
          /overlap: a gateway would be on both/,
        ],
        [
          { networks: { a: "a.example" }, variants: { development: "a" } },
          /must name exactly development and production/,
        ],
        [
          { networks: { a: "a.example" }, variants: { development: "a", production: "z" } },
          /"z" is not in `networks`/,
        ],
        [{ networks: { a: "a.example" }, variants: {}, extra: 1 }, /unknown field/],
        [
          // MUTATION: both variants on one network — their per-device values meet.
          {
            networks: { a: "a.example", b: "b.example" },
            variants: { development: "a", production: "a" },
          },
          /on one network/,
        ],
      ];
      for (const [json, err] of bad) expect(() => lib.parseNetworks(json)).toThrow(err);
    });
  }
});
