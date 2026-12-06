// Load-time stub, see refusing-native-module.js. `expo-media-library/legacy`: the
// add-only save (src/shared/saveToPhotos.ts). Its own file, so a jest.mock of the
// root entry does not mock this one (jest.mock keys on the resolved path).
module.exports = require("./refusing-native-module")(["saveToLibraryAsync"]);
