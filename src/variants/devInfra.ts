/**
 * The development app's infrastructure hooks, as the composition root reaches them: the ONE
 * import site of `@variant/dev-infra`.
 *
 * Metro resolves that name per variant (`scripts/metro-variants.cjs`): the development app's
 * hooks (`src/variants/development/devInfra.ts`), or the production app's, which are none
 * (`src/variants/production/devInfra.ts`). The root wires a hook only when it is there.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="./variantModule.d.ts" />
export { devInfra } from "@variant/dev-infra";
export type {
  DevInfra,
  DoorClaimOnly,
  PrekeyClaimOnly,
  PrekeyClaimOnlyDeps,
} from "./devInfraTypes";
