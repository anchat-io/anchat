/**
 * push-apns-lib — the APNs credential a namespace's gateway holds is the
 * operator's, and fits the build it serves (scripts/push-apns.mjs).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

interface Body {
  team_id: string;
  key_id: string;
  bundle_id: string;
  environment: string;
  p8_key: string;
}
const lib: {
  VARIANTS: Record<string, { apsEnvironment: string; environment: string }>;
  apnsCredential(
    env: Record<string, string | undefined>,
    variant: string | undefined,
  ): { problems: string[]; body: Body | null };
  storedProblems(answer: unknown, body: Body): string[];
} = require("../../scripts/push-apns-lib.cjs");

const P8 =
  "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----";
const env = (): Record<string, string | undefined> => ({
  // The bundle id is the config overlay's (the example one, tests/env.ts).
  ANCHAT_CONFIG_DIR: process.env.ANCHAT_CONFIG_DIR,
  APNS_TEAM_ID: "TEAM000001",
  APNS_KEY_ID: "KEY0000001",
  APNS_BUNDLE_ID: "com.example.anchat.dev",
  APNS_ENVIRONMENT: "sandbox",
  APNS_P8_KEY: `${P8}\n`,
});

describe("the APNs credential from the environment", () => {
  it("builds the gateway's body from the five values, the key whole", () => {
    expect(lib.apnsCredential(env(), "development")).toEqual({
      problems: [],
      body: {
        team_id: "TEAM000001",
        key_id: "KEY0000001",
        bundle_id: "com.example.anchat.dev",
        environment: "sandbox",
        p8_key: `${P8}\n`,
      },
    });
  });

  it("refuses a missing or empty value, naming it and never a value", () => {
    const e = env();
    delete e.APNS_KEY_ID;
    e.APNS_P8_KEY = "  ";
    const { problems, body } = lib.apnsCredential(e, "development");
    expect(body).toBeNull();
    expect(problems).toEqual([
      "APNS_KEY_ID is missing or empty",
      "APNS_P8_KEY is missing or empty",
    ]);
  });

  it("refuses a Team ID written where the Key ID belongs", () => {
    // MUTATION: dropping the check — the p8 file is named after the Key ID,
    // and that name was once written down as the Team ID.
    const e = env();
    e.APNS_TEAM_ID = e.APNS_KEY_ID;
    expect(lib.apnsCredential(e, "development").problems).toEqual([
      "APNS_TEAM_ID equals APNS_KEY_ID — one of them is the other's value",
    ]);
    const short = env();
    short.APNS_TEAM_ID = "abc";
    expect(lib.apnsCredential(short, "development").problems).toEqual([
      "APNS_TEAM_ID is not ten letters and digits",
    ]);
  });

  it("holds the bundle and the APNs environment to the variant's build", () => {
    // MUTATION: accepting any environment — a sandbox token sent to
    // production is BadDeviceToken, and no push arrives.
    const e = env();
    e.APNS_ENVIRONMENT = "production";
    e.APNS_BUNDLE_ID = "com.example.anchat";
    expect(lib.apnsCredential(e, "development").problems).toEqual([
      "APNS_BUNDLE_ID is com.example.anchat, the development build is com.example.anchat.dev",
      "APNS_ENVIRONMENT is production, the development build registers sandbox tokens",
    ]);
    expect(lib.apnsCredential(e, "production").problems).toEqual([]);
    expect(lib.apnsCredential(env(), undefined).problems).toEqual([
      "--variant must be one of development, production",
    ]);
  });

  it("refuses a key without its PEM lines", () => {
    const e = env();
    e.APNS_P8_KEY = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg";
    expect(lib.apnsCredential(e, "development").problems).toEqual([
      "APNS_P8_KEY is not the whole PEM, BEGIN and END PRIVATE KEY lines included",
    ]);
  });

  it("takes the bundle from the overlay's app identity, as app.config.js does, and refuses a malformed one", () => {
    // MUTATION: the bundle id fixed in the lib — another deployment's credential is judged against one app.
    const overlay = mkdtempSync(join(tmpdir(), "push-apns-"));
    const withId = (appId: string) => {
      writeFileSync(
        join(overlay, "app-identity.json"),
        JSON.stringify({
          app_id: appId,
          app_store_id: null,
          link_host: null,
          apple_team_id: null,
          firebase_project_development: null,
          firebase_project_production: null,
        }),
      );
      return { ...env(), ANCHAT_CONFIG_DIR: overlay, APNS_BUNDLE_ID: "io.example.chat.dev" };
    };
    try {
      expect(lib.apnsCredential(withId("io.example.chat"), "development").problems).toEqual([]);
      expect(lib.apnsCredential(withId("Not An Id"), "development")).toEqual({
        problems: [
          `${join(overlay, "app-identity.json")}: app_id is not a reverse-DNS app id like com.example.anchat (got "Not An Id")`,
        ],
        body: null,
      });
    } finally {
      rmSync(overlay, { recursive: true, force: true });
    }
  });

  it("knows each variant's bundle and APNs environment as app.config.js builds it", () => {
    // From app.config.js, never from ios/: that directory is generated by
    // prebuild and is not in the repository.
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    for (const [name, v] of Object.entries(lib.VARIANTS)) {
      const block = new RegExp(`${name}: \\{[^}]*\\}`).exec(config)?.[0] ?? "";
      expect(block).toContain(`id: identity.ids.${name},`);
      expect(block).toContain(`apsEnvironment: "${v.apsEnvironment}"`);
      expect(v.environment).toBe(v.apsEnvironment === "development" ? "sandbox" : "production");
    }
    // MUTATION: dropping it — expo-notifications then entitles a build as
    // development, a store build too, or keeps what an earlier prebuild wrote.
    expect(config).toMatch(/entitlements: \{\s*"aps-environment": variant\.apsEnvironment,/);
  });
});

describe("what the gateway holds", () => {
  const body = lib.apnsCredential(env(), "development").body!;
  const held = {
    namespace: "example-ns",
    provider: "apns",
    configured: true,
    redacted: {
      team_id: "TEAM000001",
      key_id: "KEY0000001",
      bundle_id: "com.example.anchat.dev",
      environment: "sandbox",
      has_p8_key: true,
    },
  };

  it("is what was sent", () => {
    expect(lib.storedProblems(held, body)).toEqual([]);
  });

  it("names a credential not stored, a field it differs in, and a key not held", () => {
    // MUTATION: reading the PUT's 200 as proof — the GET is what says it holds it.
    expect(lib.storedProblems({ configured: false }, body)).toEqual([
      "the gateway holds no APNs credential",
    ]);
    expect(
      lib.storedProblems(
        { ...held, redacted: { ...held.redacted, environment: "production", has_p8_key: false } },
        body,
      ),
    ).toEqual(["the gateway holds environment production", "the gateway holds no p8 key"]);
  });
});
