/**
 * Load-time stub for expo-file-system.
 *
 * Same reason as the expo-sqlite stub: an ESM top-level import that stops
 * LocalDb being required at all.
 *
 * Unlike that one these do not throw, because LocalDb reads
 * `FileSystem.documentDirectory` while resolving a profile path — but ONLY on
 * the account-scoped path. A test constructs LocalDb with a custom `openFn` and
 * NO accountId, which leaves `directory` undefined and skips every FileSystem
 * call (the source says so at three separate points). `documentDirectory: null`
 * makes an accidental account-scoped construction fail rather than silently
 * resolve somewhere on the real filesystem.
 */
module.exports = {
  documentDirectory: null,
  getInfoAsync: async () => ({ exists: true }),
  makeDirectoryAsync: async () => {},
  deleteAsync: async () => {},
};
