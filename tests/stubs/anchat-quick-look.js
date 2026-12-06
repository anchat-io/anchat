/**
 * anchat-quick-look for Node. The real module is an iOS native
 * module; what the specs need from it is the record of which paths were given the
 * strictest data-protection class, and a way to make the protection call fail.
 */
const protectedPaths = [];
let failProtect = null; // null = behave; string = reject with this message
// A locked phone: null = unlocked; else the waiters for the unlock.
let lockedWaiters = null;

module.exports = {
  __esModule: true,
  isQuickLookAvailable: () => false,
  previewDocument: async () => {},
  generateThumbnail: async () => null,
  protectPath: async uri => {
    if (failProtect !== null) throw new Error(failProtect);
    protectedPaths.push(uri);
  },
  isProtectedDataAvailableNow: async () => lockedWaiters === null,
  whenProtectedDataAvailable: () =>
    lockedWaiters === null ? Promise.resolve() : new Promise(r => lockedWaiters.push(r)),
  __lock: () => {
    lockedWaiters = lockedWaiters ?? [];
  },
  __unlock: () => {
    const waiters = lockedWaiters ?? [];
    lockedWaiters = null;
    for (const resolve of waiters) resolve();
  },
  __protectedPaths: protectedPaths,
  __failProtect: value => {
    failProtect = value;
  },
  __reset: () => {
    protectedPaths.length = 0;
    failProtect = null;
    lockedWaiters = null;
  },
};
