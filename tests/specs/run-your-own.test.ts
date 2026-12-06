/**
 * A stranger runs AnChat from this repository with none of our secrets
 * (docs/run-your-own.md): no script requires our vault or names our target, the
 * operator scripts have generic forms, a debug Android build needs no keystore of
 * ours, and every deployment names its own app identity in its config overlay
 * (scripts/app-identity.cjs, scripts/deployment-config.cjs).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

/* eslint-disable @typescript-eslint/no-require-imports */
interface Identity {
  ids: { development: string; production: string };
  appStoreId: string | null;
  linkHost: string | null;
}
const identity: {
  appIdentity(env?: Record<string, string | undefined>): Identity;
  parseAppIdentity(json: unknown, where?: string): Identity;
} = require("../../scripts/app-identity.cjs");
/* eslint-enable @typescript-eslint/no-require-imports */

describe("package.json", () => {
  it("binds no vault, network or namespace of ours", () => {
    // MUTATION: an alias that wraps `infisical run` or names our devnet — a
    // stranger's command fails on a vault they do not have, or acts on ours.
    for (const [name, command] of Object.entries(scripts)) {
      expect([name, /infisical|--network |--namespace |--from dev\b/.test(command)]).toEqual([
        name,
        false,
      ]);
    }
  });

  it("keeps :dev only where it names the development build, not a target", () => {
    const dev = Object.keys(scripts).filter(k => /:dev(:|$)/.test(k));
    for (const name of dev) {
      expect([name, /^(ios:dev|prebuild:|build:)/.test(name)]).toEqual([name, true]);
    }
  });

  it("has the generic operator forms, each naming only its script, a deployment named by the caller", () => {
    // A target is `--deployment <name>` (the overlay's deployments.json, spelled
    // out by scripts/with-deployment.mjs) or the script's own flags: never here.
    const D = "node scripts/with-deployment.mjs";
    expect(scripts).toMatchObject({
      "secrets:generate": "node scripts/secrets-generate.mjs",
      "secrets:sync": `${D} secrets-sync.mjs`,
      "env:pull": `${D} env-pull.mjs`,
      "db:deploy": `${D} db-migrate.mjs deploy`,
      "db:migrate": `${D} db-migrate.mjs apply`,
      "db:status": `${D} db-migrate.mjs status`,
      "deploy:functions": `${D} deploy-all-functions.mjs`,
      "deploy:function": `${D} deploy-all-functions.mjs --all --only`,
      "deploy:triggers": `${D} triggers-apply.mjs`,
      "deploy:guard": `${D} deploy-guard.mjs --builds`,
      "attest:policy": `${D} attest-policy.mjs`,
      "min-build": `${D} min-build.mjs`,
      trial: `${D} trial.mjs`,
      gift: `${D} gift-codes.mjs`,
      notice: `${D} system-notice.mjs`,
      takedown: `${D} group-takedown.mjs`,
      "reserved-names": `${D} reserved-names.mjs`,
      suspend: `${D} suspend.mjs`,
      reports: `${D} reports.mjs`,
      "webrtc:policy": `${D} webrtc-policy.mjs`,
      "push:apns": `${D} push-apns.mjs`,
      "push:fcm": `${D} push-fcm.mjs`,
      "directory-keys": `${D} directory-keys.mjs`,
      "token-keys": `${D} token-keys.mjs`,
      "tier-keys": `${D} tier-keys.mjs`,
      "report-keys": `${D} report-keys.mjs`,
      "glog-receipt-key": `${D} glog-receipt-key.mjs`,
    });
  });

  it("builds Android with Expo's debug keystore by name, and the shared one from the environment", () => {
    // MUTATION: the plain form without --debug — Gradle refuses, no keystore chosen;
    // or the signed form with it — a build the attestation policy does not know.
    for (const name of ["android:direct", "android:play"]) {
      expect(scripts[name]).toContain("node scripts/android-keystore.mjs --debug -- ");
    }
    for (const [name, channel] of [
      ["android:signed:direct", "direct"],
      ["android:signed:play", "play"],
      ["bundle:android:play", "play"],
    ]) {
      expect(scripts[name]).toContain(
        `node scripts/android-keystore.mjs --variant development --channel ${channel} -- `,
      );
    }
  });
});

describe("the debug keystore is chosen, never fallen back to", () => {
  const plugin = read("plugins/withSigningKeystore.js");
  const keystore = read("scripts/android-keystore.mjs");

  it("Gradle signs with the debug keystore only when the build says so, and refuses neither or both", () => {
    expect(plugin).toContain('System.getenv("ANCHAT_DEBUG_KEYSTORE") == "1"');
    expect(plugin).toContain("are both set: choose one");
    expect(plugin).toContain("No signing chosen");
  });

  it("--debug hands the build the choice and none of a keystore", () => {
    expect(keystore).toContain('ANCHAT_DEBUG_KEYSTORE: "1"');
    // The shared keystore: from a file outside the repository or base64, exactly one.
    expect(keystore).toContain("exactly one of ANDROID_KEYSTORE_FILE");
    expect(keystore).toContain("is inside the repository");
    expect(keystore).not.toMatch(/infisical run/);
  });
});

describe("the app identity", () => {
  const FULL = {
    app_id: "io.example.chat",
    app_store_id: "123456789",
    link_host: "links.example.com",
    apple_team_id: "EXAMPL1234",
    firebase_project_development: "example-dev",
    firebase_project_production: "example-prod",
  };

  it("is the config overlay's (the example one here)", () => {
    expect(identity.appIdentity()).toEqual({
      ids: { development: "com.example.anchat.dev", production: "com.example.anchat" },
      appStoreId: "100000001",
      linkHost: "links.example.invalid",
      appleTeamId: "EXAMPLE000",
      firebaseProjects: { development: "example-dev", production: "example-prod" },
    });
  });

  it("names null where the deployment has none, never a built-in value", () => {
    const none = {
      app_id: "io.example.chat",
      app_store_id: null,
      link_host: null,
      apple_team_id: null,
      firebase_project_development: null,
      firebase_project_production: null,
    };
    expect(identity.parseAppIdentity(none)).toEqual({
      ids: { development: "io.example.chat.dev", production: "io.example.chat" },
      // MUTATION: a built-in id kept — another deployment's update banner opens this page.
      appStoreId: null,
      // MUTATION: a built-in host kept — another deployment's app claims our links.
      linkHost: null,
      appleTeamId: null,
      firebaseProjects: { development: null, production: null },
    });
  });

  it("refuses a missing, unknown or malformed field loudly", () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...FULL, app_id: "" }, /app_id is not/],
      [{ ...FULL, app_id: "chat" }, /app_id is not/],
      [{ ...FULL, app_id: "io.Example.chat" }, /app_id is not/],
      [{ ...FULL, app_id: "io.1example" }, /app_id is not/],
      [{ ...FULL, app_id: null }, /app_id is not/],
      [{ ...FULL, app_store_id: "id123" }, /app_store_id is not/],
      [{ ...FULL, link_host: "https://links.example.com" }, /link_host is not/],
      [{ ...FULL, link_host: "Links.Example.com" }, /link_host is not/],
      [{ ...FULL, link_host: "localhost" }, /link_host is not/],
      [{ ...FULL, apple_team_id: "short" }, /apple_team_id is not/],
      [{ ...FULL, firebase_project_production: "Not_An_Id" }, /firebase_project_production is not/],
      [{ ...FULL, team: "x" }, /unknown field team/],
      // A retired field is refused by name, never ignored.
      [{ ...FULL, eas_project_id: null }, /unknown field eas_project_id/],
    ];
    for (const [json, error] of bad) expect(() => identity.parseAppIdentity(json)).toThrow(error);
    for (const field of Object.keys(FULL)) {
      const json: Record<string, unknown> = { ...FULL };
      delete json[field];
      expect(() => identity.parseAppIdentity(json)).toThrow(new RegExp(`${field} is required`));
    }
  });

  it("is an error naming the file and how to make it when the overlay has none", () => {
    const overlay = mkdtempSync(join(tmpdir(), "app-identity-"));
    try {
      expect(() => identity.appIdentity({ ANCHAT_CONFIG_DIR: overlay })).toThrow(
        `${join(overlay, "app-identity.json")} is missing`,
      );
      writeFileSync(join(overlay, "app-identity.json"), "{");
      expect(() => identity.appIdentity({ ANCHAT_CONFIG_DIR: overlay })).toThrow(
        /does not read as JSON/,
      );
      expect(() => identity.appIdentity({ ANCHAT_CONFIG_DIR: "" })).toThrow(/set but empty/);
    } finally {
      rmSync(overlay, { recursive: true, force: true });
    }
  });

  it("app.config.js builds every id from it", () => {
    const config = read("app.config.js");
    expect(config).toContain('require("./scripts/app-identity.cjs").appIdentity(process.env)');
    expect(config).toContain("id: identity.ids.development,");
    expect(config).toContain("id: identity.ids.production,");
    expect(config).toContain("appStoreId: identity.appStoreId,");
    expect(config).toContain("[`applinks:${identity.linkHost}`]");
    expect(config).toContain('data: [{ scheme: "https", host: identity.linkHost }]');
    // MUTATION: an id written out again — the overlay reaches one place and not another.
    expect(config).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/);
    expect(config).not.toMatch(/\b(owner|projectId|appStoreId|bundleIdentifier|package): "/);
    expect(config).not.toMatch(/applinks:[a-z]|scheme: "https", host: "/);
  });
});

describe("docs/run-your-own.md", () => {
  const doc = read("docs/run-your-own.md");

  it("names only scripts package.json has", () => {
    const named = [...doc.matchAll(/\bpnpm ([a-z][a-z0-9:-]*)/g)].map(m => m[1]);
    const builtIn = new Set(["install", "test", "exec"]);
    expect(named.length).toBeGreaterThan(10);
    for (const name of named.filter(n => !builtIn.has(n))) {
      expect([name, name in scripts]).toEqual([name, true]);
    }
  });

  it("names no vault of ours", () => {
    expect(doc).not.toMatch(new RegExp(["anchat", "-admin|\\.infisical\\.yaml"].join("")));
    // A target is always a placeholder: the reader's own network and namespace.
    for (const m of doc.matchAll(/--(network|namespace) ([^\s`]+)/g)) {
      expect([m[0], m[2]]).toEqual([m[0], `<${m[1]}>`]);
    }
  });
});
