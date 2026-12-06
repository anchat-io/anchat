/**
 * What `enforce` lets through with no credential.
 *
 * The gateway's attestation judges every function invocation, except a call
 * over HTTP that carries NO credential to a function its namespace deployed
 * `public` and not `internal` (Orama 0.4.7+, `publicInvokeWithoutCredential` in
 * `core/pkg/gateway/attestation_middleware.go`: `fn.IsPublic && !fn.IsInternal`,
 * read from the function's stored config, on `/v1/invoke/<ns>/<fn>`). That is
 * why `scripts/attest-policy-lib.cjs` no longer refuses `enforce` while the
 * credential-less calls exist. The exemption holds only while every function
 * the app (or the iOS extension) calls with no credential IS public and not
 * internal, and is reached over that HTTP route: a function that is not would be
 * refused ATTESTATION_REQUIRED under enforce with nothing to attest, silently.
 * This spec holds that precondition.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

/** Every function the app calls with no credential, and why it has none. */
const CREDENTIAL_LESS = [
  // The group log: the private group's server never sees a session.
  "group-log-create",
  "group-log-append",
  "group-log-read",
  "group-log-slot-index",
  "group-log-slot-get",
  "group-log-slot-put",
  "group-log-box-put",
  "group-log-box-index",
  "group-log-box-get",
  "group-index-get",
  "group-index-prune",
  // The private lookup: who looks up whom is never paired with a session.
  "directory-evaluate",
  "directory-find",
  // A Forget's self-removal, sent after the account is erased.
  "device-revoke-self",
  // The QR device link, before the new phone has any account.
  "link-relay",
  // The notification extension and the wake reader, which hold no session.
  "mailbox-peek",
  // Signup, before a session exists.
  "username-check",
];

/**
 * The source files that send a call with no session (`withoutSession: true`),
 * each reviewed for the functions it names above. A new one is added here with
 * its functions, or enforce would refuse it.
 */
const SENDERS = [
  "src/core/use-cases/deviceLink/linkRelay.ts",
  "src/core/use-cases/directory/privateLookup.ts",
  "src/features/settings/services/owedSelfRevoke.ts",
  "src/infrastructure/deviceLink/linkRelayRpc.ts",
  "src/infrastructure/directory/directoryWiring.ts",
  "src/infrastructure/grouplog/rpcTransport.ts",
  "src/infrastructure/grouplog/rpcWireShapes.ts",
  "src/infrastructure/grouplog/transport.ts",
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe("credential-less calls stay outside attestation under enforce", () => {
  it.each(CREDENTIAL_LESS)("%s is deployed public and not internal", fn => {
    const yaml = read("serverless", fn, "function.yaml");
    // MUTATION: `public: true` dropped from one — the gateway judges its
    // credential-less call, and enforce refuses it ATTESTATION_REQUIRED.
    expect(yaml).toMatch(/^public: true$/m);
    expect(yaml).not.toMatch(/^internal: true$/m);
  });

  it("every file that sends with no session is one reviewed here", () => {
    const found = sourceFiles(join(ROOT, "src"))
      .filter(p => readFileSync(p, "utf8").includes("withoutSession: true"))
      .map(p => relative(ROOT, p))
      .sort();
    expect(found).toEqual([...SENDERS].sort());
  });

  it("a call with no session carries no credential, on the route the gateway exempts", () => {
    const rpc = read("src", "auth", "authRpc.ts");
    // The route Orama's `InvokedFunction` reads the function from.
    expect(rpc).toMatch(/\/v1\/invoke\/\$\{ENV\.NAMESPACE\}\/\$\{handler\}/);
    // No token is looked for or attached: a credential (even a stale one)
    // makes the gateway judge the call.
    expect(rpc).toMatch(
      /let token: string \| undefined = opts\.withoutSession \? undefined : \(opts\.bearerToken \?\? undefined\);/,
    );
    expect(rpc).toMatch(/if \(!token && !opts\.withoutSession\) \{/);
    expect(read("src", "infrastructure", "notify", "peekUrl.ts")).toMatch(
      /\/v1\/invoke\/\$\{ENV\.NAMESPACE\}\/mailbox-peek/,
    );
    // The iOS extension's peek sends no Authorization header.
    expect(read("native", "ios-nse", "MailboxPeek.swift")).not.toMatch(/Authorization/);
  });
});
