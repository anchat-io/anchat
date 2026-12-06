// Load-time stub, see refusing-native-module.js. The ROOT entry: since Expo SDK 57
// its `saveToLibraryAsync` is a stub that throws at run time, so this one has none;
// the save is the legacy entry's (stubs/expo-media-library-legacy.js).
module.exports = require("./refusing-native-module")([
  "getPermissionsAsync",
  "requestPermissionsAsync",
]);
