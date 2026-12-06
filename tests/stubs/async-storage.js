/**
 * In-memory AsyncStorage.
 *
 * The real module is a native bridge and cannot load under Node. Nothing here
 * is faked in a way that matters: the purge ledger's whole value is its
 * ORDERING under concurrent writes, and a plain Map preserves that exactly —
 * every call still resolves asynchronously, so two interleaved
 * read-modify-writes race here the same way they race on a device.
 */
const store = new Map();
let failReads = null; // null = behave; string = every getItem throws this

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
    getAllKeys: async () => [...store.keys()],
    clear: async () => {
      store.clear();
    },
    /** Test-only. */
    __store: store,
    /** Test-only. Pass a message to make every read throw; null to stop. */
    __failReads: message => {
      failReads = message;
    },
  },
};
