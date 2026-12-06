// The native crypto core is the one implementation of the primitives it serves. Jest loads it through its Node binding, built by
// `pnpm crypto-core:build:node`. A run without it must stop and say so: a
// missing binding that fell back to something else would make every crypto spec
// meaningless.
const { existsSync } = require("node:fs");
const { resolve } = require("node:path");

module.exports = async () => {
  const dir = resolve(__dirname, "../native/crypto-core");
  const lib =
    process.platform === "darwin" ? "libanchat_crypto_core.dylib" : "libanchat_crypto_core.so";
  for (const f of ["anchat_crypto_core.ts", "anchat_crypto_core-ffi.ts", "index.ts", lib]) {
    if (!existsSync(resolve(dir, f))) {
      throw new Error(
        `tests/native/crypto-core/${f} is missing: the crypto core has not been built for Node. ` +
          "Run `pnpm crypto-core:build:node` (needs a Rust toolchain), then run the tests again.",
      );
    }
  }
};
