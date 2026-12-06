/**
 * Minimal transform — deliberately NOT babel-preset-expo.
 *
 * Two reasons:
 *  - babel-preset-expo is not hoisted under pnpm's strict layout, so the repo's
 *    babel.config.js does not resolve from here.
 *  - The layer under test has ZERO React Native imports, so the RN transform
 *    buys nothing and costs a lot of time on every run.
 *
 * Strip the types, turn ESM into CJS, and stay out of the way.
 */
const { resolve } = require("node:path");

module.exports = {
  presets: [["@babel/preset-typescript", { isTSX: true, allExtensions: true }]],
  plugins: [
    "@babel/plugin-transform-modules-commonjs",
    // The commonjs transform leaves `import()` alone, which makes any module
    // doing a lazy import unloadable under Jest. See the plugin's own header.
    resolve(__dirname, "babel-dynamic-import.cjs"),
    // The crypto core's Node binding reads `import.meta.url` (see the plugin).
    resolve(__dirname, "babel-import-meta-url.cjs"),
  ],
};
