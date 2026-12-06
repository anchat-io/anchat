/**
 * `pnpm config:check` (scripts/config-check.mjs): the suite's configuration,
 * run on tests/overlay alone, with `@deployment/<name>` mapped to the overlay
 * ANCHAT_CONFIG_DIR names (the way metro.config.js maps it for a bundle) instead
 * of the example overlay in fixtures/config.
 */
const { resolve } = require("node:path");
const base = require("./jest.config.cjs");
const { configDir } = require("../scripts/deployment-config.cjs");

module.exports = {
  ...base,
  roots: [resolve(__dirname, "overlay")],
  testMatch: ["**/overlay-check.ts"],
  moduleNameMapper: {
    ...base.moduleNameMapper,
    "^@deployment/networks$": resolve(configDir(), "networks.json"),
    "^@deployment/(.*)$": resolve(configDir(), "keys/$1.json"),
  },
};
