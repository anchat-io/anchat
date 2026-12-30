const { resolve } = require("node:path");

// The app lives one level up. Tests import it through the same `@/` alias the
// app uses, so a spec reads exactly like production code.
const APP = resolve(__dirname, "..");

module.exports = {
  // Node, not jsdom: this suite covers the logic layer (sync, outbox, repos,
  // crypto, use-cases), which has no DOM and no React Native. A UI project with
  // jest-expo can be added later as a second Jest project.
  testEnvironment: "node",
  rootDir: __dirname,
  roots: [__dirname],
  moduleNameMapper: {
    // The phone store resolves to the same in-memory stub as the storage it replaced, so a spec
    // that seeds or mocks either name reaches the one module the app code reads. Listed BEFORE
    // the `@/` alias: the first match wins. Its engine is tested for real
    // (phone-store.test.ts imports phoneStoreEngine, which this does not map).
    "^@/infrastructure/phoneStore/phoneStorage$": resolve(__dirname, "stubs/async-storage.js"),
    "^@/(.*)$": resolve(APP, "src/$1"),
    // expo-router's react-navigation entry loads image assets at require time; the app reads
    // only its route context.
    "^expo-router/react-navigation$": resolve(__dirname, "stubs/expo-router-react-navigation.js"),
    // The build's push transport, which Metro resolves per channel
    // (scripts/metro-channels.cjs). The suite runs as the APK, the build its
    // stubbed constants name (stubs/expo-constants.js: anchatChannel "direct");
    // a spec about another channel's transport mocks this name with that file.
    "^@channel/push$": resolve(APP, "src/channels/direct/push.ts"),
    // The QR scanner, the same way (src/channels/qr.ts).
    "^@channel/qr$": resolve(APP, "src/channels/direct/qr.tsx"),
    // The build's developer tools, which Metro resolves per variant (scripts/metro-variants.cjs).
    // The suite runs as the development app (stubs/expo-constants.js), so the real ones.
    "^@variant/dev-tools$": resolve(APP, "src/variants/development/devTools.tsx"),
    "^@variant/dev-infra$": resolve(APP, "src/variants/development/devInfra.ts"),
    // The pinned keys, which Metro resolves from the deployment's config overlay
    // (scripts/deployment-config.cjs). The suite reads the example overlay in
    // fixtures/config, whose keys are derived from fixed public seeds and pin
    // no real namespace; `pnpm config:check` holds a real overlay to the same readers.
    "^@deployment/networks$": resolve(__dirname, "fixtures/config/networks.json"),
    "^@deployment/(.*)$": resolve(__dirname, "fixtures/config/keys/$1.json"),
    // LocalDb imports both of these at module top level and both ship ESM, so
    // without this it cannot be required under Jest at all. The stubs do NOT
    // provide a database: expo-sqlite's throws, and every LocalDb test passes
    // its own `openFn` backed by real node:sqlite — the seam LocalDbOptions
    // documents. Only the binding layer is swapped; LocalDb's migrations,
    // transactions and emit logic run unmodified. See tests/stubs/*.js.
    "^expo-sqlite$": resolve(__dirname, "stubs/expo-sqlite.js"),
    "^expo-file-system(/.*)?$": resolve(__dirname, "stubs/expo-file-system.js"),
    // Native bridge; cannot load under Node. The stub is an in-memory Map that
    // still resolves asynchronously, so concurrent read-modify-writes race here
    // exactly as they do on a device — which is the whole point of covering the
    // purge ledger.
    "^@react-native-async-storage/async-storage$": resolve(__dirname, "stubs/async-storage.js"),
    // Native Keychain bridge. The stub exists mainly for its `__failDeletes`
    // switch: a Keychain refusing a delete on a locked device is the failure the
    // purge retry exists for, and it cannot be produced on a device on demand.
    "^expo-secure-store$": resolve(__dirname, "stubs/expo-secure-store.js"),
    // The session's device key: real P-256 in memory, so a spec can
    // verify the device signature against the key the gateway is given.
    "^anchat-device-key$": resolve(__dirname, "stubs/anchat-device-key.js"),
    // The running build: what the native binary reports, as a build
    // of this repository would.
    "^expo-application$": resolve(__dirname, "stubs/expo-application.js"),
    // polyfills.ts reads expo-constants at load; expo-crypto is no app dependency
    // any more, only what older specs' jest.mock calls resolve. See the stubs.
    "^expo-constants$": resolve(__dirname, "stubs/expo-constants.js"),
    "^expo-crypto$": resolve(__dirname, "stubs/expo-crypto.js"),
    // The OS permission APIs behind src/infrastructure/permissions.
    // Load-time stubs that refuse every call: a spec that reaches the OS mocks it.
    "^expo-notifications$": resolve(__dirname, "stubs/expo-notifications.js"),
    "^expo-media-library$": resolve(__dirname, "stubs/expo-media-library.js"),
    "^expo-media-library/legacy$": resolve(__dirname, "stubs/expo-media-library-legacy.js"),
    "^anchat-ntfy$": resolve(__dirname, "stubs/anchat-ntfy.js"),
    // The sender's link preview: its fetch and its thumbnail.
    // Load-time stubs that refuse every call: a spec that fetches passes a port,
    // one that makes a thumbnail mocks the manipulator.
    "^expo/fetch$": resolve(__dirname, "stubs/expo-fetch.js"),
    "^expo-image-manipulator$": resolve(__dirname, "stubs/expo-image-manipulator.js"),
    // iOS native module owning the call audio session: records the
    // calls JavaScript makes and plays the native route events back.
    "^anchat-call-audio$": resolve(__dirname, "stubs/anchat-call-audio.js"),
    // iOS native module: records protectPath calls.
    "^anchat-quick-look$": resolve(__dirname, "stubs/anchat-quick-look.js"),
    // The notification directory: sealed files per account on a
    // phone; here an in-memory map that records what was written and erased.
    "^anchat-notify$": resolve(__dirname, "stubs/anchat-notify.js"),
    // STYLESHEETS ONLY — see stubs/react-native.js. This suite still renders
    // nothing; the stub exists so a StyleSheet's contents can be asserted, which
    // is how the layout rules are pinned. A spec that needs a rendered
    // component belongs in the jest-expo project mentioned above, not here.
    "^react-native$": resolve(__dirname, "stubs/react-native.js"),
    // The motion primitives: what a press, a haptic role and a
    // reduced-motion choice ASK for, recorded rather than played. Nothing renders.
    // See the stubs' headers.
    "^expo-haptics$": resolve(__dirname, "stubs/expo-haptics.js"),
    "^react-native-reanimated$": resolve(__dirname, "stubs/react-native-reanimated.js"),
    // The native crypto core. In the app this is the JSI module
    // built from native/crypto-core; here it is the SAME crate, built as a Node
    // addon and bound by uniffi-bindgen-react-native's N-API target, so a spec
    // exercises the Rust that runs on the phone and never a JS stand-in. The
    // directory is produced by `pnpm crypto-core:build:node`; a missing one is
    // a hard failure (see helpers/cryptoCoreGlobalSetup.cjs), never a fallback.
    "^anchat-crypto-core$": resolve(__dirname, "native/crypto-core/index.ts"),
  },
  // These ship ESM only. They are REAL cryptography and must actually run —
  // stubbing them would make every assertion below meaningless — so they are
  // transformed rather than replaced. micro-packed is @scure/btc-signer's codec,
  // reached through the wallet SDK (sdk-scrypt-seam).
  transformIgnorePatterns: [
    "node_modules/.pnpm/(?!(@noble\\+|@scure\\+|micro-packed@|tweetnacl@))",
  ],
  transform: {
    // The one provider that renders: see the helper for why it is rewritten.
    "providers/BiometricAuthContext\\.tsx$": resolve(__dirname, "helpers/providerJsxTransform.cjs"),
    "^.+\\.[jt]sx?$": ["babel-jest", { configFile: resolve(__dirname, "babel.config.cjs") }],
  },
  // Refuses to start without the Node binding of the crypto core.
  globalSetup: resolve(__dirname, "helpers/cryptoCoreGlobalSetup.cjs"),
  // Provided by the RN runtime in the app; absent in plain Node.
  globals: { __DEV__: true },
  // Before any module loads: src/config/env.ts validates EXPO_PUBLIC_* the
  // moment it is imported, exactly as it does in the app.
  setupFiles: [resolve(__dirname, "env.ts")],
  setupFilesAfterEnv: [resolve(__dirname, "setup.ts")],
  // With a retry (JEST_RETRY_TIMES, CI only, see setup.ts) every test that passed only on
  // its second run is named and counted in the log and the job summary: a flake is
  // counted, not hidden in a green run. Without it, Jest's default reporter alone.
  ...(Number(process.env.JEST_RETRY_TIMES ?? 0) > 0
    ? { reporters: ["default", resolve(__dirname, "helpers/retryReporter.cjs")] }
    : {}),
  clearMocks: true,
};
