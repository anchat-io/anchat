/**
 * jar-signature — that every entry of a release AAB is signed by its one
 * signer (scripts/release-check.mjs, after keytool has named that signer and
 * its certificate has been held to the expected one).
 *
 * `jarsigner -verify -strict` is the check, but an Android signing certificate
 * is self-signed: with the default trust store there is no chain to build, and
 * -strict refuses every release AAB ("PKIX path building failed"). So the
 * signer's certificate is taken from the AAB, held to the expected digest once
 * more, and made the ONLY trust anchor of a temporary trust store for that one
 * run: -strict then passes only when every entry is signed by exactly it.
 */

const { spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

/** The certificate SHA-256 in a keytool listing, lowercase hex without colons, or null. */
function keytoolDigest(listing) {
  const m = /SHA256:\s*([0-9A-F]{2}(?::[0-9A-F]{2}){31})\b/i.exec(listing ?? "");
  return m ? m[1].replaceAll(":", "").toLowerCase() : null;
}

function defaultRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.error) throw new Error(`could not run ${cmd} (${r.error.message})`);
  return r;
}

/**
 * Why `jarsigner -verify -strict` refuses `file` when the certificate of
 * SHA-256 `digest` is the only one it trusts, or null.
 */
function strictSignatureProblem(file, digest, run = defaultRun) {
  const tmp = mkdtempSync(join(tmpdir(), "release-check-trust-"));
  try {
    const pem = run("keytool", ["-printcert", "-rfc", "-jarfile", file]);
    if (pem.status !== 0) return `keytool gives no certificate: ${pem.stdout.trim()}`;
    const cert = join(tmp, "signer.pem");
    writeFileSync(cert, pem.stdout);
    const seen = keytoolDigest(run("keytool", ["-printcert", "-file", cert]).stdout);
    if (!digest || seen !== digest) {
      return "the signer's certificate is not the one its listing names";
    }
    // A trust store of one public certificate: its password protects nothing
    // (keytool wants six characters at least).
    const store = [
      "-keystore",
      join(tmp, "trust.p12"),
      "-storetype",
      "PKCS12",
      "-storepass",
      "trust-anchor",
    ];
    const add = run("keytool", [
      "-importcert",
      "-noprompt",
      "-alias",
      "signer",
      "-file",
      cert,
      ...store,
    ]);
    if (add.status !== 0) return `keytool cannot trust the signer: ${add.stdout.trim()}`;
    const verify = run("jarsigner", ["-verify", "-strict", ...store, file]);
    if (verify.status !== 0) {
      return `jarsigner -verify -strict refuses it: ${`${verify.stdout}${verify.stderr}`.trim()}`;
    }
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { keytoolDigest, strictSignatureProblem };
