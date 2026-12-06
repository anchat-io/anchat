/**
 * No profile key leaves this device without the
 * audience table having been asked, and no outbox row ever holds one.
 *
 * Three scans over `src/`, each of which a rewrite could break without a single
 * behavioural test noticing (a new caller that builds a grant "because it knows
 * the recipient"):
 *
 *   1. Where a grant is ENCODED — `encodeProfileGrant(` — the audience is asked
 *      in the same function, before it (readAudience in the owner's own
 *      reconcile and G2; the audience callback at the moment of sealing).
 *   2. Where a grant is QUEUED — an intent of kind profile.grant — is one place,
 *      and only from the reconcile that has iterated the audience.
 *   3. A queued row's intent holds no key: the payload builder names epoch/tier,
 *      want fields, a chunk index, and nothing that could be a secret.
 *
 * Mutation-checked: a copy of the scan over a source with the audience call
 * removed (below) reports it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const files = walk(SRC).map(p => ({ rel: relative(SRC, p), text: readFileSync(p, "utf8") }));

/** Call sites of `needle` as `{ rel, line, before }`, `before` being the 80 lines above. */
function sites(needle: RegExp, pool = files) {
  const out: Array<{ rel: string; line: number; before: string }> = [];
  for (const f of pool) {
    const lines = f.text.split("\n");
    lines.forEach((l, i) => {
      if (needle.test(l) && !/^\s*(\/\/|\*)/.test(l)) {
        out.push({
          rel: f.rel,
          line: i + 1,
          before: lines.slice(Math.max(0, i - 80), i).join("\n"),
        });
      }
    });
  }
  return out;
}

const ENCODE = /\bencodeProfileGrant\(/;
const ASKED = /\b(readAudience|audienceOf)\(/;
const QUEUE_GRANT = /intent:\s*\{\s*kind:\s*MAIL_KIND_PROFILE_GRANT/;

describe("a grant is encoded only after the audience was asked", () => {
  const encodeSites = sites(ENCODE).filter(s => !s.rel.startsWith("data/crypto/v2/profileGrant"));

  it("finds the call sites it guards (so the scan is not vacuous)", () => {
    expect(encodeSites.map(s => s.rel).sort()).toEqual([
      "infrastructure/profile/ProfileDistribution.ts",
      "infrastructure/profile/profileMail.ts",
    ]);
  });

  it("each asks the audience table in the 80 lines before it", () => {
    for (const s of encodeSites) {
      expect({ at: `${s.rel}:${s.line}`, asked: ASKED.test(s.before) }).toEqual({
        at: `${s.rel}:${s.line}`,
        asked: true,
      });
    }
  });

  it("MUTATION: the same scan reports a site whose audience call is gone", () => {
    const mutant = files
      .filter(f => f.rel === "infrastructure/profile/profileMail.ts")
      .map(f => ({ ...f, text: f.text.replace(/audienceOf\(/g, "somebodyElse(") }));
    const found = sites(ENCODE, mutant);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every(s => ASKED.test(s.before))).toBe(false);
  });
});

describe("a grant is queued in one place", () => {
  it("only ProfileDistribution queues a profile.grant, and only from grantAllDevices", () => {
    const queued = sites(QUEUE_GRANT);
    expect(queued.map(s => s.rel)).toEqual(["infrastructure/profile/ProfileDistribution.ts"]);
    const f = files.find(x => x.rel === "infrastructure/profile/ProfileDistribution.ts")!;
    const body = f.text.slice(f.text.indexOf("private async grantAllDevices"));
    expect(body.indexOf("MAIL_KIND_PROFILE_GRANT")).toBeGreaterThan(-1);
    // And grantAllDevices is reached from two places, each over what the audience gives: the
    // reconcile loop over audience.values(), and the people a join request of this device asked,
    // each looked up in the audience and kept only when the request is what put it there.
    const callers = sites(/\bawait this\.grantAllDevices\(/);
    expect(callers).toHaveLength(2);
    const lastLines = (before: string) => before.split("\n").slice(-16).join("\n");
    const loop = callers.filter(c =>
      /for \(const entry of audience\.values\(\)\)/.test(lastLines(c.before)),
    );
    const asked = callers.filter(
      c =>
        /\.map\(userId => audience\.get\(userId\)\)/.test(lastLines(c.before)) &&
        /e !== undefined && e\.askedByOwner/.test(lastLines(c.before)),
    );
    expect([loop.length, asked.length]).toEqual([1, 1]);
  });
});

describe("a queued row holds no key", () => {
  it("the payload builder names only epoch, tier, owner and held epoch (a root mail names nothing)", () => {
    const f = files.find(x => x.rel === "infrastructure/profile/profileMail.ts")!;
    const start = f.text.indexOf("export function mailPayload");
    const body = f.text.slice(start, f.text.indexOf("\n}\n", start));
    const keys = [...new Set([...body.matchAll(/profile\.(\w+)\s*=/g)].map(m => m[1]))].sort();
    // `recorded_at`: the time of the grant record a row stands for, not a key.
    // `pair_code`: the flag `true` on a root mail owed for the pair code alone, never
    // the code — the code and its seq are read from the settings row when the row is sealed.
    expect(keys).toEqual([
      "epoch",
      "epoch_held",
      "owner_user_id",
      "pair_code",
      "recorded_at",
      "tier",
    ]);
    expect(body).toMatch(/profile\.pair_code = true;/);
    expect(body).not.toMatch(/\b(key|root|secret|seed)\b\s*[:=]/i);
  });
});
