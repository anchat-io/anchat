const { getDefaultConfig } = require("expo/metro-config");
const path = require("path");
const fs = require("fs");
const {
  channelBlockList,
  channelResolveRequest,
  parseBundleChannel,
} = require("./scripts/metro-channels.cjs");
const { configDir, deploymentResolveRequest } = require("./scripts/deployment-config.cjs");
const {
  parseBundleVariant,
  variantBlockList,
  variantResolveRequest,
} = require("./scripts/metro-variants.cjs");

// React Native's fetch stays the global fetch (Expo SDK 56+ installs expo/fetch
// in its place unless this is set). expo/winter reads it in node_modules, where
// babel-preset-expo inlines it from THIS process's environment at transform time
// (configs/expo.js, expo/expo#46982), so it is set here, in the one file every
// bundling process loads (`expo start`, the native release build's
// `export:embed`), before the transform workers start. Set for every channel
// and variant: expo/fetch would break the attachment upload by `{ uri }`
// FormData, rename an abort's `AbortError`, and its HTTP cache is unproven
// (SDK 57 upgrade). tests/specs/react-native-fetch.test.ts holds it,
// at build time: at launch @expo/metro-runtime has wrapped the global already.
// Adopting expo/fetch is its own change, never a value left in someone's shell.
if (
  process.env.EXPO_PUBLIC_USE_RN_FETCH !== undefined &&
  process.env.EXPO_PUBLIC_USE_RN_FETCH !== "1"
) {
  throw new Error(
    `EXPO_PUBLIC_USE_RN_FETCH must be "1" or unset (got ${JSON.stringify(process.env.EXPO_PUBLIC_USE_RN_FETCH)}): ` +
      "the app runs on React Native's fetch (metro.config.js).",
  );
}
process.env.EXPO_PUBLIC_USE_RN_FETCH = "1";

// Which app this bundle is for (app.config.js APP_VARIANT, no default): the development app holds
// the developer tools, the production app holds none (scripts/metro-variants.cjs). The bundle
// carries the same fact as a build constant, EXPO_PUBLIC_APP_VARIANT, inlined by
// babel-preset-expo from THIS process's environment at transform time, so it is set here, from
// APP_VARIANT alone: one that a shell set to something else is refused, never kept. `env.ts`
// holds it against the native config's `extra.appVariant` at launch.
const APP_VARIANT = parseBundleVariant(process.env.APP_VARIANT);
if (
  process.env.EXPO_PUBLIC_APP_VARIANT !== undefined &&
  process.env.EXPO_PUBLIC_APP_VARIANT !== APP_VARIANT
) {
  throw new Error(
    `EXPO_PUBLIC_APP_VARIANT must be unset or equal APP_VARIANT (got ${JSON.stringify(process.env.EXPO_PUBLIC_APP_VARIANT)} ` +
      `for APP_VARIANT=${APP_VARIANT}): the bundle's variant is the build's (metro.config.js).`,
  );
}
process.env.EXPO_PUBLIC_APP_VARIANT = APP_VARIANT;

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname);

// Add SDK directories to watchFolders for local development (only if they exist)
const sdkPath = path.resolve(__dirname, "../network-ts-sdk");
const sdkExists = fs.existsSync(sdkPath);

const watchFolders = [];
if (sdkExists) watchFolders.push(sdkPath);
// The config overlay (ANCHAT_CONFIG_DIR, scripts/deployment-config.cjs): the
// pinned keys the bundle imports as `@deployment/<name>` are read from it. Metro
// serves only files under the project or a watch folder, so an overlay outside
// the repository is watched too.
const overlay = configDir();
if (
  path.relative(__dirname, overlay).startsWith("..") ||
  path.isAbsolute(path.relative(__dirname, overlay))
) {
  watchFolders.push(overlay);
}
if (watchFolders.length > 0) {
  config.watchFolders = watchFolders;
}

// Add support for async imports
config.transformer = {
  ...config.transformer,
  unstable_allowRequireContext: true,
  getTransformOptions: async () => ({
    transform: {
      experimentalImportSupport: false,
      inlineRequires: true,
    },
  }),
};

// Add resolver configuration for node modules
// Path aliases (`@/`) are resolved by Expo from tsconfig.json `paths` (tsconfigPaths).
const nodeModulesPaths = [path.resolve(__dirname, "node_modules")];
if (sdkExists) {
  nodeModulesPaths.push(path.resolve(__dirname, "../network-ts-sdk/node_modules"));
}

// Which build this bundle is for: the App Store, Google Play or the APK. No
// default, like app.config.js: the channel decides which payment code exists in
// the bundle, so a missing one is an error, never a guess.
const ANCHAT_CHANNEL = parseBundleChannel(process.env.ANCHAT_CHANNEL);
// No cached transform may cross channels: the same file resolves differently.
// Nor across EXPO_PUBLIC_USE_RN_FETCH (set above): babel-preset-expo inlines it into
// expo's runtime at transform time, and Metro's cache key does not include the
// environment, so a transform cached under another value could be served again.
// Nor across variants: the developer tools resolve per variant, and EXPO_PUBLIC_APP_VARIANT is
// inlined at transform time.
config.cacheVersion = `${config.cacheVersion ?? ""}channel:${ANCHAT_CHANNEL}:rnfetch:${process.env.EXPO_PUBLIC_USE_RN_FETCH}:variant:${APP_VARIANT}`;

// Agent worktrees live inside the project (.claude/worktrees, each a full copy
// with its own node_modules). Metro must not crawl or watch them: every edit
// there rebundled the devices, and the size alone ran Metro out of memory.
const defaultBlockList = config.resolver.blockList;
const blockList = [
  ...(Array.isArray(defaultBlockList)
    ? defaultBlockList
    : defaultBlockList
      ? [defaultBlockList]
      : []),
  new RegExp(`^${path.resolve(__dirname, ".claude").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/.*`),
  // The payment code of the other channels (scripts/metro-channels.cjs).
  ...channelBlockList(__dirname, ANCHAT_CHANNEL),
  // The other variant's directory, and the developer routes in the production app
  // (scripts/metro-variants.cjs).
  ...variantBlockList(__dirname, APP_VARIANT),
];

config.resolver = {
  ...config.resolver,
  blockList,
  // `@deployment/<name>`: the overlay's pinned keys; `@channel/*`: the build's channel;
  // `@variant/dev-tools`: the build's variant.
  resolveRequest: deploymentResolveRequest(
    variantResolveRequest(
      __dirname,
      APP_VARIANT,
      channelResolveRequest(__dirname, ANCHAT_CHANNEL, config.resolver.resolveRequest),
    ),
  ),
  unstable_enablePackageExports: true,
  unstable_conditionNames: ["react-native", "browser", "require"],
  // Add node_modules paths for local SDK development (if SDK exists locally)
  nodeModulesPaths,
  // Suppress non-critical export warnings from transitive dependencies
  // @noble/curves internally accesses @noble/hashes/crypto.js
  // multiformats internally accesses cjs/src/basics.js
  // These don't affect functionality - just bundler warnings
  isNodeModule: moduleName => {
    return (
      moduleName.startsWith("@") ||
      !moduleName.includes("/") ||
      moduleName.split("/")[0].includes(".")
    );
  },
};

module.exports = config;
