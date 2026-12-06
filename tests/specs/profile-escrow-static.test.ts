/**
 * Who touches the profile-root escrow, read from the sources.
 *
 *  - `profile_escrows` is READ by exactly `profile-escrow-fetch`, WRITTEN by exactly
 *    `profile-publish` (through `oramahost.EscrowUpsertOp`), and DELETED by exactly the two
 *    account deleters (`account-vanish`, `prune-pending-users`);
 *  - the op is not open to a pending device (a recovering one included);
 *  - the device's restore path writes nothing of the contacts' trust (   verifications stay
 * lost; the contacts' "verify again" banner comes from the recovery's
 *    roster change, not from the profile).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SERVERLESS = join(ROOT, "serverless");

function goSources(dir: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "migrations" || name === "node_modules") continue;
      out.push(...goSources(p));
    } else if (name.endsWith(".go") && !name.endsWith("_test.go") && !name.endsWith("support.go")) {
      out.push({ path: p.slice(SERVERLESS.length + 1), text: readFileSync(p, "utf8") });
    }
  }
  return out;
}

const sources = goSources(SERVERLESS);
const touching = (re: RegExp) =>
  sources
    .filter(s => re.test(s.text))
    .map(s => s.path.split("/")[0])
    .sort();

describe("the escrow table has one reader, one writer, two deleters", () => {
  it("is read by profile-escrow-fetch alone", () => {
    // MUTATION: a second reader — a relation path to the escrow.
    expect(touching(/FROM\s+profile_escrows|JOIN\s+profile_escrows/)).toEqual([
      "account-vanish",
      "profile-escrow-fetch",
      "prune-pending-users",
    ]);
    // Every FROM that is not a DELETE's, and every JOIN: the reads.
    expect(touching(/(?<!DELETE )FROM\s+profile_escrows|JOIN\s+profile_escrows/)).toEqual([
      "profile-escrow-fetch",
    ]);
  });

  it("is written by profile-publish alone, through EscrowUpsertOp", () => {
    expect(touching(/INSERT INTO profile_escrows/)).toEqual(["oramahost"]);
    expect(touching(/EscrowUpsertOp\(/).filter(d => d !== "oramahost")).toEqual([
      "profile-publish",
    ]);
  });

  it("is deleted with the account by the two account deleters alone", () => {
    expect(touching(/DELETE FROM profile_escrows/)).toEqual([
      "account-vanish",
      "prune-pending-users",
    ]);
  });

  it("profile-escrow-fetch is behind the router and not open to a pending device", () => {
    const yaml = readFileSync(join(SERVERLESS, "profile-escrow-fetch", "function.yaml"), "utf8");
    expect(yaml).toMatch(/invocable_by: \[rpc-router\]/);
    expect(yaml).not.toMatch(/open_to_pending_devices:\s*true/);
    const fn = readFileSync(join(SERVERLESS, "profile-escrow-fetch", "function.go"), "utf8");
    // MUTATION: RequireActiveDevice dropped.
    expect(fn).toMatch(/oh\.RequireActiveDevice\(caller, device\)/);
    expect(fn).toMatch(/oh\.RequireFinishedCaller\(\)/);
    const standing = readFileSync(join(SERVERLESS, "oramahost", "devicestanding.go"), "utf8");
    expect(standing).not.toMatch(/"profile\.escrow-fetch"/);
  });
});

describe("the restore writes nothing of the contacts' trust", () => {
  it("neither ProfileEscrow nor the restore in ProfileDistribution touches peer trust", () => {
    for (const f of [
      "src/infrastructure/profile/ProfileEscrow.ts",
      "src/infrastructure/profile/ProfileDistribution.ts",
      "src/data/crypto/v2/profileEscrow.ts",
    ]) {
      const text = readFileSync(join(ROOT, f), "utf8");
      // MUTATION: a restore that marks contacts verified again — a thief's recovery would carry
      // the owner's verifications.
      expect({
        f,
        touches: /peer_trust|PeerTrustRepository|peerTrustRepo|markVerified/.test(text),
      }).toEqual({
        f,
        touches: false,
      });
    }
  });
});
