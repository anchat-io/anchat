/**
 * Shared body of the load-time stubs for the native modules the permissions
 * module reads: expo-notifications, expo-media-library and
 * anchat-ntfy. Each has its OWN file (stubs/<name>.js) because jest.mock keys on
 * the resolved path: one shared file would make a mock of one module mock all. Their
 * packages ship ESM or need the native bridge, so the module cannot be required
 * under Jest, and `WebRTCManager` now reaches it for the call media gate.
 *
 * Every call THROWS, on purpose, like the expo-sqlite stub: a spec that reaches
 * the OS through one of these must mock it (`jest.mock`, which wins over this
 * mapping) and so say what the OS answered. A spec that only loads the module
 * never calls it.
 */
const refuse = name => () => {
  throw new Error(
    `${name} is a native module: this spec reached the OS without mocking it (jest.mock)`,
  );
};

module.exports = names => {
  const stub = { __esModule: true };
  for (const name of names) stub[name] = refuse(name);
  return stub;
};
