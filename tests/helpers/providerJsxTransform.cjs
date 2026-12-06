/**
 * Lets Jest load src/providers/BiometricAuthContext.tsx.
 *
 * The suite's Babel config strips types and turns ESM into CJS, and nothing
 * else: it has no JSX transform, and the packages for one are not resolvable
 * from tests/ (installing is not an option). The provider has exactly ONE JSX
 * expression, its return. This transformer rewrites that expression to the
 * `React.createElement` call JSX compiles to, then hands the file to the same
 * babel-jest every other file goes through. It refuses, by name, a file where
 * the expression is not found: if the provider grows more JSX, the answer is a
 * JSX transform in babel.config.cjs, not widening this.
 */
const { resolve } = require("node:path");
const babelJest = require("babel-jest").default;

const inner = babelJest.createTransformer({
  configFile: resolve(__dirname, "..", "babel.config.cjs"),
});

const JSX_RETURN =
  /return <BiometricAuthContext\.Provider value=\{value\}>\{children\}<\/BiometricAuthContext\.Provider>;/;

function rewrite(source, filename) {
  if (!JSX_RETURN.test(source)) {
    throw new Error(
      `providerJsxTransform: the one JSX expression of ${filename} was not found as expected; ` +
        "add a JSX transform to tests/babel.config.cjs instead of widening this file",
    );
  }
  return source.replace(
    JSX_RETURN,
    "return React.createElement(BiometricAuthContext.Provider, { value }, children);",
  );
}

module.exports = {
  process(source, filename, options) {
    return inner.process(rewrite(source, filename), filename, options);
  },
  getCacheKey(source, filename, options) {
    return inner.getCacheKey(rewrite(source, filename), filename, options) + ":providerJsx1";
  },
};
