/**
 * The developer tools, as the app reaches them: the ONE import site of `@variant/dev-tools`.
 *
 * Metro resolves that name per variant (`scripts/metro-variants.cjs`): the development app's
 * tools (`src/variants/development/devTools.tsx`), or the production app's, which are none
 * (`src/variants/production/devTools.ts`). A screen draws a tool only when it is there:
 * `{devTools.SettingsRows && <devTools.SettingsRows />}`. Nothing outside the development
 * directory names a tool, a route or a label of one.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="./variantModule.d.ts" />
export { devTools } from "@variant/dev-tools";
export type { DevTools, TierSwitchProps } from "./devToolsTypes";
