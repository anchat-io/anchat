/**
 * Where secrets-sync and env-pull read their values from (scripts/secret-source-lib.cjs):
 * exactly one source named on the command line — a dotenv file kept outside the
 * repository, or an Infisical environment whose project is named, never defaulted —
 * and the dotenv form they read, which names a line and never shows a value.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Source = { kind: "file"; path: string } | { kind: "infisical"; env: string; project: string };
const lib: {
  INFISICAL_FOLDERS: Record<string, string>;
  USAGE: string;
  parseSource(argv: string[], env: Record<string, string | undefined>): Source;
  isInside(root: string, path: string): boolean;
  parseDotenv(text: string): Map<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require("../../scripts/secret-source-lib.cjs");

const ROOT = join(__dirname, "..", "..");

describe("the source on the command line", () => {
  it("a file, by its path", () => {
    expect(lib.parseSource(["--from-file", "/vault/ns.env"], {})).toEqual({
      kind: "file",
      path: "/vault/ns.env",
    });
  });

  it("an Infisical environment, with its project from the flag or the environment", () => {
    expect(
      lib.parseSource(["--from", "infisical:dev", "--infisical-project", "proj-1"], {}),
    ).toEqual({ kind: "infisical", env: "dev", project: "proj-1" });
    expect(
      lib.parseSource(["--from", "infisical:dev"], { INFISICAL_PROJECT_ID: "proj-2" }),
    ).toEqual({ kind: "infisical", env: "dev", project: "proj-2" });
  });

  it("no source is a refusal that names both options", () => {
    // MUTATION: a default source — a stranger's sync reads our vault, or nothing.
    expect(() => lib.parseSource([], {})).toThrow(`a source is required: ${lib.USAGE}`);
    expect(lib.USAGE).toContain("--from-file <path>");
    expect(lib.USAGE).toContain("--from infisical:<env>");
  });

  it("refuses Infisical with no project: there is no default project", () => {
    // MUTATION: the project left to the CLI — it reads whichever .infisical.yaml is there.
    expect(() => lib.parseSource(["--from", "infisical:dev"], {})).toThrow(/needs the project/);
    expect(() =>
      lib.parseSource(["--from", "infisical:dev"], { INFISICAL_PROJECT_ID: "" }),
    ).toThrow(/needs the project/);
  });

  it("refuses two sources, a half-named one, and the old --from <env>", () => {
    const cases: Array<[string[], RegExp]> = [
      [["--from-file", "/a", "--from", "infisical:dev"], /one source only/],
      [["--from", "dev"], /--from takes infisical:<env>/],
      [["--from", "infisical:"], /needs an environment slug/],
      [["--from-file"], /--from-file needs a value/],
      [["--from-file", "--dry-run"], /--from-file needs a value/],
      [["--from-file", "/a", "--infisical-project", "p"], /goes with --from infisical/],
      [["--infisical-project", "p"], /without --from infisical/],
      [["--from-file", "/a", "--from-file", "/b"], /given twice/],
      [["--from", "infisical:dev", "--infisical-project", "a b"], /not an id/],
    ];
    for (const [argv, want] of cases) {
      expect(() => lib.parseSource(argv, { INFISICAL_PROJECT_ID: "p" })).toThrow(want);
    }
  });

  it("names Infisical's folder for each reader", () => {
    expect(lib.INFISICAL_FOLDERS).toEqual({
      functions: "/functions",
      app: "/app",
      android: "/android",
    });
  });
});

describe("a secrets file outside the repository", () => {
  it("is inside when it is the root or below it, not when beside it", () => {
    expect(lib.isInside("/r/repo", "/r/repo/.env.ns")).toBe(true);
    expect(lib.isInside("/r/repo", "/r/repo")).toBe(true);
    expect(lib.isInside("/r/repo", "/r/repo/a/b/c.env")).toBe(true);
    // MUTATION: a prefix test — /r/repo-secrets reads as inside /r/repo.
    expect(lib.isInside("/r/repo", "/r/repo-secrets/ns.env")).toBe(false);
    expect(lib.isInside("/r/repo", "/r/ns.env")).toBe(false);
    expect(lib.isInside("/r/repo", "/r/..repo/ns.env")).toBe(false);
  });
});

describe("the dotenv form", () => {
  it("reads comments, blanks, empty, unquoted, and quoted values with line breaks", () => {
    const m = lib.parseDotenv(
      [
        "# a comment",
        "",
        "A=0123abcd",
        "EMPTY=",
        "LIST=[]",
        'PEM="-----BEGIN PRIVATE KEY-----',
        "MIGT",
        '-----END PRIVATE KEY-----"',
        'JSON="{\\"type\\":\\"service_account\\",\\"k\\":\\"a\\\\nb\\"}"',
        "LIT='a\"b'",
        "URL=https://ns-example.invalid   ",
        "",
      ].join("\n"),
    );
    expect([...m]).toEqual([
      ["A", "0123abcd"],
      ["EMPTY", ""],
      ["LIST", "[]"],
      ["PEM", "-----BEGIN PRIVATE KEY-----\nMIGT\n-----END PRIVATE KEY-----"],
      ["JSON", '{"type":"service_account","k":"a\\nb"}'],
      ["LIT", 'a"b'],
      ["URL", "https://ns-example.invalid"],
    ]);
  });

  it("refuses what it cannot read for sure, naming the line, never the value", () => {
    const cases: Array<[string, RegExp]> = [
      ["export A=SECRETVALUE", /line 1 is not NAME=value/],
      ["a=SECRETVALUE", /line 1 is not NAME=value/],
      ["A = SECRETVALUE", /line 1 is not NAME=value/],
      ["A=SECRETVALUE\nA=SECRETVALUE", /A is given twice \(line 2\)/],
      ["A=SECRET # VALUE", /A: an unquoted value with #/],
      ["A= SECRETVALUE", /A: a space after =/],
      ['A="SECRETVALUE', /A: the quote opened on line 1 is never closed/],
      ['A="SECRET"VALUE', /A: text after the closing quote/],
      ['A="SECRET\\tVALUE"', /A: an escape other than/],
    ];
    for (const [text, want] of cases) {
      let message = "";
      try {
        lib.parseDotenv(text);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(want);
      // MUTATION: the line quoted in the error — a secret in the terminal.
      expect(message).not.toContain("SECRET");
    }
  });
});

describe("the scripts", () => {
  const run = (script: string, args: string[]) =>
    spawnSync(process.execPath, [join(ROOT, "scripts", script), ...args], {
      encoding: "utf8",
      env: { ...process.env, INFISICAL_PROJECT_ID: "" },
    });

  it.each(["secrets-sync.mjs", "env-pull.mjs"])(
    "%s refuses with no source before it asks the CLI anything",
    script => {
      const out = run(script, ["--network", "example-net", "--namespace", "example"]);
      // MUTATION: the source read after the target — a run with no source needs a
      // signed-in CLI just to be told what it forgot.
      expect(out.status).toBe(2);
      expect(out.stderr).toContain(`a source is required: ${lib.USAGE}`);
    },
  );

  it("env-pull and secrets-sync read their source through secret-source.mjs, and never name a project", () => {
    for (const script of ["secrets-sync.mjs", "env-pull.mjs"]) {
      const text = readFileSync(join(ROOT, "scripts", script), "utf8");
      expect(text).toContain('from "./secret-source.mjs"');
      expect(text).not.toContain('"infisical"');
      expect(text).not.toMatch(/projectId=|"--project"/);
    }
    // A file in the repository is refused before it is read.
    const gatherer = readFileSync(join(ROOT, "scripts", "secret-source.mjs"), "utf8");
    expect(gatherer.indexOf("lib.isInside(")).toBeGreaterThan(-1);
    expect(gatherer.indexOf("lib.isInside(")).toBeLessThan(gatherer.indexOf("readFileSync(path"));
  });
});
