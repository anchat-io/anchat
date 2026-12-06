/**
 * The App Store Connect API key of the iOS release steps (scripts/asc-key.cjs):
 * its three variables are checked without a value reaching a message, the
 * private key never reaches a child's environment, and its temporary file is
 * gone after the run, a killed run's at the next start.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

type Key = { keyId: string; issuer: string; path: string; close(): void };
/* eslint-disable @typescript-eslint/no-require-imports -- the scripts are CommonJS, as they load each other */
const asc = require("../../scripts/asc-key.cjs") as {
  ASC_KEY_DIR_PREFIX: string;
  ascKeyProblems(env: Record<string, string | undefined>): string[];
  withoutAscKey(env: Record<string, string>): Record<string, string>;
  xcodebuildAuthArgs(key: Key): string[];
  altoolAuthArgs(key: Key): string[];
  sweepStaleKeyDirs(dir: string, kill: (pid: number, sig: number) => void): string[];
};
/* eslint-enable @typescript-eslint/no-require-imports */

// Split so no scanner reads a private key here: the body is a stand-in.
const P8 = `-----BEGIN ${"PRIVATE KEY"}-----\nnot-a-key\n-----END ${"PRIVATE KEY"}-----`;
const GOOD = {
  ASC_API_KEY_ID: "AB12CD34EF",
  ASC_API_ISSUER_ID: "57246542-96fe-1a63-e053-0824d011072a",
  ASC_API_KEY_P8: P8,
};

describe("scripts/asc-key.cjs", () => {
  it("takes the three variables, and names what is wrong without its value", () => {
    expect(asc.ascKeyProblems(GOOD)).toEqual([]);
    expect(asc.ascKeyProblems({ ...GOOD, ASC_API_KEY_P8: `\n${P8}\n` })).toEqual([]);
    expect(asc.ascKeyProblems({})).toEqual([
      "ASC_API_KEY_ID is not set",
      "ASC_API_ISSUER_ID is not set",
      "ASC_API_KEY_P8 is not set",
    ]);
    const bad = asc.ascKeyProblems({
      ASC_API_KEY_ID: "secret-id",
      ASC_API_ISSUER_ID: "secret-issuer",
      ASC_API_KEY_P8: "secret-p8",
    });
    expect(bad).toEqual([
      "ASC_API_KEY_ID is not ten letters and digits",
      "ASC_API_ISSUER_ID is not a UUID",
      "ASC_API_KEY_P8 is not a .p8 private key (BEGIN/END PRIVATE KEY lines)",
    ]);
    // MUTATION: a value quoted in a message — it lands in a build log.
    expect(bad.join(" ")).not.toMatch(/secret/);
  });

  it("keeps the private key out of a child's environment, and only it", () => {
    expect(asc.withoutAscKey({ PATH: "/bin", ...GOOD })).toEqual({
      PATH: "/bin",
      ASC_API_KEY_ID: GOOD.ASC_API_KEY_ID,
      ASC_API_ISSUER_ID: GOOD.ASC_API_ISSUER_ID,
    });
  });

  it("signs xcodebuild and altool in with the key file", () => {
    const key = {
      keyId: "AB12CD34EF",
      issuer: "ISSUER",
      path: "/t/AuthKey_AB12CD34EF.p8",
      close() {},
    };
    expect(asc.xcodebuildAuthArgs(key)).toEqual([
      "-authenticationKeyPath",
      "/t/AuthKey_AB12CD34EF.p8",
      "-authenticationKeyID",
      "AB12CD34EF",
      "-authenticationKeyIssuerID",
      "ISSUER",
    ]);
    expect(asc.altoolAuthArgs(key)).toEqual([
      "--api-key",
      "AB12CD34EF",
      "--api-issuer",
      "ISSUER",
      "--p8-file-path",
      "/t/AuthKey_AB12CD34EF.p8",
    ]);
  });

  describe("the key file", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "asc-key-test-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /** Opens the key in a child process, which reports what it saw and then exits as told. */
    function openIn(how: "exit" | "fail" | "throw", env: Record<string, string> = GOOD) {
      const code = `
        const fs = require("node:fs");
        const asc = require(${JSON.stringify(join(ROOT, "scripts/asc-key.cjs"))});
        let key;
        try { key = asc.openAscKey(process.env, { dir: ${JSON.stringify(dir)} }); }
        catch (e) { console.log(JSON.stringify({ error: e.message })); process.exit(2); }
        console.log(JSON.stringify({
          path: key.path,
          mode: (fs.statSync(key.path).mode & 0o777).toString(8),
          body: fs.readFileSync(key.path, "utf8"),
          envHasP8: "ASC_API_KEY_P8" in process.env,
        }));
        if (${JSON.stringify(how)} === "fail") process.exit(1);
        if (${JSON.stringify(how)} === "throw") throw new Error("a step failed");
      `;
      const r = spawnSync(process.execPath, ["-e", code], {
        env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", ...env },
        encoding: "utf8",
      });
      return { status: r.status, seen: JSON.parse(r.stdout.trim().split("\n")[0]) };
    }

    it.each(["exit", "fail", "throw"] as const)(
      "is 0600, holds the key, and is gone after the run (%s)",
      how => {
        const { seen } = openIn(how);
        expect(seen.mode).toBe("600");
        expect(seen.body).toBe(`${P8}\n`);
        expect(seen.path).toMatch(/\/AuthKey_AB12CD34EF\.p8$/);
        // MUTATION: the variable left in the environment — every child inherits it.
        expect(seen.envHasP8).toBe(false);
        // MUTATION: the "exit" listener removed — a failed step leaves the key on disk.
        expect(existsSync(seen.path)).toBe(false);
        expect(readdirSync(dir)).toEqual([]);
      },
    );

    it("writes nothing when a variable is wrong", () => {
      const { status, seen } = openIn("exit", { ...GOOD, ASC_API_KEY_P8: "nope" });
      expect(status).toBe(2);
      expect(seen.error).toMatch(/ASC_API_KEY_P8 is not a \.p8 private key/);
      expect(readdirSync(dir)).toEqual([]);
    });

    it("deletes what a killed run left, and nothing of a run still going", () => {
      const dead = join(dir, `${asc.ASC_KEY_DIR_PREFIX}dead`);
      const alive = join(dir, `${asc.ASC_KEY_DIR_PREFIX}alive`);
      const nopid = join(dir, `${asc.ASC_KEY_DIR_PREFIX}nopid`);
      const other = join(dir, "someone-else");
      for (const d of [dead, alive, nopid, other]) mkdirSync(d);
      writeFileSync(join(dead, "pid"), "111");
      writeFileSync(join(alive, "pid"), "222");
      writeFileSync(join(other, "pid"), "111");
      const kill = (pid: number) => {
        if (pid !== 222) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      };
      expect(asc.sweepStaleKeyDirs(dir, kill).sort()).toEqual(
        [`${asc.ASC_KEY_DIR_PREFIX}dead`, `${asc.ASC_KEY_DIR_PREFIX}nopid`].sort(),
      );
      expect(existsSync(alive) && statSync(alive).isDirectory()).toBe(true);
      expect(existsSync(other)).toBe(true);
      expect(existsSync(dead) || existsSync(nopid)).toBe(false);
    });
  });
});
