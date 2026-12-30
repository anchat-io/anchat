/**
 * `@variant/dev-tools`: the build's own developer tools, which Metro resolves to
 * `src/variants/<APP_VARIANT>/devTools.ts(x)` (scripts/metro-variants.cjs). TypeScript sees only
 * this declaration; each implementation is held to `DevTools` by its own type annotation.
 */
declare module "@variant/dev-tools" {
  export const devTools: import("./devToolsTypes").DevTools;
}

/**
 * `@variant/dev-infra`: the build's own infrastructure hooks, resolved the same way to
 * `src/variants/<APP_VARIANT>/devInfra.ts`.
 */
declare module "@variant/dev-infra" {
  export const devInfra: import("./devInfraTypes").DevInfra;
}
