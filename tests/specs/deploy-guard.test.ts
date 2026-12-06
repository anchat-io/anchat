/**
 * The deploy guard's judgement (scripts/deploy-guard-lib.cjs):
 * what a namespace holds is exactly what this repo says.
 *
 * The CLI output below is the CLI's own: tables captured from example-ns2,
 * whose function commands Orama 0.3 prints unchanged, the gateway's JSON for
 * the routes the guard now reads itself (core/pkg/gateway
 * handlers/serverless list_handler.go, trigger_handler.go), and the 0.3 target
 * commands as their source writes them (network_commands.go, auth_commands.go,
 * printer.go). The
 * "this repo" block judges the REAL repo and manifest, so a trigger added to a
 * function a client can call, or to one that does not exist, fails here before
 * any deploy.
 */
import { join } from "node:path";
import { FAKE_ADMIN_KEY, FAKE_RUNTIME_KEY, fakeOramaKey } from "../helpers/fakeOramaKeys";

interface Trigger {
  id?: string;
  kind: string;
  what: string;
  enabled: boolean;
}
interface Config {
  internal: boolean;
  public: boolean;
  memory: number;
  timeout: number;
  retryCount: number;
  retryDelay: number;
  invocableBy: string[];
  openToPendingDevices: boolean;
  wsAuth: string;
  invocationLog: string;
  invocationLogRetentionDays: number;
}
interface Deployed extends Config {
  name: string;
  namespace: string;
  status: string;
  cid: string;
  wasmSha256: string | null;
}
type Repo = Record<string, Config>;
type Manifest = Record<string, string[]>;
type Held = Record<string, { version: string; cid: string; status: string }[]>;
type Built = Record<string, { sha256?: string; stale?: boolean; missing?: boolean }>;
interface Namespace {
  namespace: string;
  repo: Repo;
  manifest: Manifest;
  listed: { name: string; status: string }[];
  held: Held;
  deployed: Record<string, Deployed>;
  triggers: Record<string, Trigger[]>;
  built?: Built;
  sharedStale?: string[];
  secrets: { read: string[]; held: string[]; optional: string[] };
  webrtc: {
    wanted: { require_admission: boolean };
    held: { require_admission?: boolean } | undefined;
  };
  /** `<network>/<namespace>`: what the development-only manifest is judged by. */
  namespaceId: string;
  developmentOnly: { namespace: string; functions: Record<string, string> };
}
interface Lib {
  leavesWasmOut(source: string): boolean;
  FORBIDDEN_NAME: RegExp;
  targetArgs(argv: string[]): { network: string; namespace: string };
  currentNetwork(json: string): { name: string; gateway: string };
  whoami(out: string): { authenticated: boolean; namespace: string | null; role: string | null };
  namespaceGatewayOf(networkGateway: string, namespace: string): string;
  cliTargetProblem(
    seen: { network: string; auth: string },
    want: { network: string; namespace: string },
    processEnv: Record<string, string | undefined>,
  ): string | null;
  parseTriggerRows(answer: unknown): Required<Trigger>[];
  parseFunctionRows(
    answer: unknown,
    namespace: string,
  ): {
    listed: { name: string; version: string; status: string }[];
    held: Held;
    deployed: Record<string, Deployed>;
  };
  deployedOf(row: unknown): Deployed;
  readConfig(yaml: string): Config;
  readRepo(root: string): Repo;
  judgeRepo(a: { repo: Repo; manifest: Manifest }): string[];
  judgeNamespace(a: Namespace): string[];
  uncomparedBuilds(a: Pick<Namespace, "repo" | "deployed" | "built">): string[];
  deployReason(a: { sha256: string; config: Config; deployed: Deployed | null }): string | null;
  planTriggers(a: {
    manifest: Manifest;
    deployed: string[];
    triggers: Record<string, Required<Trigger>[]>;
  }): {
    add: { name: string; key: string }[];
    remove: { name: string; id: string; key: string }[];
  };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/deploy-guard-lib.cjs");

const ROOT = join(__dirname, "..", "..");

// `orama network current --json` (network_commands.go NetworkCurrent).
const NETWORK = JSON.stringify({
  name: "example-net",
  gateway_url: "https://devnet.orama.test",
  description: "",
  is_active: true,
});
// `orama auth whoami` (auth_session_commands.go AuthWhoamiOnline) with the
// admin key in ORAMA_TOKEN — it has no --json.
const ADMIN = `Authenticated with https://devnet.orama.test
  principal:  service_account
  subject:    3f9a…
  namespace:  example-ns
  credential: jwt
  role:       admin
  grants:     admin
  expires:    2026-10-23 12:15:00
`;
const NO_GRANT = ADMIN.replace(
  /^\s+role:.*$/m,
  "  role:       none — this principal holds no grant in example-ns",
).replace(/^\s+grants:.*\n/m, "");
const ADMIN_KEY = FAKE_ADMIN_KEY;
const ENV = { ORAMA_TOKEN: ADMIN_KEY };
const SEEN = { network: NETWORK, auth: ADMIN };
const WANT = { network: "example-net", namespace: "example-ns" };
// One function row as the gateway describes it (core serverless Function).
const GET = `{
  "created_at": "2026-10-14T13:11:09.848251194Z",
  "created_by": "example-ns2",
  "id": "89056aa2-55a6-4fad-843a-7491f8d0c9ab",
  "is_internal": true,
  "is_public": false,
  "memory_limit_mb": 64,
  "name": "call-sweep",
  "namespace": "example-ns2",
  "retry_count": 0,
  "retry_delay_seconds": 5,
  "status": "active",
  "timeout_seconds": 60,
  "updated_at": "2026-10-14T13:11:09.848251194Z",
  "version": 4,
  "wasm_cid": "QmNu1ytgKCFPH4KNSPAGMhYq7JFP9GtsvNv9YpQUNuvjtD"
}`;

describe("the CLI's target", () => {
  it("is named on the command line, network and namespace both", () => {
    expect(
      lib.targetArgs(["--network", "example-net", "--namespace", "example-ns", "--builds"]),
    ).toEqual(WANT);
    expect(() => lib.targetArgs(["--namespace", "example-ns"])).toThrow(/--network/);
    expect(() => lib.targetArgs(["--network", "example-net", "--namespace", "--builds"])).toThrow(
      /--namespace/,
    );
  });

  it("reads the network and the credential as the CLI prints them", () => {
    expect(lib.currentNetwork(NETWORK)).toEqual({
      name: "example-net",
      gateway: "https://devnet.orama.test",
    });
    expect(lib.whoami(ADMIN)).toEqual({
      authenticated: true,
      namespace: "example-ns",
      role: "admin",
    });
    expect(lib.whoami(NO_GRANT)).toEqual({
      authenticated: true,
      namespace: "example-ns",
      role: null,
    });
    // Orama's rule for a namespace's own gateway (core_registry_guard.go).
    expect(lib.namespaceGatewayOf("https://devnet.orama.test", "example-ns")).toBe(
      "https://ns-example-ns.devnet.orama.test",
    );
  });

  it("takes only an https gateway and a plain namespace name into a host name", () => {
    // MUTATION: the name interpolated as it comes — `x.evil.example/` becomes a host.
    for (const bad of ["a.evil.example", "A", "-x", "", "a/b", "a b"]) {
      expect(() => lib.namespaceGatewayOf("https://devnet.orama.test", bad)).toThrow(
        /not a valid name/,
      );
    }
    expect(() => lib.namespaceGatewayOf("http://devnet.orama.test", "example-ns")).toThrow(
      /not https/,
    );
    const http = JSON.stringify({ name: "n", gateway_url: "http://devnet.orama.test" });
    expect(() => lib.currentNetwork(http)).toThrow(/not an https origin/);
    const path = JSON.stringify({ name: "n", gateway_url: "https://devnet.orama.test/x" });
    expect(() => lib.currentNetwork(path)).toThrow(/not an https origin/);
  });

  it("accepts the named network and namespace, and nothing else", () => {
    expect(lib.cliTargetProblem(SEEN, WANT, ENV)).toBeNull();
    // MUTATION: a substring match — it once took testnet for devnet.
    expect(lib.cliTargetProblem(SEEN, { ...WANT, network: "anchat" }, ENV)).toMatch(
      'the CLI points at network "example-net", not "anchat"',
    );
    // MUTATION: the namespace unchecked — a deploy lands in another namespace
    // on the right network.
    expect(lib.cliTargetProblem(SEEN, { ...WANT, namespace: "example-ns2" }, ENV)).toBe(
      'the admin key is for namespace "example-ns", not "example-ns2"',
    );
  });

  it("acts only with the namespace's admin key, in ORAMA_TOKEN", () => {
    expect(lib.cliTargetProblem(SEEN, WANT, {})).toMatch(
      /^no admin key: run it with the namespace's admin key as ORAMA_TOKEN/,
    );
    expect(lib.cliTargetProblem(SEEN, WANT, { ORAMA_TOKEN: " " })).toMatch(/^no admin key/);
    // The runtime key the app ships cannot deploy; a token is a session that
    // is someone's, or ends half-way through a run.
    for (const other of [
      FAKE_RUNTIME_KEY,
      "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.sig",
      `${ADMIN_KEY} trailing`,
    ]) {
      expect(lib.cliTargetProblem(SEEN, WANT, { ORAMA_TOKEN: other })).toBe(
        "ORAMA_TOKEN is not an admin key (orama_sk_…)",
      );
    }
  });

  it("refuses a key the gateway does not take, or that holds no admin role there", () => {
    expect(lib.cliTargetProblem({ ...SEEN, auth: "" }, WANT, ENV)).toBe(
      'the gateway of "example-net" does not take this admin key',
    );
    expect(lib.cliTargetProblem({ ...SEEN, auth: NO_GRANT }, WANT, ENV)).toBe(
      'the admin key holds no role in "example-ns", not admin',
    );
    const developer = ADMIN.replace(/^(\s+role:\s*).*$/m, "$1developer");
    expect(lib.cliTargetProblem({ ...SEEN, auth: developer }, WANT, ENV)).toBe(
      'the admin key holds the role "developer" in "example-ns", not admin',
    );
    const owner = ADMIN.replace(/^(\s+role:\s*).*$/m, "$1owner");
    expect(lib.cliTargetProblem({ ...SEEN, auth: owner }, WANT, ENV)).toBeNull();
  });

  it("refuses while an ORAMA_* override would send the calls elsewhere", () => {
    // MUTATION: ignoring the environment — the CLI still prints the names.
    for (const k of ["ORAMA_API_URL", "ORAMA_GATEWAY_URL", "ORAMA_GATEWAY"]) {
      expect(lib.cliTargetProblem(SEEN, WANT, { ...ENV, [k]: "https://elsewhere" })).toBe(
        `${k} set: the CLI would talk to another gateway`,
      );
    }
    expect(lib.cliTargetProblem(SEEN, WANT, { ...ENV, ORAMA_API_URL: "" })).toBeNull();
  });

  it("an answer it cannot read is an error, never a target", () => {
    // An orama older than 0.3 answers `network current` with no JSON.
    expect(() =>
      lib.cliTargetProblem({ ...SEEN, network: "Error: unknown command" }, WANT, ENV),
    ).toThrow(/could not read the current network/);
  });
});

describe("reading what the gateway says is deployed", () => {
  it("reads what is deployed for a function", () => {
    expect(lib.deployedOf(JSON.parse(GET))).toEqual({
      name: "call-sweep",
      namespace: "example-ns2",
      status: "active",
      cid: "QmNu1ytgKCFPH4KNSPAGMhYq7JFP9GtsvNv9YpQUNuvjtD",
      // MUTATION: reading an absent hash as "" — a gateway that names none
      // reads as a build that differs.
      wasmSha256: null,
      internal: true,
      public: false,
      memory: 64,
      timeout: 60,
      retryCount: 0,
      retryDelay: 5,
      invocableBy: [],
      openToPendingDevices: false,
      wsAuth: "",
      invocationLog: "",
      invocationLogRetentionDays: 0,
    });
  });

  it("reads a function.yaml with the gateway's defaults for what it leaves out", () => {
    expect(
      lib.readConfig(
        "name: x\npublic: false\ninternal: true\nmemory: 96\ntimeout: 60\nretry:\n  count: 1\n  delay: 5\n",
      ),
    ).toEqual({
      internal: true,
      public: false,
      memory: 96,
      timeout: 60,
      retryCount: 1,
      retryDelay: 5,
      invocableBy: [],
      openToPendingDevices: false,
      wsAuth: "",
      invocationLog: "",
      invocationLogRetentionDays: 0,
    });
    expect(lib.readConfig("name: x\n")).toEqual({
      internal: false,
      public: false,
      memory: 64,
      timeout: 30,
      retryCount: 0,
      retryDelay: 5,
      invocableBy: [],
      openToPendingDevices: false,
      wsAuth: "",
      invocationLog: "",
      invocationLogRetentionDays: 0,
    });
    // MUTATION: reading `count` from any block — another block's key read as the retry.
    expect(
      lib.readConfig("name: x\nlimits:\n  count: 9\nretry:\n  count: 1\n  delay: 7\nmemory: 96\n"),
    ).toEqual({
      internal: false,
      public: false,
      memory: 96,
      timeout: 30,
      retryCount: 1,
      retryDelay: 7,
      invocableBy: [],
      openToPendingDevices: false,
      wsAuth: "",
      invocationLog: "",
      invocationLogRetentionDays: 0,
    });
    // A commented line is not a setting.
    expect(lib.readConfig("name: x\n# internal: true\n").internal).toBe(false);
  });
});

// One version row as GET /v1/functions?all=true answers it: core serverless
// Function (types.go), whose `invocable_by` and `open_to_pending_devices` are
// omitempty and `wasm_sha256` is null or a string, never left out.
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "89056aa2-55a6-4fad-843a-7491f8d0c9ab",
  name: "call-sweep",
  namespace: "example-ns",
  version: 4,
  wasm_cid: "QmNu1ytgKCFPH4KNSPAGMhYq7JFP9GtsvNv9YpQUNuvjtD",
  wasm_sha256: null,
  memory_limit_mb: 64,
  timeout_seconds: 60,
  is_public: false,
  is_internal: true,
  retry_count: 0,
  retry_delay_seconds: 5,
  status: "active",
  created_at: "2026-10-14T13:11:09.848251194Z",
  updated_at: "2026-10-14T13:11:09.848251194Z",
  created_by: "example-ns",
  invocation_log: "minimal",
  invocation_log_retention_days: 7,
  ...over,
});
const withoutField = (field: string, over: Record<string, unknown> = {}) => {
  const r = row(over);
  delete r[field];
  return r;
};
const answer = (fns: unknown[]) => ({ functions: fns, count: fns.length });
const rowsOf = (a: unknown, namespace = "example-ns") => lib.parseFunctionRows(a, namespace);

describe("reading the gateway's routes", () => {
  it("reads every version row: the active one is deployed, the rest are held", () => {
    const got = rowsOf(
      answer([
        row({ name: "message-create", version: 3, wasm_cid: "QmA", wasm_sha256: "ab12" }),
        row({ name: "message-create", version: 2, wasm_cid: "QmOld", status: "superseded" }),
        row(),
      ]),
    );
    expect(got.listed).toEqual([
      { name: "call-sweep", version: "4", status: "active" },
      { name: "message-create", version: "3", status: "active" },
    ]);
    expect(got.held).toEqual({
      "call-sweep": [
        { version: "4", cid: "QmNu1ytgKCFPH4KNSPAGMhYq7JFP9GtsvNv9YpQUNuvjtD", status: "active" },
      ],
      "message-create": [
        { version: "3", cid: "QmA", status: "active" },
        { version: "2", cid: "QmOld", status: "superseded" },
      ],
    });
    // Exactly the one row's reading: the same shape, the same reading.
    expect(got.deployed["call-sweep"]).toEqual(lib.deployedOf(row({ namespace: "example-ns" })));
    expect(got.deployed["message-create"]).toMatchObject({
      cid: "QmA",
      wasmSha256: "ab12",
      internal: true,
    });
  });

  it("holds a deleted row of a name the repo does not have, for the judge to name", () => {
    // MUTATION: the parser dropping a deleted row of a name that is not listed
    // — a function the repo removed, still answering name@<version>, goes unseen.
    const got = rowsOf(
      answer([
        row({ name: "wallet-link", version: 4, status: "deleted", wasm_cid: "QmW" }),
        row({ name: "wallet-link", version: 3, status: "inactive", wasm_cid: "QmV" }),
      ]),
    );
    expect(got.listed).toEqual([]);
    expect(got.deployed).toEqual({});
    expect(got.held["wallet-link"]).toEqual([
      { version: "4", cid: "QmW", status: "deleted" },
      { version: "3", cid: "QmV", status: "inactive" },
    ]);
  });

  it("reads the fields Orama leaves out when empty as empty, and reads them when present", () => {
    const bare = rowsOf(answer([row()])).deployed["call-sweep"];
    expect(bare.invocableBy).toEqual([]);
    expect(bare.openToPendingDevices).toBe(false);
    const set = rowsOf(
      answer([row({ invocable_by: ["rpc-router"], open_to_pending_devices: true })]),
    ).deployed["call-sweep"];
    expect(set.invocableBy).toEqual(["rpc-router"]);
    expect(set.openToPendingDevices).toBe(true);
    // Not a list of names, not a boolean: an answer it does not know.
    expect(() => rowsOf(answer([row({ invocable_by: "rpc-router" })]))).toThrow(
      /could not read invocable_by/,
    );
    expect(() => rowsOf(answer([row({ open_to_pending_devices: "yes" })]))).toThrow(
      /could not read open_to_pending_devices/,
    );
  });

  it("holds every row of a name with two active versions, the newest first", () => {
    const got = rowsOf(
      answer([
        row({ version: 3, wasm_cid: "QmThree" }),
        row({ version: 11, wasm_cid: "QmEleven" }),
      ]),
    );
    // The deployed record is the newest active one (`function get`'s), and the
    // judge still counts both.
    expect(got.deployed["call-sweep"].cid).toBe("QmEleven");
    expect(got.held["call-sweep"].map(r => r.version)).toEqual(["11", "3"]);
    expect(rowsOf(answer([])).listed).toEqual([]);
  });

  it("refuses a row, or an answer, it cannot read rather than default a field", () => {
    // MUTATION: a missing field read as its zero value — a function with no
    // memory limit, an unnamed status, a count that is not the rows.
    for (const bad of [
      withoutField("status"),
      withoutField("wasm_cid"),
      withoutField("is_internal"),
      withoutField("wasm_sha256"),
      row({ memory_limit_mb: "64" }),
      row({ version: 4.5 }),
      row({ is_public: "false" }),
      row({ wasm_sha256: 7 }),
      row({ name: "" }),
      null,
    ]) {
      expect(() => rowsOf(answer([bad]))).toThrow(/function row 0/);
    }
    expect(() => rowsOf({ functions: null, count: 0 })).toThrow(/not an array under "functions"/);
    expect(() => rowsOf({ count: 0 })).toThrow(/not an array under "functions"/);
    expect(() => rowsOf({ functions: [row()], count: 2 })).toThrow(/a count of number, 1 came/);
  });

  it("reads null where Orama leaves a field out as an answer it does not know", () => {
    // MUTATION: null read as empty — a field that should be absent, or a gateway
    // that changed, reads as "open to any caller" or "closed".
    expect(() => rowsOf(answer([row({ invocable_by: null })]))).toThrow(/invocable_by: null/);
    expect(() => rowsOf(answer([row({ open_to_pending_devices: null })]))).toThrow(
      /open_to_pending_devices: null/,
    );
  });

  it("refuses a row of another namespace, whatever its status", () => {
    // MUTATION: only active rows checked — a deleted row of another namespace
    // would be held as this one's.
    for (const status of ["active", "deleted", "superseded"]) {
      expect(() =>
        rowsOf(answer([row(), row({ version: 2, status, namespace: "other-ns" })])),
      ).toThrow(/function row 1 is of a namespace other than example-ns/);
    }
  });

  it("says the shape of what it cannot read, never its content", () => {
    // MUTATION: the value in the message — a gateway that echoes the request
    // puts a credential into the log.
    const secret = fakeOramaKey("sk", "ECHOED");
    const echoes = [
      () => rowsOf(answer([row({ memory_limit_mb: secret })])),
      () => rowsOf(answer([row({ invocable_by: secret })])),
      () => rowsOf({ functions: secret, count: 0 }),
      () => lib.parseTriggerRows({ triggers: [{ kind: secret }], count: 1 }),
      () => lib.parseTriggerRows({ triggers: secret, count: secret }),
    ];
    for (const fn of echoes) expect(fn).toThrow(/^(?!.*ECHOED)/s);
  });

  it("reads a function's triggers from the gateway's JSON, a cron schedule whole", () => {
    const got = lib.parseTriggerRows({
      triggers: [
        {
          id: "1d1d7f64-ab48-4542-bc4e-941fa32a0757",
          kind: "pubsub",
          topic: "messages:new",
          enabled: true,
        },
        {
          id: "4b5062c2-dc61-4632-93a8-732fbbcd59ac",
          kind: "cron",
          cron_expression: "*/10 * * * *",
          next_run_at: "2026-10-22T11:50:00Z",
          last_run_at: null,
          enabled: false,
        },
      ],
      count: 2,
    });
    // The same shape the CLI's table gave, so the judge reads either.
    expect(got).toEqual([
      {
        id: "1d1d7f64-ab48-4542-bc4e-941fa32a0757",
        kind: "pubsub",
        what: "messages:new",
        enabled: true,
      },
      {
        id: "4b5062c2-dc61-4632-93a8-732fbbcd59ac",
        kind: "cron",
        what: "*/10 * * * *",
        enabled: false,
      },
    ]);
    expect(lib.parseTriggerRows({ triggers: [], count: 0 })).toEqual([]);
  });

  it("refuses triggers it cannot read rather than read them as none", () => {
    // MUTATION: a kind this does not know read as pubsub, a missing topic as "".
    const t = { id: "x", kind: "cron", cron_expression: "* * * * *", enabled: true };
    for (const bad of [
      { ...t, kind: "webhook" },
      { ...t, cron_expression: undefined },
      { ...t, kind: "pubsub", topic: undefined },
      { ...t, enabled: "true" },
      { ...t, id: undefined },
    ]) {
      expect(() => lib.parseTriggerRows({ triggers: [bad], count: 1 })).toThrow(
        /could not read trigger 0/,
      );
    }
    expect(() => lib.parseTriggerRows({ count: 0 })).toThrow(/could not read triggers/);
    expect(() => lib.parseTriggerRows({ triggers: [t], count: 0 })).toThrow(
      /could not read triggers/,
    );
  });
});

const CONFIG: Config = {
  internal: false,
  public: false,
  memory: 64,
  timeout: 30,
  retryCount: 0,
  retryDelay: 5,
  invocableBy: [],
  openToPendingDevices: false,
  wsAuth: "",
  invocationLog: "minimal",
  invocationLogRetentionDays: 7,
};
const deployedAs = (name: string, cid: string, config: Config): Deployed => ({
  ...config,
  name,
  namespace: "example-ns2",
  status: "active",
  cid,
  wasmSha256: `sha-${cid}`,
});

describe("judging a namespace", () => {
  const cron: Config = { ...CONFIG, internal: true, timeout: 60 };
  const clean = (): Namespace => ({
    namespace: "example-ns2",
    repo: { "message-create": { ...CONFIG }, "call-sweep": { ...cron } },
    manifest: { "call-sweep": ["cron:*/10 * * * *"] },
    listed: [
      { name: "message-create", status: "active" },
      { name: "call-sweep", status: "active" },
    ],
    held: {
      "message-create": [{ version: "3", cid: "QmA", status: "active" }],
      "call-sweep": [{ version: "4", cid: "QmB", status: "active" }],
    },
    deployed: {
      "message-create": deployedAs("message-create", "QmA", CONFIG),
      "call-sweep": deployedAs("call-sweep", "QmB", cron),
    },
    triggers: {
      "message-create": [],
      "call-sweep": [{ kind: "cron", what: "*/10 * * * *", enabled: true }],
    },
    built: {
      "message-create": { sha256: "sha-QmA", stale: false },
      "call-sweep": { sha256: "sha-QmB", stale: false },
    },
    sharedStale: [],
    secrets: {
      read: ["HELIUS_API_KEY", "STORAGE_NS_API_KEY"],
      held: ["HELIUS_API_KEY", "STORAGE_NS_API_KEY"],
      optional: ["HELIUS_API_KEY"],
    },
    webrtc: { wanted: { require_admission: true }, held: { require_admission: true } },
    namespaceId: "devnet/example-ns",
    developmentOnly: { namespace: "devnet/example-ns", functions: {} },
  });

  it("finds nothing when the namespace is the repo", () => {
    expect(lib.judgeNamespace(clean())).toEqual([]);
  });

  it("names a secret a function reads that the namespace lacks, and one it holds that nothing reads", () => {
    const n = clean();
    n.secrets = {
      read: ["HELIUS_API_KEY", "STORAGE_NS_API_KEY"],
      held: ["HELIUS_API_KEY", "WALLET_LINK_KEY"],
      optional: ["HELIUS_API_KEY"],
    };
    // MUTATION: either loop removed — a namespace missing a secret, or holding
    // a removed function's, passes the guard.
    expect(lib.judgeNamespace(n)).toEqual([
      "STORAGE_NS_API_KEY: a function reads this secret, the namespace does not hold it",
      "WALLET_LINK_KEY: a secret the namespace holds, read by no function",
    ]);
  });

  it("an optional secret the namespace does not hold is its feature not configured, not a finding", () => {
    const n = clean();
    n.secrets = {
      read: ["HELIUS_API_KEY", "STORAGE_NS_API_KEY"],
      held: ["STORAGE_NS_API_KEY"],
      optional: ["HELIUS_API_KEY"],
    };
    // MUTATION: the optional list ignored — a namespace that runs without a wallet
    // key fails its guard for ever.
    expect(lib.judgeNamespace(n)).toEqual([]);
    // Never defaulted: no list given is an error, not "nothing is optional".
    n.secrets = { read: [], held: [] } as unknown as typeof n.secrets;
    expect(() => lib.judgeNamespace(n)).toThrow(/no optional list given/);
  });

  it("names rooms that admit what the repo says they must not", () => {
    // MUTATION: the WebRTC policy not judged — a namespace whose admission was
    // switched off lets anyone with a session into every Space's room.
    for (const held of [{ require_admission: false }, {}]) {
      const n = clean();
      n.webrtc.held = held;
      expect(lib.judgeNamespace(n)).toEqual([
        `webrtc: the namespace's rooms hold require_admission=${held.require_admission}, serverless/webrtc-policy.json says true (scripts/webrtc-policy.mjs)`,
      ]);
    }
  });

  it("names a function the repo no longer has, held inactive and hidden from the list", () => {
    const n = clean();
    n.held["wallet-link"] = [{ version: "4", cid: "QmW", status: "inactive" }];
    // MUTATION: judging only what `function list` shows — a hidden row passes.
    expect(lib.judgeNamespace(n)).toEqual([
      "wallet-link@4: held (inactive) though the repo no longer has it — a disabled version: enabling the function would run it again",
    ]);
  });

  it("names a listed function this repo does not have", () => {
    const n = clean();
    n.listed.push({ name: "secret-probe", status: "active" });
    n.held["secret-probe"] = [{ version: "1", cid: "QmP", status: "active" }];
    n.deployed["secret-probe"] = deployedAs("secret-probe", "QmP", CONFIG);
    n.triggers["secret-probe"] = [];
    // MUTATION: dropping the listed ⊆ repo check.
    expect(lib.judgeNamespace(n)).toEqual(
      expect.arrayContaining(["secret-probe: deployed, but no function of this repo"]),
    );
  });

  it("names a dev/diag/probe name even when the repo has it", () => {
    const n = clean();
    for (const name of ["diag-dump", "secret-probe2", "wipe-testing"]) {
      n.repo[name] = { ...CONFIG };
      n.listed.push({ name, status: "active" });
      n.held[name] = [{ version: "1", cid: "QmD", status: "active" }];
      n.deployed[name] = deployedAs(name, "QmD", CONFIG);
      n.triggers[name] = [];
      n.built![name] = { sha256: "sha-QmD", stale: false };
    }
    expect(lib.judgeNamespace(n)).toEqual([
      "diag-dump: a dev/diag/probe name is deployed",
      "secret-probe2: a dev/diag/probe name is deployed",
      "wipe-testing: a dev/diag/probe name is deployed",
    ]);
  });

  it("names a function of this repo that is not deployed", () => {
    const n = clean();
    n.listed = n.listed.filter(d => d.name !== "message-create");
    delete n.held["message-create"];
    expect(lib.judgeNamespace(n)).toEqual([
      "message-create: a function of this repo is not deployed",
    ]);
  });

  it("names a function of this repo held only as an inactive row", () => {
    const n = clean();
    n.listed = n.listed.filter(d => d.name !== "message-create");
    n.held["message-create"] = [{ version: "3", cid: "QmA", status: "inactive" }];
    expect(lib.judgeNamespace(n)).toEqual([
      "message-create: a function of this repo is not deployed",
      "message-create@3: held (inactive) not listed as active — a disabled version: enabling the function would run it again",
    ]);
  });

  it("names an older version that could run again, never one a deploy superseded", () => {
    const n = clean();
    n.held["message-create"].push({ version: "2", cid: "QmOld", status: "inactive" });
    // MUTATION: counting only active versions — the inactive one is enabled
    // and answers again.
    expect(lib.judgeNamespace(n)).toEqual([
      "message-create@2: held (inactive) beside the active version — a disabled version: enabling the function would run it again",
    ]);
    const redeployed = clean();
    redeployed.held["message-create"].push({ version: "1", cid: "QmOld", status: "superseded" });
    redeployed.held["message-create"].push({ version: "0", cid: "QmGone", status: "deleted" });
    // MUTATION: one version wanted — every redeploy on Orama 0.3 fails the
    // guard, for a row that is never invoked.
    expect(lib.judgeNamespace(redeployed)).toEqual([]);
  });

  it("names a deployed setting its function.yaml does not ask for", () => {
    const n = clean();
    n.deployed["call-sweep"].internal = false;
    n.deployed["message-create"].public = true;
    n.deployed["message-create"].timeout = 300;
    // MUTATION: dropping the config comparison — an internal cron target left callable.
    expect(lib.judgeNamespace(n)).toEqual([
      "call-sweep: deployed internal=false, function.yaml says true",
      "message-create: deployed public=true, function.yaml says false",
      "message-create: deployed timeout=300, function.yaml says 30",
    ]);
  });

  it("names a cron a redeploy dropped, one nobody listed, and one disabled", () => {
    const dropped = clean();
    dropped.triggers = { "message-create": [], "call-sweep": [] };
    // A dropped trigger is a finding of its own, named MISSING.
    expect(lib.judgeNamespace(dropped)).toEqual([
      "call-sweep: trigger cron:*/10 * * * * is MISSING — it does not run (a redeploy drops a function's triggers; pnpm deploy:triggers --network <network> --namespace <namespace> --only call-sweep)",
    ]);

    const extra = clean();
    extra.triggers["message-create"] = [{ kind: "pubsub", what: "messages:new", enabled: true }];
    expect(lib.judgeNamespace(extra)).toEqual([
      "message-create: trigger pubsub:messages:new is held, and serverless/triggers.json does not list it",
    ]);

    const off = clean();
    off.triggers["call-sweep"][0].enabled = false;
    // MUTATION: ignoring ENABLED — a disabled cron fires nothing.
    expect(lib.judgeNamespace(off)).toEqual([
      "call-sweep: trigger cron:*/10 * * * * (disabled) is held, and serverless/triggers.json does not list it",
      "call-sweep: trigger cron:*/10 * * * * is MISSING — it does not run (a redeploy drops a function's triggers; pnpm deploy:triggers --network <network> --namespace <namespace> --only call-sweep)",
    ]);
  });

  it("with --builds, names a deployed wasm that is not the one built here", () => {
    const n = clean();
    n.built!["message-create"] = { sha256: "sha-local", stale: false };
    expect(lib.judgeNamespace(n)).toEqual([
      "message-create: deployed sha256 sha-QmA, built here sha-local",
    ]);
  });

  it("with --builds, names a build its source moved past, and says whether it is what runs", () => {
    const same = clean();
    same.built!["message-create"] = { sha256: "sha-QmA", stale: true };
    // MUTATION: comparing the hash only — a matching but stale build passes.
    expect(lib.judgeNamespace(same)).toEqual([
      "message-create: its source changed after the local build (deployed = that build)",
    ]);
    const other = clean();
    other.built!["message-create"] = { sha256: "sha-local", stale: true };
    expect(lib.judgeNamespace(other)).toEqual([
      "message-create: its source changed after the local build (deployed sha-QmA is not that build either)",
    ]);
    const unnamed = clean();
    unnamed.built!["message-create"] = { sha256: "sha-local", stale: true };
    unnamed.deployed["message-create"].wasmSha256 = null;
    expect(lib.judgeNamespace(unnamed)).toEqual([
      "message-create: its source changed after the local build (what runs is not compared)",
    ]);
  });

  it("with --builds, says a build the gateway names no hash for as not compared — neither equal nor different", () => {
    const n = clean();
    n.built!["message-create"] = { sha256: "sha-local", stale: false };
    n.deployed["message-create"].wasmSha256 = null;
    // MUTATION: comparing null with the local hash — every function on Orama
    // 0.3 reads as a different build (180 findings).
    expect(lib.judgeNamespace(n)).toEqual([]);
    // MUTATION: dropping it — the run says OK as if the builds were compared.
    expect(lib.uncomparedBuilds(n)).toEqual(["message-create"]);
    expect(lib.uncomparedBuilds(clean())).toEqual([]);
    expect(lib.uncomparedBuilds({ ...n, built: undefined })).toEqual([]);
  });

  it("with --builds, names a change to the shared package once", () => {
    const n = clean();
    n.sharedStale = ["call-sweep", "message-create"];
    // MUTATION: dropping it — every function built before the change passes.
    expect(lib.judgeNamespace(n)).toEqual([
      "oramahost: changed after the local build of 2 function(s) — rebuild them before comparing (call-sweep, message-create)",
    ]);
  });

  it("with --builds, names a function with no local build", () => {
    const n = clean();
    n.built!["message-create"] = { missing: true };
    expect(lib.judgeNamespace(n)).toEqual(["message-create: no local build to compare"]);
    expect(lib.uncomparedBuilds(n)).toEqual([]);
  });

  it("without --builds, compares no builds", () => {
    expect(lib.judgeNamespace({ ...clean(), built: undefined, sharedStale: undefined })).toEqual(
      [],
    );
  });

  it("judges what the version rows say: a deleted row of a removed function is named", () => {
    // The rows as the gateway answers them, through the parser into the judge —
    // the one call that replaced `list`, `versions` and `get` per function.
    const rows = lib.parseFunctionRows(
      {
        count: 4,
        functions: [
          row({
            name: "message-create",
            namespace: "example-ns2",
            version: 3,
            wasm_cid: "QmA",
            is_internal: false,
            timeout_seconds: 30,
            wasm_sha256: "sha-QmA",
          }),
          row({
            name: "message-create",
            namespace: "example-ns2",
            version: 2,
            wasm_cid: "QmOld",
            is_internal: false,
            timeout_seconds: 30,
            status: "superseded",
          }),
          row({
            name: "call-sweep",
            namespace: "example-ns2",
            version: 4,
            wasm_cid: "QmB",
            wasm_sha256: "sha-QmB",
          }),
          row({
            name: "wallet-link",
            namespace: "example-ns2",
            version: 4,
            wasm_cid: "QmW",
            status: "deleted",
          }),
        ],
      },
      "example-ns2",
    );
    const n = { ...clean(), listed: rows.listed, held: rows.held, deployed: rows.deployed };
    expect(lib.judgeNamespace(n)).toEqual([
      "wallet-link@4: held (deleted) though the repo no longer has it — deleted, not invocable; kept until Orama purges it",
    ]);
    // MUTATION: `listed` taken from every row, not the active ones — a deleted
    // row would read as a deployed function.
    expect(rows.listed.map(d => d.name)).toEqual(["call-sweep", "message-create"]);
  });
});

describe("names never deployed", () => {
  it("covers dev, diag and probe names, and no function of this repo", () => {
    // The deploy path (deploy-all-functions) refuses these before any upload.
    for (const name of [
      "dev-wipe-namespace",
      "dev-query-events",
      "secret-probe",
      "diag-dump",
      "wipe-debug",
    ]) {
      expect(lib.FORBIDDEN_NAME.test(name)).toBe(true);
    }
    const repo = Object.keys(lib.readRepo(ROOT));
    expect(repo.filter(name => lib.FORBIDDEN_NAME.test(name))).toEqual([]);
  });
});

describe("the manifest, judged on its own", () => {
  it("refuses a trigger on a function a client can call", () => {
    // MUTATION: dropping the internal check.
    expect(
      lib.judgeRepo({
        repo: { "message-create": { ...CONFIG } },
        manifest: { "message-create": ["pubsub:x"] },
      }),
    ).toEqual(["message-create: has a trigger but is not internal: true"]);
  });

  it("refuses a function that does not exist, a malformed entry and a duplicate", () => {
    const internal = { a: { ...CONFIG, internal: true } };
    expect(lib.judgeRepo({ repo: {}, manifest: { gone: ["cron:* * * * *"] } })).toEqual([
      "gone: in triggers.json but no function of this repo",
    ]);
    expect(
      lib.judgeRepo({ repo: internal, manifest: { a: ["cron:*/10", "crn:0 * * * *"] } }),
    ).toEqual([
      'a: "cron:*/10" is not cron:<schedule> or pubsub:<topic>',
      'a: "crn:0 * * * *" is not cron:<schedule> or pubsub:<topic>',
    ]);
    expect(lib.judgeRepo({ repo: internal, manifest: { a: ["pubsub:t", "pubsub:t"] } })).toEqual([
      "a: a trigger is listed twice",
    ]);
  });

  it("holds for this repo's own manifest", () => {
    const repo = lib.readRepo(ROOT);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const manifest: Manifest = require("../../serverless/triggers.json");
    expect(Object.keys(repo).length).toBeGreaterThan(100);
    expect(Object.keys(manifest).length).toBeGreaterThan(10);
    expect(lib.judgeRepo({ repo, manifest })).toEqual([]);
  });
});

describe("planning a namespace's triggers from the manifest", () => {
  const t = (id: string, kind: string, what: string, enabled = true) => ({
    id,
    kind,
    what,
    enabled,
  });

  it("adds what is missing and deletes what is not listed", () => {
    const plan = lib.planTriggers({
      manifest: { a: ["cron:0 * * * *"], b: ["pubsub:t"] },
      deployed: ["a", "b", "c"],
      triggers: { a: [], b: [t("1", "pubsub", "t")], c: [t("2", "pubsub", "u")] },
    });
    expect(plan).toEqual({
      add: [{ name: "a", key: "cron:0 * * * *" }],
      remove: [{ name: "c", id: "2", key: "pubsub:u" }],
    });
  });

  it("deletes a duplicate and keeps one", () => {
    const plan = lib.planTriggers({
      manifest: { b: ["pubsub:t"] },
      deployed: ["b"],
      triggers: { b: [t("1", "pubsub", "t"), t("2", "pubsub", "t")] },
    });
    // MUTATION: keeping every match — the CLI does not dedupe, so a re-run doubled a push.
    expect(plan).toEqual({ add: [], remove: [{ name: "b", id: "2", key: "pubsub:t" }] });
  });

  it("replaces a disabled trigger", () => {
    const plan = lib.planTriggers({
      manifest: { a: ["cron:0 * * * *"] },
      deployed: ["a"],
      triggers: { a: [t("1", "cron", "0 * * * *", false)] },
    });
    expect(plan).toEqual({
      add: [{ name: "a", key: "cron:0 * * * *" }],
      remove: [{ name: "a", id: "1", key: "cron:0 * * * * (disabled)" }],
    });
  });
});

describe("what goes into a function's WASM", () => {
  it("leaves out a file built only off wasip1, and nothing else", () => {
    // MUTATION: every .go file counted — a change to oramahost's test stand-ins
    // (raw_host.go) reads as 171 stale builds.
    expect(lib.leavesWasmOut("//go:build !wasip1\n\n// stand-ins\npackage oramahost\n")).toBe(true);
    expect(lib.leavesWasmOut("//go:build wasip1\npackage oramahost\n")).toBe(false);
    // A constraint not read whole is taken as building in: a change is never missed.
    expect(lib.leavesWasmOut("//go:build !wasip1 && !js\npackage oramahost\n")).toBe(false);
    expect(lib.leavesWasmOut("package main\n//go:build !wasip1\n")).toBe(false);
    expect(
      lib.leavesWasmOut(
        require("node:fs").readFileSync(
          require("node:path").join(
            __dirname,
            "..",
            "..",
            "serverless",
            "oramahost",
            "raw_host.go",
          ),
          "utf8",
        ),
      ),
    ).toBe(true);
  });
});

describe("a deploy that sends only what changed", () => {
  const runs = (over: Partial<Deployed> = {}): Deployed => ({
    ...deployedAs("message-create", "QmA", CONFIG),
    wasmSha256: "sha-A",
    ...over,
  });

  it("leaves a function that runs this build with these settings", () => {
    expect(lib.deployReason({ sha256: "sha-A", config: CONFIG, deployed: runs() })).toBeNull();
  });

  it("sends each change, by name", () => {
    // MUTATION: a missing function skipped — a new function never reaches
    // the namespace.
    expect(lib.deployReason({ sha256: "sha-A", config: CONFIG, deployed: null })).toBe(
      "not deployed",
    );
    // MUTATION: an unnamed hash read as equal — what runs is never compared,
    // and an old build stays.
    expect(
      lib.deployReason({ sha256: "sha-A", config: CONFIG, deployed: runs({ wasmSha256: null }) }),
    ).toBe("the gateway names no hash of what runs");
    expect(lib.deployReason({ sha256: "sha-B", config: CONFIG, deployed: runs() })).toBe(
      "the build differs from what runs",
    );
    // MUTATION: settings not compared — a timeout raised in function.yaml
    // with an unchanged build never reaches the namespace.
    expect(
      lib.deployReason({ sha256: "sha-A", config: { ...CONFIG, timeout: 60 }, deployed: runs() }),
    ).toBe("function.yaml changed timeout");
    expect(
      lib.deployReason({ sha256: "sha-A", config: CONFIG, deployed: runs({ status: "inactive" }) }),
    ).toBe("deployed inactive, not active");
  });
});

// The router's socket opens on a door capability
// (`ws_auth: capability`), and the guard holds the namespace to it like any
// other setting — a redeploy that dropped it would close every door without a
// word, and a router that took doors the yaml does not say would open them.
describe("ws_auth: the door socket's setting", () => {
  const cron: Config = { ...CONFIG, internal: true, timeout: 60 };
  const clean = (): Namespace => ({
    namespace: "example-ns2",
    repo: { "message-create": { ...CONFIG }, "call-sweep": { ...cron } },
    manifest: { "call-sweep": ["cron:*/10 * * * *"] },
    listed: [
      { name: "message-create", status: "active" },
      { name: "call-sweep", status: "active" },
    ],
    held: {
      "message-create": [{ version: "3", cid: "QmA", status: "active" }],
      "call-sweep": [{ version: "4", cid: "QmB", status: "active" }],
    },
    deployed: {
      "message-create": deployedAs("message-create", "QmA", CONFIG),
      "call-sweep": deployedAs("call-sweep", "QmB", cron),
    },
    triggers: {
      "message-create": [],
      "call-sweep": [{ kind: "cron", what: "*/10 * * * *", enabled: true }],
    },
    built: {
      "message-create": { sha256: "sha-QmA", stale: false },
      "call-sweep": { sha256: "sha-QmB", stale: false },
    },
    sharedStale: [],
    secrets: {
      read: ["HELIUS_API_KEY", "STORAGE_NS_API_KEY"],
      held: ["HELIUS_API_KEY", "STORAGE_NS_API_KEY"],
      optional: ["HELIUS_API_KEY"],
    },
    webrtc: { wanted: { require_admission: true }, held: { require_admission: true } },
    namespaceId: "devnet/example-ns",
    developmentOnly: { namespace: "devnet/example-ns", functions: {} },
  });

  it("reads the yaml's ws_auth, and refuses a value Orama would refuse", () => {
    expect(lib.readConfig("name: x\nws_auth: capability\n").wsAuth).toBe("capability");
    expect(lib.readConfig("name: x\n").wsAuth).toBe("");
    // MUTATION: an unknown value read as credential-only.
    expect(() => lib.readConfig("name: x\nws_auth: capabilities\n")).toThrow(/ws_auth/);
  });

  it("reads the deployed ws_auth: absent is credential-only, any other an error", () => {
    const get = (extra: Record<string, unknown>) => ({ ...JSON.parse(GET), ...extra });
    expect(lib.deployedOf(get({ ws_auth: "capability" })).wsAuth).toBe("capability");
    expect(lib.deployedOf(get({})).wsAuth).toBe("");
    expect(() => lib.deployedOf(get({ ws_auth: "x" }))).toThrow(/could not read ws_auth/);
  });

  it("names a deployed ws_auth that is not the yaml's, both ways, and sends the function", () => {
    const n = clean();
    n.repo["message-create"] = { ...CONFIG, wsAuth: "capability" };
    // MUTATION: ws_auth left out of the compared fields — the router redeployed
    // without it passes, and every door is refused at the upgrade.
    expect(lib.judgeNamespace(n)).toEqual([
      "message-create: deployed ws_auth=, function.yaml says capability",
    ]);
    const m = clean();
    m.deployed["message-create"] = { ...m.deployed["message-create"], wsAuth: "capability" };
    expect(lib.judgeNamespace(m)).toEqual([
      "message-create: deployed ws_auth=capability, function.yaml says ",
    ]);
    const runs = { ...deployedAs("message-create", "QmA", CONFIG), wasmSha256: "sha-A" };
    expect(
      lib.deployReason({
        sha256: "sha-A",
        config: { ...CONFIG, wsAuth: "capability" },
        deployed: runs,
      }),
    ).toBe("function.yaml changed ws_auth");
  });

  it("this repo: the router alone takes capabilities", () => {
    const repo = lib.readRepo(ROOT);
    expect(Object.keys(repo).filter(n => repo[n].wsAuth !== "")).toEqual(["rpc-router"]);
    expect(repo["rpc-router"].wsAuth).toBe("capability");
  });
});

// What a function's invocation records keep is a setting of its function.yaml like any other, and the guard
// holds the namespace to it: a redeploy that dropped it would keep the
// anonymous plane's records for the engine's 7 days, and one that said `full`
// would put every caller's wallet beside the millisecond.
describe("invocation_log: what the records keep", () => {
  const get = (extra: Record<string, unknown>) => ({ ...JSON.parse(GET), ...extra });

  it("reads the yaml's mode and retention", () => {
    const c = lib.readConfig(
      "name: x\ninvocation_log: minimal\ninvocation_log_retention_days: 1\n",
    );
    expect([c.invocationLog, c.invocationLogRetentionDays]).toEqual(["minimal", 1]);
    expect(lib.readConfig("name: x\n").invocationLog).toBe("");
  });

  it("reads the deployed ones: absent is unset, anything else an error", () => {
    expect(lib.deployedOf(get({ invocation_log: "off" })).invocationLog).toBe("off");
    expect(lib.deployedOf(get({})).invocationLog).toBe("");
    expect(
      lib.deployedOf(get({ invocation_log_retention_days: 1 })).invocationLogRetentionDays,
    ).toBe(1);
    // MUTATION: an unknown mode read as unset — a function the gateway logs in
    // a way this does not know passes as the default.
    expect(() => lib.deployedOf(get({ invocation_log: "verbose" }))).toThrow(/invocation_log/);
    expect(() => lib.deployedOf(get({ invocation_log_retention_days: 0 }))).toThrow(
      /invocation_log_retention_days/,
    );
  });

  it("names a deployed mode or retention that is not the yaml's", () => {
    const cron: Config = { ...CONFIG, internal: true, timeout: 60 };
    const n: Namespace = {
      namespace: "example-ns2",
      repo: { "call-sweep": { ...cron, invocationLogRetentionDays: 1 } },
      manifest: { "call-sweep": ["cron:*/10 * * * *"] },
      listed: [{ name: "call-sweep", status: "active" }],
      held: { "call-sweep": [{ version: "4", cid: "QmB", status: "active" }] },
      deployed: {
        "call-sweep": deployedAs("call-sweep", "QmB", { ...cron, invocationLog: "full" }),
      },
      triggers: { "call-sweep": [{ kind: "cron", what: "*/10 * * * *", enabled: true }] },
      built: { "call-sweep": { sha256: "sha-QmB", stale: false } },
      sharedStale: [],
      secrets: { read: [], held: [], optional: [] },
      webrtc: { wanted: { require_admission: true }, held: { require_admission: true } },
      namespaceId: "devnet/example-ns",
      developmentOnly: { namespace: "devnet/example-ns", functions: {} },
    };
    const findings = lib.judgeNamespace(n).join("\n");
    // MUTATION: the two fields left out of CONFIG_FIELDS — the namespace keeps
    // what an old deploy set, and nobody is told.
    expect(findings).toMatch(
      /call-sweep: deployed invocation_log=full, function\.yaml says minimal/,
    );
    expect(findings).toMatch(
      /call-sweep: deployed invocation_log_retention_days=7, function\.yaml says 1/,
    );
  });
});
