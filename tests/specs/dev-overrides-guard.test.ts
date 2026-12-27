/**
 * A production build cannot carry a development override of the signed-prekey
 * rotation: `app.config.js` runs this guard with the
 * variant it is building, so the setting never reaches a store binary.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require("../../scripts/dev-overrides-guard.cjs") as {
  assertNoDevOverridesInProduction: (
    variant: string,
    env: Record<string, string | undefined>,
  ) => void;
  PRODUCTION_FORBIDDEN: string[];
};

describe("assertNoDevOverridesInProduction", () => {
  it("lists every development override the app reads", () => {
    // MUTATION: a new override left out of the list reaches a production build unrefused.
    expect([...guard.PRODUCTION_FORBIDDEN].sort()).toEqual(
      [
        "EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS",
        "EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES",
        "EXPO_PUBLIC_DEV_SPK_GRACE_MS",
        "EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS",
      ].sort(),
    );
  });

  it("the composition root applies the sender-key count under __DEV__ alone", () => {
    const root = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    // MUTATION: the env count applied outside the __DEV__ block.
    expect(root).toMatch(
      /if \(__DEV__\) \{\s*installDevSenderKeyRotationHook\(\);\s*if \(ENV\.DEV_SENDER_KEY_MAX_MESSAGES !== null\) \{\s*setDevSenderKeyRotation\(\{ maxMessages: ENV\.DEV_SENDER_KEY_MAX_MESSAGES \}\);/,
    );
  });

  it.each(guard.PRODUCTION_FORBIDDEN)("refuses a production build that sets %s", name => {
    // MUTATION: a guard that checks the development variant instead, or reads
    // only a non-empty value, lets the override into a store binary.
    expect(() =>
      guard.assertNoDevOverridesInProduction("production", { [name]: "600000" }),
    ).toThrow(new RegExp(name));
    expect(() => guard.assertNoDevOverridesInProduction("production", { [name]: "" })).toThrow(
      new RegExp(name),
    );
  });

  it("names every one that is set", () => {
    expect(() =>
      guard.assertNoDevOverridesInProduction("production", {
        EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS: "600000",
        EXPO_PUBLIC_DEV_SPK_GRACE_MS: "300000",
      }),
    ).toThrow(/ROTATION_PERIOD_MS, EXPO_PUBLIC_DEV_SPK_GRACE_MS/);
  });

  it("lets a development build set them, and a production build set nothing", () => {
    expect(() =>
      guard.assertNoDevOverridesInProduction("development", {
        EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS: "600000",
        EXPO_PUBLIC_DEV_SPK_GRACE_MS: "300000",
      }),
    ).not.toThrow();
    expect(() =>
      guard.assertNoDevOverridesInProduction("production", { EXPO_PUBLIC_NAMESPACE: "x" }),
    ).not.toThrow();
  });
});

describe("app.config.js", () => {
  it("runs the guard with the variant it builds, after the variant's env file is loaded", () => {
    const source = readFileSync(join(__dirname, "../../app.config.js"), "utf8");
    // MUTATION: removing the call, or running it before dotenv, lets a value the
    // production env file sets through.
    const load = source.indexOf('require("dotenv").config');
    const call = source.indexOf("assertNoDevOverridesInProduction(");
    expect(load).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(load);
    expect(source).toMatch(/assertNoDevOverridesInProduction\(\s*APP_VARIANT,\s*process\.env/);
  });
});
