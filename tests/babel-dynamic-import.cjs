/**
 * Rewrite dynamic `import(x)` to `Promise.resolve().then(() => require(x))`.
 *
 * WHY THIS EXISTS. `@babel/plugin-transform-modules-commonjs` converts static
 * ESM to CJS but leaves `import()` expressions alone (verified, not assumed —
 * it emits `await import("./x")` verbatim). Under Jest's default CJS runtime
 * that throws `A dynamic import callback was invoked without
 * --experimental-vm-modules`, so ANY module doing a lazy import is unloadable.
 *
 * That is not a rare shape here: `src/auth/authRpc.ts` lazy-imports
 * `getAuthToken` and the JWT session manager precisely to avoid pulling the
 * infra graph into the pre-bootstrap window. Without this the file cannot be
 * tested at all, which is why a bug once shipped untested.
 *
 * WHY NOT the alternatives:
 *  - `babel-plugin-dynamic-import-node` would do the same thing and add a
 *    dependency; this landed with the lockfile untouched and that is
 *    worth keeping.
 *  - `--experimental-vm-modules` changes the module semantics of the WHOLE
 *    suite to fix one call shape.
 *
 * The rewrite is faithful for our purposes: the callback still resolves
 * asynchronously through a microtask, and `jest.mock` applies because the
 * module is now fetched via `require`. It does NOT model code-splitting, which
 * nothing in this layer depends on.
 */
module.exports = function dynamicImportToRequire({ types: t }) {
  return {
    name: "dynamic-import-to-require",
    visitor: {
      // `Import` is the callee node of `import(...)`; its parent is the call.
      Import(path) {
        const call = path.parentPath;
        if (!call.isCallExpression()) return;
        call.replaceWith(
          t.callExpression(
            t.memberExpression(
              t.callExpression(
                t.memberExpression(t.identifier("Promise"), t.identifier("resolve")),
                [],
              ),
              t.identifier("then"),
            ),
            [
              t.arrowFunctionExpression(
                [],
                t.callExpression(t.identifier("require"), call.node.arguments),
              ),
            ],
          ),
        );
      },
    },
  };
};
