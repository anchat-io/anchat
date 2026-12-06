/**
 * No device is registered under its account anywhere in the
 * app. `POST /v1/push/devices` filed the phone's provider token under the account, beside the
 * topic registered with the same token, and whoever read Orama's push store joined them through
 * the token: the topic capability hid nothing while it existed. Every wake now reaches the phone
 * through the topic its mailbox row names; the device's own side is the keeper and the push hook.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");

function walk(dir: string, exts: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "build" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, exts, out);
    else if (exts.test(name)) out.push(p);
  }
  return out;
}

const SOURCES = [
  ...walk(join(ROOT, "src"), /\.(ts|tsx)$/),
  ...walk(join(ROOT, "modules"), /\.(ts|tsx|kt|swift|java)$/),
  ...walk(join(ROOT, "modules-play"), /\.(ts|tsx|kt|java)$/),
  ...walk(join(ROOT, "native"), /\.swift$/),
  ...walk(join(ROOT, "plugins"), /\.js$/),
];

describe("no device registration under the account", () => {
  it("has the files to judge", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(SOURCES).toContain(join(ROOT, "src", "infrastructure", "notify", "PushTopicKeeper.ts"));
  });

  it("no source names the device-registration route", () => {
    // MUTATION: a registration put back anywhere — the account sits beside the token again.
    const naming = SOURCES.filter(f => /\/v1\/push\/devices/.test(readFileSync(f, "utf8"))).map(f =>
      relative(ROOT, f),
    );
    expect(naming).toEqual([]);
  });

  it("the registration module is gone, and nothing imports it", () => {
    expect(existsSync(join(ROOT, "src", "services", "OramaPushDeviceRegistration.ts"))).toBe(false);
    const importing = SOURCES.filter(f =>
      /["']@\/services\/OramaPushDeviceRegistration["']/.test(readFileSync(f, "utf8")),
    ).map(f => relative(ROOT, f));
    expect(importing).toEqual([]);
  });

  it("the topic routes are the relayed ones: no credentialed `/v1/push/topics` call is left", () => {
    // The earlier keeper registered under the session at `/v1/push/topics`; the relayed route takes a
    // cap instead. MUTATION: the credentialed route back — the session that registered a topic
    // is in the gateway's log beside it.
    const credentialed = SOURCES.filter(f =>
      /["'`]\/v1\/push\/topics["'`]/.test(readFileSync(f, "utf8")),
    ).map(f => relative(ROOT, f));
    expect(credentialed).toEqual([]);
  });
});
