// Load-time stub, see refusing-native-module.js.
module.exports = require("./refusing-native-module")([
  "getPermissionsAsync",
  "requestPermissionsAsync",
]);

// Not native: the enum the package exports from its entry (registerTaskAsync.ts),
// which the iOS silent-push task resolves to. ios-background-wake.test.ts holds
// these numbers to the installed library's source and its Swift consumer.
module.exports.BackgroundNotificationTaskResult = Object.freeze({
  NewData: 0,
  NoData: 1,
  Failed: 2,
  0: "NewData",
  1: "NoData",
  2: "Failed",
});
