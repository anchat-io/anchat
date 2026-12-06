module.exports = function (api) {
  // Cache keyed on NODE_ENV so the production-only console strip below applies
  // to release bundles (production / preview) but never to dev (Metro) builds.
  api.cache.using(() => process.env.NODE_ENV);

  // Release builds strip EVERY console.* call site so no app log line can reach
  // device logs (Console.app / logcat). Dev keeps full console output.
  const stripConsole = process.env.NODE_ENV === "production";

  return {
    presets: [
      [
        "babel-preset-expo",
        {
          transformImportMeta: true,
          // Ensure TypeScript is processed first
          jsxRuntime: "automatic",
        },
      ],
    ],
    plugins: [
      // No alias plugin: `@/` is resolved by Expo's Metro from tsconfig.json
      // `paths` (tsconfigPaths, on by default since SDK 50), by Jest from
      // tests/jest.config.cjs `moduleNameMapper`, and by tsc from tsconfig.json.
      // babel-plugin-module-resolver was removed (its glob 9 /
      // minimatch 8 have no fixed release under it).
      // Strip every console.* call from release bundles (no device-log leakage).
      // Must come before the reanimated plugin, which has to stay last.
      ...(stripConsole ? [["transform-remove-console"]] : []),
      // Reanimated plugin must be last
      "react-native-reanimated/plugin",
    ],
  };
};
