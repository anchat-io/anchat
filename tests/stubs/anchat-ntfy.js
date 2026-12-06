// Load-time stub, see refusing-native-module.js.
const stub = require("./refusing-native-module")([
  "canNtfyUseFullScreenIntent",
  "requestNtfyUseFullScreenIntent",
  "isNtfyIgnoringBatteryOptimizations",
  "requestNtfyIgnoreBatteryOptimizations",
]);
// The wake timeline's mark (src/infrastructure/notify/wakeMark.ts) is a measurement,
// not an answer of the OS: every path that marks (the stack's build, the socket, the pull) runs
// under Jest, so it is a no-op here, as it is on iOS.
stub.markNtfyWake = () => undefined;
module.exports = stub;
