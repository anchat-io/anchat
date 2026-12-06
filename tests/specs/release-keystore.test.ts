/**
 * scripts/android-keystore.mjs: hands one Android build the keystore its
 * variant and channel must be signed with (scripts/release-lib.cjs
 * `signingExpectation`), as files that live as long as the build, the password
 * in a 0600 properties file and in no environment, deleted on every way out
 * (a refusal, the build's end, Ctrl-C) and at the next start after a kill.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
/* eslint-disable @typescript-eslint/no-require-imports -- the scripts are CommonJS, as they load each other */
const lib = require("../../scripts/release-lib.cjs") as {
  keytoolDigest(listing: string): string | null;
  javaPropertiesText(values: Record<string, string>): string;
  withoutKeystoreEnv(env: Record<string, string>): Record<string, string>;
  pidAlive(pid: number | null, kill: (pid: number, sig: number) => void): boolean;
};
/* eslint-enable @typescript-eslint/no-require-imports */
// The example overlay's (tests/env.ts): fake digests, the shape of a real one.
const OVERLAY = process.env.ANCHAT_CONFIG_DIR!;
const policy = JSON.parse(readFileSync(join(OVERLAY, "attestation-policy.json"), "utf8"));
const SHA = (c: string) => c.repeat(64);

// The script runs keytool (a JDK's). A machine without one cannot build Android at
// all; there the script's runs are skipped, named, and the pure helpers below still run.
const HAS_KEYTOOL = spawnSync("keytool", ["-help"]).error === undefined;
if (!HAS_KEYTOOL)
  console.warn("release-keystore: no keytool on PATH; the script's runs are skipped");

(HAS_KEYTOOL ? describe : describe.skip)("scripts/android-keystore.mjs", () => {
  let dir: string;
  const KEY_PASSWORD = "release-spec-password";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "release-keystore-spec-"));
    execFileSync(
      "keytool",
      [
        "-genkeypair",
        "-keystore",
        join(dir, "k.p12"),
        "-storetype",
        "PKCS12",
        "-alias",
        "spec",
        "-keyalg",
        "EC",
        "-groupname",
        "secp256r1",
        "-dname",
        "CN=spec",
        "-validity",
        "2",
        "-storepass",
        KEY_PASSWORD,
      ],
      { stdio: "ignore" },
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function digestOfTestKey() {
    const listing = execFileSync(
      "keytool",
      [
        "-list",
        "-v",
        "-keystore",
        join(dir, "k.p12"),
        "-alias",
        "spec",
        "-storepass",
        KEY_PASSWORD,
      ],
      { encoding: "utf8" },
    );
    return lib.keytoolDigest(listing)!;
  }

  /** The script and its libraries in a root of their own, with the policy given. */
  function root(devDigests: string[]) {
    const r = mkdtempSync(join(dir, "root-"));
    mkdirSync(join(r, "scripts"));
    mkdirSync(join(r, "overlay"));
    for (const f of [
      "android-keystore.mjs",
      "release-lib.cjs",
      "orama-network.cjs",
      "deployment-config.cjs",
      "deployment-args.cjs",
      "app-identity.cjs",
      "asc-key.cjs",
    ]) {
      copyFileSync(join(ROOT, "scripts", f), join(r, "scripts", f));
    }
    const p = JSON.parse(JSON.stringify(policy));
    p.development.android.signing_cert_digests = devDigests;
    writeFileSync(join(r, "overlay/attestation-policy.json"), JSON.stringify(p));
    copyFileSync(join(OVERLAY, "release-signing.json"), join(r, "overlay/release-signing.json"));
    return r;
  }

  function run(r: string, args: string[], withKey = true) {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "",
      NODE_PATH: join(ROOT, "node_modules"),
      TMPDIR: dir,
      ANCHAT_CONFIG_DIR: join(r, "overlay"),
    };
    if (withKey) {
      env.ANDROID_KEYSTORE_B64 = readFileSync(join(dir, "k.p12")).toString("base64");
      env.ANDROID_KEYSTORE_PASSWORD = KEY_PASSWORD;
      env.ANDROID_KEY_ALIAS = "spec";
    }
    const res = spawnSync(process.execPath, [join(r, "scripts/android-keystore.mjs"), ...args], {
      encoding: "utf8",
      env,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  const leftKeystores = () => readdirSync(dir).filter(name => name.startsWith("anchat-keystore-"));

  // The build: is its properties file there, private, and naming a keystore that is
  // there; and does any variable of its environment name or hold a keystore secret?
  const probe = [
    process.execPath,
    "-e",
    [
      "const fs=require('fs');",
      "const p=process.env.ANCHAT_KEYSTORE_PROPERTIES;",
      "const text=fs.readFileSync(p,'utf8');",
      "const store=/^storeFile=(.*)$/m.exec(text)[1];",
      "const leak=Object.entries(process.env).some(([k,v])=>/KEYSTORE_(B64|PASSWORD|FILE)|KEY_ALIAS/.test(k)||v.includes(process.argv[1]));",
      "console.log('probe', (fs.statSync(p).mode&0o777).toString(8), fs.existsSync(store), leak);",
    ].join(""),
    KEY_PASSWORD,
  ];

  it("requires the variant and the channel, with no default", () => {
    const r = root([SHA("a")]);
    for (const args of [
      ["--", ...probe],
      ["--variant", "development", "--", ...probe],
    ]) {
      const { status, out } = run(r, args);
      // MUTATION: a default variant — a production build checked against the dev policy.
      expect(status).toBe(2);
      expect(out).toContain(
        "--variant <development|production> and --channel <play|direct> are required",
      );
    }
    expect(run(r, ["--variant", "staging", "--channel", "direct", "--", ...probe]).out).toContain(
      "--variant must be one of development, production",
    );
  });

  it("names what it needs when the keystore is missing, and no vault", () => {
    const r = root([SHA("a")]);
    for (const channel of ["play", "direct"]) {
      const { status, out } = run(
        r,
        ["--variant", "production", "--channel", channel, "--", ...probe],
        false,
      );
      expect(status).toBe(2);
      expect(out).toContain(
        "exactly one of ANDROID_KEYSTORE_FILE (a keystore file outside the repository) or ANDROID_KEYSTORE_B64 must be set",
      );
      // MUTATION: our vault's command named — a stranger is told to run ours.
      expect(out).not.toMatch(/infisical|--projectId/);
    }
  });

  it("--debug hands the build the choice and no keystore, for a development build only", () => {
    const r = root([SHA("a")]);
    const echo = [
      process.execPath,
      "-e",
      "console.log('debug', process.env.ANCHAT_DEBUG_KEYSTORE, Object.keys(process.env).some(k => /KEYSTORE_(B64|PASSWORD|FILE|PROPERTIES)|KEY_ALIAS/.test(k)))",
    ];
    const { status, out } = run(r, ["--debug", "--", ...echo]);
    expect(status).toBe(0);
    // MUTATION: the keystore variables passed on to a debug build.
    expect(out).toContain("debug 1 false");
    expect(run(r, ["--debug", "--variant", "production", "--", ...echo]).status).toBe(2);
  });

  it("refuses a keystore its expectation does not name, deleting it, printing no secret", () => {
    const r = root([SHA("a")]);
    const { status, out } = run(r, [
      "--variant",
      "development",
      "--channel",
      "direct",
      "--",
      ...probe,
    ]);
    expect(status).toBe(2);
    expect(out).toContain(
      `the keystore for development direct: the certificate (${digestOfTestKey()}) is not one the development attestation policy`,
    );
    expect(out).not.toContain("probe");
    expect(out).not.toContain(KEY_PASSWORD);
    // MUTATION: the refusal before the delete — the keystore left in the temp directory.
    expect(leftKeystores()).toEqual([]);
    // The production Play upload is held to the upload key, not to the policy that admits this one.
    const admitted = root([digestOfTestKey()]);
    expect(
      run(admitted, ["--variant", "production", "--channel", "play", "--", ...probe]).out,
    ).toContain("is not one the Play upload key");
    expect(leftKeystores()).toEqual([]);
  });

  it("hands the build a private properties file alone, for the build's length", () => {
    const r = root([digestOfTestKey()]);
    const { status, out } = run(r, [
      "--variant",
      "development",
      "--channel",
      "direct",
      "--",
      ...probe,
    ]);
    expect(status).toBe(0);
    expect(out).toContain("[android-keystore] development direct: signing with");
    // MUTATION: the password back in the build's environment (Gradle's and Kotlin's
    // daemons hold it for hours, every child inherits it), or the file readable by others.
    expect(out).toContain("probe 600 true false");
    expect(out).not.toContain(KEY_PASSWORD);
    expect(leftKeystores()).toEqual([]);
  });

  it("deletes the keystore when the build is stopped, and a stopped run's leftovers next time", async () => {
    const r = root([digestOfTestKey()]);
    // A run killed outright left its directory: its pid is gone. A live run's is kept.
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    mkdirSync(join(dir, "anchat-keystore-dead"));
    writeFileSync(join(dir, "anchat-keystore-dead", "pid"), String(dead));
    mkdirSync(join(dir, "anchat-keystore-old"));
    mkdirSync(join(dir, "anchat-keystore-live"));
    writeFileSync(join(dir, "anchat-keystore-live", "pid"), String(process.pid));
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "",
      NODE_PATH: join(ROOT, "node_modules"),
      TMPDIR: dir,
      ANCHAT_CONFIG_DIR: join(r, "overlay"),
      ANDROID_KEYSTORE_B64: readFileSync(join(dir, "k.p12")).toString("base64"),
      ANDROID_KEYSTORE_PASSWORD: KEY_PASSWORD,
      ANDROID_KEY_ALIAS: "spec",
    };
    const child = spawn(
      process.execPath,
      [
        join(r, "scripts/android-keystore.mjs"),
        "--variant",
        "development",
        "--channel",
        "direct",
        "--",
        process.execPath,
        "-e",
        "console.log('building');setTimeout(()=>{},1500)",
      ],
      { env },
    );
    let out = "";
    child.stdout.on("data", d => {
      out += String(d);
      // Ctrl-C reaches this script while the build runs.
      if (String(d).includes("building")) child.kill("SIGINT");
    });
    child.stderr.on("data", d => (out += String(d)));
    const code = await new Promise<number | null>(done => child.on("close", c => done(c)));
    // MUTATION: no signal listener — the script dies at once and the keystore stays on disk.
    expect(code).not.toBe(0);
    expect(out).toContain("stopped by SIGINT; the keystore is deleted");
    expect(out).toContain("deleted a keystore a stopped build left (anchat-keystore-dead)");
    expect(leftKeystores().sort()).toEqual(["anchat-keystore-live"]);
    rmSync(join(dir, "anchat-keystore-live"), { recursive: true });
  });
});

describe("the keystore's helpers", () => {
  it("writes a properties file Java reads back as written", () => {
    expect(
      lib.javaPropertiesText({ storePassword: " a\\b=c:d#e!f\n\u00e9", keyAlias: "x y" }),
    ).toBe("storePassword=\\ a\\\\b\\=c\\:d\\#e\\!f\\n\\u00e9\nkeyAlias=x y\n");
  });

  it("takes every keystore variable out of a build's environment", () => {
    expect(
      Object.keys(
        lib.withoutKeystoreEnv({
          ANDROID_KEYSTORE_B64: "1",
          ANDROID_KEYSTORE_PASSWORD: "1",
          ANDROID_KEY_ALIAS: "1",
          ANCHAT_KEYSTORE_FILE: "1",
          ANCHAT_KEYSTORE_PASSWORD: "1",
          ANCHAT_KEY_ALIAS: "1",
          PATH: "1",
        }),
      ),
    ).toEqual(["PATH"]);
  });

  it("knows a live run from a stopped one", () => {
    const kill = (pid: number) => {
      if (pid !== 42) throw Object.assign(new Error("no"), { code: "ESRCH" });
    };
    expect(lib.pidAlive(42, kill)).toBe(true);
    expect(lib.pidAlive(43, kill)).toBe(false);
    expect(lib.pidAlive(null, kill)).toBe(false);
    expect(lib.pidAlive(NaN, kill)).toBe(false);
  });

  it("the Gradle signing config reads the properties file, never an environment password", () => {
    const plugin = read("plugins/withSigningKeystore.js");
    expect(plugin).toContain('System.getenv("ANCHAT_KEYSTORE_PROPERTIES")');
    // MUTATION: the password read from the environment again.
    expect(plugin).not.toMatch(/getenv\("ANCHAT_KEYSTORE_PASSWORD"\)|getenv\("ANCHAT_KEY_ALIAS"\)/);
    expect(plugin).toContain('storePassword anchatProps.getProperty("storePassword")');
  });
});
