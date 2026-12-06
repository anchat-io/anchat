// Load-time stub, see refusing-native-module.js. The sender's link preview
// fetches with expo/fetch; a spec that fetches passes its own port.
module.exports = require("./refusing-native-module")(["fetch"]);
