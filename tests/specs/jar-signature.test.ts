/**
 * The AAB's whole-file signature check (scripts/jar-signature.cjs): jarsigner
 * -strict with the signer's certificate as its only trust anchor. Android
 * signing certificates are self-signed, so with the default trust store
 * -strict refuses every release AAB; trusting the one expected certificate
 * makes it pass exactly when every entry is signed by that certificate.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* eslint-disable @typescript-eslint/no-require-imports -- the scripts are CommonJS, as they load each other */
const jar = require("../../scripts/jar-signature.cjs") as {
  keytoolDigest(listing: string): string | null;
  strictSignatureProblem(file: string, digest: string | null): string | null;
};
/* eslint-enable @typescript-eslint/no-require-imports */

describe("keytoolDigest", () => {
  it("reads the SHA-256 as lowercase hex, or null", () => {
    const hex = "AB:".repeat(31) + "CD";
    expect(jar.keytoolDigest(`Signer #1:\n\t SHA256: ${hex}\n`)).toBe("ab".repeat(31) + "cd");
    expect(jar.keytoolDigest("SHA1: AB:CD")).toBeNull();
    expect(jar.keytoolDigest("")).toBeNull();
  });
});

// keytool and jarsigner are a JDK's. A machine without one cannot build Android at
// all; there these runs are skipped, named, and the pure helper above still runs.
const HAS_JDK =
  spawnSync("keytool", ["-help"]).error === undefined &&
  spawnSync("jarsigner", ["-help"]).error === undefined;
if (!HAS_JDK) console.warn("jar-signature: no keytool/jarsigner on PATH; the runs are skipped");

(HAS_JDK ? describe : describe.skip)("strictSignatureProblem", () => {
  let dir: string;
  const PASS = "jar-signature-spec";
  const store = (name: string) => [
    "-keystore",
    join(dir, `${name}.p12`),
    "-storetype",
    "PKCS12",
    "-storepass",
    PASS,
  ];

  /** A self-signed key, as every Android signing key is; returns its digest. */
  function key(name: string): string {
    execFileSync(
      "keytool",
      [
        "-genkeypair",
        ...store(name),
        "-alias",
        name,
        "-keyalg",
        "EC",
        "-groupname",
        "secp256r1",
        "-dname",
        `CN=${name}`,
        "-validity",
        "2",
      ],
      { stdio: "ignore" },
    );
    const listing = execFileSync("keytool", ["-list", "-v", ...store(name), "-alias", name], {
      encoding: "utf8",
    });
    return jar.keytoolDigest(listing)!;
  }

  /** A small zip of `entries`, made by python's zipfile (no JDK `jar` needed). */
  function zip(file: string, entries: Record<string, string>) {
    execFileSync("python3", [
      "-I",
      "-c",
      "import sys,zipfile,json\nz=zipfile.ZipFile(sys.argv[1],'a')\n[z.writestr(k,v) for k,v in json.loads(sys.argv[2]).items()]\nz.close()",
      file,
      JSON.stringify(entries),
    ]);
  }

  function sign(file: string, name: string) {
    execFileSync("jarsigner", [...store(name), file, name], { stdio: "ignore" });
  }

  let a: string;
  let b: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "jar-signature-spec-"));
    a = key("a");
    b = key("b");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("passes a bundle every entry of which its one signer signed", () => {
    const file = join(dir, "good.aab");
    zip(file, { "base/manifest/AndroidManifest.xml": "<manifest/>", "base/dex/classes.dex": "x" });
    sign(file, "a");
    // MUTATION: -strict with the default trust store — every release AAB refused.
    expect(jar.strictSignatureProblem(file, a)).toBeNull();
  });

  it("refuses a signer other than the one expected", () => {
    const file = join(dir, "other.aab");
    zip(file, { "base/x": "x" });
    sign(file, "a");
    // MUTATION: the certificate trusted without being held to the digest.
    expect(jar.strictSignatureProblem(file, b)).toBe(
      "the signer's certificate is not the one its listing names",
    );
    expect(jar.strictSignatureProblem(file, null)).toBe(
      "the signer's certificate is not the one its listing names",
    );
  });

  it("refuses an entry added after signing", () => {
    const file = join(dir, "tampered.aab");
    zip(file, { "base/x": "x" });
    sign(file, "a");
    zip(file, { "base/added.dex": "injected" });
    // MUTATION: -strict dropped — an unsigned entry passes.
    expect(jar.strictSignatureProblem(file, a)).toMatch(/^jarsigner -verify -strict refuses it/);
  });

  it("refuses an unsigned bundle", () => {
    const file = join(dir, "unsigned.aab");
    zip(file, { "base/x": "x" });
    expect(jar.strictSignatureProblem(file, a)).toMatch(
      /^keytool gives no certificate|not the one/,
    );
  });

  it("leaves no trust store behind", () => {
    const before = spawnSync("ls", [tmpdir()], { encoding: "utf8" }).stdout.match(
      /release-check-trust-/g,
    )?.length;
    const file = join(dir, "clean.aab");
    zip(file, { "base/x": "x" });
    sign(file, "a");
    jar.strictSignatureProblem(file, a);
    const after = spawnSync("ls", [tmpdir()], { encoding: "utf8" }).stdout.match(
      /release-check-trust-/g,
    )?.length;
    expect(after).toBe(before);
  });
});
