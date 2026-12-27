// Expo's ambient types (typed `process.env.EXPO_PUBLIC_*`, the metro require
// shims, the global augmentations). Expo normally supplies this via the
// GENERATED `expo-env.d.ts`, which carries the identical reference — but that
// file is gitignored (.gitignore:17, and the file itself says it should be) and
// is only written when an expo command runs locally.
//
// So a fresh clone, or CI, has no `expo-env.d.ts` at all: `process.env.*`
// degrades to `any` and `pnpm type-check` fails with TS7006 in
// src/infrastructure/sdk/config.ts. Worse than the failure is the near miss —
// without these types the check is WEAKER than the one a developer runs, so it
// could wave through code that breaks locally.
//
// Declaring the reference here, in a TRACKED file the tsconfig already
// includes, makes the type environment identical everywhere and independent of
// whether the generated file happens to exist. Duplicating it alongside
// `expo-env.d.ts` is harmless: TypeScript resolves a `/// <reference types>` to
// the same package once.
/// <reference types="expo/types" />

// expo/types declares only NODE_ENV on ProcessEnv — every EXPO_PUBLIC_* key we
// read (all of them in src/config/env.ts) has to be declared. The app check happens to survive without them
// because its type roots pull in @types/node's index signature; the tests
// package pins `"types": ["jest", "node"]`, and the two resolve differently.
// Declaring them here makes the answer the same everywhere instead of a
// property of which config runs.
declare namespace NodeJS {
  interface ProcessEnv {
    EXPO_PUBLIC_GATEWAY_BASE_URL?: string;
    EXPO_PUBLIC_NTFY_BASE_URL?: string;
    /** The build's variant, set by metro.config.js from APP_VARIANT (never by hand). */
    EXPO_PUBLIC_APP_VARIANT?: string;
  }
}
