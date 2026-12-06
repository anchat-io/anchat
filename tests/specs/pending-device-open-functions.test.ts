/**
 * Which functions a pending device reaches (the
 * namespace device policy `function`), and which may admit one.
 *
 * Under that policy a device beyond an account's first signs in to a restricted
 * session at the gateway: it reaches the functions deployed with
 * `open_to_pending_devices: true` and nothing else. Two sets are therefore held
 * against the code that already names them, so neither can drift:
 *
 *   OPEN      the functions with the flag. They are exactly the calls the router
 *             lets a pending device make (`oh.OpOpenToPendingDevice`, the AnChat
 *             side of the same question) plus the router that carries them. A
 *             function opened without the router's list naming it is a function
 *             a pending session can reach and AnChat never decided on; one on the
 *             list without the flag is a join or recovery step the gateway
 *             refuses before the router sees it.
 *   ADMITTERS the functions that may call `approve_device` (through
 *             GatewaySession.Admit). The gateway does not judge whether an
 *             approval is deserved: an open function that approves without
 *             AnChat's own proof admits any holder of the seed. Each admitter
 *             below runs that proof (a committed roster, a completed recovery)
 *             first; a new one is a deliberate edit of this list.
 *
 * Bug-838 closes with the same two sets: an HTTP-invoked function is refused to
 * a pending session by the gateway unless it is OPEN, so no function that
 * returns the account's server-side state may be open and direct at once.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SERVERLESS = join(ROOT, "serverless");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require("../../scripts/deploy-guard-lib.cjs") as {
  readRepo(root: string): Record<string, { openToPendingDevices: boolean; invocableBy: string[] }>;
  readConfig(yaml: string): { openToPendingDevices: boolean };
  readDirect(root: string): Record<string, string>;
  deployedOf(row: unknown): { openToPendingDevices: boolean };
};

/**
 * The ONE direct function a pending session reaches. A new phone's sign-in asks
 * it right after the gateway gave the restricted session (WalletAuthService.
 * getUserByWallet), before any router call: without it the account is never
 * found and the join never starts. It answers for the caller's own wallet only
 * and returns the profile row, nothing the account holds.
 */
const DIRECT_OPEN = ["user-find-by-wallet"];

/** The ops `oh.OpOpenToPendingDevice` returns true for, as the functions they name. */
function opsOpenToPendingDevices(): string[] {
  const src = readFileSync(join(SERVERLESS, "oramahost", "devicestanding.go"), "utf8");
  const fn = /func OpOpenToPendingDevice\(op string\) bool \{([\s\S]*?)\n\}/.exec(src);
  if (!fn) throw new Error("OpOpenToPendingDevice not found in devicestanding.go");
  const ops = [...fn[1].matchAll(/"([a-z]+\.[a-z-]+)"/g)].map(m => m[1]);
  if (ops.length === 0) throw new Error("OpOpenToPendingDevice names no op");
  // The router's own mapping (rpc-router opToHandlerName): dots become hyphens.
  return ops.map(op => op.replace(/\./g, "-")).sort();
}

describe("the functions open to a pending device", () => {
  const repo = lib.readRepo(ROOT);
  const open = Object.keys(repo)
    .filter(n => repo[n].openToPendingDevices)
    .sort();

  it("are the router, exactly the calls the router lets a pending device make, and the sign-in's one direct call", () => {
    // MUTATION: open_to_pending_devices on any other function, or off on one of these.
    expect(open).toEqual(["rpc-router", ...opsOpenToPendingDevices(), ...DIRECT_OPEN].sort());
  });

  it("reach nothing else directly: each handler is behind the router, only the sign-in's call is direct", () => {
    const direct = lib.readDirect(ROOT);
    for (const name of DIRECT_OPEN) {
      // Direct on purpose, with its reason on the file.
      expect(name in direct).toBe(true);
    }
    for (const name of open.filter(n => n !== "rpc-router" && !DIRECT_OPEN.includes(n))) {
      // A handler reachable by a pending device over the gateway's own route
      // would skip the router's gate; behind the router it is refused 403
      // FUNCTION_NOT_DIRECTLY_INVOCABLE.
      expect({ name, behind: repo[name].invocableBy }).toEqual({
        name,
        behind: ["rpc-router"],
      });
      expect(name in direct).toBe(false);
    }
  });

  it("do not include a function that serves the account's server-side state to anyone", () => {
    // Sync.backfill, user.snapshot, users.reconcile and user.finalize
    // are HTTP-invoked. With the policy on, the gateway refuses a
    // pending session everywhere except these functions, so none of them may
    // be among them: that refusal IS the fix.
    for (const name of [
      "sync-backfill",
      "user-snapshot",
      "users-reconcile",
      "user-finalize",
      // The account publishing its own sealed intro records.
      "directory-publish",
      "profile-publish",
      "profile-fetch",
      // The own-device keyring is the account's key material: a device
      // that has not been approved must not read it, and a join requester's
      // admin list is no concern of a pending device.
      "keyring-fetch",
      "keyring-publish",
      // The profile-root escrow: a recovering device whose recovery the owner may
      // still cancel must leave with nothing.
      "profile-escrow-fetch",
      "join-request-admins",
      "username-set",
      "sync-deltas",
      "roster-publish",
      "device-approve",
      "device-revoke",
      "device-bind",
    ]) {
      expect({ name, open: repo[name].openToPendingDevices }).toEqual({ name, open: false });
    }
  });

  it("are read from function.yaml as the gateway stores them", () => {
    expect(lib.readConfig("name: x\nopen_to_pending_devices: true\n").openToPendingDevices).toBe(
      true,
    );
    expect(lib.readConfig("name: x\n").openToPendingDevices).toBe(false);
    expect(lib.readConfig("name: x\n# open_to_pending_devices: true\n").openToPendingDevices).toBe(
      false,
    );
    expect(lib.deployedOf({ name: "x" }).openToPendingDevices).toBe(false);
    expect(lib.deployedOf({ name: "x", open_to_pending_devices: true }).openToPendingDevices).toBe(
      true,
    );
    expect(() => lib.deployedOf({ name: "x", open_to_pending_devices: "yes" })).toThrow(
      /open_to_pending_devices/,
    );
  });
});

describe("the functions that may admit a session at the gateway", () => {
  /** Every serverless function whose source can reach approve_device / deny_device. */
  const callers = (pattern: RegExp): string[] =>
    readdirSync(SERVERLESS, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name !== "oramahost")
      .filter(d => {
        try {
          return pattern.test(readFileSync(join(SERVERLESS, d.name, "function.go"), "utf8"));
        } catch {
          return false;
        }
      })
      .map(d => d.name)
      .sort();

  it("are four, each after AnChat's own proof had committed", () => {
    // device-approve: the roster that lists the device, co-signed by an active
    // device after the code was compared. recovery-complete: the 24 hours served
    // with no cancel, the roster R and I_acct signed. join-status and
    // recovery-status: the same admission, asked again by the session it is for,
    // so the answer "approved"/"completed" is never ahead of the gateway.
    // MUTATION: a new function (or one of the open ones) that calls Admit().
    expect(callers(/\.Admit\(\)|ApproveSessionDevice\(/)).toEqual([
      "device-approve",
      "device-join-status",
      "recovery-complete",
      "recovery-status",
    ]);
  });

  it("are the only ones, and denial belongs to the refusals", () => {
    expect(callers(/\.Deny\(\)|DenySessionDevice\(/)).toEqual(["device-deny", "recovery-cancel"]);
  });

  it("never approve the caller: a session is admitted from the row that recorded it", () => {
    // The caller of device-approve is the approving device, and the caller of
    // recovery-complete is any session of the account's seed. Neither is the
    // session whose device asked.
    for (const name of ["device-approve", "recovery-complete"]) {
      const src = readFileSync(join(SERVERLESS, name, "function.go"), "utf8");
      expect(src).toContain("GatewaySession()");
      expect(src).not.toContain("CallerGatewaySession");
      expect(src).not.toContain("CallerDeviceID");
    }
  });

  it("record the session only from the gateway's own word, in the two requests", () => {
    for (const name of ["device-join-request", "recovery-start"]) {
      const src = readFileSync(join(SERVERLESS, name, "function.go"), "utf8");
      expect(src).toContain("oh.CallerGatewaySession()");
    }
  });
});
