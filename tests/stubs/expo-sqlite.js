/**
 * Load-time stub for expo-sqlite.
 *
 * LocalDb imports expo-sqlite at module top level and the package is ESM, so
 * the module cannot be required under Jest at all without this mapping. That is
 * the ONLY thing this file is for.
 *
 * It THROWS rather than returning a fake database, on purpose. Every LocalDb
 * test supplies its own `openFn` backed by real node:sqlite — the seam
 * LocalDbOptions documents ("Override the SQLite open function. Tests pass a stub
 * or in-memory adapter"). A test that forgets it fails loudly here instead
 * of quietly running against a pretend backend and reporting coverage it does
 * not have.
 *
 * ONE EXCEPTION, installed by the spec that means it: the keyed-open
 * specs run LocalDb's own opens — the read connection and a closed account's
 * read go through `SQLite.openDatabaseAsync`, not through `openFn` — over the
 * real SQLCipher (tests/helpers/sqlcipherProbe.ts). `__setOpen` installs that
 * opener; `__setOpen(null)` takes it away again.
 */
let installed = null;

module.exports = {
  openDatabaseAsync: (...args) => {
    if (installed) return installed(...args);
    throw new Error(
      "[test] expo-sqlite is unavailable under Jest. Pass `openFn` to LocalDb — see tests/helpers/localDb.ts.",
    );
  },
  __setOpen: fn => {
    installed = fn;
  },
};
