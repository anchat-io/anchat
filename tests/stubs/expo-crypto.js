/**
 * expo-crypto for Node. The app no longer depends on it (no JS crypto
 * library beside the native core); this stub is what the many specs that still
 * `jest.mock("expo-crypto", …)` resolve, so their mocks need no edit. Nothing in
 * `src/` imports it (`no-js-crypto-libs-static`).
 */
module.exports = {
  __esModule: true,
  getRandomBytes: n => globalThis.crypto.getRandomValues(new Uint8Array(n)),
};
