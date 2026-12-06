/**
 * The group log's functions as they are configured: which are
 * public, which go through the router, the prune cron (which deletes no log),
 * and the one place each names its VOPRF implementation.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SERVERLESS = join(__dirname, "..", "..", "serverless");
const read = (...p: string[]) => readFileSync(join(SERVERLESS, ...p), "utf8");

const TOKEN_PAID = [
  "group-log-create",
  "group-log-append",
  "group-log-read",
  "group-log-slot-index",
  "group-log-slot-get",
  "group-log-slot-put",
  "group-log-box-put",
  "group-log-box-index",
  "group-log-box-get",
];
const PUBLIC = [...TOKEN_PAID, "group-index-get", "group-index-prune"];

describe("the group log's functions", () => {
  const direct = JSON.parse(read("direct-invocable.json")) as Record<string, string>;
  const triggers = JSON.parse(read("triggers.json")) as Record<string, string[]>;

  it.each(PUBLIC)("%s is public, called with no session, listed as direct", fn => {
    const yaml = read(fn, "function.yaml");
    expect(yaml).toMatch(/^public: true$/m);
    // MUTATION: invocable_by on a public function — Orama refuses the deploy,
    // and the anonymous caller could not reach it anyway.
    expect(yaml).not.toMatch(/^invocable_by:/m);
    expect(yaml).not.toMatch(/^internal:/m);
    expect(direct[fn]).toMatch(/^anonymous by design: the signature is the credential/);
    // No caller exists: a function that asked for one would refuse everyone.
    expect(read(fn, "function.go")).not.toMatch(/RequireFinishedCaller|CallerUserID|JwtSubject/);
  });

  it.each(["group-index-put", "log-issue"])(
    "%s is the router's, for a finished account, not open to a pending device",
    fn => {
      const yaml = read(fn, "function.yaml");
      expect(yaml).toMatch(/^invocable_by: \[rpc-router\]$/m);
      expect(yaml).not.toMatch(/^public: true$/m);
      // MUTATION: open to a pending device — a stolen phone's pending session
      // fills the index or draws the device's daily tokens.
      expect(yaml).not.toMatch(/open_to_pending_devices/);
      expect(read(fn, "function.go")).toContain("oh.RequireFinishedCaller()");
      expect(direct[fn]).toBeUndefined();
    },
  );

  it("log-issue issues per device, from the session's own standing device", () => {
    expect(read("log-issue", "function.go")).toContain("oh.RequireOwnActiveDevice(caller)");
  });

  it("the prune is an internal hourly cron, and the cron that deleted idle logs is gone", () => {
    expect(read("group-log-prune", "function.yaml")).toMatch(/^internal: true$/m);
    expect(triggers["group-log-prune"]).toEqual(["cron:23 * * * *"]);
    // MUTATION: the hygiene cron back — a group whose members were away 90 days is dropped.
    expect(existsSync(join(SERVERLESS, "group-log-hygiene"))).toBe(false);
    expect(Object.keys(triggers).filter(fn => fn.startsWith("group-log"))).toEqual([
      "group-log-prune",
    ]);
  });

  it("every token-paid function names its VOPRF implementation in one identical file", () => {
    const first = read(TOKEN_PAID[0], "glogcrypto.go");
    expect(first).toMatch(/^var glogCrypto oh\.GlogPrimitives = /m);
    // MUTATION: one function's adapter drifting from the others — a token one
    // function redeems, another refuses.
    for (const fn of TOKEN_PAID) {
      expect({ fn, same: read(fn, "glogcrypto.go") === first }).toEqual({ fn, same: true });
      expect({
        fn,
        same: read(fn, "glogcrypto_test.go") === read(TOKEN_PAID[0], "glogcrypto_test.go"),
      }).toEqual({
        fn,
        same: true,
      });
    }
  });
});
