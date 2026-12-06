/**
 * Rewrite `import.meta.url` to the file URL of the module being compiled.
 *
 * WHY THIS EXISTS. The Node binding of the crypto core is generated
 * by uniffi-bindgen-react-native as ESM, and it finds the compiled Rust library
 * beside itself through `import.meta.url`. Jest runs this suite as CommonJS, where
 * `import.meta` is a syntax error. `pathToFileURL(__filename)` is exactly what
 * `import.meta.url` is, for a file that sits where it was compiled.
 *
 * Applied to every file, and harmless to the rest of the suite: nothing else in
 * `src/` or `tests/` reads `import.meta`.
 */
module.exports = function importMetaUrl({ types: t }) {
  return {
    name: "import-meta-url",
    visitor: {
      MetaProperty(path) {
        const { meta, property } = path.node;
        if (meta.name !== "import" || property.name !== "meta") return;
        const parent = path.parentPath;
        if (!parent.isMemberExpression() || parent.node.property.name !== "url") {
          throw path.buildCodeFrameError("only import.meta.url is supported under Jest");
        }
        parent.replaceWith(
          t.memberExpression(
            t.callExpression(
              t.memberExpression(
                t.callExpression(t.identifier("require"), [t.stringLiteral("node:url")]),
                t.identifier("pathToFileURL"),
              ),
              [t.identifier("__filename")],
            ),
            t.identifier("href"),
          ),
        );
      },
    },
  };
};
