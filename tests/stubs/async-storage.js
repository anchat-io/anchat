/**
 * In-memory AsyncStorage, and the phone store that replaced it (tests/jest.config.cjs maps
 * both names here, so a spec that seeds or mocks either reaches the module the app reads).
 *
 * The real module is a native bridge and cannot load under Node. Nothing here
 * is faked in a way that matters: the purge ledger's whole value is its
 * ORDERING under concurrent writes, and a plain Map preserves that exactly —
 * every call still resolves asynchronously, so two interleaved
 * read-modify-writes race here the same way they race on a device.
 */
const store = new Map();
let failReads = null; // null = behave; string = every getItem throws this
const compactions = { count: 0 };
// The phone store's own marks (not keys: `getAllKeys` never lists them) and its open's facts.
const marks = new Set();
const opened = { tablesNew: null };

module.exports = {
  __esModule: true,
  default: {
    getItem: async key => {
      if (failReads) throw new Error(failReads);
      return store.has(key) ? store.get(key) : null;
    },
    setItem: async (key, value) => {
      store.set(key, String(value));
    },
    removeItem: async key => {
      store.delete(key);
    },
    multiRemove: async keys => {
      for (const k of keys) store.delete(k);
    },
    multiGet: async keys => {
      if (failReads) throw new Error(failReads);
      return keys.map(k => [k, store.has(k) ? store.get(k) : null]);
    },
    multiSet: async pairs => {
      for (const [k, v] of pairs) store.set(k, String(v));
    },
    /** The phone store's: open at once here. */
    ready: async () => {},
    /** The phone store's: there is no log to truncate here; counted for the specs that ask. */
    compact: async () => {
      compactions.count += 1;
    },
    /** The phone store's: open at once here, so there is never anything to reset. */
    resetUnopenable: async () => "opened",
    /** The phone store's: whether the file was made under a key that was already there. */
    madeUnderKeptKey: async () => marks.has("made_under_kept_key"),
    clearMadeUnderKeptKey: async () => {
      marks.delete("made_under_kept_key");
    },
    openedNew: () => opened.tablesNew,
    getAllKeys: async () => [...store.keys()],
    clear: async () => {
      store.clear();
    },
    /** Test-only. */
    __store: store,
    /** Test-only: the store's own marks. */
    __marks: marks,
    /** Test-only: what `openedNew` answers. */
    __opened: opened,
    /** Test-only: how many times `compact` was asked. */
    __compactions: compactions,
    /** Test-only. Pass a message to make every read throw; null to stop. */
    __failReads: message => {
      failReads = message;
    },
  },
};
