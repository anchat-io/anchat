/**
 * The runtime configuration a build would carry, for every spec.
 *
 * src/config/env.ts validates EXPO_PUBLIC_* when it is first imported and
 * throws on a missing value — in a test exactly as in the app. These are
 * placeholders that satisfy the validation and point nowhere real; a spec that
 * reaches the network stubs `fetch` itself.
 */
process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = "https://ns-anchat-unit.devnet.orama.test";
// A well-formed Orama 0.3 runtime key (shape and checksum only; no gateway knows it).
process.env.EXPO_PUBLIC_NAMESPACE = "anchat-unit";
process.env.EXPO_PUBLIC_NTFY_BASE_URL = "https://push.devnet.orama.test";
// The build's variant, as metro.config.js inlines it from APP_VARIANT: the suite runs as the
// development app (stubs/expo-constants.js `extra.appVariant`), and env.ts holds the two equal.
process.env.EXPO_PUBLIC_APP_VARIANT = "development";
// The deployment's config overlay (scripts/deployment-config.cjs): the example
// one in fixtures/config, whose names and keys are fake. Every reader the suite
// loads, and every script it spawns with this environment, reads it. `pnpm
// config:check` alone runs on a real overlay (scripts/config-check.mjs names it
// in ANCHAT_OVERLAY_CHECK_DIR; a stray ANCHAT_CONFIG_DIR never reaches the suite).
process.env.ANCHAT_CONFIG_DIR =
  process.env.ANCHAT_OVERLAY_CHECK_DIR ??
  require("node:path").resolve(__dirname, "fixtures/config");
