/**
 * The AbortController React Native installs (`Libraries/Core/setUpXHR.js`): the
 * `abort-controller` package, resolved from react-native itself so a test runs
 * the exact one the device runs. Its signal has `aborted` and nothing newer.
 */
import { join } from "path";

export function reactNativeAbortController(): typeof AbortController {
  const reactNative = join(__dirname, "..", "..", "node_modules", "react-native");
  const path = require.resolve("abort-controller/dist/abort-controller", {
    paths: [reactNative],
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require(path) as { AbortController: typeof AbortController }).AbortController;
}
