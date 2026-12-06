/**
 * The config overlay (scripts/deployment-config.cjs): the one reader of a
 * deployment's own files. The repository names no environment, so every file
 * that names one is read from ANCHAT_CONFIG_DIR (default ./config.local/), a
 * missing one is an error naming its path and how to make it, and nothing
 * falls back to a value of the repository's.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* eslint-disable @typescript-eslint/no-require-imports */
const lib: {
  ROOT: string;
  FILES: Record<string, string>;
  PIN_FILES: string[];
  configDir(env?: Record<string, string | undefined>, root?: string): string;
  configPath(name: string, env?: Record<string, string | undefined>, root?: string): string;
  readConfigJson(name: string, env?: Record<string, string | undefined>, root?: string): unknown;
  readPinsForWrite(
    name: string,
    env?: Record<string, string | undefined>,
  ): { path: string; pins: unknown; created: boolean };
  writePins(path: string, pins: unknown): void;
  envTarget(
    variant: string,
    env?: Record<string, string | undefined>,
  ): { namespace: string; gateway: string } | undefined;
  requirePinsFor(namespaceId: string | undefined, env?: Record<string, string | undefined>): void;
  deploymentResolveRequest(
    next: ((c: unknown, m: string, p: string | null) => unknown) | undefined,
    env?: Record<string, string | undefined>,
  ): (c: { resolveRequest: (...a: unknown[]) => unknown }, m: string, p: string | null) => unknown;
} = require("../../scripts/deployment-config.cjs");
/* eslint-enable @typescript-eslint/no-require-imports */

const ROOT = join(__dirname, "..", "..");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "overlay-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("where the overlay is", () => {
  it("is ANCHAT_CONFIG_DIR, relative to the repository, else config.local at its root", () => {
    expect(lib.configDir({}, ROOT)).toBe(join(ROOT, "config.local"));
    expect(lib.configDir({ ANCHAT_CONFIG_DIR: dir }, ROOT)).toBe(dir);
    expect(lib.configDir({ ANCHAT_CONFIG_DIR: "ops/devnet" }, ROOT)).toBe(join(ROOT, "ops/devnet"));
    // MUTATION: an empty value read as "the default" — a typo builds another deployment.
    expect(() => lib.configDir({ ANCHAT_CONFIG_DIR: " " }, ROOT)).toThrow(/set but empty/);
  });

  it("is never committed, and the example of it is", () => {
    const ignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
    expect(ignore).toMatch(/^\/config\.local$/m);
    for (const file of Object.values(lib.FILES).filter(
      f => !f.startsWith("google-services") && !f.startsWith(".env"),
    )) {
      expect([file, existsSync(join(ROOT, "config.example", file))]).toEqual([file, true]);
    }
  });
});

describe("reading a file of it", () => {
  it("names the path it looked at and how to make it when the file is missing", () => {
    const env = { ANCHAT_CONFIG_DIR: dir };
    expect(() => lib.readConfigJson("namespaceKeys", env)).toThrow(
      `${join(dir, "namespace-keys.json")} is missing`,
    );
    expect(() => lib.readConfigJson("tierKeys", env)).toThrow(/pnpm tier-keys --deployment/);
    expect(() => lib.readConfigJson("nothing", env)).toThrow(/not an overlay file/);
    writeFileSync(join(dir, "development-only.json"), "{ nope");
    expect(() => lib.readConfigJson("developmentOnly", env)).toThrow(/does not read as JSON/);
    writeFileSync(join(dir, "development-only.json"), '{"namespace":null}');
    expect(lib.readConfigJson("developmentOnly", env)).toEqual({ namespace: null });
  });

  it("lets a pin script create its file in an overlay that exists, and nowhere else", () => {
    const env = { ANCHAT_CONFIG_DIR: dir };
    const first = lib.readPinsForWrite("tierKeys", env);
    expect(first).toEqual({ path: join(dir, "keys", "tierKeys.json"), pins: {}, created: true });
    lib.writePins(first.path, { "devnet/example-ns": { public_key: "k" } });
    expect(lib.readPinsForWrite("tierKeys", env)).toMatchObject({
      pins: { "devnet/example-ns": { public_key: "k" } },
      created: false,
    });
    // MUTATION: the directory made on the fly — a pin lands where no build reads it.
    expect(() =>
      lib.readPinsForWrite("tierKeys", { ANCHAT_CONFIG_DIR: join(dir, "nope") }),
    ).toThrow(/does not exist: create the config overlay first/);
    expect(() => lib.readPinsForWrite("namespaceKeys", env)).toThrow(/not a pin file/);
  });
});

describe("the pins hold the namespace the build talks to", () => {
  const pinAll = (pins: Record<string, unknown>) => {
    mkdirSync(join(dir, "keys"), { recursive: true });
    for (const name of lib.PIN_FILES)
      writeFileSync(join(dir, "keys", `${name}.json`), JSON.stringify(pins));
  };

  it("names every pin file that lacks an entry for it, and how to pin it", () => {
    const env = { ANCHAT_CONFIG_DIR: dir };
    // The same name on another network is another namespace: never its pins.
    pinAll({ "other/my-ns": {} });
    // MUTATION: the files' existence alone checked — an empty pin list builds and
    // the app refuses every token, certificate and lookup at run time.
    expect(() => lib.requirePinsFor("net/my-ns", env)).toThrow(
      /talks to net\/my-ns, and these pin no key for it/,
    );
    expect(() => lib.requirePinsFor("net/my-ns", env)).toThrow(/pnpm tier-keys --deployment/);
    pinAll({ "net/my-ns": {} });
    expect(() => lib.requirePinsFor("net/my-ns", env)).not.toThrow();
    // A bare name is never looked up.
    expect(() => lib.requirePinsFor("my-ns", env)).toThrow(/names no <network>\/<namespace>/);
    expect(() => lib.requirePinsFor(undefined, env)).toThrow(/names no <network>\/<namespace>/);
  });

  it("reads each variant's target from its env file, and says when there is none", () => {
    const env = { ANCHAT_CONFIG_DIR: dir };
    expect(lib.envTarget("development", env)).toBeUndefined();
    writeFileSync(
      join(dir, ".env.dev"),
      "# Written by scripts/env-pull.mjs\nEXPO_PUBLIC_GATEWAY_BASE_URL=https://ns-my-ns.devnet.orama.test,https://b.test\nEXPO_PUBLIC_NAMESPACE=my-ns\n",
    );
    expect(lib.envTarget("development", env)).toEqual({
      namespace: "my-ns",
      gateway: "https://ns-my-ns.devnet.orama.test",
    });
    writeFileSync(
      join(dir, ".env.prod"),
      "# Written by scripts/env-pull.mjs\nEXPO_PUBLIC_NAMESPACE=my-ns\n",
    );
    expect(() => lib.envTarget("production", env)).toThrow(/EXPO_PUBLIC_GATEWAY_BASE_URL/);
    expect(() => lib.envTarget("staging", env)).toThrow(/not an app variant/);
  });

  it("app.config.js holds every build to it, after its env file is loaded", () => {
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    const load = config.indexOf('require("dotenv").config({ path: envPath, override: true });');
    const check = config.indexOf("deployment.requirePinsFor(");
    expect(load).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(load);
  });

  it("the example overlay is well formed, and pinned for every deployment it names", () => {
    const example = { ANCHAT_CONFIG_DIR: join(ROOT, "config.example") };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deployments = require("../../scripts/deployment-args.cjs").readDeployments(example) as {
      deployments: Record<string, { namespaceId: string }>;
    };
    const ids = Object.values(deployments.deployments).map(d => d.namespaceId);
    expect(ids.sort()).toEqual(["devnet/example-ns", "testnet/example-ns"]);
    for (const id of ids) expect(() => lib.requirePinsFor(id, example)).not.toThrow();
    // No env file: env:pull writes them, and app.config.js loads only what it wrote.
    expect(lib.envTarget("development", example)).toBeUndefined();
  });
});

describe("the bundle's pins (`@deployment/<name>`, metro.config.js)", () => {
  it("resolves a pin file to the overlay's, and hands every other name on", () => {
    mkdirSync(join(dir, "keys"));
    writeFileSync(join(dir, "keys", "introKeys.json"), "{}");
    const passed: string[] = [];
    const resolve = lib.deploymentResolveRequest(undefined, { ANCHAT_CONFIG_DIR: dir });
    const ctx = { resolveRequest: (_c: unknown, m: unknown) => passed.push(String(m)) };
    expect(resolve(ctx, "@deployment/introKeys", "ios")).toEqual({
      type: "sourceFile",
      filePath: join(dir, "keys", "introKeys.json"),
    });
    resolve(ctx, "react-native", "ios");
    expect(passed).toEqual(["react-native"]);
  });

  it("fails the bundle by name for a pin the overlay lacks, or a name that is no pin", () => {
    const resolve = lib.deploymentResolveRequest(undefined, { ANCHAT_CONFIG_DIR: dir });
    const ctx = { resolveRequest: () => null };
    // MUTATION: an empty pin list made up — the build ships refusing every token, silently.
    expect(() => resolve(ctx, "@deployment/tierKeys", "ios")).toThrow(/tierKeys\.json is missing/);
    expect(() => resolve(ctx, "@deployment/secrets", "ios")).toThrow(/not a file the app bundles/);
  });

  it("is what every reader of a pin imports; the repository holds no pin file", () => {
    for (const name of lib.PIN_FILES) {
      expect([name, existsSync(join(ROOT, "src", "config", `${name}.json`))]).toEqual([
        name,
        false,
      ]);
    }
    const metro = readFileSync(join(ROOT, "metro.config.js"), "utf8");
    expect(metro).toContain("deploymentResolveRequest(");
  });
});

describe("named deployments (`--deployment <name>`, scripts/deployment-args.cjs)", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const args = require("../../scripts/deployment-args.cjs") as {
    SCRIPT_TAKES: Record<string, string[]>;
    parseDeployments(json: unknown, table: unknown): unknown;
    readDeployments(env?: Record<string, string | undefined>): {
      deployments: Record<string, { namespaceId: string }>;
      releases: Record<string, { namespaceId: string }> | null;
    };
    expandDeploymentArgs(script: string, argv: string[], deployments: unknown): string[];
  };
  const net = require("../../scripts/orama-network.cjs") as { networkTable(): unknown };
  /* eslint-enable @typescript-eslint/no-require-imports */
  const deployments = args.readDeployments();

  it("reads the overlay's deployments, each with its network-qualified id", () => {
    expect(deployments.deployments.dev.namespaceId).toBe("devnet/example-ns");
    expect(deployments.deployments.prod.namespaceId).toBe("testnet/example-ns");
    expect(deployments.releases!.production.namespaceId).toBe("testnet/example-ns");
  });

  it("spells a deployment as the flags each script takes, and nothing else", () => {
    expect(
      args.expandDeploymentArgs("db-migrate.mjs", ["apply", "--deployment", "dev"], deployments),
    ).toEqual(["--network", "example-devnet", "--namespace", "example-ns", "apply"]);
    expect(
      args.expandDeploymentArgs(
        "min-build.mjs",
        ["--deployment", "prod", "--both", "0"],
        deployments,
      ),
    ).toEqual([
      "--network",
      "example-testnet",
      "--namespace",
      "example-ns",
      "--variant",
      "production",
      "--both",
      "0",
    ]);
    // MUTATION: the deployment's flags appended — a trailing `--only` (deploy:function
    // with no name) swallows `--network` as the function to deploy.
    expect(
      args.expandDeploymentArgs(
        "deploy-all-functions.mjs",
        ["--all", "--only", "--deployment", "dev"],
        deployments,
      ),
    ).toEqual(["--network", "example-devnet", "--namespace", "example-ns", "--all", "--only"]);
    expect(args.expandDeploymentArgs("env-pull.mjs", ["--deployment", "dev"], deployments)).toEqual(
      [
        "--network",
        "example-devnet",
        "--namespace",
        "example-ns",
        "--variant",
        "development",
        "--from",
        "infisical:dev",
        "--infisical-project",
        "00000000-0000-4000-8000-000000000000",
      ],
    );
    expect(
      args.expandDeploymentArgs("push-fcm.mjs", ["--deployment", "prod"], deployments),
    ).toContain("example-prod");
    // Without --deployment, the explicit form passes through unchanged.
    expect(
      args.expandDeploymentArgs(
        "db-migrate.mjs",
        ["status", "--network", "n", "--namespace", "x"],
        deployments,
      ),
    ).toEqual(["status", "--network", "n", "--namespace", "x"]);
  });

  it("refuses a target said twice, an unknown deployment or script", () => {
    // MUTATION: a hand-written --network kept beside the deployment's — the run acts on one, checks the other.
    expect(() =>
      args.expandDeploymentArgs(
        "db-migrate.mjs",
        ["--deployment", "dev", "--network", "x"],
        deployments,
      ),
    ).toThrow(/name the target once/);
    // The `=` form too: `--network=x` is the same flag to the scripts' readers.
    for (const flag of ["--network=x", "--namespace=x"]) {
      expect(() =>
        args.expandDeploymentArgs("db-migrate.mjs", ["--deployment", "dev", flag], deployments),
      ).toThrow(/name the target once/);
    }
    expect(() =>
      args.expandDeploymentArgs(
        "env-pull.mjs",
        ["--deployment", "dev", "--variant=production"],
        deployments,
      ),
    ).toThrow(/name the target once/);
    expect(() =>
      args.expandDeploymentArgs(
        "secrets-sync.mjs",
        ["--deployment", "dev", "--from-file", "/x"],
        deployments,
      ),
    ).toThrow(/name the target once/);
    expect(() =>
      args.expandDeploymentArgs("db-migrate.mjs", ["--deployment", "nope"], deployments),
    ).toThrow(/"nope" is not in deployments.json/);
    expect(() => args.expandDeploymentArgs("rm.mjs", [], deployments)).toThrow(
      /not an operator script/,
    );
  });

  it("refuses a deployment whose variant is not on its network's side, or a malformed one", () => {
    const table = net.networkTable();
    const one = {
      cli_network: "n",
      network: "devnet",
      namespace: "x",
      variant: "development",
      secrets: null,
      infisical_project: null,
      firebase_project: null,
    };
    expect(() => args.parseDeployments({ deployments: { a: one } }, table)).not.toThrow();
    // MUTATION: the variant binding skipped — a production deployment on the development network.
    expect(() =>
      args.parseDeployments({ deployments: { a: { ...one, variant: "production" } } }, table),
    ).toThrow(/talks to testnet only/);
    expect(() =>
      args.parseDeployments({ deployments: { a: { ...one, secrets: "infisical:dev" } } }, table),
    ).toThrow(/go together/);
    expect(() =>
      args.parseDeployments({ deployments: { a: { ...one, network: "mainnet" } } }, table),
    ).toThrow(/not in networks.json/);
    expect(() =>
      args.parseDeployments(
        { deployments: { a: one }, releases: { development: "a", production: "a" } },
        table,
      ),
    ).toThrow(/serves the development variant/);
  });

  it("every package.json script that runs an operator script goes through it", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    for (const script of Object.keys(args.SCRIPT_TAKES)) {
      for (const [name, cmd] of Object.entries(pkg.scripts)) {
        // The migrate function's build acts on no namespace.
        if (!cmd.includes(`scripts/${script}`) || name === "db:build:server") continue;
        expect([name, cmd]).toEqual([
          name,
          expect.stringMatching(/^node scripts\/with-deployment\.mjs /),
        ]);
      }
    }
  });
});

describe("the development-only home (deploy-guard-lib readDevelopmentOnly)", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const guard = require("../../scripts/deploy-guard-lib.cjs") as {
    readDevelopmentOnly(root: string, env?: Record<string, string | undefined>): unknown;
  };
  /* eslint-enable @typescript-eslint/no-require-imports */
  /** A copy of the example overlay, with `change` applied to its files. */
  const overlayWith = (change: (d: string) => void) => {
    cpSync(process.env.ANCHAT_CONFIG_DIR!, dir, { recursive: true });
    change(dir);
    return { ANCHAT_CONFIG_DIR: dir };
  };
  const home = (d: string, namespace: string | null) =>
    writeFileSync(join(d, "development-only.json"), JSON.stringify({ namespace }));

  it("is the example overlay's development deployment", () => {
    expect(
      guard.readDevelopmentOnly(
        ROOT,
        overlayWith(() => {}),
      ),
    ).toMatchObject({
      namespace: "devnet/example-ns",
    });
  });

  it("is refused off the development variant's network, even where no file names production", () => {
    // MUTATION: the network not judged — the self-grant's home on the production network.
    const env = overlayWith(d => {
      home(d, "testnet/other-ns");
      rmSync(join(d, ".env.prod"));
    });
    expect(() => guard.readDevelopmentOnly(ROOT, env)).toThrow(
      /not on the development variant's network devnet/,
    );
  });

  it("needs deployments.json, and a development deployment that names it", () => {
    // MUTATION: deployments.json optional — with no env files, nothing holds the home.
    const none = overlayWith(d => rmSync(join(d, "deployments.json")));
    expect(() => guard.readDevelopmentOnly(ROOT, none)).toThrow(/deployments\.json is missing/);
    const stray = overlayWith(d => home(d, "devnet/other-ns"));
    expect(() => guard.readDevelopmentOnly(ROOT, stray)).toThrow(
      /which no development deployment of deployments\.json names/,
    );
    expect(
      guard.readDevelopmentOnly(
        ROOT,
        overlayWith(d => home(d, null)),
      ),
    ).toMatchObject({
      namespace: null,
    });
  });
});
