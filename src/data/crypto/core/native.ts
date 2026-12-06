/**
 * The one door to the native crypto core.
 *
 * `anchat-crypto-core` is a Rust crate (native/crypto-core) exposed through
 * uniffi-bindgen-react-native as a JSI module. It is the only implementation of
 * the primitives it serves: there is no JS stand-in to fall back to, in
 * development or in release, and a build without it must fail where it is
 * loaded, with a message that says what to do.
 *
 * Under Jest the same name is mapped to the same crate built as a Node addon
 * (tests/jest.config.cjs), so a spec runs the Rust that runs on the phone.
 */

import { CryptoCoreUnavailableError } from "./errors";

type CoreModule = typeof import("anchat-crypto-core");

/**
 * The version of native/crypto-core this code was written against. A binary of
 * another version is a stale build (the native project was not rebuilt after the
 * crate changed), refused here rather than discovered as a wrong answer later.
 * `tests/specs/crypto-core-surface.test.ts` holds it equal to Cargo.toml.
 */
export const EXPECTED_CORE_VERSION = "0.12.2";

function load(): CoreModule {
  let mod: CoreModule;
  try {
    // A static require: Metro bundles it, and Jest maps it. The generated
    // bindings install the native module when they are first evaluated.
    mod = require("anchat-crypto-core") as CoreModule;
  } catch (cause) {
    throw new CryptoCoreUnavailableError(
      "The native crypto core is not part of this build (anchat-crypto-core failed to load). " +
        "Build it with `pnpm crypto-core:build`, then rebuild the app so the native project links it.",
      { cause },
    );
  }
  const info = mod.coreInfo();
  if (info.version !== EXPECTED_CORE_VERSION) {
    throw new CryptoCoreUnavailableError(
      `The native crypto core in this build is version ${info.version}, this code needs ` +
        `${EXPECTED_CORE_VERSION}. Run \`pnpm crypto-core:build\` and rebuild the app.`,
    );
  }
  return mod;
}

export const nativeCore: CoreModule = load();
