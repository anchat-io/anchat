/**
 * Every build of the app, development and release, is made on a machine we
 * control, never by a hosted build service.
 *
 * Whoever builds the binary can change it before it is signed, and for an
 * end-to-end encrypted app the binary is everything. Development clients are
 * built with `expo run:*` (pnpm ios:dev, android:direct, android:play); Android
 * releases through scripts/android-keystore.mjs and Gradle, iOS releases as an
 * Xcode archive (scripts/release-build.mjs). An iOS release goes to Apple
 * through Apple's own uploader. A credentials.json or a keystore is never
 * committed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "../..");

const scripts = (): Record<string, string> =>
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts as Record<string, string>;

/** Every package script, script file and workflow, as [where, text]. */
function buildSources(): (readonly [string, string])[] {
  return [
    ...Object.entries(scripts()).map(([name, s]) => [`package.json:${name}`, s] as const),
    ...["scripts", ".github/workflows"].flatMap(dir =>
      readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter(e => e.isFile())
        .map(e => {
          const path = join(e.parentPath, e.name);
          return [path.slice(ROOT.length + 1), readFileSync(path, "utf8")] as const;
        }),
    ),
  ];
}

describe("build custody", () => {
  it("no hosted build configuration is in the repository", () => {
    // MUTATION: eas.json or .easignore back - a build a third party makes.
    expect([".easignore", "eas.json"].filter(f => existsSync(join(ROOT, f)))).toEqual([]);
  });

  it("no script builds, submits or configures through EAS", () => {
    // MUTATION: `eas build`, `eas submit` or `eas env:push` in a package script,
    // a script file or a workflow.
    const calling = buildSources().filter(([, text]) =>
      /\beas\s+(build|submit|env:|init|update)\b/.test(text),
    );
    expect(calling.map(([where]) => where)).toEqual([]);
    expect(Object.keys(scripts()).filter(name => name.startsWith("eas-build-"))).toEqual([]);
  });

  it("the development clients are built on this machine", () => {
    const s = scripts();
    // Not vacuous: the three development clients are there, each by `expo run`.
    expect(s["ios:dev"]).toMatch(/ANCHAT_CHANNEL=appstore[\s\S]*expo run:ios/);
    expect(s["android:direct"]).toMatch(/ANCHAT_CHANNEL=direct[\s\S]*expo run:android/);
    expect(s["android:play"]).toMatch(/ANCHAT_CHANNEL=play[\s\S]*expo run:android/);
  });

  it("an iOS release goes to Apple through Apple's uploader", () => {
    expect(scripts()["testflight:upload"]).toBe("node scripts/ios-upload.mjs");
  });

  describe("scripts/ios-upload.mjs runs Apple's uploader", () => {
    let dir: string;
    let ipa: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "ios-upload-"));
      ipa = join(dir, "App.ipa");
      writeFileSync(ipa, "not a real ipa");
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /**
     * Runs the script with a stub `xcrun` that records its argv, whether the key
     * file is there and whether the private key is in its environment, and exits
     * as told. The key file's directory is under `dir` (TMPDIR).
     */
    function run(validateExit: number) {
      const calls = join(dir, "calls.txt");
      const stub = join(dir, "xcrun");
      writeFileSync(
        stub,
        `#!/bin/sh\nkey=""; prev=""; for a in "$@"; do [ "$prev" = "--p8-file-path" ] && key="$a"; prev="$a"; done\n` +
          `[ -f "$key" ] && there=file || there=nofile\n` +
          `echo "$@ | $there | p8env=\${ASC_API_KEY_P8:+yes}" >> "${calls}"\n` +
          `case "$*" in *--validate-app*) exit ${validateExit};; esac\nexit 0\n`,
      );
      chmodSync(stub, 0o755);
      const r = spawnSync("node", [join(ROOT, "scripts/ios-upload.mjs"), ipa], {
        env: {
          NODE_ENV: "test",
          PATH: `${dir}:${process.env.PATH}`,
          TMPDIR: dir,
          ASC_API_KEY_ID: "AB12CD34EF",
          ASC_API_ISSUER_ID: "57246542-96fe-1a63-e053-0824d011072a",
          // Split so no scanner reads a private key here: the body is a stand-in.
          ASC_API_KEY_P8: `-----BEGIN ${"PRIVATE KEY"}-----\nnot-a-key\n-----END ${"PRIVATE KEY"}-----`,
        },
        encoding: "utf8",
      });
      let lines: string[] = [];
      try {
        lines = readFileSync(calls, "utf8").trim().split("\n");
      } catch {
        lines = [];
      }
      // The key's directory is random: name it once.
      const keyDirs = readdirSync(dir).filter(n => n.startsWith("anchat-asc-key-"));
      return {
        status: r.status,
        calls: lines.map(l => l.replace(/\/[^ ]*\/AuthKey_AB12CD34EF\.p8/g, "<key>")),
        keyDirs,
      };
    }

    const auth =
      "--api-key AB12CD34EF --api-issuer 57246542-96fe-1a63-e053-0824d011072a --p8-file-path <key>";

    it("validates, then uploads the same file, signed in with the key file", () => {
      const { status, calls, keyDirs } = run(0);
      expect(status).toBe(0);
      // MUTATION: the private key passed in altool's environment, or the file written after it runs.
      expect(calls).toEqual([
        `altool --validate-app -f ${ipa} ${auth} | file | p8env=`,
        `altool --upload-app -f ${ipa} ${auth} | file | p8env=`,
      ]);
      // MUTATION: the key file left behind after the upload.
      expect(keyDirs).toEqual([]);
    });

    it("never uploads what failed validation, and deletes the key", () => {
      // MUTATION: the exit on a failed step removed, or the two calls swapped.
      const { status, calls, keyDirs } = run(1);
      expect(status).toBe(1);
      expect(calls).toEqual([`altool --validate-app -f ${ipa} ${auth} | file | p8env=`]);
      expect(keyDirs).toEqual([]);
    });
  });

  it.each(["credentials.json", "release.keystore"])("%s is ignored by git", file => {
    // MUTATION: the .gitignore line removed, and a keystore or its password can be committed.
    expect(() => execFileSync("git", ["check-ignore", "-q", file], { cwd: ROOT })).not.toThrow();
  });
});
