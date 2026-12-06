// Load-time stub, see refusing-native-module.js. A spec that manipulates an
// image mocks the module (jest.mock wins over this mapping).
const stub = require("./refusing-native-module")(["manipulateAsync"]);
stub.ImageManipulator = { manipulate: stub.manipulateAsync };
stub.SaveFormat = { JPEG: "jpeg", PNG: "png", WEBP: "webp" };
module.exports = stub;
