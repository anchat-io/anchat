import js from "@eslint/js";
import pluginBoundaries from "eslint-plugin-boundaries";
import pluginReact from "eslint-plugin-react";
import pluginReactHooks from "eslint-plugin-react-hooks";
import pluginReactNative from "eslint-plugin-react-native";
import globals from "globals";
import tseslint from "typescript-eslint";

// Shared with the src/** block below: a later block that sets the same rule
// REPLACES its options for the files it matches, so it must carry this one too.
const DIRECT_RQLITE_ACCESS = {
  selector:
    "MemberExpression[object.property.name='db'][property.name=/^(exec|query|repository)$/]",
  message: "Direct rqlite client access is forbidden. Use repos via getLocalFirstInfra().",
};

const NO_STORE_MESSAGE =
  "Use noStoreFetch from @/infrastructure/sdk/noStoreFetch — a bare fetch can leave the response in the platform's HTTP disk cache.";
const GLOBAL_OBJECTS = "/^(globalThis|window|global|self)$/";

// The import rules every source file obeys. `src/channels/**` re-declares the
// rule (a later block REPLACES its options) without the channel rule below.
const RESTRICTED_IMPORT_PATHS = [
  {
    name: "react-native",
    importNames: ["StatusBar"],
    message:
      "RN StatusBar permanently breaks Android edge-to-edge insets via keyboard-controller. Don't manage the status bar per-screen.",
  },
  // A native <Modal> renders in its own window and composites ABOVE
  // the entire React root, so it floats over the in-tree app-lock
  // overlay — locking the app with a photo open left the photo on
  // screen. The lock cannot itself be a Modal: that
  // stranded the app on a black screen after a call. So the
  // gate lives in LockAwareModal, and this rule is what stops the next
  // modal from being written without it — two of the fourteen that
  // were missed had been written AFTER the rule existed.
  {
    name: "react-native",
    importNames: ["Modal"],
    message:
      "Use LockAwareModal from @/ui/LockAwareModal — a raw Modal composites above the app-lock overlay. Only the call surfaces are exempt; they disable this rule inline with a reason.",
  },
  // Android's grey Material dialog showed in the middle of the app's own
  // screens. Every alert goes through showAlert from
  // @/shared/alert: the themed alert on Android, the system alert on iOS
  // (by design), decided there by Platform.OS. That file is the one
  // exempt, inline (tests/specs/no-native-alert.test.ts).
  {
    name: "react-native",
    importNames: ["Alert"],
    message:
      "Use showAlert from @/shared/alert — themed on Android, native on iOS, decided there. Pass { aboveCover: true } only for a cover's own alert.",
  },
  // A native <Modal> is not the only way out of the in-tree z-order.
  // PortalProvider renders `children, <PortalHost/>`, so the host is a
  // LATER SIBLING than BiometricAuthGate and paints above the lock —
  // zIndex cannot win across parents. The Android long-press menu hit
  // exactly this.
  {
    name: "@/ui/Portal",
    importNames: ["Portal"],
    message:
      "Use LockAwarePortal from @/ui/LockAwarePortal — a raw Portal paints above the app-lock overlay. Only GlobalCallOverlay is exempt; it disables this rule inline with a reason.",
  },
  // Raw router.push stacks the same screen on every rapid tap. useGuardedRouter is a drop-in replacement that
  // dedupes duplicate pushes; all other methods pass through.
  {
    name: "expo-router",
    importNames: ["useRouter", "router"],
    message:
      "Use useGuardedRouter from @/shared/hooks/useGuardedRouter — raw router.push double-navigates on rapid taps.",
  },
];

// The key-value storage the phone store replaced: read once by the carry-over and removed. Only
// `retiredAsyncStorage.ts` may import it (its own block below); anything else keeps what it stores
// in the encrypted phone store.
const RETIRED_STORAGE_IMPORT = {
  name: "@react-native-async-storage/async-storage",
  message:
    "Use phoneStorage from @/infrastructure/phoneStore/phoneStorage: the same calls, encrypted at rest. Only the carry-over (retiredAsyncStorage.ts) reads the old storage.",
};

const LEGACY_REPOSITORIES = {
  group: ["@/db/repositories/*", "**/db/repositories/*"],
  message:
    "Legacy repositories were deleted. Use @/data/repositories via getLocalFirstInfra().",
};

// The payment channels: payment code is reached
// only through `@/channels/payments`, which Metro resolves per build. A direct
// import of a channel's directory would put one channel's code in another's
// bundle (Metro refuses it for the blocked ones; this says why, earlier), and
// the store billing library is the store driver's alone.
const CHANNEL_DIRECTORIES = {
  group: [
    "@/channels/direct",
    "@/channels/direct/*",
    "@/channels/store",
    "@/channels/store/*",
    "@/channels/appstore",
    "@/channels/appstore/*",
    "@/channels/play",
    "@/channels/play/*",
    "**/channels/direct/*",
    "**/channels/store/*",
    "**/channels/appstore/*",
    "**/channels/play/*",
    "@channel/*",
    "expo-iap",
  ],
  message:
    "Payment code is reached only through @/channels/payments: a channel's directory is in its own build alone, and expo-iap is the store driver's (src/channels/store/expoIapDriver.ts).",
};

// The developer tools: reached only through `@/variants/devTools`, which Metro resolves per
// variant (scripts/metro-variants.cjs). The production app's bundle leaves the development
// directory out, so an import of it from anywhere else would fail that bundle (Metro refuses it;
// this says why, earlier).
const VARIANT_DIRECTORIES = {
  group: [
    "@/variants/development",
    "@/variants/development/*",
    "@/variants/production",
    "@/variants/production/*",
    "**/variants/development/*",
    "**/variants/production/*",
    "@variant/*",
  ],
  message:
    "Developer tools are reached only through @/variants/devTools (screens) or @/variants/devInfra (the composition root's hooks): the development directory is in the development app's bundle alone (scripts/metro-variants.cjs).",
};

export default [
  {
    ignores: ["node_modules/**", "android/**", "ios/**", "build/**", "dist/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  pluginReact.configs.flat.recommended,
  {
    files: ["**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        __DEV__: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
      },
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      "react-hooks": pluginReactHooks,
      "react-native": pluginReactNative,
      boundaries: pluginBoundaries,
    },
    settings: {
      react: { version: "detect" },
      // ──────────────────────────────────────────────────────────────────
      // Layer boundaries
      //
      // Rules below are WARN-only until Track A-LATER (after the
      // offline-first migration completes). Flip to ERROR by changing the
      // "boundaries/dependencies" severity from "warn" to "error".
      //
      // Permitted dependency direction (top imports below):
      //   app → everything
      //   features/<x> → features/<x>, ui, domain, shared, infrastructure (via hooks), data (via hooks)
      //   ui → ui, shared, domain (types)
      //   domain → shared (types only)
      //   data → domain, shared
      //   infrastructure → data, domain, shared
      //   shared → leaf
      // ──────────────────────────────────────────────────────────────────
      "boundaries/elements": [
        { type: "app", pattern: "src/app/**/*" },
        { type: "features", pattern: "src/features/*/**/*", capture: ["feature"] },
        { type: "ui", pattern: "src/ui/**/*" },
        { type: "domain", pattern: "src/domain/**/*" },
        { type: "core", pattern: "src/core/**/*" },
        { type: "data", pattern: "src/data/**/*" },
        { type: "infrastructure", pattern: "src/infrastructure/**/*" },
        { type: "services", pattern: "src/services/**/*" },
        { type: "shared", pattern: "src/shared/**/*" },
        { type: "state", pattern: "src/state/**/*" },
        { type: "providers", pattern: "src/providers/**/*" },
        { type: "contexts", pattern: "src/contexts/**/*" },
        { type: "calling", pattern: "src/calling/**/*" },
        { type: "presentation", pattern: "src/presentation/**/*" },
        { type: "config", pattern: "src/config/**/*" },
        { type: "db", pattern: "src/db/**/*" },
      ],
      "boundaries/include": ["src/**/*.{ts,tsx,js,jsx}"],
      "boundaries/ignore": ["**/*.styles.ts", "**/*.types.ts"],
      "import/resolver": {
        typescript: {
          alwaysTryTypes: true,
          project: "./tsconfig.json",
        },
      },
    },
    rules: {
      // ──────────────────────────────────────────────────────────────────
      // CORRECTNESS — errors block CI
      // ──────────────────────────────────────────────────────────────────
      // Forbid re-introducing the deleted legacy repo layer + direct
      // `client.db.*` access from render / use-case code.
      "no-restricted-imports": [
        "error",
        {
          paths: [...RESTRICTED_IMPORT_PATHS, RETIRED_STORAGE_IMPORT],
          patterns: [LEGACY_REPOSITORIES, CHANNEL_DIRECTORIES, VARIANT_DIRECTORIES],
        },
      ],
      "no-restricted-syntax": ["error", DIRECT_RQLITE_ACCESS],
      "no-debugger": "error",
      "react-hooks/rules-of-hooks": "error",
      "react-native/split-platform-components": "error",
      "react-native/no-single-element-style-arrays": "error",
      "no-var": "error",
      "prefer-const": "error",
      "no-async-promise-executor": "error",
      "no-useless-catch": "error",
      "no-constant-binary-expression": "error",
      "no-case-declarations": "error",
      "@typescript-eslint/no-unused-expressions": "error",
      "@typescript-eslint/no-empty-object-type": "error",
      "@typescript-eslint/ban-ts-comment": "error",

      // ──────────────────────────────────────────────────────────────────
      // STYLE / TECH-DEBT — warnings (do not block; track in CI baseline)
      // ──────────────────────────────────────────────────────────────────
      // Pre-existing 350+ unused-var instances; downgrade until we have
      // budget for a sweep. Underscore-prefixed names are ignored.
      "@typescript-eslint/no-unused-vars": ["warn", {
        "varsIgnorePattern": "^_",
        "argsIgnorePattern": "^_",
        "caughtErrorsIgnorePattern": "^_",
      }],
      // 280+ unused-styles in pre-existing screens; warn for now.
      "react-native/no-unused-styles": "warn",
      "react-native/no-inline-styles": "warn",
      "react-native/no-color-literals": "warn",
      "no-duplicate-imports": "warn",
      "no-empty": "warn",
      "react/no-unescaped-entities": "warn",
      "max-lines": ["warn", { max: 500, skipBlankLines: true }],
      // Discourage new console.* calls — use the structured Logger
      // (`@/infrastructure/logger`) instead. Existing 1k+ calls remain as
      // grandfathered tech-debt that's fixed organically.
      "no-console": ["warn", { allow: ["warn", "error"] }],

      // ──────────────────────────────────────────────────────────────────
      // Layer boundaries — start as warnings to surface violations without
      // blocking the migration agent. Flip to "error" in Track A-LATER.
      // (Uses v6 "boundaries/dependencies" rule.)
      // ──────────────────────────────────────────────────────────────────
      "boundaries/dependencies": [
        "warn",
        {
          default: "allow",
          policies: [
            {
              from: { element: { type: "ui" } },
              disallow: { to: { element: { types: ["features", "infrastructure", "data", "calling"] } } },
              message:
                "UI is presentational; pull data via injected props/hooks instead of importing {{ dependency.source }}.",
            },
            {
              from: { element: { type: "domain" } },
              disallow: { to: { element: { types: ["ui", "features", "infrastructure", "data", "services", "calling", "providers", "contexts", "presentation"] } } },
              message:
                "Domain is a pure leaf — only `shared` types are allowed as imports.",
            },
            {
              from: { element: { type: "shared" } },
              disallow: { to: { element: { types: ["app", "features", "ui", "infrastructure", "data", "calling", "domain", "core", "providers", "contexts", "services", "presentation", "state"] } } },
              message:
                "Shared helpers must remain leaves — no upstream imports.",
            },
            {
              from: { element: { type: "data" } },
              disallow: { to: { element: { types: ["features", "ui", "app", "calling", "providers", "contexts"] } } },
              message:
                "Data layer must not depend on features or UI.",
            },
            {
              from: { element: { type: "infrastructure" } },
              disallow: { to: { element: { types: ["features", "ui", "app"] } } },
              message:
                "Infrastructure must not depend on features or UI.",
            },
          ],
        },
      ],

      // ──────────────────────────────────────────────────────────────────
      // OFF — intentionally disabled
      // ──────────────────────────────────────────────────────────────────
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "react-hooks/exhaustive-deps": "off",
      "react/react-in-jsx-scope": "off",
      "react/prop-types": "off",
      "react/display-name": "off",
    },
  },
  // Allow ALL console levels in migration files + Logger module (where
  // console is the underlying transport).
  {
    files: ["**/migrations/**/*.ts", "**/infrastructure/logger/**"],
    rules: {
      "no-console": "off",
    },
  },
  // Every HTTP request the app makes goes through `noStoreFetch`, so nothing a
  // server answers lands in the platform's HTTP disk cache — where it would be
  // a record of this device's activity that no erase knows of (measured
  // ~100 storage GETs still on the disk after a Forget). The rule
  // is what keeps the next call from forgetting it; the one file that may
  // reach the global is the wrapper itself.
  {
    files: ["src/**/*.{js,jsx,ts,tsx}"],
    ignores: ["src/infrastructure/sdk/noStoreFetch.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: NO_STORE_MESSAGE },
        { name: "XMLHttpRequest", message: NO_STORE_MESSAGE },
      ],
      "no-restricted-properties": [
        "error",
        ...["globalThis", "window", "global", "self"].flatMap(object => [
          { object, property: "fetch", message: NO_STORE_MESSAGE },
          { object, property: "XMLHttpRequest", message: NO_STORE_MESSAGE },
        ]),
      ],
      // The two shapes `no-restricted-properties` does not see: taking fetch
      // off a global by destructuring, and reading it by a computed key.
      "no-restricted-syntax": [
        "error",
        DIRECT_RQLITE_ACCESS,
        {
          selector: `VariableDeclarator[init.name=${GLOBAL_OBJECTS}] > ObjectPattern > Property[key.name=/^(fetch|XMLHttpRequest)$/]`,
          message: NO_STORE_MESSAGE,
        },
        {
          selector: `MemberExpression[computed=true][object.name=${GLOBAL_OBJECTS}][property.value=/^(fetch|XMLHttpRequest)$/]`,
          message: NO_STORE_MESSAGE,
        },
      ],
    },
  },
  // The channels themselves (the one import site and the channel directories
  // reach each other as tests/specs/channel-seam.test.ts allows), and the specs
  // that test each channel's code directly.
  {
    files: ["src/channels/**/*.{ts,tsx}", "tests/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { paths: RESTRICTED_IMPORT_PATHS, patterns: [LEGACY_REPOSITORIES] },
      ],
    },
  },
  // The channels keep the retired storage out too (the block above gives them back the channel
  // directories, and with them the base paths only), and the developer tools out.
  {
    files: ["src/channels/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [...RESTRICTED_IMPORT_PATHS, RETIRED_STORAGE_IMPORT],
          patterns: [LEGACY_REPOSITORIES, VARIANT_DIRECTORIES],
        },
      ],
    },
  },
  // The carry-over: the one file that reads the retired storage.
  {
    files: ["src/infrastructure/phoneStore/retiredAsyncStorage.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: RESTRICTED_IMPORT_PATHS,
          patterns: [LEGACY_REPOSITORIES, CHANNEL_DIRECTORIES, VARIANT_DIRECTORIES],
        },
      ],
    },
  },
  // The variant seams and the developer routes: the one site that imports `@variant/dev-tools`,
  // the one that imports `@variant/dev-infra`, the development directory's own files, and the
  // routes that draw its screens. Nothing else (the production directory included) is exempt.
  {
    files: [
      "src/variants/devTools.ts",
      "src/variants/devInfra.ts",
      "src/variants/development/**/*.{ts,tsx}",
      "src/app/dev-tools/**/*.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [...RESTRICTED_IMPORT_PATHS, RETIRED_STORAGE_IMPORT],
          patterns: [LEGACY_REPOSITORIES, CHANNEL_DIRECTORIES],
        },
      ],
    },
  },
];
